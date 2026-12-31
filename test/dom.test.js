const test = require("node:test");
const { TextDecoder } = require("util");
const assert = require("node:assert");
const fs = require("fs");
const { JSDOM, VirtualConsole } = require("jsdom");

// jsdom does not fetch external scripts; inline the split client files the
// same way the browser composes them (sequential classic scripts).
// Vendor scripts are served from node_modules at runtime (see
// VENDOR_SCRIPT_FILES in server.js); inline them too, or marked/DOMPurify are
// undefined and anything that renders Markdown silently does nothing.
const VENDOR_FILES = {
  "marked.umd.js": "node_modules/marked/lib/marked.umd.js",
  "purify.min.js": "node_modules/dompurify/dist/purify.min.js",
  "highlight.min.js": "node_modules/@highlightjs/cdn-assets/highlight.min.js",
};

const html = fs
  .readFileSync("index.html", "utf8")
  .replace(
    /<script src="\/assets\/(js\/[^"]+)"><\/script>/g,
    (_m, rel) => `<script>${fs.readFileSync(`assets/${rel}`, "utf8")}</script>`,
  )
  .replace(/<script src="\/vendor\/([^"]+)"><\/script>/g, (m, name) => {
    const file = VENDOR_FILES[name];
    if (!file || !fs.existsSync(file)) return m;
    return `<script>${fs.readFileSync(file, "utf8")}</script>`;
  });

function jsonResponse(payload, status = 200) {
  const text = JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => payload,
  };
}

function createFetchStub() {
  const piSettings = {
    commandPath: "",
    workingDirectory: "",
    serverPort: 8080,
    timeoutMs: 300000,
    permissionPolicy: "normal",
    permissionUx: {
      autoOpen: true,
      defaultAction: "deny",
      decisionTimeoutMs: 45000,
    },
    toolOutputMaxChars: 12000,
    streamThinkingExpanded: false,
  };

  return async (url) => {
    const path = String(url).replace("http://localhost", "");
    if (path === "/api/models") return jsonResponse(["test-model"]);
    if (path === "/api/ui/settings") {
      return jsonResponse({
        exists: false,
        settings: {
          palettes: {
            ollama: "solarised",
            pi: "orange",
            cloud: "calmblue",
          },
          fonts: {
            ollama: '"Space Mono", monospace',
            pi: '"Space Mono", monospace',
            cloud: '"Space Mono", monospace',
          },
        },
      });
    }
    if (path === "/api/prompts") return jsonResponse([]);
    if (path === "/api/custom-skills")
      return jsonResponse({ mode: "ollama", skills: [] });
    if (path === "/api/plugins") {
      return jsonResponse({ directory: "/tmp/plugins", plugins: [] });
    }
    if (path === "/api/plugins/drafts") return jsonResponse({ drafts: [] });
    if (path === "/api/lessons" || path.startsWith("/api/lessons?")) {
      return jsonResponse({ text: "" });
    }
    if (
      path === "/api/system-prompts" ||
      path.startsWith("/api/system-prompts?")
    ) {
      return jsonResponse({
        mode: "ollama",
        editable: true,
        dbOffDefault: "",
        dbOnDefault: "",
        dbOffOverride: "",
        dbOnOverride: "",
        dbOff: "",
        dbOn: "",
        lessonsApplied: false,
      });
    }
    if (path === "/api/cloud/settings") {
      return jsonResponse({
        settings: {
          provider: "openai",
          models: {
            openai: "gpt-5",
            anthropic: "claude-opus-4-8",
            mistral: "mistral-large-latest",
          },
          baseUrls: {
            openai: "https://api.openai.com/v1",
            anthropic: "https://api.anthropic.com/v1",
            mistral: "https://api.mistral.ai/v1",
          },
          maxTokens: 2048,
          hasApiKey: {
            openai: false,
            anthropic: false,
            mistral: false,
          },
          envKeyNames: {
            openai: "OPENAI_API_KEY",
            anthropic: "ANTHROPIC_API_KEY",
            mistral: "MISTRAL_API_KEY",
          },
        },
      });
    }
    if (path === "/api/library/config") {
      return jsonResponse({
        config: {
          version: 1,
          databasePath: "/tmp/ollama-pi-chat-test/library.sqlite",
          sources: [
            {
              name: "Books",
              type: "book",
              path: "/tmp/Libros",
              extensions: [".epub"],
            },
          ],
          chunking: {
            targetChars: 4200,
            overlapChars: 120,
            minChars: 300,
            maxChars: 6500,
          },
          search: {
            keywordEnabled: false,
            defaultLimit: 5,
            maxLimit: 20,
            maxContextChars: 12000,
            rrfK: 60,
            semanticWeight: 1,
            keywordWeight: 1.1,
            metadataWeight: 0.8,
            sourceWeight: 1.2,
            contentKeywordBonus: 0.16,
            metadataKeywordBonus: 0.06,
            maxPassagesPerSource: 5,
          },
          embedding: {
            enabled: false,
            model: "nomic-embed-text-v2-moe:latest",
            dimensions: 256,
            ollamaBaseUrl: "http://127.0.0.1:11434",
            batchSize: 16,
            sqliteVecExtensionPath: "",
          },
          chatIntegration: {
            enabled: false,
            limit: 5,
            maxContextChars: 12000,
            includeSourcePaths: true,
          },
          chatModes: {
            ollama: { enabled: true },
            llamacpp: { enabled: true },
            pi: { enabled: false },
            cloud: { enabled: true },
          },
          watch: {
            enabled: false,
            debounceMs: 2000,
            rescanIntervalMs: 60000,
          },
        },
      });
    }
    if (path === "/api/library/status") {
      return jsonResponse({
        sqliteAvailable: true,
        databaseExists: false,
        files: 0,
        chunks: 0,
        embeddings: 0,
        sources: [],
        embedding: {
          enabled: false,
          model: "nomic-embed-text-v2-moe:latest",
          dimensions: 256,
          sqliteVecConfigured: false,
        },
        search: {
          keywordEnabled: false,
          defaultLimit: 5,
          maxLimit: 20,
          maxContextChars: 12000,
          rrfK: 60,
          semanticWeight: 1,
          keywordWeight: 1.1,
          metadataWeight: 0.8,
          sourceWeight: 1.2,
          contentKeywordBonus: 0.16,
          metadataKeywordBonus: 0.06,
          maxPassagesPerSource: 5,
        },
      });
    }
    if (path === "/api/library/index") {
      return jsonResponse({
        running: false,
        job: null,
      });
    }
    if (path === "/api/pi/settings") {
      return jsonResponse({
        settings: piSettings,
        runtime: {
          dataDir: "/tmp/ollama-pi-chat-test",
          projectDir: "/tmp/ollama-pi-chat-test",
          configuredServerPort: 8080,
          activeServerPort: 8080,
          resolvedWorkingDirectory: "/tmp",
          sandbox: { globalEnabled: false, projectEnabled: false },
        },
      });
    }
    if (path === "/api/ollama/skills/settings")
      return jsonResponse({ mode: "ollama", settings: {} });
    if (path === "/api/local-models/settings") {
      return jsonResponse({
        settings: {
          lmstudio: { baseUrl: "http://127.0.0.1:1234/v1", model: "" },
          llamacpp: { baseUrl: "http://127.0.0.1:8080/v1", model: "" },
        },
      });
    }
    if (path === "/api/lmstudio/models" || path === "/api/llamacpp/models") {
      return jsonResponse({ models: [] });
    }
    if (path === "/api/version") return jsonResponse({ version: "1.0.5" });
    if (path === "/api/languagetool/settings") {
      return jsonResponse({
        settings: {
          enabled: false,
          serverUrl: "http://localhost:8010",
          language: "auto",
          preferredVariants: "en-GB,es-ES",
          dictionary: [],
          disabledRules: [],
        },
      });
    }
    if (path === "/api/read-aloud/status") {
      return jsonResponse({
        status: { supported: true, ready: true, setup: {} },
        settings: { voices: {}, speed: 1 },
        voices: [{ id: "George", language: "english" }],
      });
    }
    if (path === "/api/read-aloud/readings") {
      return jsonResponse({ readings: [] });
    }
    if (path === "/api/media/downloads") return jsonResponse({ jobs: [] });
    if (
      path === "/api/security-event" ||
      path === "/api/mcp/config" ||
      path === "/api/library/config"
    ) {
      return jsonResponse({ ok: true });
    }
    if (path.startsWith("/api/agent-skills")) {
      return jsonResponse({
        mode: "ollama",
        directory: "/tmp/dive/skills",
        pathsFile: "/tmp/dive/skill-paths.json",
        paths: [],
        roots: [],
        skills: [],
        diagnostics: [],
      });
    }
    return jsonResponse({ error: `Unhandled test URL: ${path}` }, 404);
  };
}

function waitFor(predicate, timeoutMs = 1000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (predicate()) {
          resolve();
          return;
        }
      } catch (error) {
        reject(error);
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error("Timed out waiting for DOM condition."));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

// Every created window must be closed when the suite ends: the app registers
// repeating timers (e.g. the Pi history poller) that otherwise keep Node's
// event loop alive forever and hang `node --test`.
const openDoms = [];

function createDom(fetchImpl = createFetchStub()) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error));
  virtualConsole.on("error", (...args) => errors.push(args.join(" ")));

  const dom = new JSDOM(html, {
    url: "http://localhost/",
    runScripts: "dangerously",
    virtualConsole,
    beforeParse(window) {
      window.fetch = fetchImpl;
    },
  });

  openDoms.push(dom);
  return { dom, errors };
}

test.after(() => {
  for (const dom of openDoms) {
    try {
      dom.window.close();
    } catch (_e) {
      // window already gone
    }
  }
});

