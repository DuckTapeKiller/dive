"use strict";

// Read Aloud: links, documents and text, read by a voice that runs on this Mac.
//
// A reading is a folder in DATA_DIR/read-aloud/readings with the text cut into
// passages and, for each voice used, the sound of every passage already spoken.
// The page asks for the sound of one passage at a time; asking for it is what
// makes the voice speak it, and the voice then keeps a few minutes ahead.

const fs = require("fs");
const os = require("os");
const path = require("path");
const text = require("../server/read-aloud-text.js");
const { createVoice } = require("../server/read-aloud-voice.js");

const RATE = 24000;
const BYTES_PER_SECOND = RATE * 2;
// How much is spoken ahead of the listener, and how much sound is kept.
const AHEAD_SECONDS = 180;
const KEEP_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_UPLOAD = 200 * 1024 * 1024;
const CHARACTERS_PER_SECOND = 15;

function defaultSettings() {
  return { voices: {}, speed: 1, voiceFolders: [], modelPath: "" };
}

// A passage lasts well under this, and the page speaks up at each one.
const STILL_PLAYING_MS = 90 * 1000;

const POLITE =
  /\b(please|now|ok|okay|hey|dive|por favor|porfa|ya|ahora|can you|could you|puedes|podrias)\b/g;
const READING =
  "(?: (?:it|that|this|reading|the reading|reading aloud|reading it|reading that|the voice|the audio|la lectura|el audio|la voz|esto|eso|de leer|leer|de leerlo|leyendo))?";
const ORDERS = [
  [
    "stop",
    `(?:stop|end|quit|enough|silence|quiet|be quiet|shut up|para|parar|detente|deten|detener|basta|silencio|calla|callate|deja|termina|corta)${READING}`,
  ],
  ["pause", `(?:pause|pausa|pausar|haz una pausa|pon en pausa)${READING}`],
  [
    "resume",
    // "Continue" alone is meant for the model.
    "(?:resume|unpause|reanuda|reanudar)(?: (?:it|reading|the reading|la lectura|el audio))?|(?:continue|keep|go on|carry on|continue with|sigue|continua|sigue con|continua con) (?:reading|the reading|leyendo|la lectura)",
  ],
].map(([action, words]) => [action, new RegExp(`^(?:${words})$`)]);

function orderIn(message) {
  const plain = String(message || "")
    .slice(0, 80)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[^a-z\s]/g, (c) => (/\p{M}/u.test(c) ? "" : " "))
    .replace(POLITE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return ORDERS.find(([, words]) => words.test(plain))?.[0] || null;
}

function sanitizeSettings(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const settings = defaultSettings();
  for (const [language, voice] of Object.entries(input.voices || {})) {
    if (text.LOCALES[language] && typeof voice === "string") {
      settings.voices[language] = voice.slice(0, 200);
    }
  }
  const speed = Number(input.speed);
  if (speed >= 0.5 && speed <= 3) settings.speed = speed;
  if (Array.isArray(input.voiceFolders)) {
    settings.voiceFolders = input.voiceFolders
      .filter((item) => typeof item === "string" && item.trim())
      .slice(0, 20);
  }
  if (typeof input.modelPath === "string") {
    settings.modelPath = input.modelPath.trim();
  }
  return settings;
}

function wavHeader(bytes) {
  return waveHeader({ bytes, channels: 1, bits: 16 });
}

function waveHeader({ bytes, channels, bits, padding = 0 }) {
  const frame = (channels * bits) / 8;
  const header = Buffer.alloc(44 + (padding ? padding + 8 : 0));
  header.write("RIFF", 0);
  header.writeUInt32LE(Math.min(0xffffffff, bytes + header.length - 8), 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * frame, 28);
  header.writeUInt16LE(frame, 32);
  header.writeUInt16LE(bits, 34);
  if (padding) {
    header.write("JUNK", 36);
    header.writeUInt32LE(padding, 40);
  }
  header.write("data", header.length - 8);
  header.writeUInt32LE(bytes, header.length - 4);
  return header;
}

