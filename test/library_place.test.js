// Which pages of a book a question about its end, its beginning or one of its
// chapters is answered from (library/place.js).
const assert = require("assert");
const test = require("node:test");
const {
  pagesAcross,
  pagesAt,
  pagesOfPart,
  partNames,
  partPrompt,
  partsOf,
  placeIn,
} = require("../library/place");

// A book as [name of the part, passages in it]. The passages are numbered
// through the whole book.
function book(...parts) {
  let id = 0;
  return partsOf(
    parts.flatMap(([heading, count, size = 1000]) =>
      Array.from({ length: count }, () => {
        id += 1;
        return { id, heading, size };
      }),
    ),
  );
}
const ids = (pages) => pages.map(({ id }) => id);
const room = (passages, chars = Infinity) => ({ passages, chars });

const NOVEL = book(
  ["", 1, 200],
  ["Title page", 1, 100],
  ["One", 20],
  ["Two", 30],
  ["Three", 40],
  ["Acknowledgements", 2, 900],
  ["About the author", 1, 500],
);

test("the end of a book is looked for in the end of its last parts", () => {
  assert.deepStrictEqual(
    ids(pagesAt("last", NOVEL, room(10))),
    [22, 50, 51, 52, 90, 91, 92, 93, 94, 95],
  );
});

test("its beginning in the beginning of its first parts", () => {
  assert.deepStrictEqual(
    ids(pagesAt("first", NOVEL, room(10))),
    [1, 2, 3, 4, 5, 23, 24, 25, 53, 54],
  );
});

test("a book with few parts gives more of each", () => {
  const essay = book(["", 60], ["Notes", 1]);
  assert.deepStrictEqual(
    ids(pagesAt("last", essay, room(6))),
    [56, 57, 58, 59, 60, 61],
  );
  assert.deepStrictEqual(ids(pagesAt("first", essay, room(3))), [1, 2, 3]);
  assert.deepStrictEqual(ids(pagesAt("last", book(["", 2]), room(10))), [1, 2]);
  assert.deepStrictEqual(pagesAt("last", [], room(10)), []);
});

test("the pages fit in what the model that answers is given", () => {
  // Cut off at the end, the list would lose the last pages of the book.
  const pages = pagesAt("last", NOVEL, room(10, 5000));
  assert.deepStrictEqual(ids(pages), [91, 92, 93, 94, 95]);
  const [part] = book(["One", 21]);
  assert.deepStrictEqual(
    ids(pagesAcross(part.pages, room(10, 3500))),
    [1, 11, 21],
  );
  assert.strictEqual(pagesAt("last", NOVEL, room(10, 1)).length, 1);
  assert.strictEqual(pagesAcross(part.pages, room(10, 1)).length, 1);
});

test("a part is found by its name, and all of them when several have it", () => {
  const speeches = book(
    ["Introduction", 2],
    ["I. On the Crown", 3],
    ["Introduction", 1],
    ["II. On the Embassy", 2],
    ["", 1],
  );
  assert.deepStrictEqual(
    ids(pagesOfPart("«i. on the crown».", speeches)),
    [3, 4, 5],
  );
  assert.deepStrictEqual(ids(pagesOfPart("Introduction", speeches)), [1, 2, 6]);
  assert.deepStrictEqual(ids(pagesOfPart("On the Embassy", speeches)), [7, 8]);
  assert.deepStrictEqual(pagesOfPart("Embassy or Crown", speeches), []);
  const mystery = book(["1. And Then There Were None", 2]);
  assert.deepStrictEqual(pagesOfPart("none", mystery), []);
  assert.deepStrictEqual(pagesOfPart("none", speeches), []);
  assert.deepStrictEqual(pagesOfPart("", speeches), []);
});

test("the model chooses among the names of the parts, 200 at most", () => {
  const many = book(
    ...Array.from({ length: 900 }, (_, i) => [`Letter ${i + 1}`, 1]),
    ["The Return of the Lamp", 2],
    ["Letter 5", 1],
  );
  const question = "What does he say in letter 700, on the return of the lamp?";
  const names = partNames(many, question);
  assert.strictEqual(names.length, 200);
  assert.strictEqual(new Set(names).size, 200);
  assert.ok(names.includes("Letter 700"));
  assert.strictEqual(names[199], "The Return of the Lamp");
  assert.match(partPrompt(question, names), /\n- Letter 700\n/);
});

test("a long part is given from its first page to its last", () => {
  const [part] = book(["One", 21]);
  assert.deepStrictEqual(
    ids(pagesAcross(part.pages, room(5))),
    [1, 6, 11, 16, 21],
  );
  assert.deepStrictEqual(ids(pagesAcross(part.pages, room(1))), [1]);
  assert.strictEqual(pagesAcross(part.pages, room(30)).length, 21);
});

test("the model says the place in one word, or a few", () => {
  assert.strictEqual(placeIn("last"), "last");
  assert.strictEqual(placeIn("**First**."), "first");
  assert.strictEqual(placeIn("The answer is: part"), "part");
  assert.strictEqual(placeIn("any"), "");
  assert.strictEqual(placeIn("I do not know"), "");
});
