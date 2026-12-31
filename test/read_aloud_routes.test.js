// The Read Aloud routes with a stand-in voice: what is kept, what is spoken
// first, and the sound a page receives.
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const createReadAloudDomain = require("../routes/read-aloud.js");

const VOICES = [
  { id: "Ana", language: "spanish", wav: "a.wav" },
  { id: "George", language: "english", wav: "g.wav" },
];
const PASSAGE = Buffer.alloc(24000 * 2, 1); // one second of sound

// Speaks a passage in `delay` ms, and remembers what it was asked for.
function fakeVoice(delay = 30) {
  const spoken = [];
  const cancels = [];
  let ready = true;
  return {
    spoken,
    setReady: (value) => (ready = value),
    status: () => ({
      supported: true,
      ready,
      engine: ready,
      model: ready,
      setup: { running: false, step: "", error: "" },
    }),
    voices: () => VOICES,
    voiceFor: (language, wanted) =>
      VOICES.find((v) => v.id === wanted) ||
      VOICES.find((v) => v.language === language) ||
      VOICES[1],
    warm() {},
    stop() {
      for (const cancel of cancels) cancel();
    },
    speak(job) {
      spoken.push(job);
      let timer;
      let finish;
      const done = new Promise((resolve) => (finish = resolve));
      timer = setTimeout(() => {
        fs.writeFileSync(job.out, PASSAGE.subarray(0, 24000));
        job.onStart?.({ after: 0 });
        timer = setTimeout(() => {
          fs.writeFileSync(job.out, PASSAGE);
          finish({ samples: 24000, seconds: 0, attempts: 1 });
        }, delay);
      }, delay);
      const cancel = () => {
        clearTimeout(timer);
        finish(null);
      };
      cancels.push(cancel);
      return { done, listen() {}, cancel };
    },
  };
}