test("frontend boots without network fetch crashes", async () => {
  const { dom, errors } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );

  assert.deepStrictEqual(errors, []);
  assert.strictEqual(
    dom.window.document.getElementById("app-version-label").textContent,
    "1.0.5",
  );
  assert.strictEqual(
    dom.window.document.querySelectorAll("#modelSelect option").length,
    1,
  );
  assert.ok(dom.window.document.getElementById("btnCloud"));
  assert.ok(dom.window.document.querySelector("#btnOllama svg"));
  assert.ok(dom.window.document.querySelector("#btnPi svg"));
  assert.ok(dom.window.document.querySelector("#databaseSettingsGroup svg"));
  assert.ok(dom.window.document.getElementById("databaseEmbeddingModelSelect"));
  assert.ok(
    dom.window.document.getElementById("databaseEmbeddingDimensionsInput"),
  );
  assert.ok(dom.window.document.getElementById("databaseKeywordEnabledInput"));
  assert.ok(dom.window.document.getElementById("estimateLibraryIndexBtn"));
  assert.ok(dom.window.document.getElementById("exportIndexedFilesBtn"));
  assert.ok(dom.window.document.getElementById("openIndexedFilesExportBtn"));
  assert.ok(
    dom.window.document.getElementById("copyIndexedFilesExportPathBtn"),
  );
  assert.ok(dom.window.document.getElementById("libraryEstimateTotalValue"));
  assert.ok(dom.window.document.getElementById("libraryStatusFilesValue"));
  assert.ok(
    dom.window.document.getElementById("libraryStatusEmbeddingsReadyValue"),
  );
  assert.ok(
    dom.window.document.getElementById("libraryStatusEmbeddingsMissingValue"),
  );
  assert.ok(dom.window.document.getElementById("libraryJobPhaseValue"));
  assert.ok(
    dom.window.document.getElementById("libraryJobPendingEmbeddingsValue"),
  );
  assert.ok(
    dom.window.document.getElementById("libraryJobEmbeddingErrorsValue"),
  );
  assert.ok(dom.window.document.getElementById("libraryJobRecentIssuesValue"));
  assert.ok(dom.window.document.getElementById("libraryIndexProgressFill"));
  assert.ok(dom.window.document.getElementById("retryLibraryEmbeddingsBtn"));
  assert.ok(
    dom.window.document.getElementById("resetSearchAlgorithmSettingsBtn"),
  );
  assert.ok(
    dom.window.document.querySelectorAll(
      "#builtinSkillsList .builtin-skill-toggle",
    ).length > 0,
  );
  assert.strictEqual(
    dom.window.document.querySelector(
      '#builtinSkillsList .builtin-skill-toggle[data-skill="shell_command"]',
    ).checked,
    false,
  );
  assert.strictEqual(
    dom.window.document.getElementById("databaseMaxPassagesPerSourceInput")
      .value,
    "5",
  );
  // MAIN, MODES, DATABASE, PROMPTS, TOOLS, SKILLS + the llama.cpp-only MODELS
  // tab.
  assert.strictEqual(
    dom.window.document.querySelectorAll(".settings-tab").length,
    7,
  );
  assert.strictEqual(
    dom.window.document.getElementById("ollamaFontGroup").parentElement.id,
    "settingsTabMain",
  );
  // The Ollama colour palette now lives inside ollamaFontGroup (ordered to
  // match LM Studio: tools -> palette -> font), not a standalone group.
  assert.strictEqual(
    dom.window.document
      .getElementById("settingOllamaPalette")
      .closest(".setting-group").id,
    "ollamaFontGroup",
  );
  assert.strictEqual(
    dom.window.document.getElementById("databaseSettingsGroup").parentElement
      .id,
    "settingsTabDatabase",
  );
  assert.strictEqual(
    dom.window.document.getElementById("promptSettingsGroup").parentElement.id,
    "settingsTabPrompts",
  );
  assert.strictEqual(
    dom.window.document.getElementById("builtinSkillsGroup").parentElement.id,
    "settingsTabTools",
  );
  assert.strictEqual(
    dom.window.document.getElementById("customSkillsGroup").parentElement.id,
    "settingsTabTools",
  );
  // MCP servers sit at the bottom of the TOOLS tab; the side panel has no MCP
  // button of its own.
  const toolsGroupIds = [
    ...dom.window.document.getElementById("settingsTabTools").children,
  ].map((node) => node.id);
  assert.strictEqual(toolsGroupIds.at(-1), "mcpSettingsGroup");
  assert.strictEqual(dom.window.document.getElementById("railMcpBtn"), null);
  assert.strictEqual(dom.window.document.getElementById("sideMcpBtn"), null);
  // Skills (SKILL.md instructions) get a tab of their own, apart from tools.
  assert.strictEqual(
    dom.window.document.getElementById("agentSkillsGroup").parentElement.id,
    "settingsTabSkills",
  );
  assert.strictEqual(
    dom.window.document.getElementById("lessonsGroup").parentElement.id,
    "settingsTabPrompts",
  );
  assert.strictEqual(
    dom.window.document.querySelectorAll(
      "#databaseSourcesList .database-source-row",
    ).length,
    1,
  );
  assert.strictEqual(
    dom.window.document.getElementById("btnOllama").textContent.trim(),
    "",
  );
  assert.strictEqual(
    dom.window.document.getElementById("ollamaTemperatureInput").value,
    "0.3",
  );
  assert.strictEqual(
    dom.window.document.getElementById("ollamaTopPInput").value,
    "0.75",
  );
  assert.strictEqual(
    dom.window.document.getElementById("ollamaTopKInput").value,
    "40",
  );
  assert.strictEqual(
    dom.window.document.getElementById("ollamaNumPredictInput").value,
    "2048",
  );
  assert.strictEqual(
    dom.window.document.getElementById("ollamaSeedInput").value,
    "-1",
  );
  assert.strictEqual(
    dom.window.document.getElementById("ollamaRepeatPenaltyInput").value,
    "1.1",
  );
  assert.strictEqual(
    dom.window.document.getElementById("ollamaRepeatLastNInput").value,
    "256",
  );
});

// deep_research disambiguation: only the candidate's own name is clickable.
//
// The earlier implementation scanned every paragraph, heading and list item for
// bold text and could swallow a whole bullet — description and all — into one
// button. These pin the replacement: a candidate section is a recognised
// heading followed directly by a list, and only the bolded name that opens each
// item becomes a button.
const CANDIDATE_ANSWER = [
  "Several people share this name.",
  "",
  "## Possible matches",
  "",
  "- **Pepito Perez A** — historian from Madrid",
  "- **Pepito Perez B** — musician active in the 1980s",
  "- **Pepito Perez C** — university professor",
].join("\n");

async function renderInLlamaCpp(text, options = {}) {
  const { dom, errors } = createDom(options.fetchImpl);
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  dom.window.document.getElementById("btnLlamaCpp").click();
  const div = dom.window.document.createElement("div");
  dom.window.renderAssistantMessage(div, text, []);
  return { dom, errors, div };
}

const candidateButtons = (div) => [
  ...div.querySelectorAll(".research-candidate-button"),
];

// Every native tool needs a switch in Settings > TOOLS: a tool without one
// could be left switched off with no way to turn it on.
test("every native tool has a switch in the NATIVE TOOLS list", async () => {
  const { ALL_SKILLS } = require("../skills.js");
  const { dom, errors } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const toggle = (name) =>
    dom.window.document.querySelector(
      `#builtinSkillsList .builtin-skill-toggle[data-skill="${name}"]`,
    );
  const missing = ALL_SKILLS.map((skill) => skill.function.name).filter(
    (name) => !toggle(name),
  );
  assert.deepStrictEqual(missing, [], "native tools without a switch");
  // With no saved settings yet, the window must show the server's defaults:
  // the shell is off until the user switches it on.
  assert.strictEqual(toggle("shell_command").checked, false);
  assert.strictEqual(toggle("calculator").checked, true);
  assert.deepStrictEqual(errors, []);
});

test("only the candidate name is inside the button, not the whole bullet", async () => {
  const { div, errors } = await renderInLlamaCpp(CANDIDATE_ANSWER);
  const buttons = candidateButtons(div);
  assert.deepStrictEqual(
    buttons.map((button) => button.textContent),
    ["Pepito Perez A", "Pepito Perez B", "Pepito Perez C"],
  );
  // Nothing but the name: no descriptor, no dash, no bullet text.
  for (const button of buttons) {
    assert.doesNotMatch(button.textContent, /—|historian|musician|professor/);
  }
  assert.deepStrictEqual(errors, []);
});

test("the candidate description stays outside the button as ordinary text", async () => {
  const { div, errors } = await renderInLlamaCpp(CANDIDATE_ANSWER);
  const items = [...div.querySelectorAll("li")];
  assert.strictEqual(items.length, 3);
  // The item still reads as a whole sentence, and the description is not part
  // of any button.
  assert.match(
    items[0].textContent,
    /Pepito Perez A\s*—\s*historian from Madrid/,
  );
  for (const item of items) {
    const outside = [...item.childNodes]
      .filter(
        (node) =>
          !(
            node.classList &&
            node.classList.contains("research-candidate-button")
          ),
      )
      .map((node) => node.textContent)
      .join("");
    assert.match(outside, /historian|musician|professor/);
  }
  // The list item itself was never replaced by a button: text survives beside
  // it. (":only-child" would not catch this — it ignores text nodes.)
  for (const item of items) {
    const button = item.querySelector(".research-candidate-button");
    assert.ok(button, "no button in the item");
    assert.notStrictEqual(
      item.textContent.trim(),
      button.textContent.trim(),
      "the whole list item was swallowed into the button",
    );
  }
  assert.deepStrictEqual(errors, []);
});

