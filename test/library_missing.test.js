// Text that earlier versions cut off the books: finding it (library/missing.js)
// and adding it to a library without touching what is already there.
const assert = require("assert");
const { execFileSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const test = require("node:test");

// Read when the library is loaded.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dive-missing-"));
process.env.DIVE_DATA_DIR = dataDir;
const {
  addMissingText,
  getLibraryStatus,
  indexLibrary,
  loadLibraryConfig,
  normalizeConfig,
  prepareLibrary,
  saveLibraryConfig,
} = require("../library/store");
const { passagesWithMissingText } = require("../library/missing");
const defaultConfig = require("../library/config.default.json");

// ------------------------------------------------------- finding what is lost

const sentence = (n) =>
  `On evening ${n} the keeper of lamp ${n * 7919} counted ${n * 104729} moths and wrote their names down in book ${n * 31}.`;
const text = (from, to) =>
  Array.from({ length: to - from }, (_, i) => sentence(from + i)).join(" ");
const asPassages = (...texts) => texts.map((value) => ({ text: value }));

test("the passages that hold lost text are found, and no others", async () => {
  const now = asPassages(text(0, 9), text(9, 18), text(18, 27), text(27, 36));
  const cutOff = asPassages(text(0, 14), text(20, 36));
  assert.deepStrictEqual(await passagesWithMissingText(now, cutOff), [
    now[1],
    now[2],
  ]);
});

test("a book that is cut in other places lacks nothing", async () => {
  const now = asPassages(text(0, 9), text(9, 18), text(18, 27), text(27, 36));
  assert.deepStrictEqual(
    await passagesWithMissingText(
      now,
      asPassages(text(0, 5), text(4, 21), text(20, 36)),
    ),
    [],
  );
});

test("a word that is written in another way is not lost text", async () => {
  const now = asPassages(text(0, 9), text(9, 18));
  const before = asPassages(text(0, 18).replaceAll("moths", "mo-ths"));
  assert.deepStrictEqual(await passagesWithMissingText(now, before), []);
});

// ----------------------------------------------------------- adding it again

const DIMENSIONS = 768;
let answers = true;
let whileReading = () => {};
let read = [];
// Stands in for the embedding model.
const embedder = http.createServer((req, res) => {
  let body = "";
  req.on("data", (part) => {
    body += part;
  });
  req.on("end", async () => {
    if (!answers || req.url !== "/v1/embeddings") {
      res.writeHead(answers ? 404 : 503).end();
      return;
    }
    const { input } = JSON.parse(body);
    read.push(...input);
    await whileReading();
    const vector = (value) =>
      Array.from({ length: DIMENSIONS }, (_, i) =>
        Math.sin(value.length * (i + 1)),
      );
    const data = input.map((value, index) => ({
      index,
      embedding: vector(value),
    }));
    res.end(JSON.stringify({ data }));
  });
});

const books = path.join(dataDir, "books");
const lamps = path.join(books, "lamps.txt");
let ready = "";

async function sql(statement) {
  const { databasePath, sqliteExtensionPath } = await getLibraryStatus();
  const output = execFileSync(
    sqliteExtensionPath,
    ["-json", databasePath, statement],
    { encoding: "utf8" },
  );
  return output.trim() ? JSON.parse(output) : [];
}

const stored = () =>
  sql(
    "SELECT id, chunk_index, hex(text_compressed) AS text, start_line, heading FROM library_chunks ORDER BY id;",
  );
const complete = () =>
  sql(
    "SELECT chunk_count = (SELECT COUNT(*) FROM library_chunks) AS counted, (SELECT COUNT(*) FROM library_chunks) - (SELECT COUNT(*) FROM library_embeddings) AS withoutVector, (SELECT COUNT(*) FROM library_chunks) - (SELECT COUNT(*) FROM library_words_docsize) AS withoutWords, passage_rules <> '' AS checked FROM library_files;",
  );
const COMPLETE = [
  { counted: 1, withoutVector: 0, withoutWords: 0, checked: 1 },
];

// Leaves the library as an earlier version would have: without the end of the
// long paragraph, or without the end of the book.
async function cutOff(lost = "chunk_index IN (3, 4, 5)") {
  await indexLibrary({
    config: loadLibraryConfig(),
    compact: false,
    force: true,
  });
  await sql(`DELETE FROM library_words WHERE rowid IN (
  SELECT id FROM library_chunks WHERE ${lost});
PRAGMA foreign_keys = ON;
DELETE FROM library_chunks WHERE ${lost};
UPDATE library_files SET passage_rules = '', chunk_count = chunk_count - 3;`);
  return stored();
}

test.before(async () => {
  fs.mkdirSync(books);
  fs.writeFileSync(
    lamps,
    `# The lamps\n\n${text(0, 60)}\n\n# The harbour\n\n${text(100, 120)}`,
  );
  await new Promise((resolve) => embedder.listen(0, "127.0.0.1", resolve));
  saveLibraryConfig(
    normalizeConfig({
      ...defaultConfig,
      sources: [
        { name: "Books", type: "book", path: books, extensions: [".txt"] },
      ],
      search: { ...defaultConfig.search, keywordEnabled: true },
      embedding: {
        ...defaultConfig.embedding,
        enabled: true,
        model: "stand-in",
        ollamaBaseUrl: `http://127.0.0.1:${embedder.address().port}`,
      },
    }),
  );
  await indexLibrary({ config: loadLibraryConfig(), compact: false });
  const { embedding } = await getLibraryStatus();
  if (!embedding.sqliteVecConfigured) ready = "no sqlite-vec for this system";
});
test.after(() => {
  embedder.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("a new book is complete, and is not read again", async (t) => {
  if (ready) return t.skip(ready);
  assert.deepStrictEqual(await complete(), COMPLETE);
  read = [];
  assert.strictEqual(await prepareLibrary(), true);
  assert.deepStrictEqual(read, []);
  await addMissingText(loadLibraryConfig(), {
    onProgress: () => assert.fail("it looked at the book again"),
  });
});

test("what an earlier version cut off is added, and the rest stays as it is", async (t) => {
  if (ready) return t.skip(ready);
  const whole = await stored();
  assert.ok(whole.length > 7, `only ${whole.length} passages`);
  const before = await cutOff();
  assert.strictEqual(before.length, whole.length - 3);

  assert.strictEqual(await prepareLibrary(), true);
  const after = await stored();
  assert.deepStrictEqual(after.slice(0, before.length), before);
  const added = after.slice(before.length);
  const without = ({ id: _id, chunk_index: _index, ...rest }) => rest;
  assert.deepStrictEqual(
    added.map(without),
    whole.slice(3, 6).map(without),
    "not the text that was cut off",
  );
  const last = before[before.length - 1].chunk_index;
  assert.deepStrictEqual(
    added.map((row) => row.chunk_index - last),
    [1, 2, 3],
  );
  assert.deepStrictEqual(await complete(), COMPLETE);
});

test("without the embedding model the text waits, and is added later", async (t) => {
  if (ready) return t.skip(ready);
  const before = await cutOff();
  answers = false;
  assert.strictEqual(await prepareLibrary(), false);
  assert.deepStrictEqual(await stored(), before);
  answers = true;
  assert.strictEqual(await prepareLibrary(), true);
  assert.strictEqual((await stored()).length, before.length + 3);
  assert.deepStrictEqual(await complete(), COMPLETE);
});

test("vectors that are switched off for now are waited for", async (t) => {
  if (ready) return t.skip(ready);
  const before = await cutOff();
  const withVectors = loadLibraryConfig();
  const { embedding } = withVectors;
  saveLibraryConfig({
    ...withVectors,
    embedding: { ...embedding, enabled: false },
  });
  assert.strictEqual(await prepareLibrary(), true);
  assert.deepStrictEqual(await stored(), before);
  saveLibraryConfig(withVectors);
  await prepareLibrary();
  assert.deepStrictEqual(await complete(), COMPLETE);
});

test("two starts at once add the text once", async (t) => {
  if (ready) return t.skip(ready);
  const before = await cutOff();
  read = [];
  whileReading = () => new Promise((resolve) => setTimeout(resolve, 600));
  await Promise.all([prepareLibrary(), prepareLibrary()]);
  whileReading = () => {};
  assert.strictEqual(read.length, 3, "the texts were read twice");
  assert.strictEqual((await stored()).length, before.length + 3);
  assert.deepStrictEqual(await complete(), COMPLETE);
});

test("the vector of a passage that is gone does not stand in the way", async (t) => {
  if (ready) return t.skip(ready);
  const alone = async () => {
    const [{ n }] = await sql(
      "SELECT COUNT(*) AS n FROM library_chunks_vec_rowids WHERE rowid NOT IN (SELECT id FROM library_chunks);",
    );
    return n;
  };
  await cutOff(
    "chunk_index > (SELECT MAX(chunk_index) - 3 FROM library_chunks)",
  );
  const before = await alone();
  assert.ok(before >= 3, `${before} vectors without a passage`);
  // The added passages get the numbers that the last ones had.
  assert.strictEqual(await prepareLibrary(), true);
  assert.strictEqual(await alone(), before - 3);
  assert.deepStrictEqual(await complete(), COMPLETE);
});

test("a book that is gone or has changed is left to the index run", async (t) => {
  if (ready) return t.skip(ready);
  const before = await cutOff();
  fs.renameSync(lamps, `${lamps}.away`);
  assert.strictEqual(await prepareLibrary(), true);
  assert.deepStrictEqual(await stored(), before);

  fs.renameSync(`${lamps}.away`, lamps);
  const { mtime, atime } = fs.statSync(lamps);
  fs.utimesSync(lamps, atime, new Date(mtime.getTime() + 5000));
  assert.strictEqual(await prepareLibrary(), true);
  assert.deepStrictEqual(await stored(), before);
  fs.utimesSync(lamps, atime, mtime);
  assert.strictEqual(await prepareLibrary(), true);
  assert.deepStrictEqual(await complete(), COMPLETE);
});

test("nothing is added to a book that is indexed again in the meantime", async (t) => {
  if (ready) return t.skip(ready);
  const before = await cutOff();
  whileReading = () =>
    sql("UPDATE library_files SET passage_rules = 'whole-1';");
  await prepareLibrary();
  whileReading = () => {};
  assert.deepStrictEqual(await stored(), before);
});

test("searches go first", async (t) => {
  if (ready) return t.skip(ready);
  const before = await cutOff();
  const searches = new Int32Array(new SharedArrayBuffer(8));
  searches[0] = 1;
  read = [];
  // A book that was looked at before counts as well.
  await sql(
    "INSERT INTO library_files(source_name, source_type, path, title, size_bytes, mtime_ms, sha256, passage_rules) SELECT source_name, source_type, 'gone', title, size_bytes, mtime_ms, sha256, 'whole-1' FROM library_files;",
  );
  const progress = [];
  const adding = addMissingText(loadLibraryConfig(), {
    searches,
    onProgress: (state) => progress.push(state),
  });
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.deepStrictEqual(read, [], "it read while somebody was searching");
  searches[0] = 0;
  assert.strictEqual(await adding, 3);
  assert.strictEqual((await stored()).length, before.length + 3);
  assert.deepStrictEqual(progress, [{ done: 1, total: 2 }]);
  await sql("DELETE FROM library_files WHERE path = 'gone';");
});

test("a library without vectors gets the text without them", async (t) => {
  if (ready) return t.skip(ready);
  const withVectors = loadLibraryConfig();
  saveLibraryConfig({
    ...withVectors,
    databasePath: path.join(dataDir, "by-words.sqlite"),
    embedding: { ...withVectors.embedding, enabled: false },
  });
  const before = await cutOff();
  read = [];
  assert.strictEqual(await prepareLibrary(), true);
  assert.ok((await stored()).length > before.length);
  const [state] = await complete();
  assert.strictEqual(state.withoutWords, 0);
  assert.strictEqual(state.checked, 1);
  assert.deepStrictEqual(read, []);
  saveLibraryConfig(withVectors);
});

test("a book too large for SQLite to hand over at once gets its chapter names", async (t) => {
  if (ready) return t.skip(ready);
  // 25,000 passages that say little, but in 82 MB.
  await sql(`UPDATE library_chunks SET heading = 'As it was';
UPDATE library_files SET chapter_rules = '';
WITH RECURSIVE number(n) AS (SELECT 1000 UNION ALL SELECT n + 1 FROM number WHERE n < 25999)
INSERT INTO library_chunks(file_id, chunk_index, heading, text, start_line, end_line)
SELECT (SELECT id FROM library_files), n, 'As it was', printf('On evening 100 the keeper%3300c', ' '), 7, 7 FROM number;`);
  await prepareLibrary();
  assert.deepStrictEqual(
    await sql(
      "SELECT heading, COUNT(*) > 25000 AS many FROM library_chunks GROUP BY 1 ORDER BY 1;",
    ),
    [
      { heading: "The harbour", many: 1 },
      { heading: "The lamps", many: 0 },
    ],
  );
});
