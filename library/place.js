"use strict";

// Questions about a place in a book: how it ends, how it begins, what one of its
// chapters says. Neither the words nor the meaning of such a question are those
// of the pages that answer it, so these are looked up by where they stand.
//
// Which part a story ends in cannot be told from the names of the parts. After
// it come pages about the author, acknowledgements and notes, and before its
// beginning a title page, a dedication and forewords. So the model is given a
// little of each of the last or the first parts, and is told about the others.

const { stemWords } = require("./words");

// How much of the end or the beginning of each part, in characters.
const CHARS_OF_A_PART = 2400;
// Collected works can have thousands of parts, too many for a prompt.
const MAX_NAMES = 200;

const unique = (items) => Array.from(new Set(items));

function placePrompt(question, { title, author }) {
  return `A reader asks about the book "${title}"${author ? ` by ${author}` : ""}: "${question}"

Which pages of the book answer this? "first" if the question is about how the book begins or its first pages. "last" if it is about how the book ends or its last pages. "part" if it names a chapter or another part of the book. "any" if the answer can be anywhere in the book. Reply with one word: first, last, part or any`;
}

function placeIn(reply) {
  const [word] = reply.toLowerCase().match(/first|last|part|any/) || [];
  return word === "any" ? "" : word || "";
}

// The names of the parts, in the order of the book. Of too many, those with the
// most words of the question.
function partNames(parts, question) {
  const names = unique(parts.map(({ name }) => name).filter(Boolean));
  const asked = new Set(stemWords(question));
  const shared = (name) => stemWords(name).filter((stem) => asked.has(stem));
  const best = new Set(
    names
      .toSorted((a, b) => shared(b).length - shared(a).length)
      .slice(0, MAX_NAMES),
  );
  return names.filter((name) => best.has(name));
}

// Without numbers, which small models take for those of the chapters.
function partPrompt(question, names) {
  return `These are the names of the parts of a book, in order:
${names.map((name) => `- ${name}`).join("\n")}

A reader asks: "${question}"

Which part of the book is this about? Reply only with its name, exactly as it is in the list, or with "none" if it is not there.`;
}

// The pages of the part with that name, or of all of them if it is not the only
// one: every speech has its "Introduction". Models may leave out the number in
// front of a name.
function pagesOfPart(reply, parts) {
  const wanted = stemWords(reply).join(" ");
  if (!wanted) return [];
  const called = (fits) =>
    parts
      .filter(({ name }) => fits(stemWords(name).join(" ")))
      .flatMap(({ pages }) => pages);
  const exact = called((name) => name === wanted);
  if (exact.length || wanted === "none") return exact;
  return called((name) => name.endsWith(` ${wanted}`));
}

// The parts of a book, from its passages in reading order.
function partsOf(passages) {
  const parts = [];
  for (const passage of passages) {
    const name = passage.heading || "";
    if (parts[parts.length - 1]?.name !== name) parts.push({ name, pages: [] });
    parts[parts.length - 1].pages.push(passage);
  }
  return parts;
}

// The room is a number of passages and of characters. One passage always fits.
function thatFit(pages, room) {
  let chars = 0;
  const end = pages.findIndex(({ size }, index) => {
    chars += size;
    return index > 0 && (index >= room.passages || chars > room.chars);
  });
  return end < 0 ? pages : pages.slice(0, end);
}

// Pages from the ends of the last parts, or from the beginnings of the first
// ones, in reading order. A book with few parts gives more of each.
function pagesAt(place, parts, room) {
  const inOrder = (items) => (place === "last" ? items.toReversed() : items);
  const all = parts.reduce((sum, { pages }) => sum + pages.length, 0);
  let share = 0;
  let picked;
  let given;
  do {
    share += CHARS_OF_A_PART;
    picked = inOrder(parts).flatMap(({ pages }) => {
      let chars = 0;
      return inOrder(pages).filter(({ size }) => {
        chars += size;
        return chars - size < share;
      });
    });
    given = thatFit(picked, room);
  } while (given.length === picked.length && picked.length < all);
  return inOrder(given);
}

// Pages from the first to the last, at even distances when not all of them fit.
function pagesAcross(pages, room) {
  const chars = pages.reduce((sum, { size }) => sum + size, 0);
  if (pages.length <= room.passages && chars <= room.chars) return pages;
  const most = Math.max(
    1,
    Math.floor(Math.min(room.passages, (room.chars * pages.length) / chars)),
  );
  const step = (pages.length - 1) / Math.max(1, most - 1);
  return Array.from({ length: most }, (_, i) => pages[Math.round(i * step)]);
}

// What the model that answers is told about such pages, before them and after
// them. They stand last in the prompt, next to the question, because small
// models overlook them before other passages. What the model has to do stands
// next to the page that it needs: after them for the end, before them for the
// beginning. Nothing is written with each of them: small models copy that into
// the answer as if it were the source.
const PLACES = {
  last: {
    before:
      "The passages from here on are the last pages of each of the last parts of the book, in the order of the book. The last parts of a book are often not the work itself but pages added after it: about the author, acknowledgements, forewords, afterwords, notes or a table of contents. The work itself ends in the last part before them.",
    after:
      "These were the last pages of the last parts of the book. When you say how it ends, start with the last thing that happens in the work itself, and leave the added pages out.",
  },
  first: {
    before:
      "The passages from here on are the first pages of each of the first parts of the book, in the order of the book. The first parts of a book are often not the work itself but pages put before it: a title page, copyright, a dedication, a table of contents, forewords or an introduction. The work itself begins in the first part after them. When you say how it begins, start with the first thing that happens in the work itself, and leave the added pages out.",
    after: "",
  },
  part: {
    before:
      "The passages from here on are the part of the book that the question is about, in the order of the book. The first of them may begin with the end of the part before, which is not what the question is about.",
    after: "",
  },
};

module.exports = {
  PLACES,
  pagesAcross,
  pagesAt,
  pagesOfPart,
  partNames,
  partPrompt,
  partsOf,
  placeIn,
  placePrompt,
};