// Sound that is still being spoken. A browser hands it to its player only in
// blocks of 32 KB, and wants two of them to begin with: at 48 KB a second that
// is two seconds of silence after every jump. So these first bytes are filler,
// and the samples go out as 32-bit stereo, which fills a block four times as
// fast. The size is not known yet: the largest number stands for "until it
// ends".
const LIVE_HEADER = waveHeader({
  bytes: 0xffffffff,
  channels: 2,
  bits: 32,
  padding: 65536,
});

function widen(samples) {
  const count = samples.length >> 1;
  const wide = Buffer.alloc(count * 8);
  for (let i = 0; i < count; i += 1) {
    // The upper half of each 32-bit sample; the lower half stays zero.
    const value = samples.readInt16LE(i * 2);
    wide.writeInt16LE(value, i * 8 + 2);
    wide.writeInt16LE(value, i * 8 + 6);
  }
  return wide;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = function createReadAloudDomain(deps) {
  const {
    DATA_DIR,
    parseJsonBody,
    readBody,
    parseMultipart,
    broadcastAppEvent = () => {},
  } = deps;
  const buildExecutablePath = deps.buildExecutablePath || ((value) => value);
  const folder = path.join(DATA_DIR, "read-aloud");
  const readingsFolder = path.join(folder, "readings");
  const settingsFile = path.join(folder, "settings.json");

  function loadSettings() {
    try {
      return sanitizeSettings(
        JSON.parse(fs.readFileSync(settingsFile, "utf8")),
      );
    } catch {
      return defaultSettings();
    }
  }

  function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(value));
    fs.renameSync(`${file}.tmp`, file);
  }

  const voice =
    deps.voice ||
    createVoice({
      folder,
      getSettings: loadSettings,
      findExecutables: buildExecutablePath,
    });

  // ---- Readings --------------------------------------------------------------

  const readingFolder = (id) => path.join(readingsFolder, id);
  const cache = new Map();

  function loadReading(id) {
    if (!/^[0-9a-f]{16}$/.test(String(id))) return null;
    if (cache.has(id)) return cache.get(id);
    try {
      const reading = JSON.parse(
        fs.readFileSync(path.join(readingFolder(id), "reading.json"), "utf8"),
      );
      Object.assign(reading, loadPlace(id));
      cache.clear();
      cache.set(id, reading);
      return reading;
    } catch {
      return null;
    }
  }

  // Where the listener is changes all the time and the text never does, so
  // each has its own file.
  function loadPlace(id) {
    let place = {};
    try {
      place = JSON.parse(
        fs.readFileSync(path.join(readingFolder(id), "place.json"), "utf8"),
      );
    } catch {
      /* not begun */
    }
    return {
      position: Number(place.position) || 0,
      finished: place.finished === true,
      voice: typeof place.voice === "string" ? place.voice : "",
      openedAt: Number(place.openedAt) || 0,
    };
  }

  function savePlace(reading) {
    const { position, finished, voice: chosen, openedAt } = reading;
    writeJson(path.join(readingFolder(reading.id), "place.json"), {
      position,
      finished,
      voice: chosen,
      openedAt,
    });
  }

  function addReading(prepared) {
    const now = Date.now();
    const reading = { id: text.newId(), createdAt: now, ...prepared };
    const characters = reading.segments.reduce((n, s) => n + s.text.length, 0);
    reading.seconds = Math.round(characters / CHARACTERS_PER_SECOND);
    writeJson(path.join(readingFolder(reading.id), "reading.json"), reading);
    writeJson(path.join(readingFolder(reading.id), "summary.json"), {
      id: reading.id,
      title: reading.title,
      source: reading.source,
      kind: reading.kind,
      language: reading.language,
      seconds: reading.seconds,
      segments: reading.segments.length,
      createdAt: now,
    });
    Object.assign(reading, loadPlace(reading.id), { openedAt: now });
    savePlace(reading);
    cache.clear();
    cache.set(reading.id, reading);
    voice.warm();
    return reading;
  }

  function listReadings() {
    let ids = [];
    try {
      ids = fs.readdirSync(readingsFolder);
    } catch {
      return [];
    }
    return ids
      .map((id) => {
        try {
          const file = path.join(readingFolder(id), "summary.json");
          return {
            ...JSON.parse(fs.readFileSync(file, "utf8")),
            ...loadPlace(id),
          };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.openedAt - a.openedAt);
  }

  function voiceOf(reading, segment) {
    // The voice picked for a reading speaks its main language; passages in
    // another one keep that language's own voice.
    return segment.language
      ? voice.voiceFor(segment.language)
      : voice.voiceFor(reading.language, reading.voice);
  }

  const safeName = (id) => id.replace(/[^\p{L}\p{N}]+/gu, "-");

  function soundFile(reading, index) {
    const speaker = voiceOf(reading, reading.segments[index]);
    if (!speaker) return null;
    return path.join(
      readingFolder(reading.id),
      safeName(speaker.id),
      `${index}.pcm`,
    );
  }

  const sizeOf = (file) => {
    try {
      return fs.statSync(file).size;
    } catch {
      return -1;
    }
  };

  function present(reading) {
    const speaker = voice.voiceFor(reading.language, reading.voice);
    return {
      id: reading.id,
      title: reading.title,
      source: reading.source,
      kind: reading.kind,
      language: reading.language,
      blocks: reading.blocks,
      segments: reading.segments.map((segment, index) => {
        const bytes = sizeOf(soundFile(reading, index) || "");
        return {
          block: segment.block,
          text: segment.text,
          seconds:
            bytes > 0
              ? bytes / BYTES_PER_SECOND
              : segment.text.length / CHARACTERS_PER_SECOND + 0.4,
        };
      }),
      position: Math.min(reading.position, reading.segments.length - 1),
      finished: reading.finished,
      voice: speaker?.id || "",
    };
  }

  // Sound is large and can always be made again: the oldest readings lose
  // theirs first. Their text and place stay.
  function tidySound(except) {
    const folders = [];
    let total = 0;
    for (const { id } of listReadings()) {
      let names = [];
      try {
        names = fs.readdirSync(readingFolder(id), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of names) {
        if (!entry.isDirectory()) continue;
        const place = path.join(readingFolder(id), entry.name);
        const bytes = fs
          .readdirSync(place)
          .reduce((sum, name) => sum + sizeOf(path.join(place, name)), 0);
        total += bytes;
        folders.push({ id, place, bytes });
      }
    }
    while (total > KEEP_BYTES && folders.length) {
      const { id, place, bytes } = folders.pop();
      if (id === except) continue;
      fs.rmSync(place, { recursive: true, force: true });
      total -= bytes;
    }
  }

  // ---- Speaking ahead of the listener ------------------------------------------

  // Only one passage is spoken at a time, for the reading listened to last. A
  // passage somebody is already waiting to hear (another window may be reading
  // too) goes before anything spoken ahead.
  let focus = null; // { reading, index }
  // When the page last said it was playing, or 0 once it has stopped.
  let playingAt = 0;
  const awaited = new Map(); // request -> { reading, index, file }
  let current = null; // { reading, index, file, partial, job, done }
  let failure = { file: "", message: "", at: 0 };

  function nextToSpeak() {
    for (const passage of awaited.values()) {
      if (sizeOf(passage.file) < 0) return passage;
    }
    if (!focus) return null;
    const { reading } = focus;
    let ahead = 0;
    for (let i = focus.index; i < reading.segments.length; i += 1) {
      const file = soundFile(reading, i);
      if (!file) return null;
      const bytes = sizeOf(file);
      if (bytes < 0)
        return ahead < AHEAD_SECONDS ? { reading, index: i, file } : null;
      ahead += bytes / BYTES_PER_SECOND;
      if (ahead >= AHEAD_SECONDS) return null;
    }
    return null;
  }

  function speakNext(live = false) {
    if (current) return;
    const next = nextToSpeak();
    if (!next) return;
    if (failure.file === next.file && Date.now() - failure.at < 5000) return;
    const { reading } = next;
    const segment = reading.segments[next.index];
    const speaker = voiceOf(reading, segment);
    const partial = `${next.file}.part`;
    fs.mkdirSync(path.dirname(next.file), { recursive: true });
    fs.rmSync(partial, { force: true });
    const entry = { reading, index: next.index, file: next.file, partial };
    current = entry;
    try {
      entry.job = voice.speak({
        text: text.spoken(segment.text),
        language: segment.language || reading.language,
        voice: speaker,
        out: partial,
        pause: segment.pause || 0.28,
        live,
        onStart: (event) => {
          entry.started = true;
          entry.after = event?.after;
        },
      });
    } catch (error) {
      entry.job = { done: Promise.reject(error), listen() {}, cancel() {} };
    }
    entry.done = entry.job.done
      .then((result) => {
        // A reading deleted meanwhile leaves nothing behind.
        if (!result || !fs.existsSync(partial)) {
          fs.rmSync(partial, { force: true });
          return;
        }
        fs.renameSync(partial, next.file);
        const length = result.samples / RATE;
        console.log(
          `[read-aloud] passage ${next.index}: ${length.toFixed(1)}s of sound in ${result.seconds}s, first after ${entry.after}s` +
            (result.attempts > 1 ? ` (${result.attempts} attempts)` : ""),
        );
      })
      .catch((error) => {
        fs.rmSync(partial, { force: true });
        failure = { file: next.file, message: error.message, at: Date.now() };
        console.error(`[read-aloud] ${error.message}`);
      })
      .finally(() => {
        current = null;
        if (failure.file !== next.file) speakNext();
      });
  }

  function listenFrom(reading, index, live) {
    focus = { reading, index };
    const file = soundFile(reading, index);
    const speaking =
      current && current.reading.id === reading.id ? current.index : -1;
    const wanted = file && sizeOf(file) < 0;
    if (current && (speaking < index || (wanted && speaking !== index))) {
      current.job.cancel();
    }
    if (current && wanted && current.file === file && live) {
      current.job.listen();
    }
    speakNext(live);
  }

  // ---- The sound of one passage --------------------------------------------------

  function sendWhole(req, res, file, bytes) {
    const total = bytes + 44;
    const headers = {
      "Content-Type": "audio/wav",
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    let from = 0;
    let to = total - 1;
    if (range && (range[1] || range[2])) {
      from = range[1] ? Number(range[1]) : total - Number(range[2]);
      if (range[1] && range[2]) to = Math.min(to, Number(range[2]));
      if (from < 0 || from > to) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        res.end();
        return;
      }
      headers["Content-Range"] = `bytes ${from}-${to}/${total}`;
    }
    headers["Content-Length"] = to - from + 1;
    res.writeHead(headers["Content-Range"] ? 206 : 200, headers);
    if (from < 44) res.write(wavHeader(bytes).subarray(from, to + 1));
    if (to < 44) {
      res.end();
      return;
    }
    fs.createReadStream(file, { start: Math.max(0, from - 44), end: to - 44 })
      .on("error", () => res.destroy())
      .pipe(res);
  }

  async function sendSound(req, res, reading, index, ahead) {
    const file = soundFile(reading, index);
    if (!file) {
      const error = new Error("There is no voice to read with.");
      error.statusCode = 409;
      throw error;
    }
    // Loading the next passage early must not move the listener.
    if (!ahead) {
      playingAt = Date.now();
      awaited.set(res, { reading, index, file });
      listenFrom(reading, index, true);
    }
    let gone = false;
    res.on("close", () => {
      gone = true;
      awaited.delete(res);
    });
    const asked = Date.now();
    let position = 0;
    let open = false;
    while (!gone) {
      const whole = sizeOf(file);
      if (whole >= 0 && !open) {
        sendWhole(req, res, file, whole);
        return;
      }
      const mine = current?.file === file ? current : null;
      const from = whole >= 0 ? file : mine?.started ? mine.partial : null;
      const size = from ? sizeOf(from) : 0;
      if (from && size > position) {
        if (!open) {
          res.writeHead(200, {
            "Content-Type": "audio/wav",
            "Cache-Control": "no-store",
          });
          res.write(LIVE_HEADER);
          open = true;
        }
        const length = Math.min(size - position, 1 << 20) & ~1;
        const chunk = Buffer.alloc(length);
        const handle = fs.openSync(from, "r");
        const read = fs.readSync(handle, chunk, 0, length, position);
        fs.closeSync(handle);
        res.write(widen(chunk.subarray(0, read)));
        position += read;
        continue;
      }
      if (whole >= 0 || (open && !mine)) {
        res.end();
        return;
      }
      if (failure.file === file && failure.at >= asked) {
        const error = new Error(failure.message);
        error.statusCode = 500;
        throw error;
      }
      if (!current && !ahead) speakNext(true);
      await wait(40);
    }
  }

  // ---- Requests --------------------------------------------------------------------

  async function readUpload(req) {
    const body = await readBody(req, MAX_UPLOAD);
    const boundary = /boundary=(.+)/.exec(req.headers["content-type"] || "");
    const file =
      boundary && parseMultipart(body, boundary[1]).find((p) => p.filename);
    if (!file) {
      const error = new Error("No document arrived.");
      error.statusCode = 400;
      throw error;
    }
    return { name: file.filename, buffer: file.body };
  }

  function overview() {
    return {
      status: voice.status(),
      settings: loadSettings(),
      voices: voice.voices().map(({ id, language }) => ({ id, language })),
      documents: text.DOCUMENT_EXTENSIONS,
    };
  }

  const environment = () => ({
    ...process.env,
    PATH: buildExecutablePath(process.env.PATH || ""),
  });

  // Used by the read_aloud tool too.
  const open = {
    input: async (value, title) =>
      addReading(await text.fromInput(value, title)),
    file: async (file) => addReading(await text.fromFile(file, environment())),
  };

  // ---- The read_aloud tool ------------------------------------------------------

  // A document named by its path, or only by its name when it lies in one of
  // the folders where documents usually are.
  function findDocument(source) {
    const extension = path.extname(source).toLowerCase();
    if (
      /\n|^https?:|^www\./i.test(source) ||
      !text.DOCUMENT_EXTENSIONS.includes(extension)
    ) {
      return null;
    }
    const home = os.homedir();
    const plain = source.replace(/^file:\/\//, "").replace(/^~(?=\/)/, home);
    const places = path.isAbsolute(plain)
      ? [plain]
      : [
          path.join(DATA_DIR, "workspace"),
          ...["Desktop", "Documents", "Downloads"].map((name) =>
            path.join(home, name),
          ),
        ].map((folder) => path.join(folder, plain));
    const found = places.find((place) => sizeOf(place) >= 0);
    if (found) return found;
    if (/\s/.test(source) && !source.includes("/")) return null;
    throw new Error(
      `There is no file at ${source}. Ask the user for its full path, or to drop it in the Read Aloud section.`,
    );
  }

  let lastAsked = { source: "", answer: "", at: 0 };
  // A chat message that only tells the reading to stop, pause or go on, as the
  // /read command it amounts to; null for anything else.
  function command(message) {
    if (!focus) return null;
    const playing = Date.now() - playingAt < STILL_PLAYING_MS;
    const action = orderIn(message);
    if (!action || playing === (action === "resume")) return null;
    return {
      name: "read",
      type: "skill",
      skillName: "read_aloud",
      label: "Read aloud",
      input: action,
      original: message,
      message,
    };
  }

  async function tool(args) {
    const action = String(args.action || "read").toLowerCase();
    if (["pause", "resume", "stop"].includes(action)) {
      lastAsked = { source: "", answer: "", at: 0 };
      if (action !== "resume") playingAt = 0;
      broadcastAppEvent("read_aloud", { action });
      const done = {
        pause: "is paused",
        resume: "goes on from where it was",
        stop: "has stopped",
      }[action];
      return `Done: the reading ${done}, as the user asked. Nothing else is needed. Answer with one short sentence that says so.`;
    }
    const { supported, ready } = voice.status();
    if (!supported) {
      return "Error: reading aloud needs a Mac with Apple silicon.";
    }
    if (!ready) {
      broadcastAppEvent("read_aloud", { action: "open" });
      return "Error: the voice is not installed yet. The Read Aloud section is now open: tell the user to press INSTALL there, and to ask again when it has finished.";
    }
    const source = String(
      args.source || args.url || args.path || args.text || "",
    ).trim();
    if (!source) return "Error: say what to read: a link, a file or the text.";
    // Small models call a tool again with the same words before they answer.
    const again =
      source === lastAsked.source && Date.now() - lastAsked.at < 60000;
    lastAsked.at = Date.now();
    if (again) return lastAsked.answer;
    let reading;
    try {
      const file = findDocument(source);
      reading = file
        ? await open.file({
            name: path.basename(file),
            buffer: fs.readFileSync(file),
          })
        : await open.input(source, args.title);
    } catch (error) {
      return `Error: ${error.message}`;
    }
    broadcastAppEvent("read_aloud", { action: "read", id: reading.id });
    const minutes = Math.max(
      1,
      Math.round(
        present(reading).segments.reduce((sum, s) => sum + s.seconds, 0) / 60,
      ),
    );
    // Never the text itself: the model has no use for it.
    const answer = `Done: "${reading.title}" is being read aloud to the user now, in Dive's Read Aloud section (about ${minutes} min). Do not call this tool again. Answer with one short sentence that says so.`;
    lastAsked = { source, answer, at: Date.now() };
    return answer;
  }

  async function handleRequest({ req, res, urlPath, requestUrl, send }) {
    if (!urlPath.startsWith("/api/read-aloud/")) return false;
    const [, , , what, id, part] = urlPath.split("/");
    const { method } = req;
    try {
      if (method === "GET" && what === "status") {
        send(200, overview());
      } else if (method === "POST" && what === "setup") {
        if (!voice.status().supported) {
          send(409, { error: "Read Aloud needs a Mac with Apple silicon." });
          return true;
        }
        voice.install();
        send(202, { status: voice.status() });
      } else if (method === "POST" && what === "settings") {
        const settings = sanitizeSettings({
          ...loadSettings(),
          ...(await parseJsonBody(req)),
        });
        writeJson(settingsFile, settings);
        send(200, overview());
      } else if (method === "GET" && what === "readings" && !id) {
        send(200, { readings: listReadings() });
      } else if (method === "POST" && what === "readings" && !id) {
        const upload = /^multipart\//.test(req.headers["content-type"] || "");
        let reading;
        if (upload) {
          reading = await open.file(await readUpload(req));
        } else {
          const body = await parseJsonBody(req);
          reading = await open.input(body.input, body.title);
        }
        send(200, { reading: present(reading) });
      } else if (what === "readings" && id) {
        const reading = loadReading(id);
        if (!reading) {
          send(404, { error: "That reading no longer exists." });
        } else if (method === "GET" && part === "sound") {
          const index = Number(urlPath.split("/")[6]);
          if (!reading.segments[index]) {
            send(404, { error: "There is no such passage." });
          } else {
            const ahead = requestUrl.searchParams.has("ahead");
            await sendSound(req, res, reading, index, ahead);
          }
        } else if (method === "GET") {
          reading.openedAt = Date.now();
          savePlace(reading);
          voice.warm();
          tidySound(id);
          send(200, { reading: present(reading) });
        } else if (method === "POST") {
          const body = await parseJsonBody(req);
          const position = Number(body.position);
          if (reading.segments[position]) reading.position = position;
          if (typeof body.finished === "boolean") {
            reading.finished = body.finished;
          }
          if (typeof body.voice === "string") {
            reading.voice = body.voice;
            if (current?.reading.id === id) current.job.cancel();
          }
          savePlace(reading);
          if (typeof body.listening === "boolean") {
            playingAt = body.listening ? Date.now() : 0;
          }
          if (body.listening === true) {
            listenFrom(reading, reading.position, false);
          }
          send(200, "voice" in body ? { reading: present(reading) } : {});
        } else if (method === "DELETE") {
          if (focus?.reading.id === id) focus = null;
          if (current?.reading.id === id) {
            current.job.cancel();
            await Promise.race([current.done, wait(3000)]);
          }
          cache.delete(id);
          fs.rmSync(readingFolder(id), { recursive: true, force: true });
          send(200, {});
        } else {
          send(405, { error: "Not possible." });
        }
      } else {
        send(404, { error: "Not found." });
      }
    } catch (error) {
      if (res.headersSent) res.destroy();
      else send(error.statusCode || 500, { error: error.message });
    }
    return true;
  }

  function shutdown() {
    focus = null;
    awaited.clear();
    voice.stop();
  }

  return { command, handleRequest, tool, shutdown };
};

module.exports.orderIn = orderIn;
module.exports.sanitizeSettings = sanitizeSettings;
module.exports.wavHeader = wavHeader;
module.exports.widen = widen;