test("clicking a candidate sends exactly the focused research query", async () => {
  const { dom, div, errors } = await renderInLlamaCpp(CANDIDATE_ANSWER);
  const buttons = candidateButtons(div);
  let sentValue = "";
  const originalSend = dom.window.sendMessage;
  dom.window.sendMessage = () => {
    sentValue = dom.window.document.getElementById("input").value;
  };
  buttons[1].click();
  dom.window.sendMessage = originalSend;
  assert.strictEqual(sentValue, "/deep_research Pepito Perez B");
  assert.deepStrictEqual(errors, []);
});

test("a topic candidate behaves the same way as a person", async () => {
  const { div, errors } = await renderInLlamaCpp(
    [
      "This term is used in more than one field.",
      "",
      "## Possible topics",
      "",
      "- **Entropy (thermodynamics)** — disorder in a physical system",
      "- **Entropy (information theory)** — expected surprise of a message",
    ].join("\n"),
  );
  const buttons = candidateButtons(div);
  assert.deepStrictEqual(
    buttons.map((button) => button.textContent),
    ["Entropy (thermodynamics)", "Entropy (information theory)"],
  );
  assert.match(
    div.querySelector("li").textContent,
    /disorder in a physical system/,
  );
  assert.deepStrictEqual(errors, []);
});

test("an ordinary answer with bullet points creates no candidate buttons", async () => {
  // The old heuristic fired on bold text anywhere once the prose mentioned
  // ambiguity. A comprehensive answer must be left completely alone.
  const { div, errors } = await renderInLlamaCpp(
    [
      "Dean Benedetti was the saxophonist associated with Charlie Parker.",
      "Sources disagree, and the name is ambiguous in some catalogues,",
      "with several distinct individuals listed and possible matches noted.",
      "",
      "## Career",
      "",
      "- **Identity:** jazz saxophonist",
      "- **Recordings:** transcribed Parker's solos",
      "",
      "1. He toured widely.",
      "2. He later stopped performing.",
    ].join("\n"),
  );
  assert.strictEqual(candidateButtons(div).length, 0);
  assert.deepStrictEqual(errors, []);
});

test("candidate buttons render the same from history as they do live", async () => {
  // History replay goes through renderAssistantHistoryMessage rather than a
  // live stream; both must produce the same buttons.
  const { dom, errors } = await renderInLlamaCpp(CANDIDATE_ANSWER);
  const session = dom.window.getActiveModeSession("llamacpp");
  session.history = [
    { role: "user", content: "Pepito Perez" },
    { role: "assistant", content: CANDIDATE_ANSWER },
  ];
  dom.window.renderSessionTranscript(session);
  const replayed = [
    ...dom.window.document.querySelectorAll(".research-candidate-button"),
  ];
  assert.deepStrictEqual(
    replayed.map((button) => button.textContent),
    ["Pepito Perez A", "Pepito Perez B", "Pepito Perez C"],
  );
  assert.deepStrictEqual(errors, []);
});

test("candidate buttons are not created when deep_research is disabled", async () => {
  // Per-mode skill configuration, set through the app's own setter rather than
  // by faking the fetch: skills load lazily, so switching mode alone does not
  // pull them.
  const { dom, errors } = await renderInLlamaCpp(CANDIDATE_ANSWER);
  dom.window.setBuiltinSkillsConfigForMode("llamacpp", {
    deep_research: false,
  });
  assert.strictEqual(dom.window.activeBuiltinSkills().deep_research, false);

  const div = dom.window.document.createElement("div");
  dom.window.renderAssistantMessage(div, CANDIDATE_ANSWER, []);
  assert.strictEqual(
    candidateButtons(div).length,
    0,
    "a disabled skill still produced candidate buttons",
  );

  // The answer itself is untouched — disabling the skill hides the buttons, it
  // does not damage the text.
  assert.match(div.textContent, /Pepito Perez A\s*—\s*historian from Madrid/);
  assert.deepStrictEqual(errors, []);
});

test("a candidate button cannot run a skill the mode disabled after it rendered", async () => {
  // Buttons rendered while the skill was enabled must stop working if it is
  // turned off afterwards: the click path re-checks rather than trusting that
  // the button exists.
  const { dom, div } = await renderInLlamaCpp(CANDIDATE_ANSWER);
  const button = candidateButtons(div)[0];
  assert.ok(button, "setup: no candidate button was rendered");

  dom.window.setBuiltinSkillsConfigForMode("llamacpp", {
    deep_research: false,
  });

  let sent = "";
  const originalSend = dom.window.sendMessage;
  dom.window.sendMessage = () => {
    sent = dom.window.document.getElementById("input").value;
  };
  button.click();
  dom.window.sendMessage = originalSend;
  assert.strictEqual(sent, "", "a disabled skill was still runnable");
});

test("a list item that does not open with a bold name is not a candidate", async () => {
  // The name has to BE the start of the item. Bold used mid-sentence for
  // emphasis, or a note appended to the list, is not a candidate — otherwise
  // the button lands on whatever happened to be emphasised.
  const { div, errors } = await renderInLlamaCpp(
    [
      "## Possible matches",
      "",
      "- **Pepito Perez A** — historian from Madrid",
      "- See also **the Madrid archives** for context",
      "- Records held at **Biblioteca Nacional** are incomplete",
    ].join("\n"),
  );
  assert.deepStrictEqual(
    candidateButtons(div).map((button) => button.textContent),
    ["Pepito Perez A"],
  );
  assert.deepStrictEqual(errors, []);
});

test("candidate buttons never expose a link or a command", async () => {
  // The label comes from model output, so a name that looks like a URL or a
  // slash command must not become something clickable.
  const { div, errors } = await renderInLlamaCpp(
    [
      "## Possible matches",
      "",
      "- **https://evil.example/steal** — a link pretending to be a name",
      "- **/shell rm -rf ~** — a command pretending to be a name",
      "- **evil.example/path** — a bare domain",
      "- **Genuine Person** — an actual candidate",
    ].join("\n"),
  );
  const buttons = candidateButtons(div);
  assert.deepStrictEqual(
    buttons.map((button) => button.textContent),
    ["Genuine Person"],
  );
  for (const button of buttons) {
    assert.strictEqual(button.tagName, "BUTTON");
    assert.strictEqual(button.getAttribute("href"), null);
    assert.doesNotMatch(button.dataset.researchQuery, /^\/|:\/\//);
  }
  assert.strictEqual(
    div.querySelectorAll(".research-candidate-button a").length,
    0,
  );
  assert.deepStrictEqual(errors, []);
});

test("Pi web sources render as pills inside the assistant bubble", async () => {
  const { dom } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const wrap = dom.window.document.createElement("div");
  wrap.className = "msg-wrap assistant";
  const bubble = dom.window.document.createElement("div");
  bubble.className = "msg assistant";
  wrap.appendChild(bubble);
  dom.window.document.getElementById("chat").appendChild(wrap);

  dom.window.renderAssistantMessage(
    bubble,
    "Answer text.\n\n### Fuentes principales\n- Old hyperlink list\nhttps://example.com/old\n\nFinal paragraph.",
    [{ title: "Example source", url: "https://example.com/source" }],
  );

  const sources = bubble.querySelector(".library-sources-container");
  assert.ok(sources);
  assert.strictEqual(sources.parentElement, bubble);
  assert.strictEqual(
    sources.querySelector(".source-pill.web-source-pill")?.textContent.trim(),
    "1. Example source · example.com",
  );
  assert.doesNotMatch(
    bubble.textContent,
    /Old hyperlink list|Fuentes principales/,
  );
  assert.match(bubble.textContent, /Final paragraph/);
});

test("markdown export carries reasoning, trace, and untouched user text", async () => {
  const { dom } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );

  const markdown = dom.window.eval(`
    history = [
      { role: "user", content: "Sources:\\n- https://user-typed.example" },
      {
        role: "assistant",
        content: "The answer.\\n\\n**Sources**\\n- https://cited.example",
        thinking: "first I considered X\\nthen Y",
        traceLines: ["Tool start: web_search"],
        librarySources: [{ title: "Cited", url: "https://cited.example" }],
      },
    ];
    buildSessionMarkdown();
  `);

  // Reasoning must survive the export.
  assert.match(markdown, /\*\*Reasoning\*\*/);
  assert.match(markdown, /first I considered X/);
  assert.match(markdown, /then Y/);
  assert.match(markdown, /\*\*Trace\*\*/);
  assert.match(markdown, /Tool start: web_search/);
  // A user turn is never rewritten, even when it looks like a source list.
  assert.match(markdown, /- https:\/\/user-typed\.example/);
  // The assistant's prose list is replaced by the structured Sources section.
  assert.doesNotMatch(markdown, /- https:\/\/cited\.example/);
  assert.match(markdown, /URL: https:\/\/cited\.example/);
});

test("export keeps an assistant source list that has no pills to replace it", async () => {
  const { dom } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );

  // No librarySources: nothing would carry these links, so the prose stays.
  const markdown = dom.window.eval(`
    history = [
      { role: "user", content: "Q" },
      {
        role: "assistant",
        content: "The answer.\\n\\n**Sources**\\n- https://only-in-prose.example",
      },
    ];
    buildSessionMarkdown();
  `);

  assert.match(markdown, /https:\/\/only-in-prose\.example/);
});

test("a linkless References section is prose, not a source list", async () => {
  const { dom } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const wrap = dom.window.document.createElement("div");
  wrap.className = "msg-wrap assistant";
  const bubble = dom.window.document.createElement("div");
  bubble.className = "msg assistant";
  wrap.appendChild(bubble);
  dom.window.document.getElementById("chat").appendChild(wrap);

  // The section heading matches the source-list vocabulary, but it holds no
  // links — it is part of the answer and must survive intact.
  dom.window.renderAssistantMessage(
    bubble,
    "C++ notes.\n\n## References\nA reference is an alias for an existing object.\n- cannot be reseated\n- must be initialised\n",
    [],
  );

  assert.match(bubble.textContent, /References/);
  assert.match(bubble.textContent, /alias for an existing object/);
  assert.match(bubble.textContent, /cannot be reseated/);
});

