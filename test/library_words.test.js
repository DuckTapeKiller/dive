// The two modules every library search starts from: words as they are compared
// (library/words.js) and text as it is cut (library/passages.js).
const assert = require("assert");
const test = require("node:test");
const {
  capitalsInside,
  foldText,
  keywordText,
  quotations,
  rarity,
  sameName,
  shortTitle,
  splitWords,
  stemWord,
  stemWords,
  surnames,
} = require("../library/words");
const { nameChapters } = require("../library/chapters");
const {
  buildPassages,
  splitLong,
  splitStretches,
} = require("../library/passages");

test("accents, capitals and punctuation do not matter", () => {
  assert.strictEqual(foldText("Índice ANALÍTICO"), "indice analitico");
  assert.deepStrictEqual(splitWords("¿Qué pensaba C. G. Jung?"), [
    "que",
    "pensaba",
    "c",
    "g",
    "jung",
  ]);
  assert.deepStrictEqual(splitWords(null), []);
});

test("cousins in sister languages meet, different words stay apart", () => {
  for (const [a, b] of [
    ["fascismo", "fascism"],
    ["historias", "histories"],
    ["moral", "morales"],
    ["philosophy", "philosophies"],
    ["novela", "novels"],
  ]) {
    assert.strictEqual(stemWord(a), stemWord(b), `${a} / ${b}`);
  }
  for (const [a, b] of [
    ["moral", "mortal"],
    ["nation", "nature"],
    ["casa", "case"],
    ["class", "clas"],
  ]) {
    assert.notStrictEqual(stemWord(a), stemWord(b), `${a} / ${b}`);
  }
});

test("the keyword index holds the heading and the text, compared like a question", () => {
  const stored = keywordText("Sobre el FASCISMO", "Las historias.").split(" ");
  for (const stem of stemWords("fascism histories")) {
    assert.ok(stored.includes(stem), stem);
  }
  assert.strictEqual(keywordText("", ""), "");
});

test("rare words are worth more than common ones", () => {
  assert.ok(rarity(3, 10000) > rarity(3000, 10000));
  assert.ok(rarity(9999, 10000) >= 0);
  assert.strictEqual(rarity(0, 10000), 0);
});

test("a name is recognised in another spelling, but not another name", () => {
  assert.strictEqual(sameName("jung", "jung"), 1);
  assert.ok(sameName("apolodoro", "apollodorus") > 0);
  assert.ok(sameName("nietzsche", "nietszche") > 0);
  assert.strictEqual(sameName("jung", "june"), 0);
  assert.strictEqual(sameName("marx", "mary"), 0);
  assert.strictEqual(sameName("freud", "fraud"), sameName("fraud", "freud"));
});

test("how a word is written is read inside sentences only", () => {
  const text = [
    "Autor desconocido. Autor y editor, dice el autor.",
    "AUTOR",
    "Según el autor, «Autor» lo escribe Jung; de Jung, Jung y JUNG.",
    "Jung",
  ].join("\n");
  assert.deepStrictEqual(
    Object.fromEntries(capitalsInside(text, ["autor", "jung", "nadie"])),
    {
      autor: { capitals: 0, total: 2 },
      jung: { capitals: 3, total: 3 },
      nadie: { capitals: 0, total: 0 },
    },
  );
  assert.deepStrictEqual(
    capitalsInside("en Ávila, según Dodds", ["avila"]).get("avila"),
    { capitals: 1, total: 1 },
  );
});

test("everyone in an author field is known by a surname", () => {
  assert.deepStrictEqual(surnames("Carl Gustav Jung"), ["jung"]);
  assert.deepStrictEqual(surnames("Karl Marx y Friedrich Engels"), [
    "marx",
    "engels",
  ]);
  assert.ok(surnames("Jung, Carl Gustav").includes("jung"));
  assert.ok(surnames("José Ortega y Gasset").includes("ortega"));
  assert.ok(surnames("José Ortega y Gasset").includes("gasset"));
  assert.deepStrictEqual(surnames("Homero (trad. Luis Segalá)"), ["homero"]);
  assert.deepStrictEqual(surnames(""), []);
});

