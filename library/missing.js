"use strict";

// The text of a book that is in none of its passages.
//
// Up to Dive 5.0.16 a passage ended at its greatest length even in the middle
// of a paragraph, and the rest of that paragraph was lost.

// Text is missing when so many words in a row are nowhere in the passages. A
// single word may only be written in another way.
const RUN = 8;

// Words as numbers, the same number for the same word.
function wordNumbers() {
  const numbers = new Map();
  return (text) => {
    const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    return words.map((word) => {
      if (!numbers.has(word)) numbers.set(word, numbers.size + 1);
      return numbers.get(word);
    });
  };
}

// One number for every RUN words in a row. The largest books have millions, too
// many for a Set.
function runsOf(words) {
  const runs = new Uint32Array(Math.max(0, words.length - RUN + 1));
  for (let start = 0; start < runs.length; start += 1) {
    let hash = 0;
    for (let i = start; i < start + RUN; i += 1) {
      hash = Math.imul(hash ^ words[i], 0x9e3779b1);
      hash ^= hash >>> 15;
    }
    runs[start] = hash;
  }
  return runs;
}

function includes(sorted, value) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle] < value) low = middle + 1;
    else high = middle;
  }
  return sorted[low] === value;
}

// Those of `passages`, a book as it is cut now, that hold text which is missing
// from the ones in the library. `stored` gives the texts of these.
async function passagesWithMissingText(passages, stored) {
  const numbersOf = wordNumbers();
  const storedWords = [];
  for await (const { text } of stored) {
    for (const word of numbersOf(text)) storedWords.push(word);
  }
  const known = runsOf(storedWords).sort();
  const words = [];
  const ends = passages.map(({ text }) => {
    for (const word of numbersOf(text)) words.push(word);
    return words.length;
  });
  const runs = runsOf(words);
  let knownUntil = 0;
  let position = 0;
  return passages.filter((passage, index) => {
    let longest = 0;
    let missing = 0;
    for (; position < ends[index]; position += 1) {
      if (position < runs.length && includes(known, runs[position])) {
        knownUntil = position + RUN;
      }
      missing = position < knownUntil ? 0 : missing + 1;
      longest = Math.max(longest, missing);
    }
    return longest >= RUN;
  });
}

module.exports = { passagesWithMissingText };