test("side panel displays background download status", async () => {
  const baseFetch = createFetchStub();
  const fetchImpl = async (url, options) => {
    const path = String(url).replace("http://localhost", "");
    if (path === "/api/media/downloads") {
      return jsonResponse({
        jobs: [
          {
            id: "job-test",
            label: "Download 2 selected audio entries",
            count: 2,
            mediaType: "audio",
            status: "running",
            startedAt: Date.now(),
            updatedAt: Date.now(),
            completedAt: null,
          },
        ],
      });
    }
    return baseFetch(url, options);
  };
  const { dom, errors } = createDom(fetchImpl);
  await waitFor(() =>
    dom.window.document
      .getElementById("sideDownloadList")
      .textContent.includes("2 audio in progress"),
  );
  assert.equal(
    dom.window.document.getElementById("sideDownloads").hidden,
    false,
  );
  assert.ok(
    dom.window.document.querySelector(".side-download-dot"),
    "running downloads should show the accent status dot",
  );
  assert.equal(errors.length, 0);
});

test("a failed background download stays in the side panel with its reason", async () => {
  const baseFetch = createFetchStub();
  const { dom, errors } = createDom(async (url, options) =>
    String(url).endsWith("/api/media/downloads")
      ? jsonResponse({
          jobs: [
            {
              id: "job-test",
              label: "Download 1 selected video entry",
              count: 1,
              mediaType: "video",
              status: "failed",
              completedAt: Date.now() - 60_000,
              reason: "example.com wants an account.",
            },
          ],
        })
      : baseFetch(url, options),
  );
  const list = dom.window.document.getElementById("sideDownloadList");
  await waitFor(() => list.textContent.includes("1 video failed"));
  assert.equal(
    list.querySelector(".side-download-reason").textContent,
    "example.com wants an account.",
  );
  assert.equal(errors.length, 0);
});

test("a tool's question shows its options, and the one picked is sent", async () => {
  const sent = [];
  const stream = [
    {
      type: "needs_ui",
      sessionId: "tool_question_1",
      request: {
        method: "select",
        title: "Sign in to example.com",
        message: "First line.\n\nSecond line.",
        options: ["Firefox", "Not now"],
        waitsForAnswer: true,
      },
    },
    { type: "done", response: "Saved." },
  ]
    .map((event) => `${JSON.stringify(event)}\n`)
    .join("");
  const stub = createFetchStub();
  const { dom, errors } = createDom(async (url, options) => {
    if (String(url).endsWith("/api/chat/stream")) return new Response(stream);
    if (String(url).endsWith("/api/ollama/tool-respond")) {
      sent.push(JSON.parse(options.body));
      return jsonResponse({ ok: true });
    }
    return stub(url, options);
  });
  const { window } = dom;
  window.TextDecoder = TextDecoder;
  await waitFor(
    () =>
      window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const turn = window.runOllamaStreamConversation(
    "hello",
    "a-model",
    [],
    null,
    "",
    new window.AbortController().signal,
  );
  const buttons = () => [
    ...window.document.querySelectorAll("#piPermissionOptions button"),
  ];
  await waitFor(() => buttons().length === 2);
  assert.deepStrictEqual(
    buttons().map(({ textContent }) => textContent),
    ["Firefox", "Not now"],
  );
  const message = window.document.getElementById("piPermissionMessage");
  assert.equal(message.textContent, "First line.\n\nSecond line.");
  // No countdown: nothing answers in the user's place.
  const countdown = window.document.getElementById("piPermissionCountdown");
  assert.equal(countdown.textContent, "");
  buttons()[0].click();
  assert.equal(await turn, "Saved.");
  assert.equal(sent[0].sessionId, "tool_question_1");
  assert.equal(sent[0].uiResponse.value, "Firefox");
  assert.deepStrictEqual(errors, []);
});

test("embedding model discovery retries and preserves an explicit Custom choice", async () => {
  const model = "text-embedding-nomic-embed-text-v2-moe";
  const baseFetch = createFetchStub();
  let llamacppReady = false;
  const fetchImpl = async (url, options) => {
    const path = String(url).replace("http://localhost", "");
    if (path === "/api/library/config") {
      const response = await baseFetch(url, options);
      const payload = await response.json();
      payload.config.embedding.model = model;
      payload.config.embedding.ollamaBaseUrl = "http://127.0.0.1:8131";
      return jsonResponse(payload);
    }
    if (path === "/api/llamacpp/models") {
      return llamacppReady
        ? jsonResponse({
            models: ["gemma-4-E4B-it-Q8_0"],
            embeddingModels: [model],
          })
        : jsonResponse({ error: "llama.cpp is still starting" }, 503);
    }
    return baseFetch(url, options);
  };
  const { dom, errors } = createDom(fetchImpl);
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );

  const select = dom.window.document.getElementById(
    "databaseEmbeddingModelSelect",
  );
  assert.strictEqual(select.value, "__custom__");
  llamacppReady = true;
  dom.window.switchSettingsTab("database");
  await waitFor(
    () =>
      select.value === model &&
      Array.from(select.options).some((option) => option.value === model),
  );

  const customOption = Array.from(
    select.nextElementSibling.querySelectorAll(".custom-select-option"),
  ).find((option) => option.textContent === "Custom model id");
  customOption.click();
  assert.strictEqual(select.value, "__custom__");
  await dom.window.fetchLocalModelList("llamacpp");
  assert.strictEqual(select.value, "__custom__");
  assert.notStrictEqual(
    dom.window.document.getElementById("databaseEmbeddingModelCustomInput")
      .style.display,
    "none",
  );
  assert.deepStrictEqual(errors, []);
});

test("palette change listener updates UI state", async () => {
  const { dom, errors } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );

  const select = dom.window.document.getElementById("llamaCppPaletteSelect");
  select.value = "calmblue";
  select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));

  assert.deepStrictEqual(errors, []);
  assert.strictEqual(
    dom.window.document.documentElement.getAttribute("data-palette"),
    "calmblue",
  );
});

test("mode switch shows skills in Cloud but keeps Pi isolated", async () => {
  const { dom, errors } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );

  dom.window.document.getElementById("btnPi").click();
  assert.strictEqual(
    dom.window.document.getElementById("builtinSkillsGroup").style.display,
    "none",
  );
  assert.strictEqual(
    dom.window.document.getElementById("customSkillsGroup").style.display,
    "none",
  );
  assert.strictEqual(
    dom.window.document.querySelector('[data-settings-tab="tools"]').style
      .display,
    "none",
  );
  assert.strictEqual(
    dom.window.document.querySelector('[data-settings-tab="skills"]').style
      .display,
    "none",
  );
  assert.strictEqual(
    dom.window.document.querySelector('[data-settings-tab="prompts"]').style
      .display,
    "none",
  );
  assert.strictEqual(
    dom.window.document.getElementById("databaseSettingsGroup").style.display,
    "",
  );

  dom.window.document.getElementById("btnCloud").click();
  assert.strictEqual(
    dom.window.document.getElementById("cloudSettingsGroup").style.display,
    "",
  );
  assert.strictEqual(
    dom.window.document.getElementById("builtinSkillsGroup").style.display,
    "",
  );
  assert.strictEqual(
    dom.window.document.getElementById("customSkillsGroup").style.display,
    "",
  );
  assert.strictEqual(
    dom.window.document.querySelector('[data-settings-tab="tools"]').style
      .display,
    "",
  );
  assert.strictEqual(
    dom.window.document.querySelector('[data-settings-tab="skills"]').style
      .display,
    "",
  );
  // Cloud is a prompt mode: the PROMPTS tab and its subsections are visible,
  // with its own independent prompts, active selection, and base overrides.
  assert.strictEqual(
    dom.window.document.querySelector('[data-settings-tab="prompts"]').style
      .display,
    "",
  );
  assert.strictEqual(
    dom.window.document.getElementById("promptSettingsGroup").style.display,
    "",
  );
  assert.strictEqual(
    dom.window.document.getElementById("piSettingsGroup").style.display,
    "none",
  );

  assert.deepStrictEqual(errors, []);
});

test("skill toggles render the selected mode's saved bucket", async () => {
  const baseFetch = createFetchStub();
  const fetchImpl = async (url, options = {}) => {
    const rawPath = String(url).replace("http://localhost", "");
    const parsed = new URL(`http://localhost${rawPath}`);
    const activeMode = parsed.searchParams.get("mode") || "ollama";
    if (parsed.pathname === "/api/ollama/skills/settings") {
      return jsonResponse({
        mode: activeMode,
        settings: {
          calculator: activeMode !== "llamacpp",
          shell_command: false,
        },
      });
    }
    if (parsed.pathname === "/api/custom-skills")
      return jsonResponse({ mode: activeMode, skills: [] });
    return baseFetch(url, options);
  };
  const { dom, errors } = createDom(fetchImpl);
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  dom.window.document.getElementById("btnOllama").click();
  await waitFor(
    () =>
      dom.window.document.querySelector(
        '#builtinSkillsList .builtin-skill-toggle[data-skill="calculator"]',
      )?.checked === true,
  );

  dom.window.document.getElementById("btnLlamaCpp").click();
  await waitFor(
    () =>
      dom.window.document.querySelector(
        '#builtinSkillsList .builtin-skill-toggle[data-skill="calculator"]',
      )?.checked === false,
  );
  dom.window.document.getElementById("btnOllama").click();
  assert.strictEqual(
    dom.window.document.querySelector(
      '#builtinSkillsList .builtin-skill-toggle[data-skill="calculator"]',
    ).checked,
    true,
  );
  assert.deepStrictEqual(errors, []);
});

