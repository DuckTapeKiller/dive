"use strict";

// Read Aloud's engine: where the voice, its Python and the sample voices live,
// how they are installed, and the one worker process that speaks.
//
// The voice is Qwen3-TTS running on the Mac's own graphics chip. It has no
// voices of its own: it speaks like whatever short recording it is given, so a
// voice is a .wav file with a .txt of the words spoken in it.

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { languageOf } = require("./read-aloud-text.js");

const WORKER = path.join(__dirname, "read_aloud_worker.py");
const MODEL_REPO = "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit";
const MODEL_REVISION = "e7dd0585652209fa0d7783659aad4e8a324de11c";
const MODEL_FOLDER = "Qwen3-TTS-12Hz-1.7B-Base-8bit";
const PACKAGES = ["mlx-audio==0.6.13", "soundfile", "numpy"];
// The voice takes several gigabytes of memory, so it is not kept for long.
const IDLE_MS = 5 * 60 * 1000;

const isSupported = () =>
  process.platform === "darwin" && process.arch === "arm64";

const exists = (file) => {
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
};

function createVoice({ folder, getSettings, findExecutables }) {
  const home = os.homedir();
  const pythonFile = path.join(folder, "env", "bin", "python");
  // Written last, so an installation that was cut short is not taken for one.
  const installed = path.join(folder, "env", "ready");
  const environment = () => ({
    ...process.env,
    PATH: findExecutables(process.env.PATH || ""),
  });

  function modelFolder() {
    const own = getSettings().modelPath;
    const places = [
      own && own.replace(/^~(?=\/)/, home),
      path.join(home, "models", MODEL_FOLDER),
      path.join(folder, "model"),
    ].filter(Boolean);
    return (
      places.find((place) => exists(path.join(place, "model.safetensors"))) ||
      null
    );
  }

  function voiceFolders() {
    return [
      path.join(home, "models", "voices"),
      path.join(folder, "voices"),
      ...getSettings().voiceFolders.map((f) => f.replace(/^~(?=\/)/, home)),
    ];
  }

  let known = { at: 0, list: [] };
  function voices() {
    // Asked for with every passage: the folders are read every few seconds.
    if (Date.now() - known.at < 3000) return known.list;
    const found = new Map();
    for (const place of voiceFolders()) {
      let names = [];
      try {
        names = fs.readdirSync(place).sort();
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith(".wav")) continue;
        const wav = path.join(place, name);
        const words = wav.replace(/\.wav$/, ".txt");
        const id = name.slice(0, -4);
        if (!exists(words) || found.has(id)) continue;
        const transcript = fs.readFileSync(words, "utf8").trim();
        if (!transcript) continue;
        found.set(id, {
          id,
          wav,
          transcript,
          language: languageOf(transcript) || "english",
        });
      }
    }
    known = { at: Date.now(), list: [...found.values()] };
    return known.list;
  }

  // The voice for a language: the one chosen in the settings, or else a voice
  // that speaks it natively. Any voice can speak any language, with an accent.
  function voiceFor(language, wanted = "") {
    const all = voices();
    const chosen = getSettings().voices[language];
    const known = all.some((voice) => voice.language === language);
    // No voice of its own: the one that reads English reads it too.
    if (!known && !chosen && language !== "english") {
      return all.find((v) => v.id === wanted) || voiceFor("english");
    }
    return (
      all.find((voice) => voice.id === wanted) ||
      all.find((voice) => voice.id === chosen) ||
      all.find((v) => v.language === language && /\bmale\b/.test(v.id)) ||
      all.find((voice) => voice.language === language) ||
      all[0] ||
      null
    );
  }

  // ---- Installing ----------------------------------------------------------

  const setup = { running: false, step: "", error: "" };

  function runStep(step, command, args) {
    setup.step = step;
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        env: environment(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let tail = "";
      const keep = (chunk) => {
        tail = (tail + chunk).slice(-2000);
      };
      child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0
          ? resolve()
          : reject(new Error(tail.trim().split("\n").slice(-3).join(" "))),
      );
    });
  }

  function onPath(name) {
    for (const place of environment().PATH.split(path.delimiter)) {
      if (exists(path.join(place, name))) return path.join(place, name);
    }
    return null;
  }

  async function install() {
    if (setup.running) return;
    Object.assign(setup, { running: true, step: "", error: "" });
    try {
      fs.mkdirSync(folder, { recursive: true });
      if (!exists(pythonFile) || !exists(installed)) {
        const env = path.join(folder, "env");
        fs.rmSync(env, { recursive: true, force: true });
        const uv = onPath("uv");
        const packages = "Installing the voice engine (about 500 MB)…";
        if (uv) {
          await runStep("Preparing Python…", uv, [
            "venv",
            "--python",
            "3.12",
            env,
          ]);
          await runStep(packages, uv, [
            "pip",
            "install",
            "--python",
            pythonFile,
            ...PACKAGES,
          ]);
        } else {
          const python = [
            "python3.12",
            "python3.13",
            "python3.11",
            "python3.10",
          ]
            .map(onPath)
            .find(Boolean);
          if (!python) {
            throw new Error(
              "Python 3.10 or newer is needed. Install it with: brew install uv",
            );
          }
          await runStep("Preparing Python…", python, ["-m", "venv", env]);
          await runStep(packages, pythonFile, [
            "-m",
            "pip",
            "install",
            ...PACKAGES,
          ]);
        }
        fs.writeFileSync(installed, PACKAGES.join("\n"));
      }
      if (!modelFolder()) {
        await runStep("Downloading the voice (2.9 GB)…", pythonFile, [
          "-c",
          "import sys; from huggingface_hub import snapshot_download; " +
            "snapshot_download(sys.argv[1], revision=sys.argv[2], local_dir=sys.argv[3])",
          MODEL_REPO,
          MODEL_REVISION,
          path.join(home, "models", MODEL_FOLDER),
        ]);
      }
    } catch (error) {
      setup.error = error.message || "The installation failed.";
    } finally {
      Object.assign(setup, { running: false, step: "" });
    }
  }

  function status() {
    const engine = exists(pythonFile) && exists(installed);
    const model = Boolean(modelFolder());
    return {
      supported: isSupported(),
      ready: engine && model,
      engine,
      model,
      setup: { ...setup },
    };
  }

  // ---- Speaking --------------------------------------------------------------

  let worker = null;
  let idle = null;
  let count = 0;
  const jobs = new Map();

  function stop() {
    clearTimeout(idle);
    if (!worker) return;
    const child = worker;
    worker = null;
    child.kill();
  }

  function rest() {
    clearTimeout(idle);
    if (!worker || jobs.size) return;
    idle = setTimeout(stop, IDLE_MS);
    idle.unref();
  }

  function settle(id, event, payload) {
    const job = jobs.get(id);
    if (!job) return;
    if (event === "started") {
      job.onStart?.(payload);
      return;
    }
    jobs.delete(id);
    if (event === "done") job.resolve(payload);
    else if (event === "cancelled") job.resolve(null);
    else job.reject(new Error(payload.message || "The voice stopped."));
    rest();
  }

  function start() {
    const model = modelFolder();
    if (!exists(installed) || !model) {
      throw new Error("The voice is not installed yet.");
    }
    const child = spawn(pythonFile, ["-I", WORKER, model], {
      env: { ...environment(), HF_HUB_OFFLINE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    worker = child;
    let problem = "";
    child.stderr.on("data", (chunk) => {
      problem = (problem + chunk).slice(-1500);
    });
    child.stdin.on("error", () => {});
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.event === "ready") {
        console.log(`[read-aloud] voice loaded in ${message.seconds}s`);
      } else if (message.id) {
        settle(message.id, message.event, message);
      } else if (message.event === "error") {
        problem = message.message;
      }
    });
    const ended = (error) => {
      if (worker === child) worker = null;
      for (const [id, job] of [...jobs]) {
        if (job.child !== child) continue;
        const reason =
          error?.message || problem.trim().split("\n").pop() || "it closed";
        settle(id, "error", { message: `The voice stopped: ${reason}` });
      }
    };
    child.on("error", ended);
    child.on("close", () => ended());
    return child;
  }

  const tell = (child, command) =>
    child.stdin.write(`${JSON.stringify(command)}\n`);

  // Speaks one passage into `out`. The promise gives { samples, seconds,
  // attempts }, or null when it was cancelled.
  function speak({ text, language, voice, out, pause, live, onStart }) {
    clearTimeout(idle);
    count += 1;
    const id = `p${count}`;
    let child;
    const done = new Promise((resolve, reject) => {
      child = worker || start();
      jobs.set(id, { child, resolve, reject, onStart });
      tell(child, {
        op: "speak",
        id,
        text,
        language,
        wav: voice.wav,
        transcript: voice.transcript,
        out,
        pause,
        live,
      });
    });
    return {
      done,
      listen: () => jobs.has(id) && tell(child, { op: "live", id }),
      cancel: () => jobs.has(id) && tell(child, { op: "cancel", id }),
    };
  }

  // The voice takes a few seconds to load: do it while the text is prepared.
  function warm() {
    if (worker || !status().ready) return;
    try {
      start();
      rest();
    } catch {
      /* speak() reports it */
    }
  }

  return { install, speak, status, stop, voiceFor, voices, warm };
}

module.exports = { createVoice, isSupported };
