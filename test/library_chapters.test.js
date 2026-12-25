// What the chapter of a passage is called: in the sources below an answer, in
// what the model reads and in the word index.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { execFileSync } = require("child_process");
const { zip } = require("./helpers/zip");

// Read when the library is loaded.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dive-chapters-"));
process.env.DIVE_DATA_DIR = dataDir;
const { nameChapters } = require("../library/chapters");
const { extractEpub } = require("../library/epub");
const {
  buildChunks,
  indexLibrary,
  normalizeConfig,
  prepareLibrary,
  saveLibraryConfig,
} = require("../library/store");
const { keywordText } = require("../library/words");
const defaultConfig = require("../library/config.default.json");

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const HARBOUR =
  "The boats came in before dawn, and the women counted the lamps from the wall until every one of them had been accounted for.";
const TOWER =
  "Nobody had climbed the tower since the war, and the steps had kept the prints of the last man who came down them in a hurry.";
const KEEPER =
  "The keeper wrote down the weather every evening, even on the days when there was no weather to speak of and no ink to spare.";
const STORM =
  "The storm took the roof of the chapel first, then the nets, and at last the patience of the priest who had prayed against it.";
const RETURN =
  "He returned in spring with another man's coat, and the dog was the only one in the street who did not ask him where he had been.";
const ISLAND =
  "On the island they spoke of the mainland as other people speak of the dead, kindly and without expecting an answer to anything.";
const THANKS =
  "The author thanks the archive of the harbour for its patience, and the ferry for being late on the only day when it mattered.";

const CONTAINER =
  '<container><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>';

// `pages` is the body of every page by its name, `contents` the document that
// holds the table of contents.
function epub({ pages, contents }) {
  const names = Object.keys(pages);
  const [file, type, properties] = contents.startsWith("<ncx")
    ? ["toc.ncx", "application/x-dtbncx+xml", ""]
    : ["nav.xhtml", "application/xhtml+xml", 'properties="nav"'];
  return zip({
    "META-INF/container.xml": CONTAINER,
    "OEBPS/book.opf": `<package xmlns:dc="http://purl.org/dc/elements/1.1/">
<metadata><dc:title>The Lighthouse</dc:title><dc:creator>Nora Field</dc:creator></metadata>
<manifest><item id="contents" href="${file}" media-type="${type}" ${properties}/>
${names.map((name) => `<item id="${name}" href="text/${name}.xhtml" media-type="application/xhtml+xml"/>`).join("\n")}</manifest>
<spine>${names.map((name) => `<itemref idref="${name}"/>`).join("")}</spine></package>`,
    [`OEBPS/${file}`]: contents,
    ...Object.fromEntries(
      names.map((name) => [
        `OEBPS/text/${name}.xhtml`,
        `<html><body>${pages[name]}</body></html>`,
      ]),
    ),
  });
}

const PAGES = {
  cover: "<p>A novel about the sea.</p>",
  dedication: "<p>This book is for</p><p>JOHN FRANCIS MCCARTHY</p>",
  one: `<p>1</p><p>The harbour</p><p>${HARBOUR}</p><p>NO SWIMMING AFTER DARK</p><p><a id="p7"/>${TOWER}</p>`,
  onemore: `<h2>II</h2><p>${KEEPER}</p>`,
  two: `<p>${STORM}</p><h2>What was left</h2><p>${THANKS}</p><div id="back"><p>${RETURN}</p></div>`,
  picture: '<img src="part.jpg" alt=""/>',
  three: `<p>${ISLAND}</p>`,
};
const NAV = `<html xmlns:epub="http://www.idpf.org/2007/ops"><body>
<nav epub:type="landmarks"><ol><li><a href="text/one.xhtml">Start</a></li></ol></nav>
<nav epub:type="page-list"><ol><li><a href="text/one.xhtml#p7">7</a></li></ol></nav>
<nav epub:type="toc"><ol>
<li><a href="text/cover.xhtml">Cover</a></li>
<li><a href="text/dedication.xhtml">Dedication</a></li>
<li><a href="text/one.xhtml">1. The harbour</a></li>
<li><a href="text/two.xhtml">2. The storm</a><ol><li><a href="text/two.xhtml#back">3. The return</a></li></ol></li>
<li><a href="text/picture.xhtml">Part Two</a></li>
</ol></nav></body></html>`;