test("input skill toggles create a slash command button", async () => {
  const baseFetch = createFetchStub();
  const fetchImpl = async (url, options = {}) => {
    const rawPath = String(url).replace("http://localhost", "");
    const parsed = new URL(`http://localhost${rawPath}`);
    if (parsed.pathname === "/api/ollama/skills/settings") {
      if (options.method === "POST") {
        const body = JSON.parse(options.body || "{}");
        return jsonResponse({
          mode: body.mode || "ollama",
          settings: body.settings || {},
        });
      }
      return jsonResponse({
        mode: parsed.searchParams.get("mode") || "ollama",
        settings: {
          book_search: true,
          inputSkills: {},
        },
      });
    }
    return baseFetch(url, options);
  };
  const { dom, errors } = createDom(fetchImpl);
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );

  assert.ok(dom.window.document.getElementById("inputSkillsList") === null);
  assert.deepStrictEqual(
    [
      ...dom.window.document.querySelectorAll(".builtin-skills-header span"),
    ].map((node) => node.textContent),
    ["TOOL", "ENABLED", "INPUT"],
  );
  // Nothing is offered until the user asks for it. Without this, a broken
  // visibility gate that shows every skill would still satisfy the assertions
  // below, because the button it looks for would already be there.
  assert.deepStrictEqual(
    [
      ...dom.window.document.querySelectorAll(
        "#composerSkills .composer-skill-button",
      ),
    ].map((node) => node.getAttribute("data-skill")),
    [],
    "composer buttons appeared for skills the user never enabled",
  );

  const toggle = dom.window.document.querySelector(
    '#builtinSkillsList .input-skill-toggle[data-skill="book_search"]',
  );
  assert.ok(toggle);
  assert.strictEqual(toggle.checked, false);
  toggle.checked = true;
  toggle.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await waitFor(
    () =>
      dom.window.document.querySelector(
        '#composerSkills .composer-skill-button[data-skill="book_search"]',
      ) !== null,
  );

  const input = dom.window.document.getElementById("input");
  const button = dom.window.document.querySelector(
    '#composerSkills .composer-skill-button[data-skill="book_search"]',
  );
  button.click();
  assert.strictEqual(input.value, "/book_search ");

  // Exactly the enabled skill, and nothing else.
  assert.deepStrictEqual(
    [
      ...dom.window.document.querySelectorAll(
        "#composerSkills .composer-skill-button",
      ),
    ].map((node) => node.getAttribute("data-skill")),
    ["book_search"],
    "enabling one skill revealed others the user did not enable",
  );

  // Pi has no Dive skills, so the launcher must not follow the user there.
  dom.window.document.getElementById("btnPi").click();
  assert.deepStrictEqual(
    [
      ...dom.window.document.querySelectorAll(
        "#composerSkills .composer-skill-button",
      ),
    ].map((node) => node.getAttribute("data-skill")),
    [],
    "the Dive skill launcher was shown in Pi mode",
  );

  assert.deepStrictEqual(errors, []);
});

test("the composer skill launcher never leaks across a mode switch", async () => {
  // The reported bug: buttons enabled in llama.cpp stayed on screen after
  // switching to Pi. The guard inside renderComposerSkillButtons was correct,
  // but nothing repainted the shared #composerSkills container on a mode
  // change, so the previous mode's DOM simply stayed put.
  const { dom, errors } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const doc = dom.window.document;
  const bar = doc.getElementById("composerSkills");
  assert.ok(bar, "the composer skills container is missing");
  const shown = () =>
    [...bar.querySelectorAll(".composer-skill-button")].map((node) =>
      node.getAttribute("data-skill"),
    );

  // Two Dive modes, each with a different skill enabled in the composer.
  dom.window.setBuiltinSkillsConfigForMode("llamacpp", {
    inputSkills: { book_search: true },
  });
  dom.window.setBuiltinSkillsConfigForMode("cloud", {
    inputSkills: { wikipedia: true },
  });

  // 1-2. Enabled in llama.cpp, and its button appears.
  doc.getElementById("btnLlamaCpp").click();
  assert.deepStrictEqual(shown(), ["book_search"]);
  assert.strictEqual(bar.getAttribute("aria-hidden"), "false");
  assert.ok(bar.classList.contains("show"));

  // 3-4. Switching to Pi clears the container completely.
  doc.getElementById("btnPi").click();
  assert.deepStrictEqual(shown(), [], "Pi still showed Dive skill shortcuts");
  assert.strictEqual(bar.innerHTML, "", "#composerSkills was not emptied");
  assert.strictEqual(
    bar.classList.contains("show"),
    false,
    "#composerSkills kept its visible state in Pi",
  );
  assert.strictEqual(bar.getAttribute("aria-hidden"), "true");

  // 5-6. Back to llama.cpp: its own skill returns, and only that one.
  doc.getElementById("btnLlamaCpp").click();
  assert.deepStrictEqual(shown(), ["book_search"]);
  assert.strictEqual(bar.getAttribute("aria-hidden"), "false");

  // 7. Straight to another Dive mode: its own skill, with nothing carried over.
  doc.getElementById("btnCloud").click();
  assert.deepStrictEqual(
    shown(),
    ["wikipedia"],
    "the previous Dive mode's buttons leaked into this one",
  );

  // And back again, to catch state that only goes stale on the return trip.
  doc.getElementById("btnLlamaCpp").click();
  assert.deepStrictEqual(shown(), ["book_search"]);
  doc.getElementById("btnPi").click();
  assert.deepStrictEqual(shown(), []);
  assert.strictEqual(bar.getAttribute("aria-hidden"), "true");

  assert.deepStrictEqual(errors, []);
});

test("database enable checkbox is independent per mode", async () => {
  const { dom, errors } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );

  const enabledInput = dom.window.document.getElementById(
    "librarySearchEnabledInput",
  );
  assert.strictEqual(enabledInput.checked, true);

  dom.window.document.getElementById("btnPi").click();
  assert.strictEqual(enabledInput.checked, false);

  dom.window.document.getElementById("btnCloud").click();
  assert.strictEqual(enabledInput.checked, true);

  assert.deepStrictEqual(errors, []);
});

test("the reranker of the library is saved, shown and taken out again", async () => {
  const { dom, errors } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const input = dom.window.document.getElementById(
    "databaseRerankerModelInput",
  );
  const save = (name) => {
    input.value = name;
    dom.window.eval(
      "databaseConfig = collectDatabaseConfigFromForm(); renderDatabaseConfigForm();",
    );
    return dom.window.eval("databaseConfig.search.rerankerModel");
  };
  assert.strictEqual(input.value, "");
  assert.strictEqual(save(" a-reranker "), "a-reranker");
  assert.strictEqual(input.value, "a-reranker");
  assert.strictEqual(save(""), "");
  assert.deepStrictEqual(errors, []);
});

test("passages bubble survives history render and mode switch", async () => {
  const { dom, errors } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );

  const passage = {
    title: "Biblioteca",
    author: "Apolodoro",
    heading: "La Esfinge",
    text: "Hera envio a la Esfinge, hija de Equidna y Tifon.",
  };

  dom.window.loadConversation({
    id: "conv_passages_history",
    mode: "ollama",
    title: "Passages history",
    history: [
      { role: "user", content: "genealogia de la esfinge" },
      {
        role: "assistant",
        content: "Segun la Biblioteca de Apolodoro...",
        passages: [passage],
      },
    ],
  });

  const findPassagesDetails = () =>
    Array.from(dom.window.document.querySelectorAll(".thinking-details")).find(
      (node) => node.querySelector("summary")?.textContent === "Passages",
    );

  assert.match(findPassagesDetails()?.textContent || "", /Equidna/);

  dom.window.document.getElementById("btnPi").click();
  dom.window.document.getElementById("btnOllama").click();

  assert.match(findPassagesDetails()?.textContent || "", /Equidna/);

  const session = dom.window.getActiveModeSession("ollama");
  session.history = [];
  session.draftAssistant = dom.window.buildAssistantHistoryMessage(
    "Draft answer",
    [],
    { passages: [passage] },
  );
  dom.window.renderSessionTranscript(session);

  assert.match(findPassagesDetails()?.textContent || "", /Equidna/);

  dom.window.document.getElementById("btnPi").click();
  dom.window.document.getElementById("btnOllama").click();

  assert.match(findPassagesDetails()?.textContent || "", /Equidna/);
  assert.deepStrictEqual(errors, []);
});

test("internal media selection commands stay compact when history is replayed", async () => {
  const { dom, errors } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const command = `/mediadownload ${JSON.stringify({
    previewId: "813df490-74ed-41a3-8d6b-cc4a86af098c",
    selectedIndices: [7, 8, 9],
    mode: "audio",
    entryUrls: ["https://example.test/one"],
  })}`;
  dom.window.loadConversation({
    id: "conv_media_selection_history",
    mode: "ollama",
    title: "Media selection history",
    history: [
      { role: "user", content: command },
      { role: "assistant", content: "Download completed." },
    ],
  });
  const userBubble = dom.window.document.querySelector(".msg.user");
  assert.equal(
    userBubble?.textContent?.trim(),
    "Download 3 selected audio entries",
  );
  assert.doesNotMatch(userBubble?.textContent || "", /813df490|entryUrls/);
  assert.deepStrictEqual(errors, []);
});

test("markdown and sanitizer scripts are served locally", () => {
  // Reads index.html straight from disk on purpose: the `html` constant above
  // has the vendor tags inlined for jsdom, and the minified libraries contain
  // CDN strings of their own that would make this assertion meaningless.
  const source = fs.readFileSync("index.html", "utf8");
  assert.match(source, /<script src="\/vendor\/marked\.umd\.js"><\/script>/);
  assert.match(source, /<script src="\/vendor\/purify\.min\.js"><\/script>/);
  assert.doesNotMatch(source, /cdn\.jsdelivr\.net/);
});

// ---- Queued messages while a response is streaming ----

