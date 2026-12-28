// A tool that asks the user something while it runs, one that passes the request
// on to another, and a download that fails in the background, through a real
// chat turn inside Dive.
//
// The tools are small plugins in a temporary data directory; the model is a mock
// provider that calls whatever tool the message names and then answers.
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { spawn } = require("child_process");
const { TextDecoder } = require("util");

const APP_DIR = path.join(__dirname, "..");
const MOCK_PORT = 9481;
const APP_PORT = 8981;
const BASE = `http://127.0.0.1:${APP_PORT}`;

let serverProc = null;
let mockServer = null;
let tmp = null;

// Calls the tool written in the user's message ("CALL name {json}"), and says
// what the tool answered.
function startMockProvider() {
  mockServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const texts = (JSON.parse(body).messages || []).map((message) =>
        String(message.content),
      );
      const answered = texts.some((text) => text.includes("[TOOL RESULT:"));
      const [, name, args] =
        /CALL (\S+) (\{.*\})/.exec(texts.findLast((t) => t.includes("CALL"))) ||
        [];
      const text = answered ? "DONE" : `<call:${name}>${args}</call>`;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  return new Promise((resolve) =>
    mockServer.listen(MOCK_PORT, "127.0.0.1", resolve),
  );
}

const postJson = (address, payload) =>
  fetch(`${BASE}${address}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

// One chat turn. `answer(request)` is what the user does with a question.
async function chat(message, answer) {
  const res = await postJson("/api/cloud/chat/stream", {
    message,
    history: [],
    library: { enabled: false },
  });
  const events = [];
  let rest = "";
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    rest += decoder.decode(chunk, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const event = JSON.parse(line);
      events.push(event);
      if (event.type === "needs_ui") {
        await postJson("/api/ollama/tool-respond", {
          sessionId: event.sessionId,
          uiResponse: answer(event.request),
        });
      }
    }
  }
  return events;
}

const toolOutput = (events) => JSON.stringify(events);

test.before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dive-tool-question-"));
  const dataDir = path.join(tmp, "data");
  const write = (name, code) => {
    const folder = path.join(dataDir, "plugins", name);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "index.js"), code);
  };
  write(
    "asker",
    `module.exports = { name: "asker", skills: [{
      name: "ask_colour",
      description: "Asks for a colour.",
      parameters: { type: "object", properties: {} },
      async execute(_args, context) {
        const answer = await context.askUser({
          title: "Pick one", message: "Which colour?", options: ["Red", "Blue"],
        });
        return "COLOUR[" + answer + "]";
      },
    }] };`,
  );
  write(
    "passer",
    `const passOn = (to) => async (_args, context) => {
      const passed = context.handOver(to, { colour: "Red" });
      return passed ? "NOT MINE" : "NOBODY THERE";
    };
    module.exports = { name: "passer", commands: { pass: "pass_on" }, skills: [
      { name: "pass_on", description: "x", execute: passOn("paint") },
      { name: "pass_to_nobody", description: "x", execute: passOn("no_such_tool") },
      { name: "paint", description: "x", requiresConfirmation: true,
        async execute(args, context) {
          return "PAINTED[" + args.colour + "," + typeof context.handOver + "]";
        } },
    ] };`,
  );
  write(
    "media",
    `module.exports = { name: "media", skills: [{
      name: "download_media_with_ytdlp",
      description: "Downloads.",
      parameters: { type: "object", properties: {} },
      async execute(_args, context) {
        return ["Error: nothing was downloaded.", "", "A film: https://example.com/x",
          "example.com wants an account (asks: " + typeof context.askUser + ").",
          "What you can do: sign in.", "", "[For the assistant: ...]"].join("\\n");
      },
    }, {
      name: "set_download_sign_in",
      description: "Sets the browser.",
      parameters: { type: "object", properties: { browser: { type: "string" } } },
      requiresConfirmation: true,
      async execute() { return "SET"; },
    }] };`,
  );
  await startMockProvider();
  serverProc = spawn(process.execPath, ["server.js"], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      DIVE_DATA_DIR: dataDir,
      HOME: path.join(tmp, "home"),
      PORT: String(APP_PORT),
    },
    stdio: "ignore",
  });
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (
      await fetch(`${BASE}/api/conversations`).then(
        ({ ok }) => ok,
        () => false,
      )
    ) {
      break;
    }
    assert.ok(Date.now() < deadline, "Dive did not start");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const saved = await postJson("/api/cloud/settings", {
    provider: "openai",
    apiKeys: { openai: "test-key-not-a-real-secret" },
    baseUrls: { openai: `http://127.0.0.1:${MOCK_PORT}/v1` },
    models: { openai: "mock-model" },
  });
  assert.ok(saved.ok);
});

