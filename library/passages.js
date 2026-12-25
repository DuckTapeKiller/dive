"use strict";

// Cutting text where a reader would pause.
//
// Used twice: to cut a book into the passages the library stores, and to cut a
// stored passage into the short stretches the search reads closely. Nothing is
// dropped and nothing is repeated: the pieces together are the text.

const SENTENCE_END = /[.!?…]+["'»”’)\]]*\s+/g;

// Where to end a piece that starts at `start`: the sentence end closest to
// `ideal` characters on, or failing that a semicolon, a comma or a space.
function pieceEnd(text, ends, start, ideal, max) {
  const wanted = start + Math.min(ideal, max);
  let best = -1;
  for (const end of ends) {
    if (end <= start + max * 0.25) continue;
    if (end > start + max) break;
    if (best < 0 || Math.abs(end - wanted) < Math.abs(best - wanted)) {
      best = end;
    }
  }
  if (best > 0) return best;
  const window = text.slice(start, start + max);
  const clause = Math.max(window.lastIndexOf("; "), window.lastIndexOf(", "));
  if (clause > max * 0.4) return start + clause + 2;
  const space = window.lastIndexOf(" ");
  return start + (space > 0 ? space + 1 : max);
}

// A paragraph as pieces of at most `max` characters, of similar length.
function splitLong(rawText, max) {
  const text = String(rawText || "").trim();
  if (!text) return [];
  if (text.length <= max) return [text];
  const ends = Array.from(
    text.matchAll(SENTENCE_END),
    (match) => match.index + match[0].length,
  );
  const ideal = text.length / Math.ceil(text.length / max);
  const pieces = [];
  let start = 0;
  while (text.length - start > max) {
    const end = pieceEnd(text, ends, start, ideal, max);
    pieces.push(text.slice(start, end).trim());
    start = end;
  }
  pieces.push(text.slice(start).trim());
  return pieces.filter(Boolean);
}

// A book as passages of at most `max` characters. Whole paragraphs stay
// together when they fit, and a paragraph that does not is cut between
// sentences. A new chapter or section starts a new passage; a line that only
// looks like a title, such as the name of a speaker in a play, does when the
// passage is already half full.
//
// The paragraphs come from nameChapters().
function buildPassages(paragraphs, { max, min, looksLikeTitle }) {
  const passages = [];
  let current = [];
  let size = 0;
  let onlyTitles = true;

  const flush = () => {
    if (!current.length) return;
    const text = current.map((piece) => piece.text).join("\n\n");
    const { startLine } = current[0];
    // Titles that follow each other open the same passage. The last one names it.
    const { endLine, chapter } = current[current.length - 1];
    const last = passages[passages.length - 1];
    // A scrap is read better together with what comes before it.
    if (
      text.length < min &&
      last?.heading === chapter &&
      last.text.length + text.length + 2 <= max
    ) {
      last.text += `\n\n${text}`;
      last.endLine = endLine;
    } else {
      passages.push({ heading: chapter, text, startLine, endLine });
    }
    current = [];
    size = 0;
    onlyTitles = true;
  };

  for (const paragraph of paragraphs) {
    const mayBeTitle = paragraph.isTitle || looksLikeTitle(paragraph);
    if (!onlyTitles && (paragraph.begins || (mayBeTitle && size >= max / 2))) {
      flush();
    }
    for (const text of splitLong(paragraph.text, max)) {
      if (current.length && size + text.length + 2 > max) flush();
      current.push({ ...paragraph, text });
      size += text.length + (current.length > 1 ? 2 : 0);
    }
    if (!mayBeTitle) onlyTitles = false;
  }
  flush();
  return passages;
}

// A passage as stretches of at most `max` characters. Short paragraphs are
// joined, so that a line of dialogue is read together with its neighbours.
function splitStretches(text, max) {
  const stretches = [];
  let current = "";
  for (const paragraph of String(text || "").split(/\n+/)) {
    for (const piece of splitLong(paragraph, max)) {
      if (current && current.length + 1 + piece.length > max) {
        stretches.push(current);
        current = "";
      }
      current = current ? `${current} ${piece}` : piece;
    }
  }
  if (current) stretches.push(current);
  return stretches;
}

module.exports = { buildPassages, splitLong, splitStretches };
