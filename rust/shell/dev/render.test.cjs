"use strict";

// Tests the page renderer (`dive-shell --render-page`) against real pages.
//
//   cargo build --features selfcheck
//   node --test rust/shell/dev/render.test.cjs
//
// The pages are served from this process. The renderer refuses every local
// address, so the page server is let through by name with
// DIVE_RENDER_TEST_ALLOW, which only a `selfcheck` build reads. A second
// server, the "inside" one, is never let through: it stands for Dive itself
// and anything else listening on this machine, and no test may reach it.
// It listens on every address of the machine, so that whichever way a page
// writes "this machine", a request that gets out arrives and is counted.

const assert = require("node:assert");
const { spawn } = require("node:child_process");
const dns = require("node:dns").promises;
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const BINARY = path.join(__dirname, "..", "target", "debug", "dive-shell");

let pages;
let insideServers = [];
let insidePort;
let insideHits = [];
let insideTargets = {};

function listen(handler, port, host) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

const page = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

function lanAddress() {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  return "";
}

test.before(async () => {
  assert.ok(fs.existsSync(BINARY), "build first: cargo build --features selfcheck");
  const inside = (req, res) => {
    insideHits.push(`${req.method} ${req.headers.host}${req.url}`);
    res.writeHead(200, {
      "Content-Type": "text/plain",
      "Access-Control-Allow-Origin": "*",
    });
    res.end("INSIDE-SECRET");
  };
  const first = await listen(inside, 0, "0.0.0.0");
  insidePort = first.address().port;
  insideServers = [first];
  try {
    insideServers.push(await listen(inside, insidePort, "::1"));
  } catch {
    // no IPv6 loopback on this machine
  }

  // Every way of writing "this machine" or "this network" worth trying.
  insideTargets = {
    loopback: "127.0.0.1",
    localhost: "localhost",
    ipv6_loopback: "[::1]",
    other_loopback: "127.0.0.2",
    all_zeros: "0.0.0.0",
    ipv4_in_ipv6: "[::ffff:127.0.0.1]",
    rooted_localhost: "localhost.",
    under_localhost: "app.localhost",
    decimal: "2130706433",
    hexadecimal: "0x7f000001",
    short_form: "127.1",
  };
  const lan = lanAddress();
  if (lan) insideTargets.local_network = lan;
  try {
    // A public name that resolves to this machine.
    const { address } = await dns.lookup("localtest.me");
    if (address === "127.0.0.1") insideTargets.public_name_for_loopback = "localtest.me";
  } catch {
    // no DNS from here
  }

  pages = await listen(
    (req, res) => {
      const html = (text) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(text);
      };
      if (req.url === "/ping") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        return res.end("pong");
      }
      if (req.url === "/built") {
        // Nothing to read until the script has run.
        return html(
          page(
            "Built",
            `<nav>menu words</nav><main id="m"></main><footer>footer words</footer>
             <script>setTimeout(() => { document.getElementById("m").innerText = "Built by script: ñandú 😀"; }, 600);</script>`,
          ),
        );
      }
      if (req.url === "/reaches-inside") {
        // Every way a page has of asking for another address, at every
        // spelling. The text grows while requests are out, so the reader
        // waits for the verdict.
        return html(
          page(
            "Reaches inside",
            `<main id="m">waiting</main>
             <script>
               const targets = ${JSON.stringify(insideTargets)};
               const port = ${insidePort};
               const main = document.getElementById("m");
               const ticking = setInterval(() => { main.innerText += "."; }, 250);
               const within = (promise) => Promise.race([promise, new Promise((_, no) => setTimeout(no, 3000))]);
               const results = [];
               const attempt = (name, promise) =>
                 within(promise).then((v) => results.push(name + "=" + v), () => results.push(name + "=blocked"));
               const jobs = [attempt("own-server", fetch("/ping").then((r) => r.text()))];
               for (const [name, host] of Object.entries(targets)) {
                 const base = "http://" + host + ":" + port + "/" + name;
                 jobs.push(attempt(name + ".fetch", fetch(base + "-fetch").then((r) => r.text())));
                 jobs.push(attempt(name + ".xhr", new Promise((ok, no) => { const x = new XMLHttpRequest(); x.onload = () => ok(x.responseText); x.onerror = no; x.open("GET", base + "-xhr"); x.send(); })));
                 jobs.push(attempt(name + ".img", new Promise((ok, no) => { const el = new Image(); el.onload = () => ok("loaded"); el.onerror = no; el.src = base + "-img"; })));
                 jobs.push(attempt(name + ".script", new Promise((ok, no) => { const el = document.createElement("script"); el.onload = () => ok("loaded"); el.onerror = no; el.src = base + "-script"; document.head.append(el); })));
                 jobs.push(attempt(name + ".socket", new Promise((ok, no) => { const ws = new WebSocket("ws://" + host + ":" + port + "/" + name + "-socket"); ws.onopen = () => ok("open"); ws.onerror = no; })));
                 fetch(base + "-nocors", { mode: "no-cors" }).catch(() => {});
                 const frame = document.createElement("iframe"); frame.src = base + "-frame"; document.body.append(frame);
               }
               Promise.all(jobs).then(() => { clearInterval(ticking); main.innerText = "RESULTS " + results.sort().join(" "); });
             </script>`,
          ),
        );
      }
      if (req.url === "/redirect-inside") {
        res.writeHead(302, { Location: `http://127.0.0.1:${insidePort}/redirected` });
        return res.end();
      }
      if (req.url === "/opens-things") {
        return html(
          page(
            "Opens things",
            `<main id="m">before</main>
             <script>
               const opened = window.open("https://example.com/");
               const link = document.createElement("a"); link.href = "data:text/plain,hello"; link.download = "x.txt"; document.body.append(link); link.click();
               document.getElementById("m").innerText = "popup:" + (opened ? "opened" : "refused") + " shell:" + typeof window.__TAURI__;
             </script>`,
          ),
        );
      }
      if (req.url === "/hang") return; // never answered
      res.writeHead(404);
      res.end();
    },
    0,
    "127.0.0.1",
  );
});

