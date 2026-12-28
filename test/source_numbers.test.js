const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const vm = require("vm");

const code = fs.readFileSync("assets/js/05-history.js", "utf8");
const from = code.indexOf("// Same length as the text");
const to = code.indexOf("// A click on a number");
const context = vm.createContext({});
vm.runInContext(
  `${code.slice(from, to)};this.f = numberNamedSources;`,
  context,
);
const numbered = (text, sources) =>
  context.f(text, sources, (number) => `[${number}]`);

const SOURCES = [
  { title: "Biblioteca", author: "Apolodoro" },
  { title: "Collected Works", author: "Carl Gustav Jung" },
  { title: "The Collected Works", author: "Carl Gustav Jung" },
  { title: "Mitología griega", author: "Matt Clayton" },
  { title: "The Outsider: A Study", author: "Colin Wilson" },
  { title: "Cuentos", author: "Varios Autores" },
];

test("a named source is followed by its number in the list", () => {
  assert.strictEqual(
    numbered("Según la *Biblioteca* de Apolodoro, fue así.", SOURCES),
    "Según la *Biblioteca*[1] de Apolodoro, fue así.",
  );
  assert.strictEqual(
    numbered("It is said so (Mitologia Griega).", SOURCES),
    "It is said so (Mitologia Griega[4]).",
  );
});

test("a source named in brackets or with its author gets its number", () => {
  assert.strictEqual(
    numbered("Es así [Biblioteca; *Biblioteca por Apolodoro*].", SOURCES),
    "Es así [Biblioteca[1]; *Biblioteca[1] por Apolodoro*].",
  );
});

test("an author next to the book gets no second number", () => {
  const sources = [
    { title: "Histories", author: "Herodotus of Halicarnassus" },
  ];
  assert.strictEqual(
    numbered("So it is (*Histories* by Herodotus of Halicarnassus).", sources),
    "So it is (*Histories*[1] by Herodotus of Halicarnassus).",
  );
  assert.strictEqual(
    numbered("Herodotus of Halicarnassus says so in *Histories*.", sources),
    "Herodotus of Halicarnassus says so in *Histories*[1].",
  );
});

test("a title without its subtitle and an author alone are recognised", () => {
  assert.strictEqual(
    numbered("In The Outsider he says so.\n\nColin Wilson adds more.", SOURCES),
    "In The Outsider[5] he says so.\n\nColin Wilson[5] adds more.",
  );
});

test("two sources of one name both get their number", () => {
  assert.strictEqual(
    numbered("(Collected Works by Carl Gustav Jung)", SOURCES),
    "(Collected Works[2][3] by Carl Gustav Jung)",
  );
});

test("words that are no title, code and links get no number", () => {
  for (const text of [
    "La esfinge en la mitología griega es otra.",
    "Una biblioteca y unos cuentos.",
    "`*Biblioteca*` and [Mitología griega](https://example.org/a)",
    "Cuentos de Varios Autores",
  ]) {
    assert.strictEqual(numbered(text, SOURCES), text);
  }
  assert.strictEqual(numbered("*Biblioteca*", []), "*Biblioteca*");
});
