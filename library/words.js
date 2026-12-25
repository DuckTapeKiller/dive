"use strict";

// Words as the library search compares them.
//
// Passages and questions go through the same steps: accents and capitals are
// dropped, and so are plural endings and the last vowel. "Fascismo",
// "fascismos" and "fascism" all become "fascism", "historias" and "histories"
// become "histori", so a word often meets its cousin in a sister language
// without any list of translations.

const WORD = /[\p{L}\p{N}]+/gu;
const NAME_CONNECTORS = /\s*(?:[,;&/]|\s(?:y|e|and|et|und|with|con)\s)\s*/iu;

function foldText(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function splitWords(text) {
  return foldText(text).match(WORD) || [];
}

// Light on purpose: it only has to treat a passage and a question alike, and
// a harder cut would start joining words that mean different things.
function stemWord(word) {
  let stem = word;
  if (stem.length < 5) return stem;
  if (stem.endsWith("ies")) stem = `${stem.slice(0, -3)}i`;
  else if (stem.length > 5 && stem.endsWith("es")) stem = stem.slice(0, -2);
  else if (stem.endsWith("s") && !stem.endsWith("ss")) stem = stem.slice(0, -1);
  if (stem.length > 4) {
    const last = stem[stem.length - 1];
    if (last === "a" || last === "o" || last === "e") stem = stem.slice(0, -1);
    else if (last === "y") stem = `${stem.slice(0, -1)}i`;
  }
  return stem;
}

function stemWords(text) {
  return splitWords(text).map(stemWord);
}

// What the keyword index stores for a passage. The book's title stays out: a
// volume called "Complete Works" would otherwise put "complete" in every one of
// its passages.
function keywordText(heading, text) {
  return stemWords(`${heading || ""}\n${text || ""}`).join(" ");
}

// What a word is worth in a search: the fewer passages contain it, the more it
// says about those that do.
function rarity(frequency, passages) {
  if (!frequency) return 0;
  return Math.log(1 + (passages - frequency + 0.5) / (frequency + 0.5));
}

// Length of the longest run of matching blocks, counted as difflib does.
function matchingCharacters(a, b) {
  let bestLength = 0;
  let bestA = 0;
  let bestB = 0;
  let previous = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    const current = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] !== b[j - 1]) continue;
      current[j] = previous[j - 1] + 1;
      if (current[j] > bestLength) {
        bestLength = current[j];
        bestA = i - current[j];
        bestB = j - current[j];
      }
    }
    previous = current;
  }
  if (!bestLength) return 0;
  return (
    bestLength +
    matchingCharacters(a.slice(0, bestA), b.slice(0, bestB)) +
    matchingCharacters(a.slice(bestA + bestLength), b.slice(bestB + bestLength))
  );
}

// How far two words are the same name: 1 when identical, 0 when they are not
// the same, in between for spellings such as "Apollodorus" and "Apolodoro".
function sameName(a, b) {
  if (a === b) return 1;
  if (Math.min(a.length, b.length) < 5) return 0;
  if (Math.abs(a.length - b.length) > 3) return 0;
  if (a[0] !== b[0] && a.slice(-3) !== b.slice(-3)) return 0;
  const ratio = (2 * matchingCharacters(a, b)) / (a.length + b.length);
  return ratio >= 0.78 ? ratio : 0;
}

// The words of a name or a title that can identify it.
function nameWords(text) {
  return splitWords(text).filter((word) => word.length > 2);
}

// A title as people say it, without a subtitle, volume or translator: "Marilyn"
// for "Marilyn: A Biography".
function shortTitle(title) {
  const main = String(title || "").split(/[:;/([]|\s[-–—]\s|\.\s/u)[0];
  return nameWords(main).length ? main : String(title || "");
}

// The word each person in an author field is known by. A field can hold
// several people ("Karl Marx y Friedrich Engels"), a compound surname ("José
// Ortega y Gasset") or a surname first ("Jung, Carl Gustav").
function surnames(author) {
  const words = String(author || "")
    .replace(/\([^)]*\)/g, " ")
    .split(NAME_CONNECTORS)
    .map((part) => nameWords(part).pop())
    .filter(Boolean);
  return Array.from(new Set(words));
}

// What a text has between quotation marks. An apostrophe is not one: it comes
// after a letter, or has one on both sides.
const QUOTATION =
  /(?<![\p{L}\p{N}])(?:"([^"]+)"|“([^“”]+)”|„([^„“”]+)[“”]|«([^«»]+)»|[‘']((?:[^‘'’]|['’](?=\p{L}))+)['’])(?![\p{L}\p{N}])/gu;

function quotations(text) {
  return Array.from(text.matchAll(QUOTATION), (match) =>
    match.slice(1).find(Boolean),
  ).filter((quoted) => splitWords(quoted).length);
}

// How often a text writes each of these words with a capital inside its
// sentences, and how often it has it there at all. The first word of a
// sentence, a heading in capitals and a word after a quotation mark say nothing
// about it.
function capitalsInside(text, words) {
  const uses = new Map(words.map((word) => [word, { capitals: 0, total: 0 }]));
  for (const [found] of text.matchAll(
    /(?<=[\p{L}\p{N}][,;]?[^\S\r\n]+)[\p{L}\p{N}]+/gu,
  )) {
    const use = uses.get(foldText(found));
    if (!use || /^\p{Lu}{2}/u.test(found)) continue;
    use.total += 1;
    if (/^\p{Lu}/u.test(found)) use.capitals += 1;
  }
  return uses;
}

module.exports = {
  WORD,
  capitalsInside,
  foldText,
  keywordText,
  nameWords,
  quotations,
  rarity,
  sameName,
  shortTitle,
  splitWords,
  stemWord,
  stemWords,
  surnames,
};