let books = 0;
async function chaptersOf(book) {
  books += 1;
  const file = path.join(dataDir, `book${books}.epub`);
  fs.writeFileSync(file, epub(book));
  const chunks = buildChunks(await extractEpub(file), {
    targetChars: 400,
    minChars: 40,
  });
  return (text) =>
    chunks.find((chunk) => chunk.text.includes(text.slice(0, 60)))?.heading;
}

test("the table of contents of a book names its chapters", async () => {
  const chapterOf = await chaptersOf({ pages: PAGES, contents: NAV });
  assert.strictEqual(chapterOf("A novel about the sea."), "");
  assert.strictEqual(chapterOf("JOHN FRANCIS MCCARTHY"), "Dedication");
  assert.strictEqual(chapterOf(HARBOUR), "1. The harbour");
  // Neither a sign on the wall nor the number of a page is a chapter.
  assert.strictEqual(chapterOf(TOWER), "1. The harbour");
  // A page the contents do not list goes on with the chapter, and "II" says
  // less than its name.
  assert.strictEqual(chapterOf(KEEPER), "1. The harbour");
  assert.strictEqual(chapterOf(STORM), "2. The storm");
  assert.strictEqual(chapterOf(THANKS), "What was left");
  assert.strictEqual(chapterOf(RETURN), "3. The return");
  // The title was on a page with nothing but a picture.
  assert.strictEqual(chapterOf(ISLAND), "Part Two");
});

test("so does the table of contents of an older EPUB", async () => {
  const point = (src, title, inside = "") =>
    `<navPoint><navLabel><text>${title}</text></navLabel><content src="text/${src}"/>${inside}</navPoint>`;
  const chapterOf = await chaptersOf({
    // The mark is inside the paragraph that it is about.
    pages: {
      ...PAGES,
      two: PAGES.two.replace('<div id="back"><p>', '<div><p><a id="back"/>'),
    },
    contents: `<ncx><navMap>${point("dedication.xhtml", "Dedication")}${point("one.xhtml", "The harbour", point("onemore.xhtml", "The keeper"))}${point("two.xhtml#top", "The storm", point("two.xhtml#back", "The return"))}</navMap></ncx>`,
  });
  assert.strictEqual(chapterOf(HARBOUR), "The harbour");
  assert.strictEqual(chapterOf(KEEPER), "The keeper");
  // "top" is nowhere in the file, "back" is.
  assert.strictEqual(chapterOf(STORM), "The storm");
  assert.strictEqual(chapterOf(RETURN), "The return");
});

test("a table of contents with one entry names nothing", async () => {
  const chapterOf = await chaptersOf({
    pages: { ...PAGES, onemore: `<h2>The keeper</h2><p>${KEEPER}</p>` },
    contents:
      '<html><body><nav epub:type="toc"><a href="text/cover.xhtml">Start</a></nav></body></html>',
  });
  assert.strictEqual(chapterOf(HARBOUR), "");
  assert.strictEqual(chapterOf(KEEPER), "The keeper");
});

function namesOf(texts, contents) {
  const paragraphs = texts.map((text, i) => ({
    text,
    startLine: 2 * i + 1,
    endLine: 2 * i + 1,
  }));
  return nameChapters(paragraphs, contents).map(({ chapter }) => chapter);
}

