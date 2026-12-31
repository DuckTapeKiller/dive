"""Read Aloud's voice: keeps Qwen3-TTS loaded and speaks one passage at a time.

Started by server/read-aloud-voice.js. It reads one JSON command per line on
stdin and answers with one JSON event per line on stdout; the sound itself goes
straight into the file each command names, as 24 kHz mono 16-bit samples, so
Dive can play a passage while it is still being spoken.

Commands
  {"op": "speak", "id", "text", "language", "wav", "transcript", "out",
   "pause", "live"}
  {"op": "live", "id"}      somebody has begun to listen to the passage
  {"op": "cancel", "id"}
Events
  {"event": "ready", "seconds"}            the model is loaded
  {"event": "started", "id"}               the first sound is in the file
  {"event": "done", "id", "samples", "seconds", "attempts"}
  {"event": "cancelled", "id"}
  {"event": "error", "id"?, "message"}
"""

import json
import os
import queue
import sys
import threading
import time

# Anything a library prints must not end up among the events.
EVENTS = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8")
os.dup2(2, 1)
sys.stdout = sys.stderr
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

RATE = 24000
# Quieter than this is silence.
SILENCE = 0.006
# The voice speaks about 14 characters a second, and one second is 12.5 steps
# of the model. A passage is given more than twice that before it is stopped:
# the model sometimes forgets to finish.
STEPS_PER_CHARACTER = 2.2
MIN_STEPS = 100
# Faster than this, words are missing.
MAX_CHARACTERS_PER_SECOND = 32
MAX_ATTEMPTS = 3

commands = queue.Queue()
cancelled = set()
listened = set()


def emit(event, **fields):
    EVENTS.write(json.dumps({"event": event, **fields}, ensure_ascii=False) + "\n")


def listen():
    for line in sys.stdin:
        try:
            command = json.loads(line)
        except ValueError:
            continue
        if command.get("op") == "cancel":
            cancelled.add(command.get("id"))
        elif command.get("op") == "live":
            listened.add(command.get("id"))
        else:
            commands.put(command)
    # Dive has gone away: so does the voice, with the memory it holds.
    os._exit(0)


def remember_speakers(model):
    """The library works out who is speaking again for every passage."""
    known = {}
    extract = model.extract_speaker_embedding

    def once(audio, *args, **kwargs):
        key = (audio.size, float(audio.sum()))
        if key not in known:
            known[key] = extract(audio, *args, **kwargs)
        return known[key]

    model.extract_speaker_embedding = once


def speak(np, mx, model, command):
    """Speaks one passage into its file and returns (samples, attempts)."""
    identifier = command["id"]
    text = command["text"]
    if command.get("live"):
        listened.add(identifier)
    limit = max(MIN_STEPS, int(len(text) * STEPS_PER_CHARACTER))
    longest = limit / 12.5
    for attempt in range(1, MAX_ATTEMPTS + 1):
        mx.random.seed(attempt)
        written = 0
        begun = time.time()
        # Silence is held back until sound follows it, so that every passage
        # ends in the pause that was asked for and not in one of the model's.
        held = np.zeros(0, dtype=np.float32)
        with open(command["out"], "wb", buffering=0) as out:
            stream = model.generate(
                text=text,
                lang_code=command["language"],
                ref_audio=command["wav"],
                ref_text=command["transcript"],
                max_tokens=limit,
                verbose=False,
                stream=True,
                streaming_interval=0.4,
            )
            for piece in stream:
                if identifier in cancelled:
                    stream.close()
                    return None
                sound = np.concatenate([held, np.array(piece.audio, dtype=np.float32)])
                loud = np.flatnonzero(np.abs(sound) > SILENCE)
                if not loud.size:
                    held = sound
                    continue
                first = max(0, int(loud[0]) - 1200) if not written else 0
                last = min(sound.size, int(loud[-1]) + 1200)
                held = sound[last:]
                body = sound[first:last]
                out.write((np.clip(body, -1, 1) * 32767).astype("<i2").tobytes())
                if not written and attempt == 1:
                    emit("started", id=identifier, after=round(time.time() - begun, 2))
                written += body.size
            spoken = written / RATE
            pause = int(command.get("pause", 0.3) * RATE)
            out.write(b"\0\0" * pause)
        complete = (
            written > 0
            and spoken < longest * 0.97
            and len(text) / spoken < MAX_CHARACTERS_PER_SECOND
        )
        # What is already being listened to cannot be taken back.
        if complete or (written and identifier in listened):
            break
    if not written:
        raise RuntimeError("The voice produced no sound for this passage.")
    return written + pause, attempt


def main():
    threading.Thread(target=listen, daemon=True).start()
    try:
        started = time.time()
        import numpy as np
        import mlx.core as mx
        from mlx_audio.tts.utils import load_model

        mx.set_cache_limit(512 * 1024 * 1024)
        model = load_model(sys.argv[1])
        remember_speakers(model)
    except Exception as error:  # noqa: BLE001 - reported to Dive
        emit("error", message=f"The voice could not be loaded: {error}")
        return 1
    emit("ready", seconds=round(time.time() - started, 2))

    while True:
        command = commands.get()
        identifier = command.get("id")
        if identifier in cancelled:
            cancelled.discard(identifier)
            emit("cancelled", id=identifier)
            continue
        try:
            began = time.time()
            result = speak(np, mx, model, command)
            cancelled.discard(identifier)
            listened.discard(identifier)
            if result is None:
                emit("cancelled", id=identifier)
                continue
            samples, attempts = result
            emit(
                "done",
                id=identifier,
                samples=samples,
                attempts=attempts,
                seconds=round(time.time() - began, 2),
            )
        except Exception as error:  # noqa: BLE001 - reported to Dive
            emit("error", id=identifier, message=str(error))


if __name__ == "__main__":
    sys.exit(main())
