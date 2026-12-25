"use strict";

// What the chapter of a passage is called.
//
// A book's own table of contents knows best. A heading inside a chapter names
// what follows it, and in a text without a table of contents the headings and
// numbered titles ("Chapter 3") are all there is.
//
// A line in capitals names nothing. In 225 books that have a table of contents
// to compare with, such lines named less than a third of the text rightly: the
// others were dedications, signatures, letterheads and people shouting.

const HEADING = /^#{1,6}\s+(.{1,120})$/;
const ONLY_A_NUMBER = /^(?:\P{L}|[ivxlcdm])+$/iu;
const NUMBERED =
  /^(\p{L}{4,})\s+(\d{1,3}|[ivxlcdm]{1,8})(?:\s*[:.—–-]\s*.{1,90})?$/iu;
const FEWEST_IN_A_SERIES = 3;
// A name for nearly the whole book does not say where in it a passage is, and
// often belongs to the first pages only.
const MOST_OF_A_BOOK = 0.8;

// The title a paragraph is marked as: "# Title" in the text.
function markedTitle({ text }) {
  const heading = text.trim().match(HEADING);
  return heading ? heading[1].trim() : "";
}

// "Chapter 1", "Chapter 2", "Chapter 3"... in whatever language, where they
// stand at the beginning of a text and not one after another in a list.
function numberedTitles(paragraphs) {
  const numbered = paragraphs.map(({ text }) => {
    const [, word, number] = text.trim().match(NUMBERED) || [];
    return word && { word: word.toLowerCase(), number: number.toLowerCase() };
  });
  const series = new Map();
  numbered.forEach((title, index) => {
    if (!title) return;
    const inList = [numbered[index - 1], numbered[index + 1]].some(
      (neighbour) => neighbour?.word === title.word,
    );
    if (inList) return;
    if (!series.has(title.word)) series.set(title.word, []);
    series.get(title.word).push({ index, number: title.number });
  });
  const titles = new Set();
  for (const members of series.values()) {
    const numbers = new Set(members.map((member) => member.number));
    if (numbers.size < FEWEST_IN_A_SERIES) continue;
    for (const { index } of members) titles.add(index);
  }
  return titles;
}

function textUnder(paragraphs) {
  const sizes = new Map();
  for (const { chapter, text } of paragraphs) {
    sizes.set(chapter, (sizes.get(chapter) || 0) + text.length);
  }
  return Array.from(sizes).sort((a, b) => b[1] - a[1]);
}

// Whether a line is the title it stands below, or a part of it.
function saysTitle(text, title) {
  const words = (value) => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const said = words(text);
  const listed = new Set(words(title));
  return said.length > 0 && said.every((word) => listed.has(word));
}

// Gives every paragraph the name of the chapter it is in, "" when there is none,
// and says which of them begin a chapter or section and which are only titles.
//
// `contents` is what the table of contents of a book says, [{ line, title }],
// and empty for a book without one. Other texts have none at all.
function nameChapters(paragraphs, contents) {
  const listed = contents || [];
  const numbered = listed.length ? new Set() : numberedTitles(paragraphs);
  let next = 0;
  let listedTitle = "";
  let chapter = "";
  // Only titles so far: "3" and "The return" below "3. The return".
  let beginning = true;
  const named = paragraphs.map((paragraph, index) => {
    let begins = false;
    while (next < listed.length && listed[next].line <= paragraph.startLine) {
      listedTitle = listed[next].title;
      chapter = listedTitle;
      begins = true;
      beginning = true;
      next += 1;
    }
    const title =
      markedTitle(paragraph) ||
      (numbered.has(index) ? paragraph.text.trim() : "");
    const isTitle =
      Boolean(title) || (beginning && saysTitle(paragraph.text, listedTitle));
    if (title) {
      const saysLess = beginning || ONLY_A_NUMBER.test(title);
      if (!listedTitle || !saysLess) chapter = title;
      begins = true;
    }
    if (!isTitle) beginning = false;
    return { ...paragraph, chapter, begins, isTitle };
  });
  if (!contents) return named;
  const [[name, size] = ["", 0]] = textUnder(named);
  const total = named.reduce((sum, { text }) => sum + text.length, 0);
  if (!name || size < total * MOST_OF_A_BOOK) return named;
  return named.map((paragraph) =>
    paragraph.chapter === name ? { ...paragraph, chapter: "" } : paragraph,
  );
}

// A passage may reach into the next chapter. It is called after the one that
// most of it is in.
function chapterOf(paragraphs) {
  return textUnder(paragraphs)[0]?.[0] || "";
}

module.exports = { chapterOf, nameChapters };