test("without a table of contents only headings and numbered titles count", () => {
  assert.deepStrictEqual(
    namesOf(["FOR MY MOTHER", HARBOUR, "HELP! HELP!", STORM]),
    ["", "", "", ""],
  );
  assert.deepStrictEqual(namesOf(["# The harbour", HARBOUR, "STOP!", STORM]), [
    "The harbour",
    "The harbour",
    "The harbour",
    "The harbour",
  ]);
  // In any language, and only where the chapter begins.
  const list = ["Kapitel 1", "Kapitel 2", "Kapitel 3: Der Sturm"];
  assert.deepStrictEqual(
    namesOf([...list, HARBOUR, list[0], TOWER, list[1], KEEPER, list[2], STORM])
      .filter((_name, i) => i > 2 && i % 2)
      .concat(namesOf(["Kapitel 1", HARBOUR])),
    ["", ...list, "", ""],
  );
  assert.deepStrictEqual(namesOf(["Room 12", HARBOUR, "Room 14", STORM]), [
    "",
    "",
    "",
    "",
  ]);
});

test("a name for nearly the whole book is left out, but not for a note", () => {
  const texts = ["# Foreword", ...Array(9).fill(HARBOUR), "# Notes", STORM];
  assert.deepStrictEqual(new Set(namesOf(texts, [])), new Set(["", "Notes"]));
  assert.deepStrictEqual(
    new Set(namesOf(texts)),
    new Set(["Foreword", "Notes"]),
  );
});

const bundled = path.join(
  __dirname,
  "../assets/sqlite-tools",
  `${process.platform}-${process.arch}`,
  "sqlite3",
);
const sqlite = fs.existsSync(bundled) ? bundled : "sqlite3";
const databasePath = path.join(dataDir, "library.sqlite");
const query = (sql) =>
  JSON.parse(
    execFileSync(sqlite, ["-json", databasePath, sql], {
      encoding: "utf8",
    }) || "[]",
  );
const passages = () =>
  query(
    "SELECT id, heading, start_line, end_line, hex(text_compressed) AS text FROM library_chunks ORDER BY id;",
  );
const passagesWith = (word) =>
  query(
    `SELECT rowid AS id FROM library_words WHERE library_words MATCH '${keywordText("", word)}';`,
  ).length;

test("books indexed by an earlier version get their names without being indexed again", async () => {
  const folder = path.join(dataDir, "library");
  const file = path.join(folder, "lighthouse.epub");
  fs.mkdirSync(folder);
  fs.writeFileSync(file, epub({ pages: PAGES, contents: NAV }));
  const chunking = {
    ...defaultConfig.chunking,
    targetChars: 400,
    minChars: 40,
  };
  saveLibraryConfig(
    normalizeConfig({
      ...defaultConfig,
      databasePath,
      chunking,
      sources: [
        { name: "Books", type: "book", path: folder, extensions: [".epub"] },
      ],
      embedding: { ...defaultConfig.embedding, enabled: false },
    }),
  );
  await indexLibrary();
  const right = passages();
  assert.ok(right.length > 5);

  const asBefore = () =>
    query(
      "UPDATE library_chunks SET heading = 'JOHN FRANCIS MCCARTHY'; UPDATE library_files SET chapter_rules = ''; DROP TABLE library_words;",
    );
  asBefore();
  await prepareLibrary();
  assert.deepStrictEqual(passages(), right);
  assert.strictEqual(passagesWith("Francis"), 1, "a wrong name is still found");
  assert.ok(passagesWith("harbour") > 2, "the right name is not found");

  // The disk with the books is not connected: the next start does it.
  asBefore();
  fs.renameSync(file, `${file}.away`);
  await prepareLibrary();
  assert.ok(passages().every((row) => row.heading.startsWith("JOHN")));
  fs.renameSync(`${file}.away`, file);
  await prepareLibrary();
  assert.deepStrictEqual(passages(), right);

  // The passages are from another edition: the names of this one do not fit.
  asBefore();
  fs.writeFileSync(
    file,
    epub({
      pages: { ...PAGES, cover: `<p>${ISLAND}</p><p>${THANKS}</p>` },
      contents: NAV,
    }),
  );
  await prepareLibrary();
  assert.ok(passages().every((row) => row.heading.startsWith("JOHN")));
  await indexLibrary();
  assert.ok(!passages().some((row) => row.heading.startsWith("JOHN")));
});