async function start(t, { voice = fakeVoice(), dataDir } = {}) {
  const folder =
    dataDir || fs.mkdtempSync(path.join(os.tmpdir(), "dive-read-aloud-"));
  const events = [];
  const domain = createReadAloudDomain({
    DATA_DIR: folder,
    voice,
    buildExecutablePath: (value) => value,
    broadcastAppEvent: (type, payload) => events.push({ type, ...payload }),
    parseJsonBody: async (req) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      return JSON.parse(body || "{}");
    },
    readBody: async () => Buffer.alloc(0),
    parseMultipart: () => ({}),
  });
  const server = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url, "http://localhost");
    const send = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const handled = await domain.handleRequest({
      req,
      res,
      requestUrl,
      urlPath: requestUrl.pathname,
      send,
    });
    if (!handled) send(404, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    domain.shutdown();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (!dataDir) fs.rmSync(folder, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api/read-aloud`;
  const call = async (route, body, method = body ? "POST" : "GET") => {
    const res = await fetch(`${base}/${route}`, {
      method,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() };
  };
  return { base, call, domain, events, folder, voice };
}

const TEXT =
  "The first paragraph is here.\n\nThe second one follows it.\n\nThe third one ends it.";
const add = async (app, input = TEXT) =>
  (await app.call("readings", { input })).data.reading;

test("a text becomes a reading that is kept with its place", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "dive-read-aloud-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const app = await start(t, { dataDir: folder });
  const reading = await add(app);
  assert.equal(reading.segments.length, 3);
  assert.equal(reading.voice, "George");
  await app.call(`readings/${reading.id}`, { position: 2, finished: false });

  // Another start of Dive finds it again.
  const later = await start(t, { dataDir: folder });
  const { data } = await later.call("readings");
  assert.equal(data.readings.length, 1);
  assert.equal(data.readings[0].position, 2);
  await later.call(`readings/${reading.id}`, null, "DELETE");
  assert.equal((await later.call("readings")).data.readings.length, 0);
  assert.equal((await later.call(`readings/${reading.id}`)).status, 404);
});

test("sound arrives while it is still being spoken, then can be sought in", async (t) => {
  const app = await start(t);
  const reading = await add(app);
  const url = `${app.base}/readings/${reading.id}/sound/0`;

  const live = await fetch(url);
  const bytes = Buffer.from(await live.arrayBuffer());
  assert.equal(bytes.toString("latin1", 0, 4), "RIFF");
  assert.equal(bytes.readUInt16LE(22), 2); // two channels of 32 bits, see widen()
  assert.equal(bytes.readUInt16LE(34), 32);
  // Header with its filler, then every sample four times as wide.
  assert.equal(bytes.length, 44 + 8 + 65536 + PASSAGE.length * 4);

  const whole = await fetch(url);
  const file = Buffer.from(await whole.arrayBuffer());
  assert.equal(file.length, 44 + PASSAGE.length);
  assert.equal(file.readUInt32LE(40), PASSAGE.length);

  const part = await fetch(url, { headers: { Range: "bytes=44-47" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), `bytes 44-47/${file.length}`);
  assert.equal((await part.arrayBuffer()).byteLength, 4);
  // One passage is spoken once.
  assert.equal(app.voice.spoken.filter((j) => /first/.test(j.text)).length, 1);
});

test("the sample values survive being widened", () => {
  const wide = createReadAloudDomain.widen(
    Buffer.from(new Int16Array([1, -2, 32767]).buffer),
  );
  assert.equal(wide.length, 24);
  assert.equal(wide.readInt32LE(0), 1 << 16);
  assert.equal(wide.readInt32LE(4), 1 << 16);
  assert.equal(wide.readInt32LE(8), -2 * 65536);
  assert.equal(wide.readInt32LE(16), 32767 * 65536);
});

test("a passage somebody waits for goes before the text left behind", async (t) => {
  const app = await start(t, { voice: fakeVoice(60) });
  const first = await add(app);
  const second = await add(app, "Something else altogether is read now.");
  const listen = (id) => fetch(`${app.base}/readings/${id}/sound/0`);
  const heard = listen(second.id).then((res) => res.arrayBuffer());
  // The page tells the place it left a moment later, as if still listening.
  await app.call(`readings/${first.id}`, { position: 1, listening: true });
  const bytes = await Promise.race([
    heard,
    new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
  ]);
  assert.ok(bytes?.byteLength > 44, "the new text was never spoken");
});

test("changing the voice speaks the text again with it", async (t) => {
  const app = await start(t);
  const reading = await add(app);
  const { data } = await app.call(`readings/${reading.id}`, { voice: "Ana" });
  assert.equal(data.reading.voice, "Ana");
  await (
    await fetch(`${app.base}/readings/${reading.id}/sound/0`)
  ).arrayBuffer();
  assert.equal(app.voice.spoken.at(-1).voice.id, "Ana");
});

test("settings are checked before they are kept", () => {
  const settings = createReadAloudDomain.sanitizeSettings({
    voices: { spanish: "Ana", klingon: "Worf", english: 3 },
    speed: 99,
    voiceFolders: "nope",
  });
  assert.deepEqual(settings.voices, { spanish: "Ana" });
  assert.ok(settings.speed <= 3);
  assert.deepEqual(settings.voiceFolders, []);
});

test("the tool opens what it is given, once, and never returns the text", async (t) => {
  const app = await start(t);
  const answer = await app.domain.tool({ source: TEXT });
  assert.doesNotMatch(answer, /second one follows/);
  assert.match(answer, /is being read aloud/);
  assert.equal(await app.domain.tool({ source: TEXT }), answer);
  assert.equal(app.events.length, 1);
  assert.equal(app.events[0].type, "read_aloud");
  assert.equal(app.events[0].action, "read");
  assert.equal((await app.call("readings")).data.readings.length, 1);

  await app.domain.tool({ action: "stop" });
  assert.equal(app.events.at(-1).action, "stop");
});

test("the tool reads a file by its path and says when there is none", async (t) => {
  const app = await start(t);
  const file = path.join(app.folder, "my note.md");
  fs.writeFileSync(file, "# Walk\n\nThe old road runs to the sea.");
  assert.match(await app.domain.tool({ source: file }), /"my note"/);
  assert.match(
    await app.domain.tool({ source: path.join(app.folder, "gone.docx") }),
    /^Error: There is no file/,
  );
  assert.match(await app.domain.tool({}), /^Error/);
  app.voice.setReady(false);
  assert.match(await app.domain.tool({ source: "Hello there." }), /INSTALL/);
  assert.equal(app.events.at(-1).action, "open");
});

test("a message that only stops, pauses or goes on is an order", async (t) => {
  const { orderIn } = createReadAloudDomain;
  const orders = {
    stop: ["Stop", "Detén la lectura, por favor", "stop reading!", "¡Para!"],
    pause: ["pausa", "Please pause it.", "pon en pausa la lectura"],
    resume: ["resume", "Sigue leyendo", "keep reading", "continúa la lectura"],
  };
  for (const [action, messages] of Object.entries(orders)) {
    for (const message of messages) {
      assert.equal(orderIn(message), action, message);
    }
  }
  for (const message of [
    "continue",
    "continúa",
    "stop words in Spanish",
    "para qué sirve esto",
    "how do I pause a video",
    "",
  ]) {
    assert.equal(orderIn(message), null, message);
  }

  const app = await start(t);
  assert.equal(app.domain.command("stop"), null, "nothing is being read");
  const { reading } = (await app.call("readings", { input: TEXT })).data;
  await app.call(`readings/${reading.id}`, { position: 0, listening: true });
  assert.equal(app.domain.command("resume"), null, "already playing");
  assert.equal(app.domain.command("Detén la lectura").input, "stop");
  await app.domain.tool({ action: "pause" });
  assert.equal(app.domain.command("stop"), null, "no longer playing");
  assert.equal(app.domain.command("sigue leyendo").input, "resume");
});
