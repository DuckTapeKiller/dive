// Storing a book while something else is writing to the library, and when SQLite
// gives up in the middle of it.
const assert = require("assert");
const { execFileSync, spawn } = require("child_process");
const { once } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dive-writes-"));
const bundled = path.join(
  __dirname,
  "../assets/sqlite-tools",
  `${process.platform}-${process.arch}`,
  "sqlite3",
);
const sqlite = fs.existsSync(bundled) ? bundled : "sqlite3";

// While the file "full" is there, storing a book fails after the first lines of
// the script, and the rest is not read.
const wrapper = path.join(dataDir, "sqlite3");
const full = path.join(dataDir, "full");
fs.writeFileSync(
  wrapper,
  `#!/bin/sh
[ $# -gt 1 ] && exec "${sqlite}" "$@"
[ "$1" = "-version" ] && exec "${sqlite}" "$@"
IFS= read -r one; IFS= read -r two; IFS= read -r three; IFS= read -r four
case "$three $four" in *foreign_keys*BEGIN*)
  [ -e "${full}" ] && echo "database or disk is full" >&2 && exit 1
esac
{ printf '%s\\n' "$one" "$two" "$three" "$four"; cat; } | "${sqlite}" "$@"
`,
  { mode: 0o755 },
);

// Both are read when the library is loaded.
process.env.DIVE_DATA_DIR = dataDir;
process.env.SQLITE3_PATH = wrapper;
const { indexLibrary, normalizeConfig } = require("../library/store");
const defaultConfig = require("../library/config.default.json");

const books = path.join(dataDir, "books");
const databasePath = path.join(dataDir, "library.sqlite");
const config = normalizeConfig({
  ...defaultConfig,
  databasePath,
  sources: [{ name: "Books", type: "book", path: books, extensions: [".txt"] }],
  embedding: { ...defaultConfig.embedding, enabled: false },
});
const index = () => indexLibrary({ config, compact: false });

// Too long to be handed to SQLite in one piece.
function writeBook(name) {
  const paragraphs = Array.from(
    { length: 1500 },
    (_, i) =>
      `On evening ${(i * 7919) % 100003} the ${name} counted ${(i * 104729) % 99991} lamps, and the boats of harbour ${(i * 1299709) % 90001} came in one after the other without a word.`,
  );
  fs.writeFileSync(path.join(books, `${name}.txt`), paragraphs.join("\n\n"));
}

test.before(async () => {
  fs.mkdirSync(books);
  writeBook("keeper");
  await index();
});
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test("a book is stored although something else is writing", async () => {
  writeBook("captain");
  const writer = spawn(sqlite, [databasePath]);
  writer.stdin.write(
    "BEGIN IMMEDIATE; UPDATE library_files SET title = 'Keeper'; SELECT 1;\n",
  );
  await once(writer.stdout, "data");
  setTimeout(() => writer.stdin.end("COMMIT;\n"), 1500);
  const { indexed, errors } = await index();
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(indexed, 1);
});

test("a book that cannot be stored is reported and tried again", async () => {
  writeBook("priest");
  fs.writeFileSync(full, "");
  const failed = await index();
  assert.strictEqual(failed.indexed, 0);
  assert.strictEqual(failed.errors.length, 1);
  assert.match(failed.errors[0].error, /disk is full/);

  fs.rmSync(full);
  const { indexed, errors } = await index();
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(indexed, 1);
  const titles = execFileSync(sqlite, [
    databasePath,
    "SELECT COUNT(*) FROM library_files;",
  ]);
  assert.strictEqual(Number(titles), 3);
});