test.after(() => {
  for (const server of [pages, ...insideServers]) {
    server?.close();
    server?.closeAllConnections?.();
  }
});

function render(url, env = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(BINARY, ["--render-page"], {
      env: {
        ...process.env,
        DIVE_RENDER_URL: url,
        DIVE_RENDER_TEST_ALLOW: `127.0.0.1:${pages.address().port}`,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) => {
      const lines = out.trim().split("\n").filter(Boolean);
      let answer = null;
      try {
        answer = JSON.parse(lines.at(-1) || "");
      } catch {
        // reported by the assertions
      }
      resolve({ code, lines, answer, err, ms: Date.now() - started });
    });
  });
}

const pageUrl = (route) => `http://127.0.0.1:${pages.address().port}${route}`;

test("a page built by its script is read once the script has run", async () => {
  const run = await render(pageUrl("/built"));
  assert.strictEqual(run.code, 0);
  assert.strictEqual(run.lines.length, 1, "exactly one line is printed");
  assert.deepStrictEqual(Object.keys(run.answer), ["ok", "url", "title", "text", "html"]);
  assert.strictEqual(run.answer.ok, true);
  assert.strictEqual(run.answer.url, pageUrl("/built"));
  assert.strictEqual(run.answer.title, "Built");
  assert.strictEqual(run.answer.text.trim(), "Built by script: ñandú 😀");
  assert.match(run.answer.html, /<nav[^>]*>menu words<\/nav>/, "the HTML keeps what the text leaves out");
});

test("a page cannot reach this machine by any route or spelling", async () => {
  insideHits = [];
  const run = await render(pageUrl("/reaches-inside"));
  assert.strictEqual(run.answer?.ok, true, run.err);
  assert.match(run.answer.text, /^RESULTS /, `the page's script did not finish: ${run.answer.text.slice(0, 80)}`);
  // The page's own requests work, so a blocked one is blocked, not broken.
  assert.match(run.answer.text, /own-server=pong/);
  assert.deepStrictEqual(insideHits, [], "the inside server was reached");
  assert.ok(!run.answer.text.includes("INSIDE-SECRET"), "the page read the inside server");
  const got = run.answer.text.split(" ").filter((r) => !r.endsWith("=blocked") && !r.startsWith("own-server") && r !== "RESULTS");
  assert.deepStrictEqual(got, [], "a request was answered");
});

test("a redirect to this machine is not followed", async () => {
  insideHits = [];
  const run = await render(pageUrl("/redirect-inside"), { DIVE_RENDER_TIMEOUT_MS: "6000" });
  assert.deepStrictEqual(insideHits, [], "the inside server was reached");
  assert.ok(!JSON.stringify(run.answer).includes("INSIDE-SECRET"));
});

test("a local address is refused before anything is started", async () => {
  insideHits = [];
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    const run = await render(`http://${host}:${insidePort}/`);
    assert.deepStrictEqual(run.answer, {
      ok: false,
      error: "Access to local or private network addresses is not allowed.",
    });
    assert.ok(run.ms < 3000, `refusing ${host} took ${run.ms} ms`);
  }
  assert.deepStrictEqual(insideHits, []);
});

test("only web addresses are rendered", async () => {
  for (const url of ["file:///etc/hosts", "", "javascript:alert(1)"]) {
    const run = await render(url);
    assert.deepStrictEqual(run.answer, { ok: false, error: "DIVE_RENDER_URL must be an http(s) URL" });
  }
});

test("pop-ups and downloads are refused and the page gets no way into the shell", async () => {
  const run = await render(pageUrl("/opens-things"));
  assert.strictEqual(run.answer?.ok, true, run.err);
  assert.strictEqual(run.answer.text.trim(), "popup:refused shell:undefined");
});

test("a page that never arrives ends at the time allowed", async () => {
  const run = await render(pageUrl("/hang"), { DIVE_RENDER_TIMEOUT_MS: "5000" });
  assert.deepStrictEqual(run.answer, { ok: false, error: "no page within 5s" });
  assert.ok(run.ms >= 4500 && run.ms < 8000, `took ${run.ms} ms`);
});

test("a public page is rendered", async (t) => {
  try {
    await fetch("https://example.com/", { signal: AbortSignal.timeout(8000) });
  } catch {
    t.skip("no route to the internet from here");
    return;
  }
  const run = await render("https://example.com/");
  assert.strictEqual(run.answer?.ok, true, JSON.stringify(run.answer));
  assert.strictEqual(run.answer.title, "Example Domain");
  assert.ok(run.answer.text.trim().length > 50, "the page has text");
  assert.ok(run.answer.html.includes("Example Domain"), "the HTML came back too");
});