// Boot the app and pretend the current mode is mid-generation, which is the
// only state in which the composer queues instead of sending.
async function bootGenerating() {
  const { dom, errors } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const win = dom.window;
  const doc = win.document;
  const input = doc.getElementById("input");
  const send = doc.getElementById("send");
  const strip = doc.getElementById("queueStrip");
  const startRun = () => {
    win.getActiveModeSession().activeAbortController =
      new win.AbortController();
    win.updateSendButtonState();
  };
  const endRun = () => {
    win.getActiveModeSession().activeAbortController = null;
    win.updateSendButtonState();
  };
  const type = (text) => {
    input.value = text;
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  };
  const pressEnter = () =>
    input.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
  // `mode` is a lexical binding, not a window property; the app mirrors it
  // onto the root element, which is the only way in from a test.
  const activeMode = () => doc.documentElement.getAttribute("data-mode");
  return {
    activeMode,
    dom,
    errors,
    win,
    doc,
    input,
    send,
    strip,
    startRun,
    endRun,
    type,
    pressEnter,
    queued: () => win.getActiveModeSession().queue,
  };
}

test("Enter during a response queues it instead of stopping the stream", async () => {
  const t = await bootGenerating();
  t.startRun();
  t.type("follow-up question");
  t.pressEnter();

  assert.strictEqual(t.queued().length, 1);
  assert.strictEqual(t.queued()[0].text, "follow-up question");
  assert.strictEqual(t.input.value, "", "composer is freed for the next one");
  assert.ok(
    t.win.getActiveModeSession().activeAbortController,
    "the running stream must not have been aborted",
  );
  assert.ok(t.strip.classList.contains("show"));
  assert.match(t.strip.textContent, /follow-up question/);
  assert.deepStrictEqual(t.errors, []);
});

test("Enter during a response with an empty composer still stops it", async () => {
  const t = await bootGenerating();
  t.startRun();
  const controller = t.win.getActiveModeSession().activeAbortController;
  t.type("   ");
  t.pressEnter();

  assert.strictEqual(t.queued().length, 0);
  assert.ok(
    controller.signal.aborted,
    "empty composer keeps the stop shortcut",
  );
  assert.deepStrictEqual(t.errors, []);
});

test("the composer button flips between Stop and Queue as you type", async () => {
  const t = await bootGenerating();
  assert.strictEqual(t.send.getAttribute("aria-label"), "Send message");

  t.startRun();
  assert.strictEqual(t.send.getAttribute("aria-label"), "Stop response");
  assert.ok(t.send.classList.contains("stopping"));

  t.type("something");
  assert.strictEqual(t.send.getAttribute("aria-label"), "Queue message");
  assert.ok(!t.send.classList.contains("stopping"));

  t.type("");
  assert.strictEqual(t.send.getAttribute("aria-label"), "Stop response");
  assert.deepStrictEqual(t.errors, []);
});

test("queued messages can be removed individually", async () => {
  const t = await bootGenerating();
  t.startRun();
  t.type("first");
  t.pressEnter();
  t.type("second");
  t.pressEnter();
  assert.strictEqual(t.queued().length, 2);

  t.strip.querySelectorAll(".file-pill-x")[0].click();
  assert.strictEqual(t.queued().length, 1);
  assert.strictEqual(t.queued()[0].text, "second");
  assert.deepStrictEqual(t.errors, []);
});

test("stopping the response discards anything queued behind it", async () => {
  const t = await bootGenerating();
  t.startRun();
  t.type("queued but unwanted");
  t.pressEnter();
  assert.strictEqual(t.queued().length, 1);

  t.win.stopActiveGeneration();
  assert.strictEqual(t.queued().length, 0);
  assert.ok(!t.strip.classList.contains("show"));
  assert.deepStrictEqual(t.errors, []);
});

test("the queue belongs to the mode it was typed in", async () => {
  const t = await bootGenerating();
  const BUTTON_FOR = {
    ollama: "btnOllama",
    pi: "btnPi",
    cloud: "btnCloud",
    lmstudio: "btnLmStudio",
    llamacpp: "btnLlamaCpp",
  };
  const startMode = t.activeMode();
  t.startRun();
  t.type("typed in the first mode");
  t.pressEnter();
  assert.ok(t.strip.classList.contains("show"));

  t.doc.getElementById("btnPi").click();
  assert.ok(!t.strip.classList.contains("show"), "Pi has its own empty queue");

  t.doc.getElementById(BUTTON_FOR[startMode]).click();
  assert.ok(t.strip.classList.contains("show"));
  assert.match(t.strip.textContent, /typed in the first mode/);
  assert.deepStrictEqual(t.errors, []);
});

test("a finished run sends the next queued message, in order", async () => {
  const t = await bootGenerating();
  const sent = [];
  // Simulates a real send: a run starts, so the queue pauses until it ends.
  t.win.sendMessage = function stubbedSend() {
    sent.push(t.input.value);
    t.input.value = "";
    t.win.getActiveModeSession().activeAbortController =
      new t.win.AbortController();
  };
  t.startRun();
  t.type("first");
  t.pressEnter();
  t.type("second");
  t.pressEnter();

  t.endRun();
  t.win.scheduleQueueDrain(t.activeMode());
  await waitFor(() => sent.length === 1);
  assert.deepStrictEqual(sent, ["first"]);
  assert.strictEqual(t.queued().length, 1, "the second one waits its turn");

  t.endRun();
  t.win.scheduleQueueDrain(t.activeMode());
  await waitFor(() => sent.length === 2);
  assert.deepStrictEqual(sent, ["first", "second"]);
  assert.strictEqual(t.queued().length, 0);
  assert.ok(!t.strip.classList.contains("show"));
  assert.deepStrictEqual(t.errors, []);
});

test("a queued message never drains into a different conversation", async () => {
  const t = await bootGenerating();
  const sent = [];
  t.win.sendMessage = function stubbedSend() {
    sent.push(t.input.value);
  };
  t.startRun();
  t.type("meant for this chat");
  t.pressEnter();

  // The user opens another conversation before the run finishes. It has to go
  // through loadConversation: `currentConvId` is a lexical binding, so setting
  // it on `window` would not reach the app at all.
  t.win.loadConversation({
    id: "conv_somewhere_else",
    mode: t.activeMode(),
    history: [],
  });
  t.endRun();
  t.win.scheduleQueueDrain(t.activeMode());
  await new Promise((r) => setTimeout(r, 30));
  assert.deepStrictEqual(sent, [], "nothing sent into the wrong transcript");
  assert.deepStrictEqual(t.errors, []);
});

test("text typed since queueing keeps the composer and defers the queue", async () => {
  const t = await bootGenerating();
  const sent = [];
  t.win.sendMessage = function stubbedSend() {
    sent.push(t.input.value);
  };
  t.startRun();
  t.type("queued earlier");
  t.pressEnter();
  t.type("typed just now");

  t.endRun();
  t.win.scheduleQueueDrain(t.activeMode());
  await new Promise((r) => setTimeout(r, 30));
  assert.deepStrictEqual(sent, [], "the half-typed message is not clobbered");
  assert.strictEqual(t.input.value, "typed just now");
  assert.strictEqual(t.queued().length, 1);
  assert.deepStrictEqual(t.errors, []);
});

test("sending a new message does not silently drop a waiting queue", async () => {
  // Regression: stopActiveGeneration() is also the ordinary idle send path, so
  // clearing the queue there destroyed messages that were only waiting for the
  // composer to empty.
  const t = await bootGenerating();
  const sent = [];
  t.win.sendMessage = function stubbedSend() {
    sent.push(t.input.value);
    t.input.value = "";
  };
  t.startRun();
  t.type("queued earlier");
  t.pressEnter();

  // Run ends while something else is half-typed: the queue defers.
  t.type("typed just now");
  t.endRun();
  t.win.scheduleQueueDrain(t.activeMode());
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(t.queued().length, 1);

  // Sending the typed message must not take the queued one with it.
  t.pressEnter();
  assert.deepStrictEqual(sent, ["typed just now"]);
  assert.strictEqual(
    t.queued().length,
    1,
    "the queued message is still waiting",
  );

  t.win.scheduleQueueDrain(t.activeMode());
  await waitFor(() => sent.length === 2);
  assert.deepStrictEqual(sent, ["typed just now", "queued earlier"]);
  assert.deepStrictEqual(t.errors, []);
});

test("a queued send that starts no run still drains the rest", async () => {
  // A Pi slash command handled locally returns from sendMessage without ever
  // starting a run, so no `finally` fires — the queue behind it must not stall.
  const t = await bootGenerating();
  const sent = [];
  t.win.sendMessage = async function stubbedSend() {
    sent.push(t.input.value);
    t.input.value = "";
    // deliberately starts nothing
  };
  t.startRun();
  t.type("/local-command");
  t.pressEnter();
  t.type("real question");
  t.pressEnter();
  assert.strictEqual(t.queued().length, 2);

  t.endRun();
  t.win.scheduleQueueDrain(t.activeMode());
  await waitFor(() => sent.length === 2);
  assert.deepStrictEqual(sent, ["/local-command", "real question"]);
  assert.strictEqual(t.queued().length, 0);
  assert.deepStrictEqual(t.errors, []);
});

test("overlapping drains never send two messages at once", async () => {
  const t = await bootGenerating();
  const sent = [];
  let release;
  t.win.sendMessage = function stubbedSend() {
    sent.push(t.input.value);
    t.input.value = "";
    // Mimic a real run: the abort controller is only set after an await, the
    // window in which a second drain could double-send.
    return new Promise((resolve) => {
      release = () => {
        t.win.getActiveModeSession().activeAbortController = null;
        resolve();
      };
      setTimeout(() => {
        t.win.getActiveModeSession().activeAbortController =
          new t.win.AbortController();
      }, 5);
    });
  };
  t.startRun();
  t.type("one");
  t.pressEnter();
  t.type("two");
  t.pressEnter();

  t.endRun();
  const activeMode = t.activeMode();
  t.win.scheduleQueueDrain(activeMode);
  t.win.scheduleQueueDrain(activeMode);
  t.win.scheduleQueueDrain(activeMode);
  await waitFor(() => sent.length === 1);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepStrictEqual(sent, ["one"], "the second must wait for the first");

  release();
  await waitFor(() => sent.length === 2);
  assert.deepStrictEqual(sent, ["one", "two"]);
  assert.deepStrictEqual(t.errors, []);
});