test("a title is known by its main part", () => {
  for (const [title, short] of [
    ["Marilyn: A Biography", "Marilyn"],
    ["Odisea (v. Carlos García Gual)", "Odisea"],
    ["Madness - A History", "Madness"],
    ["Kierkegaard. Construcción de lo estético", "Kierkegaard"],
    ["Slouching Towards Bethlehem", "Slouching Towards Bethlehem"],
    ["Dr. Faustus", "Dr. Faustus"],
    ["1Q84 (Libros 1 y 2)", "1Q84"],
  ]) {
    assert.strictEqual(shortTitle(title).trim(), short);
  }
  assert.strictEqual(shortTitle(null), "");
});

test("quotation marks are told from apostrophes", () => {
  for (const [text, ...quoted] of [
    ['What does "God is dead" mean?', "God is dead"],
    ["¿Quién dice «la vida es sueño»?", "la vida es sueño"],
    ["“will to power” and ‘bad faith’", "will to power", "bad faith"],
    ["He said ‘don’t go’ twice", "don’t go"],
    ["What do Jung's followers think of Freud's theory?"],
    ["the prisoners’ backs and the guards’ hands"],
    ["No quotation at all"],
    ['An empty one: ""'],
  ]) {
    assert.deepStrictEqual(quotations(text), quoted, text);
  }
});

const SENTENCES = Array.from(
  { length: 60 },
  (_v, i) =>
    `Sentence number ${i} says something${" and goes on".repeat(i % 7)}.`,
);
const withoutSpaces = (text) => text.replace(/\s+/g, "");

test("a long paragraph is cut between sentences and nothing is lost", () => {
  const text = SENTENCES.join(" ");
  const pieces = splitLong(text, 500);
  assert.ok(pieces.length > 1);
  assert.ok(pieces.every((piece) => piece.length <= 500));
  assert.ok(pieces.every((piece) => piece.endsWith(".")));
  assert.strictEqual(withoutSpaces(pieces.join("")), withoutSpaces(text));
  assert.deepStrictEqual(splitLong("   ", 500), []);
  assert.deepStrictEqual(splitLong("Short.", 500), ["Short."]);
});

test("text without any place to pause is still cut", () => {
  const pieces = splitLong("x".repeat(1300), 500);
  assert.ok(pieces.every((piece) => piece.length <= 500));
  assert.strictEqual(pieces.join(""), "x".repeat(1300));
});

test("a passage is read in stretches that join short lines", () => {
  const dialogue = Array.from({ length: 40 }, (_v, i) => `—Line ${i}.`).join(
    "\n\n",
  );
  const stretches = splitStretches(dialogue, 120);
  assert.ok(stretches.every((stretch) => stretch.length <= 120));
  assert.ok(stretches.length < 10);
  assert.strictEqual(
    withoutSpaces(stretches.join("")),
    withoutSpaces(dialogue),
  );
});

function passagesOf(texts, { max = 400, min = 80 } = {}) {
  const paragraphs = texts.map((text, i) => ({
    text,
    startLine: i + 1,
    endLine: i + 1,
  }));
  return buildPassages(nameChapters(paragraphs), {
    max,
    min,
    looksLikeTitle: ({ text }) => /^[A-Z ]{4,}$/.test(text),
  });
}

test("passages hold the whole book, in order, none longer than allowed", () => {
  const book = [
    "# One",
    ...SENTENCES.slice(0, 20),
    "# Two",
    SENTENCES.join(" "),
    "The end.",
  ];
  const passages = passagesOf(book);
  assert.ok(passages.every((passage) => passage.text.length <= 400));
  assert.strictEqual(
    withoutSpaces(passages.map((passage) => passage.text).join("")),
    withoutSpaces(book.join("")),
  );
  assert.ok(
    passages.every(
      (passage, i) => !i || passage.startLine >= passages[i - 1].startLine,
    ),
  );
});

test("a section starts a passage of its own and gives it its heading", () => {
  const passages = passagesOf([
    "# One",
    "The first section has this to say about the matter at hand, and no more than that.",
    "# Two",
    "The second section says something else entirely, and says it at the same length.",
  ]);
  assert.deepStrictEqual(
    passages.map((passage) => passage.heading),
    ["One", "Two"],
  );
  assert.ok(passages[1].text.startsWith("# Two"));
});

test("names of speakers do not cut a play into scraps", () => {
  const play = Array.from({ length: 12 }, (_v, i) => [
    i % 2 ? "HAMLET" : "HORATIO",
    `Speech number ${i}, my lord.`,
  ]).flat();
  const passages = passagesOf(play);
  assert.ok(passages.length <= 3, `${passages.length} passages`);
});