test.after(() => {
  serverProc?.kill("SIGKILL");
  mockServer?.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test("a tool gets the option the user picks, and nothing for any other answer", async () => {
  const cases = [
    [{ value: "Blue" }, "COLOUR[Blue]"],
    [{ cancelled: true }, "COLOUR[]"],
    [{ value: "Green" }, "COLOUR[]"],
    [undefined, "COLOUR[]"],
  ];
  for (const [response, expected] of cases) {
    const questions = [];
    const events = await chat("CALL ask_colour {}", (request) => {
      questions.push(request);
      return response;
    });
    assert.equal(questions.length, 1);
    assert.equal(questions[0].method, "select");
    assert.equal(questions[0].title, "Pick one");
    assert.deepEqual(questions[0].options, ["Red", "Blue"]);
    assert.equal(questions[0].waitsForAnswer, true);
    assert.ok(toolOutput(events).includes(expected), expected);
  }
});

test("a tool can pass the request on to another, which is approved as ever", async () => {
  // Called by the model, and typed as a command, after which it has no tools.
  for (const message of ["CALL pass_on {}", "/pass CALL"]) {
    const approvals = [];
    const events = await chat(message, (request) => {
      approvals.push(request);
      return { confirmed: true };
    });
    assert.equal(approvals.length, 1, message);
    const steps = events
      .filter(({ type }) => type === "tool_start" || type === "tool_end")
      .map(({ type, toolName }) => `${type} ${toolName}`);
    assert.deepEqual(steps, [
      "tool_start pass_on",
      "tool_start paint",
      "tool_end paint",
      "tool_end pass_on",
    ]);
    // Both answers reach the model, and the second tool cannot pass it back.
    const { outputPreview } = events.findLast(
      ({ type }) => type === "tool_end",
    );
    assert.equal(outputPreview, "NOT MINE\n\nPAINTED[Red,undefined]");
  }
  const denied = await chat("CALL pass_on {}", () => ({ confirmed: false }));
  assert.match(toolOutput(denied), /NOT MINE.*User denied permission/);
  const nobody = await chat("CALL pass_to_nobody {}", () => undefined);
  assert.match(toolOutput(nobody), /NOBODY THERE/);
});

test("a background download that fails says why, and cannot ask", async () => {
  await chat(
    'CALL download_media_with_ytdlp {"previewId":"x","selectedIndices":[1],"mode":"video"}',
    () => ({ confirmed: true }),
  );
  let job;
  for (let tries = 0; tries < 50 && job?.status !== "failed"; tries += 1) {
    const { jobs } = await (await fetch(`${BASE}/api/media/downloads`)).json();
    [job] = jobs;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(job.status, "failed");
  assert.equal(
    job.reason,
    "example.com wants an account (asks: undefined).\nWhat you can do: sign in.",
  );
});

test("the use of a browser's sign-in is approved in plain words", async () => {
  const asked = [];
  for (const args of ['{"browser":"firefox"}', '{"browser":"none"}', "{}"]) {
    const events = await chat(
      `CALL set_download_sign_in ${args}`,
      (request) => {
        asked.push(request.message);
        return { confirmed: true };
      },
    );
    assert.ok(toolOutput(events).includes("SET"));
  }
  assert.match(asked[0], /accounts you are signed in to in Firefox/);
  assert.match(asked[1], /^Stop using/);
  assert.match(asked[2], /^Show which/);
});

test("a preview picture is fetched for Dive's page only, and not from this network", async () => {
  const ask = async (url, headers) => {
    const res = await fetch(
      `${BASE}/api/media/preview-image?url=${encodeURIComponent(url)}`,
      { headers },
    );
    return { status: res.status, error: (await res.json()).error };
  };
  const elsewhere = { "sec-fetch-site": "cross-site" };
  assert.equal((await ask("https://example.com/a.jpg", elsewhere)).status, 403);
  for (const url of [`http://127.0.0.1:${MOCK_PORT}/a.jpg`, "file:///etc/x"]) {
    const { status, error } = await ask(url);
    assert.equal(status, 404);
    assert.doesNotMatch(error, /Not a picture|ECONNREFUSED/);
  }
});