// ---- Notes Markdown preview ----

async function bootNotes() {
  const { dom, errors } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const win = dom.window;
  const doc = win.document;
  return {
    dom,
    errors,
    win,
    doc,
    panel: doc.getElementById("notesPanel"),
    area: doc.getElementById("notesArea"),
    preview: doc.getElementById("notesPreview"),
    button: doc.getElementById("notesPreviewBtn"),
  };
}

test("notes preview renders Markdown instead of showing raw syntax", async () => {
  const t = await bootNotes();
  t.area.value = "# Title\n\nSome **bold** text\n\n- one\n- two";
  t.button.click();

  assert.ok(t.panel.classList.contains("preview-mode"));
  assert.strictEqual(t.preview.querySelector("h1")?.textContent, "Title");
  assert.strictEqual(t.preview.querySelector("strong")?.textContent, "bold");
  assert.strictEqual(t.preview.querySelectorAll("li").length, 2);
  assert.doesNotMatch(t.preview.textContent, /\*\*|^# /m);
  assert.strictEqual(t.button.textContent.trim(), "EDIT");
  assert.deepStrictEqual(t.errors, []);
});

test("previewing never alters the note's text", async () => {
  // The safety property that matters: the textarea is the only source of
  // truth, so no round trip through the renderer may change a single byte.
  const t = await bootNotes();
  const original =
    "# Heading\n\n<b>literal html</b>\n\n\ttabbed\n\ntrailing   ";
  t.area.value = original;
  t.button.click();
  t.button.click();
  t.button.click();
  t.button.click();
  assert.strictEqual(t.area.value, original);
  assert.ok(!t.panel.classList.contains("preview-mode"));
  assert.deepStrictEqual(t.errors, []);
});

test("notes preview sanitizes dangerous markup", async () => {
  const t = await bootNotes();
  t.area.value =
    '# Hi\n\n<script>window.__pwned = 1;</script>\n\n<img src=x onerror="window.__pwned=1">';
  t.button.click();

  assert.strictEqual(t.preview.querySelector("script"), null);
  assert.strictEqual(
    t.preview.querySelector("img")?.hasAttribute("onerror"),
    false,
  );
  assert.strictEqual(t.win.__pwned, undefined);
  // The note text itself is untouched — only the rendering is sanitized.
  assert.match(t.area.value, /<script>/);
  assert.deepStrictEqual(t.errors, []);
});

test("an empty note previews as an empty state, not blank", async () => {
  const t = await bootNotes();
  t.area.value = "   \n\n";
  t.button.click();
  assert.ok(t.preview.querySelector(".notes-preview-empty"));
  assert.deepStrictEqual(t.errors, []);
});

test("preview and editor are never both visible", async () => {
  const t = await bootNotes();
  t.area.value = "text";
  assert.ok(!t.panel.classList.contains("preview-mode"));
  t.button.click();
  assert.ok(t.panel.classList.contains("preview-mode"));
  // Browsing the note list hides both, and entering preview closes the list.
  t.win.toggleNotesList();
  assert.ok(t.panel.classList.contains("list-open"));
  t.win.setNotesPreview(true);
  assert.ok(!t.panel.classList.contains("list-open"));
  assert.deepStrictEqual(t.errors, []);
});

test("typing still autosaves while the preview exists", async () => {
  const t = await bootNotes();
  let scheduled = 0;
  const real = t.win.scheduleNotesSave;
  t.win.scheduleNotesSave = function (immediate) {
    scheduled += 1;
    return real.call(this, immediate);
  };
  t.area.value = "typed";
  t.area.dispatchEvent(new t.win.Event("input", { bubbles: true }));
  assert.strictEqual(scheduled, 1, "the autosave listener is still attached");
  assert.deepStrictEqual(t.errors, []);
});

test("a broken Markdown renderer shows the raw note, never a blank pane", async () => {
  const t = await bootNotes();
  t.area.value = "# Heading\n\nbody text";
  t.win.marked = {
    parse() {
      throw new Error("boom");
    },
  };
  t.button.click();
  assert.strictEqual(t.preview.querySelector("h1"), null);
  assert.match(t.preview.textContent, /# Heading/);
  assert.match(t.preview.textContent, /body text/);
  assert.strictEqual(t.area.value, "# Heading\n\nbody text");
});

test("code blocks in a note preview get a working COPY button", async () => {
  const t = await bootNotes();
  const copied = [];
  t.win.navigator.clipboard = { writeText: async (v) => copied.push(v) };
  t.area.value = "text\n\n```js\nconst a = 1;\nconsole.log(a);\n```";
  t.button.click();

  const pre = t.preview.querySelector("pre");
  assert.ok(pre, "a fenced block renders as <pre>");
  const btn = pre.querySelector(".notes-code-copy");
  assert.ok(btn, "the block has a COPY button");
  assert.strictEqual(btn.textContent, "COPY");

  btn.click();
  await waitFor(() => copied.length === 1);
  assert.strictEqual(copied[0], "const a = 1;\nconsole.log(a);");
  assert.doesNotMatch(copied[0], /COPY/, "the button label is never copied");
  await waitFor(() => btn.textContent === "COPIED");
  assert.deepStrictEqual(t.errors, []);
});

test("a copy button on every block, and none without clipboard support", async () => {
  const t = await bootNotes();
  t.area.value = "```\none\n```\n\ntext\n\n```py\ntwo\n```";
  t.button.click();
  assert.strictEqual(t.preview.querySelectorAll("pre").length, 2);
  assert.strictEqual(t.preview.querySelectorAll(".notes-code-copy").length, 2);

  // No clipboard API (non-secure context): report, do not throw.
  t.win.navigator.clipboard = undefined;
  const btn = t.preview.querySelector(".notes-code-copy");
  btn.click();
  await waitFor(() => btn.textContent === "FAILED");
  assert.deepStrictEqual(t.errors, []);
});

test("re-rendering a preview does not stack duplicate copy buttons", async () => {
  const t = await bootNotes();
  t.area.value = "```\ncode\n```";
  t.button.click();
  t.win.renderNotesPreview();
  t.win.renderNotesPreview();
  assert.strictEqual(t.preview.querySelectorAll(".notes-code-copy").length, 1);
  assert.deepStrictEqual(t.errors, []);
});

test("note code blocks wrap instead of scrolling sideways", () => {
  // jsdom does not load the linked stylesheet, so assert the rule itself.
  const css = fs.readFileSync("assets/css/app.css", "utf8");
  const rule = css.match(/#notesPreview pre \{[^}]*\}/);
  assert.ok(rule, "#notesPreview pre rule exists");
  assert.match(rule[0], /white-space:\s*pre-wrap/);
  assert.match(rule[0], /overflow-wrap:\s*anywhere/);
  assert.doesNotMatch(rule[0], /overflow-x:\s*auto/);
  assert.match(rule[0], /position:\s*relative/);
  // The wrapped text must not run underneath the COPY button.
  assert.match(rule[0], /padding-right:\s*\d+px/);
  // The .hljs palette is light-on-dark, so the block must use the app's fixed
  // dark code surface. A theme-derived tint left light tokens on a light
  // panel at a contrast ratio of 1.08 — effectively invisible.
  assert.match(rule[0], /background:\s*#282c34/);
  assert.match(rule[0], /color:\s*#abb2bf/);
  const hljs = css.match(/\n\s*\.hljs \{[^}]*\}/);
  assert.ok(
    hljs && /#abb2bf/.test(hljs[0]),
    "the .hljs colour is what pre pairs with",
  );
});

test("a turn with no reasoning gets no thinking bubble at all", async () => {
  const { dom } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const w = dom.window;
  const session = w.getActiveModeSession("pi");

  // Pi answered without emitting a single reasoning token, and ran no tools.
  session.history = [
    { role: "user", content: "hello" },
    { role: "assistant", content: "Pi answer" },
  ];
  w.renderSessionTranscript(session);

  assert.strictEqual(
    w.document.querySelectorAll(".thinking-wrap").length,
    0,
    "an empty thinking bubble was created for a turn with no reasoning",
  );
  assert.strictEqual(
    w.document.querySelectorAll(".thinking-details").length,
    0,
    'a bordered "Thinking..." panel was rendered with nothing in it',
  );
  assert.doesNotMatch(
    w.document.getElementById("chat").textContent,
    /Thinking/,
  );
});

test("a turn that did reason still shows its thinking panel", async () => {
  // The other half of the rule: suppressing the empty case must not suppress
  // the real one.
  const { dom } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const w = dom.window;
  const session = w.getActiveModeSession("pi");
  session.history = [
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: "Pi answer",
      thinking: "First I considered the options.",
    },
  ];
  w.renderSessionTranscript(session);

  const panel = w.document.querySelector(".thinking-wrap .thinking-details");
  assert.ok(panel, "a turn with reasoning lost its thinking panel");
  assert.strictEqual(panel.style.display, "block");
  assert.match(panel.textContent, /First I considered the options/);
});

test("no assistant bubble exists until the model produces text", async () => {
  const { dom } = createDom();
  await waitFor(
    () =>
      dom.window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const w = dom.window;
  const bubbles = () =>
    w.document.querySelectorAll("#chat .msg.assistant").length;
  // Build the eval source from Node so nested quotes are never hand-escaped.
  const draft = (text) =>
    w.eval(`setDraftAssistant("ollama", ${JSON.stringify(text)}, [])`);

  // setDraftAssistant is a no-op unless the named mode is the active one, so
  // switch to it first — otherwise every assertion below passes vacuously.
  w.eval('setMode("ollama")');
  await new Promise((r) => setTimeout(r, 60));
  w.eval('getActiveModeSession("ollama").convId = currentConvId = "drumless"');
  assert.strictEqual(w.eval("mode"), "ollama");
  assert.strictEqual(bubbles(), 0);

  // A turn that has only emitted a tool call: the visible text strips to
  // nothing, so there must be no bubble and no placeholder icon.
  draft('<call:web_search>{"query":"x"}</call>');
  assert.strictEqual(bubbles(), 0, "a tool-only turn created an empty bubble");
  assert.strictEqual(
    w.document.querySelectorAll("#chat .lucide-drum").length,
    0,
    "the drum placeholder is back",
  );

  // A partial call mid-stream must not create one either.
  draft("<call:web_sea");
  assert.strictEqual(bubbles(), 0, "a partial call created an empty bubble");

  // Still nothing for an empty or whitespace draft.
  draft("");
  draft("   \n  ");
  assert.strictEqual(bubbles(), 0, "whitespace created a bubble");

  // The bubble appears exactly when real text arrives.
  draft("Here is the answer.");
  assert.strictEqual(bubbles(), 1, "no bubble once the model produced text");
  assert.match(
    w.document.querySelector("#chat .msg.assistant").textContent,
    /Here is the answer/,
  );
});

test("LanguageTool underlines a flagged word and applies the picked suggestion", async () => {
  const baseFetch = createFetchStub();
  const checked = [];
  const savedSpelling = [];
  const fetchImpl = async (url, options = {}) => {
    const path = String(url).replace("http://localhost", "");
    if (path === "/api/languagetool/settings" && options.method !== "POST") {
      return jsonResponse({
        settings: {
          enabled: true,
          serverUrl: "http://localhost:8010",
          language: "auto",
          preferredVariants: "en-GB,es-ES",
          dictionary: [],
          disabledRules: [],
        },
      });
    }
    if (path === "/api/languagetool/settings" && options.method === "POST") {
      const { settings } = JSON.parse(options.body);
      savedSpelling.push(settings.spelling);
      return jsonResponse({
        settings: {
          enabled: true,
          serverUrl: "http://localhost:8010",
          language: "auto",
          preferredVariants: "en-GB,es-ES",
          spelling: settings.spelling,
          dictionary: [],
          disabledRules: [],
        },
      });
    }
    if (path === "/api/languagetool/check") {
      const { text } = JSON.parse(options.body);
      checked.push(text);
      const offset = text.indexOf("pelicula");
      return jsonResponse({
        language: { code: "es", name: "Spanish" },
        matches:
          offset < 0
            ? []
            : [
                {
                  offset,
                  length: 8,
                  text: "pelicula",
                  message: "Se ha encontrado un posible error ortográfico.",
                  shortMessage: "Error de ortografía",
                  replacements: ["película", "películas"],
                  ruleId: "MORFOLOGIK_RULE_ES",
                  ruleDescription: "Posible error de ortografía",
                  issueType: "misspelling",
                  category: "Posible error ortográfico",
                },
              ],
      });
    }
    return baseFetch(url, options);
  };
  const { dom, errors } = createDom(fetchImpl);
  const { window } = dom;
  const { document } = window;
  // jsdom lays nothing out, so every element reports no boxes; the checker
  // skips boxes that are not shown.
  window.HTMLTextAreaElement.prototype.getClientRects = () => [{}];
  await waitFor(
    () => document.getElementById("languageToolEnabledInput").checked,
  );

  const input = document.getElementById("input");
  assert.equal(input.getAttribute("spellcheck"), "false");
  input.value = "Vimos una pelicula ayer.";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await waitFor(() => input.nextElementSibling.querySelector(".lt-mark"), 3000);
  const mark = input.nextElementSibling.querySelector(".lt-mark");
  assert.ok(input.nextElementSibling.classList.contains("lt-mirror"));
  assert.equal(mark.textContent, "pelicula");
  assert.ok(mark.classList.contains("lt-mark-spelling"));
  assert.ok(checked.includes("Vimos una pelicula ayer."));

  input.setSelectionRange(13, 13);
  input.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  const popup = document.querySelector(".lt-popup");
  assert.ok(popup, "clicking the underlined word opens the suggestions");
  assert.match(popup.textContent, /ERROR DE ORTOGRAFÍA/);
  assert.match(popup.textContent, /ADD TO DICTIONARY/);
  const pick = [...popup.querySelectorAll(".lt-popup-replacement")].find(
    (b) => b.textContent === "película",
  );
  pick.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  assert.equal(input.value, "Vimos una película ayer.");
  assert.equal(document.querySelector(".lt-popup"), null);
  assert.equal(input.nextElementSibling.querySelector(".lt-mark"), null);

  // Handing spelling to the system spellchecker turns it back on.
  const spelling = document.getElementById("languageToolSpellingSelect");
  assert.equal(spelling.value, "languagetool");
  spelling.value = "system";
  spelling.dispatchEvent(new window.Event("change", { bubbles: true }));
  await waitFor(() => input.getAttribute("spellcheck") === null);
  assert.deepStrictEqual(savedSpelling, ["system"]);

  // Assigning .value, as Dive does after sending, drops stale underlines.
  input.value = "Otra pelicula.";
  await waitFor(() => input.nextElementSibling.querySelector(".lt-mark"), 3000);
  input.value = "";
  assert.equal(input.nextElementSibling.querySelector(".lt-mark"), null);
  assert.deepStrictEqual(errors, []);
});

test("an answer that comes too late does not end the chat", async () => {
  let status;
  const stream = [
    { type: "session_start", sessionId: "turn" },
    {
      type: "needs_ui",
      sessionId: "turn",
      request: { id: "ask-1", method: "confirm", title: "Run it?" },
    },
    { type: "done", response: "Pi went on." },
  ]
    .map((event) => `${JSON.stringify(event)}\n`)
    .join("");
  const stub = createFetchStub();
  const { dom, errors } = createDom(async (url) => {
    if (String(url).endsWith("/api/pi/stream")) return new Response(stream);
    if (String(url).endsWith("/api/pi/respond"))
      return jsonResponse({ error: "the reason" }, status);
    return stub(url);
  });
  const { window } = dom;
  window.TextDecoder = TextDecoder;
  await waitFor(
    () =>
      window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );

  const answerWith = async (code) => {
    status = code;
    const notices = [];
    const turn = window.runPiRpcConversation(
      "hello",
      new window.AbortController().signal,
      "manual",
      [],
      "late",
      "Late",
      null,
      (event) => event.type === "pi_notice" && notices.push(event.message),
    );
    const allow = () =>
      [...window.document.querySelectorAll("#piPermissionOptions button")].find(
        ({ textContent }) => textContent === "ALLOW",
      );
    await waitFor(
      () =>
        window.document.getElementById("piPermissionModal").style.display ===
          "flex" && allow(),
    );
    allow().click();
    return { response: await turn, notices };
  };

  for (const code of [409, 404]) {
    const { response, notices } = await answerWith(code);
    assert.strictEqual(response, "Pi went on.");
    assert.strictEqual(notices.length, 1);
    assert.match(notices[0], /too late/);
  }
  assert.strictEqual((await answerWith(200)).notices.length, 0);
  await assert.rejects(answerWith(500), /the reason/);
  assert.deepStrictEqual(errors, []);
});

test("a gallery picture that cannot be shown directly is asked of Dive", async () => {
  const { dom, errors } = createDom();
  const { window } = dom;
  await waitFor(
    () =>
      window.document.getElementById("app-version-label").textContent ===
      "1.0.5",
  );
  const url = "https://example.com/photo.jpg?a=1&b=2";
  window.addThinking().setGalleryPreview({
    previewId: "p",
    candidates: [{ index: 1, displayName: "photo", url }],
  });
  const image = window.document.querySelector(".gallery-preview-image");
  assert.strictEqual(image.src, url);
  image.dispatchEvent(new window.Event("error"));
  assert.strictEqual(
    image.getAttribute("src"),
    `/api/media/preview-image?url=${encodeURIComponent(url)}`,
  );
  assert.ok(image.isConnected);
  image.dispatchEvent(new window.Event("error"));
  assert.ok(!image.isConnected);
  assert.strictEqual(
    window.document.querySelector(".gallery-preview-unavailable").textContent,
    "Preview unavailable",
  );
  assert.deepStrictEqual(errors, []);
});

test("Read Aloud is a section beside the chat, not a mode", async () => {
  const { dom, errors } = createDom();
  const { document } = dom.window;
  const root = document.documentElement;
  await waitFor(() => root.dataset.readAloud === "on");
  document.getElementById("btnReadAloud").click();
  assert.equal(root.dataset.section, "read-aloud");
  await waitFor(() =>
    /Nothing read yet/.test(document.getElementById("raReadings").textContent),
  );
  assert.equal(document.getElementById("raSetup").hidden, true);

  // Pressing the button with nothing to read says what is missing.
  document.getElementById("raStart").click();
  assert.match(document.getElementById("raNotice").textContent, /Paste a link/);

  // Without a recording to speak like, it says how to add one.
  dom.window.eval("ra.info.voices = []; raRenderSetup()");
  assert.match(
    document.getElementById("raSetupText").textContent,
    /models\/voices/,
  );
  assert.equal(document.getElementById("raSetup").hidden, false);
  assert.equal(document.getElementById("raSetupBtn").hidden, true);
  assert.equal(document.getElementById("raStart").disabled, true);

  // Any mode button leads back to the chat.
  document.getElementById("btnOllama").click();
  assert.equal(root.dataset.section, undefined);
  assert.equal(
    document.getElementById("btnReadAloud").getAttribute("aria-pressed"),
    "false",
  );
  assert.deepStrictEqual(errors, []);
});
