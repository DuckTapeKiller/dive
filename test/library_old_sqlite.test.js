// Dive brings its own SQLite on some systems and uses the installed one on the
// others. This is the library with one from before 3.43, which cannot take
// rows out of an index that does not keep their text, and refuses the option
// that asks for it.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { execFileSync } = require("child_process");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dive-old-sqlite-"));
const bundled = path.join(
  __dirname,
  "../assets/sqlite-tools",
  `${process.platform}-${process.arch}`,
  "sqlite3",
);
const sqlite = fs.existsSync(bundled) ? bundled : "sqlite3";
const oldSqlite = path.join(dataDir, "sqlite3");
fs.writeFileSync(
  oldSqlite,
  `#!/bin/sh
[ "$1" = "-version" ] && echo "3.40.1 2022-12-28 14:03:47" && exit
[ $# -gt 1 ] && exec "${sqlite}" "$@"
script=$(cat)
case "$script" in *contentless_delete*)
  echo 'unrecognized option: "contentless_delete"' >&2
  exit 1
esac
printf '%s\\n' "$script" | "${sqlite}" "$@"
`,
  { mode: 0o755 },
);

// Both are read when the library is loaded.
process.env.DIVE_DATA_DIR = dataDir;
process.env.SQLITE3_PATH = oldSqlite;
const {
  indexLibrary,
  normalizeConfig,
  saveLibraryConfig,
  searchLibrary,
} = require("../library/store");
const { keywordText } = require("../library/words");
const defaultConfig = require("../library/config.default.json");

const books = path.join(dataDir, "books");
const databasePath = path.join(dataDir, "library.sqlite");

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function passagesWith(word) {
  const sql = `SELECT COUNT(*) FROM library_words WHERE library_words MATCH '${keywordText("", word).trim()}';`;
  return Number(
    execFileSync(sqlite, [databasePath, sql], { encoding: "utf8" }),
  );
}

test("the word index works with an SQLite from before 3.43", async () => {
  const book = path.join(books, "keeper.txt");
  fs.mkdirSync(books);
  fs.writeFileSync(
    book,
    "The keeper cleans the lantern of the lighthouse every evening before the boats come in.\n".repeat(
      6,
    ),
  );
  saveLibraryConfig(
    normalizeConfig({
      ...defaultConfig,
      databasePath,
      sources: [
        { name: "Books", type: "book", path: books, extensions: [".txt"] },
      ],
      embedding: { ...defaultConfig.embedding, enabled: false },
    }),
  );

  await indexLibrary();
  assert.ok(passagesWith("lantern") > 0, "the words were not indexed");
  const [found] = await searchLibrary("Who cleans the lantern?", { limit: 1 });
  assert.match(found?.text || "", /keeper cleans the lantern/);

  fs.writeFileSync(
    book,
    "The hedgehog looks for beetles under the leaves of the garden when it is dark.\n".repeat(
      6,
    ),
  );
  await indexLibrary();
  assert.ok(passagesWith("hedgehog") > 0, "the new words were not indexed");
  assert.strictEqual(
    passagesWith("lantern"),
    0,
    "the old words are still there",
  );
});
