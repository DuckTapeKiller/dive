"use strict";

// Finds the passages that answer a question, whatever language either is in.
//
//  1. The question is put into the library's main languages by the chat model,
//     so that each passage is compared with a question in its own language.
//  2. Authors and works the question names are recognised.
//  3. The library is searched by meaning and by words in every one of those
//     languages, and once more inside the named books, this time without the
//     name: in a book by Jung, "Jung" says nothing about fascism.
//  4. Every candidate is scored on the same few signals.
//  5. The best are read again in short stretches. The stored vector of a long
//     passage only covers its beginning and its end.
//  6. With a reranker, the best of these are read by it as well.
//  7. Repeated text is dropped and one book is kept from crowding out others.
//     After the first places, passages with words that a right answer probably
//     has are preferred.
//  8. When the question is about the end of a book, its beginning or one of its
//     chapters, pages from there come first.
//
// Nothing here knows about particular words, authors or books. What a word is
// worth comes from how rare it is in the library and how close it is to the
// meaning of the question.

const {
  WORD,
  capitalsInside,
  foldText,
  nameWords,
  quotations,
  rarity,
  sameName,
  shortTitle,
  splitWords,
  stemWord,
  stemWords,
  surnames,
} = require("./words");
const { splitStretches } = require("./passages");
const {
  pagesAcross,
  pagesAt,
  pagesOfPart,
  partNames,
  partPrompt,
  partsOf,
  placeIn,
  placePrompt,
} = require("./place");

const LANGUAGE_CODES = {
  English: "en",
  Spanish: "es",
  French: "fr",
  Portuguese: "pt",
  Italian: "it",
  German: "de",
};
// A language counts as one of the library's when it has this share of the
// passages, up to this many languages.
const MAIN_LANGUAGE_SHARE = 0.03;
const MAX_LANGUAGES = 3;
// Long enough for a model that has to be loaded first. The answer would have to
// wait for that anyway.
const MODEL_TIMEOUT_MS = 60000;

// A longer message holds a text that the reader has pasted or attached. The
// question is looked for in this much of either end of it.
const LONG_MESSAGE = 600;
const MESSAGE_END = 700;

const LIBRARY_DEPTH = 300;
const NAMED_BOOKS_DEPTH = 200;
const PASTED_TEXT_DEPTH = 10;
// Passages read to find a quotation, and how many at a time.
const QUOTATION_DEPTH = 6000;
const READ_AT_ONCE = 500;
// What a word is worth that one passage in seven has. Such words ("says",
// "means", "about") tell nothing by themselves.
const PLAIN_WORD = 2;
// A question is about a book or a quotation when that is more than half of what
// it says, and from the second share on it asks for nothing else.
const ABOUT_IT = [0.5, 0.6];
const MAX_CANDIDATES = 300;
// Rank whose closeness to the question stands for "nothing special".
const LEVEL_RANK = 200;
const RANK_CONSTANT = 60;
// How much of the list the pages from the place that is asked about take up.
const PLACE_SHARE = 2 / 3;

const SECOND_READING = 40;
const STRETCH_CHARS = 700;
// How much the model is given of the passages after the first ones: what is
// closest to the question and what stands around it. Small models lose the
// answer in a long text. Shortening the first ones too loses the sentence that
// answers in one question out of eight; this way none was lost.
const EXTRACT_CHARS = 1400;
// How many of the best a reranker reads, and what its marks count.
const MARKED = 20;
const MARK_WEIGHT = 0.5;
// The words a right answer probably has decide about the places after the first
// ones, which belong to the passages closest to the question. Measured: on every
// place they push the one right passage down, on these they do no harm.
const FIRST_SHARE = 1 / 3;
const EXPECTED_WEIGHT = 0.5;
const EXPECTED_TIMEOUT_MS = 15000;
const EMBED_BATCH = 32;
const REMEMBERED_TEXTS = 2000;

// A word in more than this share of the passages, and in more than this many,
// is not worth looking up.
const COMMON_WORD_SHARE = 0.15;
const COMMON_WORD_PASSAGES = 2000;
// Words at least this close to the question's meaning, relative to the closest
// one, are its subject.
const SUBJECT_SHARE = 0.4;
const FULL_IMPORTANCE_SHARE = 0.5;
// A question can be a pasted page. Beyond these it adds time, not meaning.
const MAX_QUESTION_WORDS = 100;
const MAX_LOOKED_UP_WORDS = 40;
// Passages in one language needed to say what is usual in it.
const ENOUGH_TO_COMPARE = 5;

// How far a name must stand out from the other names in the library before the
// question is taken to be about it, in standard deviations.
const NAME_SAMPLE = 160;
const AUTHOR_CLOSENESS = 4.5;
const TITLE_CLOSENESS = 4;
const ONE_WORD_TITLE_CLOSENESS = 5;
const TITLE_SHARE = 0.75;
const MAX_NAME_CHECKS = 60;
// Times a language must use a word before it is known how it is written there.
const ENOUGH_USES = 5;
// Used until the library has enough names to measure these itself.
const TYPICAL_NAME_LEVEL = { mean: 0.12, spread: 0.035 };

// What each signal is worth, set on 240 questions with one right passage and
// 26 broad ones graded by hand, and always checked on questions left out.
// Every signal is measured against the question's own level, so the weights do
// not depend on the embedding model or on the size of the library.
const FIRST_WEIGHTS = {
  ranks: 30,
  meaning: 0.38,
  meaningOther: 0.14,
  coverage: 5,
  byAuthor: 1.4,
  aboutAuthor: 1.2,
  inTitle: 0.65,
  saysSubject: 2,
  capitals: -5.2,
  // A question that asks little else is about its quotation, or about the book
  // whose title it gives.
  quoted: 16,
  itself: 4,
  // Not measured but decided: the pasted text itself comes first.
  pasted: 100,
};
// Once a passage has been read in stretches, its stored vector adds nothing.
const SECOND_WEIGHTS = {
  ranks: 20,
  stretch: 0.32,
  stretches: 0.25,
  stretchOther: 0.09,
  coverage: 3.2,
  byAuthor: 2,
  aboutAuthor: 1.3,
  inTitle: 0.8,
  saysSubject: 2,
  capitals: -4.6,
  quoted: 16,
  itself: 4,
  pasted: 100,
};
// What another passage of a book that already has one costs, on that scale.
const SAME_BOOK_COST = 0.2;

function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

function unit(vector) {
  const length = Math.sqrt(dot(vector, vector)) || 1;
  return vector.map((value) => value / length);
}

// Closeness of a stored vector, which may be held in whole numbers, to a unit
// vector.
function closenessTo(stored, vector) {
  if (!stored || stored.length !== vector.length) return null;
  return dot(stored, vector) / (Math.sqrt(dot(stored, stored)) || 1);
}

function addVectors(a, b) {
  return a.map((value, index) => value + b[index]);
}

function unique(values) {
  return Array.from(new Set(values));
}

function largest(values, fallback = 0) {
  let best = fallback;
  for (const value of values) if (value > best) best = value;
  return best;
}

function average(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function parseVersions(reply, codes) {
  const text = String(reply || "");
  const found = {};
  try {
    const parsed = JSON.parse(
      text.slice(text.indexOf("{")).match(/\{.*\}/s)[0],
    );
    for (const code of codes) found[code] = parsed[code];
  } catch {
    // Small models sometimes break the JSON; the pairs are still readable.
    for (const code of codes) {
      const pair = text.match(
        new RegExp(`"${code}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`),
      );
      if (pair) found[code] = pair[1].replace(/\\(.)/g, "$1");
    }
  }
  for (const code of codes) {
    if (typeof found[code] !== "string" || !found[code].trim()) {
      delete found[code];
    }
  }
  return found;
}

function endsOf(message) {
  if (message.length <= 2 * MESSAGE_END) return message;
  const [start, end] = [MESSAGE_END, -MESSAGE_END];
  return `${message.slice(0, start)}\n[...]\n${message.slice(end)}`;
}

function longMessagePrompt(message) {
  return `A reader sent this message:\n"""\n${endsOf(message)}\n"""\n\nThe reader's own question or request is the very first or the very last thing in it. The rest is a text that the reader pasted. Say in one short sentence, with names, what that text is about. Then copy the reader's own question or request word by word. Reply only with JSON: {"about": "...", "question": "..."}`;
}

function translationPrompt(question, languages) {
  const ordered = languages.slice().sort();
  const names = ordered.join(" and in ");
  const shape = ordered
    .map((language) => `"${LANGUAGE_CODES[language]}": "..."`)
    .join(", ");
  return `Write this question in ${names}. Fix spelling mistakes. Reply only with JSON: {${shape}}\n\nQuestion: ${question}`;
}

// A book can answer a question without any of its words. The model that will
// answer knows some of those it may use instead.
function expectedWordsPrompt(question, languages) {
  const [first, ...others] = languages.slice().sort();
  const lines = [
    `${first}: up to 10 single words or names, separated by commas`,
    ...others.map((language) => `${language}: the same in ${language}`),
  ];
  const count = ["one line", "two lines", "three lines"][lines.length - 1];
  return `Question: ${question}\n\nWhich names and words would a correct answer in a book contain that the question does not? Reply with ${count} and nothing else:\n${lines.join("\n")}`;
}

// "And of religion?" or "What else does this book say?" say nothing by
// themselves, and neither does "Who wrote this?" under a pasted text. Small
// models complete a question or translate it well, but not both at once. They
// keep to the language it was asked in only when that is named, and told that
// they may copy a question, they copy most of them.
//   earlier   what was said before it: { questions, answer, book }
//   about     what the text that came with it is about
function followUpPrompt(question, { earlier, about }, language) {
  const { title, author } = earlier?.book || {};
  const book = title
    ? ` (mostly from the book “${title}”${author ? ` by ${author}` : ""})`
    : "";
  const before = [];
  if (earlier?.questions?.length) {
    before.push(`A reader asked: "${earlier.questions.join(" ")}"`);
    if (earlier.answer) {
      before.push(`The answer${book} began: "${earlier.answer}"`);
    }
  }
  if (about) before.push(`A reader showed somebody this text: "${about}"`);
  return `${before.join("\n")}\nThen the reader asked: "${question}"\n\nSomebody who has not read any of this must be able to understand the last question. Write it again as one question in ${language || "its own language"}. Keep its words, but say by name who and what it is about and what the reader wants to know, instead of words such as "it", "that", "${about ? "this text" : "the book"}" or "the author". Reply only with the question.`;
}

// Runs `work` with a signal that stops it when the time is up or the reader
// gives up, so that a slow model is not left writing while it is needed for the
// answer.
async function withTimeout(work, milliseconds, stopped) {
  stopped?.throwIfAborted();
  const controller = new AbortController();
  let timer = null;
  try {
    return await Promise.race([
      // Before the work, which may be stopped while it starts.
      new Promise((_resolve, reject) => {
        const stop = (reason) => {
          reject(reason);
          controller.abort();
        };
        timer = setTimeout(
          () => stop(new Error("the model took too long")),
          milliseconds,
        );
        stopped?.addEventListener("abort", () => stop(stopped.reason));
      }),
      (async () => work(controller.signal))(),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// A reply without what a reasoning model thought first.
function withoutThought(reply) {
  return String(reply || "").replace(
    /^\s*<(think|thought)>[\s\S]*?(<\/\1>|$)/i,
    "",
  );
}

// What a long message asks and, in a sentence, what the text in it is about.
// Without the model both ends of it are the question.
async function ownQuestion({ message, complete, stopped }) {
  if (message.length <= LONG_MESSAGE) return { question: message };
  const unread = { question: endsOf(message) };
  if (typeof complete !== "function") return unread;
  const prompt = [{ role: "user", content: longMessagePrompt(message) }];
  try {
    const reply = await withTimeout(
      (signal) => complete(prompt, { signal }),
      MODEL_TIMEOUT_MS,
      stopped,
    );
    const found = parseVersions(withoutThought(reply), ["question", "about"]);
    return found.question ? found : unread;
  } catch (error) {
    stopped?.throwIfAborted();
    console.warn(
      `[library] the question could not be told from the text around it: ${error.message}`,
    );
    return unread;
  }
}

// Reads texts with `read` and keeps what it gives, for the questions to come:
// questions about one subject keep finding the same passages.
function remember(read) {
  const known = new Map();
  return async (config, texts) => {
    const { ollamaBaseUrl, model, dimensions } = config.embedding || {};
    const key = (text) => [ollamaBaseUrl, model, dimensions, text].join("|");
    const found = new Map(texts.map((text) => [text, known.get(key(text))]));
    const unread = Array.from(found.keys()).filter((text) => !found.get(text));
    (await read(config, unread)).forEach((vectors, i) => {
      found.set(unread[i], vectors);
      known.set(key(unread[i]), vectors);
    });
    for (const old of known.keys()) {
      if (known.size <= REMEMBERED_TEXTS) break;
      known.delete(old);
    }
    return texts.map((text) => found.get(text));
  };
}

// The version that says the question in the words it was asked in, for
// questions too short to tell their language ("Nietzsche morality"). Of two
// that share as many stems, "poeta latino" and "Latin poet", it is the one that
// has the very words. With `alone`, none when that does not tell them apart.
function versionAsAsked(question, versions, { alone = false } = {}) {
  const sharedBy = (split) => {
    const asked = new Set(split(question));
    return (text) =>
      new Set(split(text).filter((word) => asked.has(word))).size;
  };
  const [stems, words] = [stemWords, splitWords].map(sharedBy);
  const [first, second] = Object.entries(versions)
    .map(([language, text]) => ({
      language,
      shared: stems(text),
      exact: words(text),
    }))
    .sort((a, b) => b.shared - a.shared || b.exact - a.exact);
  if (!first?.shared || first.shared < stems(question) / 2) return "";
  const isTie = second?.shared === first.shared && second.exact === first.exact;
  return alone && isTie ? "" : first.language;
}

// The language a question is asked in. Its own words tell it better than the
// names and titles in it, which can be in any language.
function languageAsked({ question, asked, versions, called, detectLanguage }) {
  const { rest } = takeOut(question, called);
  return (
    detectLanguage(rest) ||
    asked ||
    versionAsAsked(rest, versions, { alone: true })
  );
}

// Whether a question mixes languages ("What does it mean que Dios ha muerto?"):
// some of its words are in one version only, and some in another one only.
function mixesLanguages(question, versions) {
  const asked = new Set(stemWords(question));
  const said = Object.values(versions).map((text) => new Set(stemWords(text)));
  const onlyIn = (mine) =>
    Array.from(asked).filter((stem) =>
      said.every((stems) => stems.has(stem) === (stems === mine)),
    );
  return said.filter((stems) => onlyIn(stems).length > 1).length > 1;
}

// The model's spelling of a word the reader mistyped: one that no passage of the
// library has, and that is spelt almost like one in the model's text. A rare
// name that the model "corrects" is in the library, and stays.
function spelledRight(word, text, counts) {
  const isKnown = (other) => counts?.get(stemWord(foldText(other))) > 0;
  if (!counts || isKnown(word)) return "";
  let best = "";
  let most = 0;
  for (const other of text.match(WORD) || []) {
    const same = isKnown(other) ? sameName(foldText(word), foldText(other)) : 0;
    if (same > most) {
      best = other;
      most = same;
    }
  }
  return best;
}

// The words of a question that are in none of its versions. Short ones ("and",
// "her") are gone for a reason.
function lostWords(question, versions, counts) {
  const made = Object.values(versions).join(" ");
  const kept = new Set(stemWords(made));
  return splitWords(question).filter(
    (word) =>
      word.length > 3 &&
      !kept.has(stemWord(word)) &&
      !spelledRight(word, made, counts),
  );
}

// The question in each of the library's languages, keyed by language.
// `earlier` and `about` are those of followUpPrompt.
async function questionVersions({
  question,
  asked,
  languages,
  complete,
  earlier,
  about = "",
  detectLanguage = () => null,
  countWords = () => null,
  stopped,
}) {
  const main = asked || languages[0] || "English";
  const wanted = unique([main, ...languages]).filter(
    (language) => LANGUAGE_CODES[language],
  );
  if (typeof complete !== "function") return { [main]: question };
  const usable = (text, source) =>
    text && text.length <= 200 + source.length * 4;
  const made = { full: question, written: {} };
  const askModel = async (signal) => {
    const ask = async (prompt) =>
      withoutThought(
        await complete([{ role: "user", content: prompt }], { signal }),
      );
    const translate = async (text, into) =>
      parseVersions(
        await ask(translationPrompt(text, into)),
        into.map((language) => LANGUAGE_CODES[language]),
      );
    const before = earlier?.questions || [];
    if (before.length || about) {
      const reply = (
        await ask(followUpPrompt(question, { earlier, about }, asked))
      )
        .replace(/\s+/g, " ")
        .replace(/^[\s"“”«»]+|[\s"“”«»]+$/g, "");
      if (usable(reply, [question, about, ...before].join(" "))) {
        made.full = reply;
      }
    }
    if (wanted.length < 2) return;
    made.written = await translate(made.full, wanted);
    // Asked for two languages at once, a small model may put its corrections of
    // a hastily typed question where the translation should be.
    for (const language of wanted) {
      const code = LANGUAGE_CODES[language];
      const text = made.written[code];
      const isIn = text && (detectLanguage(text) || language);
      if (!isIn || isIn === language || language === asked) continue;
      made.written[code] = (await translate(text, [language]))[code];
    }
  };
  try {
    await withTimeout(askModel, MODEL_TIMEOUT_MS, stopped);
  } catch (error) {
    stopped?.throwIfAborted();
    console.warn(
      `[library] the question could not be translated, searching with it as it is: ${error.message}`,
    );
  }
  const { full, written } = made;
  const versions = {};
  for (const language of wanted) {
    const text = written[LANGUAGE_CODES[language]]?.trim();
    if (usable(text, full)) versions[language] = text;
  }
  const counts = await countWords(
    unique(stemWords([question, full, ...Object.values(versions)].join(" "))),
  );
  // The reader's own words are kept: a small model "corrects" rare names, also
  // while it completes a question. That may come back in another language than
  // the one it was asked in. A question that mixes languages is in none.
  const fullIn = versionAsAsked(full, versions);
  const own = full === question ? asked || fullIn : fullIn || asked;
  if (own && !mixesLanguages(full, versions)) {
    const text = versions[own] || "";
    versions[own] = full.replace(
      WORD,
      (word) => spelledRight(word, text, counts) || word,
    );
  }
  if (!Object.keys(versions).length) versions[main] = full;
  const closest = [
    asked,
    versionAsAsked(question, versions),
    main,
    ...Object.keys(versions),
  ].find((language) => versions[language]);
  versions[closest] = [
    versions[closest],
    ...lostWords(question, versions, counts),
  ].join(" ");
  return versions;
}

// Name words of every author and title, ready to be looked up from the words
// of a question.
function buildNameIndex(files) {
  const authors = [];
  const byName = new Map();
  for (const file of files) {
    const name = String(file.author || "").trim();
    if (!name) continue;
    if (!byName.has(name)) {
      byName.set(name, authors.length);
      authors.push({
        label: name,
        words: nameWords(name),
        forms: [nameWords(name)],
        surnames: surnames(name),
        files: [],
      });
    }
    authors[byName.get(name)].files.push(file.id);
  }
  const titles = files.map((file) => ({
    label: [file.author, file.title].filter(Boolean).join(" — "),
    words: nameWords(file.title),
    forms: [file.title, shortTitle(file.title)].map(nameWords),
    files: [file.id],
    file,
  }));
  const index = (items) => {
    const where = new Map();
    items.forEach((item, position) => {
      for (const word of new Set(item.words)) {
        if (!where.has(word)) where.set(word, []);
        where.get(word).push(position);
      }
    });
    return where;
  };
  return {
    authors,
    titles,
    authorWords: index(authors),
    titleWords: index(titles),
  };
}

function spreadSample(items, size) {
  if (items.length <= size) return items;
  const step = items.length / size;
  return Array.from({ length: size }, (_v, i) => items[Math.floor(i * step)]);
}

// How close names in general are to the question. Small libraries lean on the
// typical values.
function nameLevel(closeness) {
  const count = closeness.length;
  const trust = count / (count + 20);
  if (!count) return TYPICAL_NAME_LEVEL;
  const mean = closeness.reduce((sum, value) => sum + value, 0) / count;
  const variance =
    closeness.reduce((sum, value) => sum + (value - mean) ** 2, 0) / count;
  return {
    mean: trust * mean + (1 - trust) * TYPICAL_NAME_LEVEL.mean,
    spread: Math.max(
      0.005,
      trust * Math.sqrt(variance) + (1 - trust) * TYPICAL_NAME_LEVEL.spread,
    ),
  };
}

// The items whose words appear in the question, with the share of each name
// that is there, rare words counting more. Of a title the short form is enough.
function matchNames(items, where, asked) {
  const matches = new Map();
  for (const [word, positions] of where) {
    let best = 0;
    let from = "";
    for (const askedWord of asked) {
      const same = sameName(askedWord, word);
      if (same > best) {
        best = same;
        from = askedWord;
      }
    }
    if (!best) continue;
    for (const position of positions) {
      if (!matches.has(position)) matches.set(position, new Map());
      matches.get(position).set(word, { same: best, from });
    }
  }
  const weight = (word) =>
    Math.log(1 + items.length / (where.get(word)?.length || 1));
  return Array.from(matches, ([position, found]) => {
    const item = items[position];
    const shareOf = (words) => {
      let total = 0;
      let said = 0;
      for (const word of new Set(words)) {
        total += weight(word);
        said += weight(word) * (found.get(word)?.same || 0);
      }
      return said / (total || 1);
    };
    return { item, found, share: largest(item.forms.map(shareOf)) };
  });
}

// Longest stretch of a title's words that stand together in a question, small
// words allowed in between.
function wordsTogether(titleWordList, question) {
  const words = splitWords(question);
  let best = 0;
  words.forEach((word, start) => {
    let place = titleWordList.indexOf(word);
    if (place < 0) return;
    let count = 1;
    for (let i = start + 1; i < words.length && i - start < 12; i += 1) {
      const next = titleWordList.indexOf(words[i], place + 1);
      if (next >= 0) {
        place = next;
        count += 1;
      } else if (words[i].length > 3) {
        break;
      }
    }
    best = Math.max(best, count);
  });
  return best;
}

// Takes some words out of a text, with the small ones between them. What is
// left is the rest.
function takeOut(text, words) {
  const taken = [];
  const rest = [];
  let between = null;
  for (const piece of text.split(/\s+/)) {
    const said = splitWords(piece);
    const isSmall = said.every((word) => word.length < 3);
    if (
      said.some((word) => words.has(word)) &&
      said.every((word) => words.has(word) || word.length < 3)
    ) {
      taken.push(...(between || []), piece);
      between = [];
    } else if (between && isSmall) {
      between.push(piece);
    } else {
      rest.push(...(between || []), piece);
      between = null;
    }
  }
  rest.push(...(between || []));
  return { text, taken: taken.join(" "), rest: rest.join(" ").trim() };
}

// How much of what a text means is in the part taken out of it, given the
// vectors of the three: the text is seen as a mixture of that part and the rest.
function shareOfMeaning(text, taken, rest) {
  const alike = dot(taken, rest);
  const mine = Math.max(0, dot(text, taken) - alike * dot(text, rest));
  const others = Math.max(0, dot(text, rest) - alike * dot(text, taken));
  return mine / (mine + others || 1);
}

// How far a text with that share is about it and asks little else.
function isAbout(share) {
  const [from, to] = ABOUT_IT;
  return Math.min(1, Math.max(0, (share - from) / (to - from)));
}

// «El pasajero» is not «Pasajes» when there is a book of that very title.
function closestTitles(works) {
  const words = works.map((match) => Array.from(match.found.values()));
  const exact = new Set(
    words.flat().flatMap(({ same, from }) => (same === 1 ? [from] : [])),
  );
  return works.filter((_match, i) =>
    words[i].every(({ same, from }) => same === 1 || !exact.has(from)),
  );
}

function startsWithCapital(text) {
  return /^\P{L}*\p{Lu}/u.test(text);
}

// Whether a text writes a title as one: "what is Nausea about?" asks about a
// book, "what is nausea?" may not.
function writesTitle(text, title) {
  const words = splitWords(title);
  const capitals = capitalsInside(text, words);
  return (
    words.some((word) => capitals.get(word).capitals) ||
    quotations(text).some((quoted) => {
      const said = splitWords(quoted);
      return startsWithCapital(quoted) && words.every((w) => said.includes(w));
    })
  );
}

// Whether a text speaks of a title and not just says the same words: "in The
// Road", but neither "on the road" nor "The road was empty".
function givesTitle(text, title) {
  const wanted = splitWords(title);
  const words = Array.from(text.matchAll(WORD));
  return words.some((first, i) => {
    if (foldText(first[0]) !== wanted[0]) return false;
    const said = words.slice(i, i + wanted.length).map(([word]) => word);
    if (!wanted.every((word, k) => word === foldText(said[k] || ""))) {
      return false;
    }
    return (
      said.slice(1).some(startsWithCapital) ||
      (startsWithCapital(said[0]) &&
        !/(^|[.!?…:\n])[^\p{L}\p{N}]*$/u.test(
          text.slice(Math.max(0, first.index - 20), first.index),
        ))
    );
  });
}

// How many words a title has if a text says all of it, small words included,
// and 0 if it does not.
function wordsOfTitle(text, title) {
  const wanted = splitWords(title);
  const said = splitWords(text);
  const isSaid = said.some((_word, i) =>
    wanted.every((word, k) => word === said[i + k]),
  );
  return isSaid ? wanted.length : 0;
}

// The books by and about the authors a question names, and the works it names.
// An author given together with a book says which book it is, so the author's
// other books are not named then.
//   titles  each of those works: the words that name it and its author in the
//           question, its title, the stems of its author's surnames, and
//           whether the question gives the author too or writes it as a title
//   parts   the words of the question that are names of people
//   words   those and the words of titles of more than one word
//   called  every word that is part of a name or a title
function namedBooks(names, authors, works, texts) {
  const said = (matches) =>
    matches.flatMap((match) =>
      Array.from(match.found.values(), (found) => found.from),
    );
  const files = (matches) =>
    new Set(matches.flatMap((match) => match.item.files));
  const inTitle = files(works);
  const known = new Set(authors.flatMap((match) => match.item.surnames));
  const aboutAuthor = new Set(
    names.titles
      .filter((title) => title.words.some((word) => known.has(word)))
      .flatMap((title) => title.files)
      .filter((id) => !files(authors).has(id)),
  );
  const parts = new Set(said(authors));
  const byAuthor = files(authors);
  const titles = works.map((match) => {
    const { id, author } = match.item.file;
    const title = shortTitle(match.item.file.title);
    const by = authors.filter(({ item }) => item.files.includes(id));
    const isWritten = texts.some((text) => writesTitle(text, title));
    if (isWritten) {
      by.flatMap(({ item }) => item.files)
        .filter((file) => !inTitle.has(file))
        .forEach((file) => byAuthor.delete(file));
    }
    return {
      id,
      words: new Set(said([match, ...by])),
      title,
      author: surnames(author).map(stemWord),
      isTitle: by.length > 0 || isWritten,
    };
  });
  return {
    byAuthor,
    aboutAuthor,
    inTitle,
    titles,
    named: new Set([...byAuthor, ...aboutAuthor, ...inTitle]),
    parts,
    words: new Set([
      ...parts,
      ...said(works.filter((match) => match.together >= 2)),
    ]),
    called: new Set([...parts, ...said(works)]),
  };
}

// `texts` are the reader's own words and what the model made of them, which may
// have a title in another form.
function titlesInQuestion(names, asked, texts) {
  return matchNames(names.titles, names.titleWords, asked)
    .filter((match) => match.share >= TITLE_SHARE)
    .map((match) => ({
      ...match,
      together: largest(
        texts.map((text) => wordsTogether(match.item.words, text)),
      ),
    }));
}

function questionWords(text) {
  return unique(
    text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) || [],
  ).slice(0, MAX_QUESTION_WORDS);
}

// The words that may be names.
function askedNames(texts) {
  return unique(texts.flatMap(questionWords).flatMap(nameWords));
}

// How much of what the question says is in a passage, its subject and rare
// words counting more. In a book the question names, the name counts as said:
// the book is by or about that person.
function coverage(words, wanted, given) {
  const said = new Set(words);
  let total = 0;
  let covered = 0;
  for (const [word, weight] of wanted) {
    total += weight;
    if (said.has(word) || given.has(word)) covered += weight;
  }
  return covered / (total || 1);
}

// What a word tells beyond a plain one, among the passages in its language: in
// a library that is mostly Spanish every English word is rare.
function telling({ passages, languages }, counts, language, stem) {
  const among = passages * (languages[language] || 1);
  return Math.max(0, rarity(counts?.get(stem) || 0, among) - PLAIN_WORD);
}

// Share of the words that start with a capital. Notes, reading lists, indexes
// and lists of names have many; running prose has few.
function capitalShare(text) {
  const words = text.match(/\p{L}[\p{L}\p{N}]+/gu) || [];
  if (!words.length) return 0;
  return words.filter((word) => /^\p{Lu}/u.test(word)).length / words.length;
}

function middle(values) {
  return values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

// Leaves in `capitals` how far each passage is from what is usual in its
// language: German writes every noun with a capital.
function compareCapitals(candidates) {
  const byLanguage = new Map();
  for (const { language, signals } of candidates) {
    if (!byLanguage.has(language)) byLanguage.set(language, []);
    byLanguage.get(language).push(signals.capitals);
  }
  const overall = middle(candidates.map(({ signals }) => signals.capitals));
  const usual = new Map(
    Array.from(byLanguage, ([language, shares]) => [
      language,
      shares.length >= ENOUGH_TO_COMPARE ? middle(shares) : overall,
    ]),
  );
  for (const { language, signals } of candidates) {
    signals.capitals -= usual.get(language);
  }
}

function byScore(a, b) {
  return b.score - a.score || a.chunkId - b.chunkId;
}

function weigh(signals, weights) {
  let score = 0;
  for (const [name, weight] of Object.entries(weights)) {
    score += weight * (signals[name] || 0);
  }
  return score;
}

function shingles(words) {
  const found = new Set();
  for (let i = 0; i + 5 <= words.length; i += 1) {
    found.add(words.slice(i, i + 5).join(" "));
  }
  return found;
}

function repeats(a, b) {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (!small.size) return false;
  let shared = 0;
  for (const item of small) if (large.has(item)) shared += 1;
  return shared > small.size / 2;
}

// Drops passages that mostly repeat a better one: the same text in another
// edition, or the overlap between neighbours.
function withoutRepeats(ranked, limit) {
  const kept = [];
  for (const candidate of ranked) {
    if (kept.length >= limit) break;
    if (!candidate.shingles) candidate.shingles = shingles(candidate.words);
    if (kept.some((other) => repeats(candidate.shingles, other.shingles))) {
      continue;
    }
    kept.push(candidate);
  }
  return kept;
}

// The final list. Each passage a book already has makes its next one a little
// less wanted, so that a second opinion can come in when it is almost as good.
function pickPassages(ranked, limit) {
  const left = ranked.slice();
  const picked = [];
  const perBook = new Map();
  const first = Math.ceil(limit * FIRST_SHARE);
  while (left.length && picked.length < limit) {
    let best = 0;
    let bestScore = -Infinity;
    left.forEach((candidate, index) => {
      const taken = perBook.get(candidate.fileId) || 0;
      const expected = picked.length < first ? 0 : candidate.expected || 0;
      const score =
        candidate.score + EXPECTED_WEIGHT * expected - SAME_BOOK_COST * taken;
      if (score > bestScore) {
        best = index;
        bestScore = score;
      }
    });
    const [candidate] = left.splice(best, 1);
    perBook.set(candidate.fileId, (perBook.get(candidate.fileId) || 0) + 1);
    picked.push(candidate);
  }
  return picked;
}

// The stretch closest to the question with its neighbours, the closer one first,
// as long as they fit.
function bestPart(stretches, closeness, chars) {
  let from = closeness.indexOf(Math.max(...closeness));
  let to = from;
  let size = stretches[from].length;
  for (;;) {
    const next = [from - 1, to + 1]
      .filter((i) => stretches[i] && size + stretches[i].length + 1 <= chars)
      .sort((a, b) => closeness[b] - closeness[a])[0];
    if (next === undefined) break;
    size += stretches[next].length + 1;
    if (next < from) from = next;
    else to = next;
  }
  return [
    from > 0 ? "…" : "",
    ...stretches.slice(from, to + 1),
    to < stretches.length - 1 ? "…" : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// Some subjects are more than their words: "will to power" is neither "will" nor
// "power". The words of a question's subject in order, each with what it is
// worth and how many places after the one before it may stand.
function subjectPhrase(text, worth) {
  const phrase = [];
  let last = 0;
  stemWords(text).forEach((stem, place) => {
    const weight = worth(stem);
    if (!weight) return;
    phrase.push({ stem, weight, within: place - last + 1 });
    last = place;
  });
  return phrase;
}

// How much of that a passage says together: the best run of two or more words,
// as a share of them all.
function saidTogether(words, phrase) {
  let best = 0;
  phrase.forEach((first, start) => {
    words.forEach((word, place) => {
      if (word !== first.stem) return;
      let said = first.weight;
      let last = place;
      for (const { stem, weight, within } of phrase.slice(start + 1)) {
        const next = words.indexOf(stem, last + 1);
        if (next < 0 || next - last > within) break;
        said += weight;
        last = next;
      }
      if (last > place) best = Math.max(best, said);
    });
  });
  return best && best / phrase.reduce((sum, { weight }) => sum + weight, 0);
}

function wordsOf({ heading, text }) {
  return stemWords(`${heading}\n${text}`);
}

// What the reader put between quotation marks, as it is in each version of the
// question: "God is dead" is «Dios ha muerto» in a Spanish book. The model puts
// titles between them of its own accord. A name or a title that was recognised
// is searched for as such, with quotation marks or without.
//   phrases  the stems of each quotation, next to what takeOut gives
function quotedIn(question, versions, called) {
  const { length } = quotations(question);
  const texts = [["", question], ...Object.entries(versions)].filter(
    ([, text]) => quotations(text).length === length,
  );
  const forms = texts.map(([, text]) => quotations(text));
  // "Aura" is a book, "aura" a word.
  const isName = (phrase) => {
    const words = nameWords(phrase);
    return (
      words.length > 0 &&
      words.every((word) => called.has(word)) &&
      (startsWithCapital(phrase) || words.length > 1)
    );
  };
  const found = new Map();
  texts.forEach(([language, text], k) => {
    const quoted = forms[k].filter(
      (_phrase, i) => !forms.some((form) => isName(form[i])),
    );
    const stems = quoted.map(stemWords);
    if (!quoted.length || found.has(stems.join("|"))) return;
    found.set(stems.join("|"), {
      phrases: stems,
      language,
      text,
      taken: quoted.join(" "),
      rest: quoted.reduce((left, phrase) => {
        const [before, ...after] = left.split(phrase);
        return `${before.slice(0, -1)} ${after.join(phrase).slice(1)}`;
      }, text),
    });
  });
  return Array.from(found.values());
}

// Whether a passage says all of the phrases the reader put between quotation
// marks, in any grammatical form.
function saysPhrases(words, phrases) {
  const text = ` ${words.join(" ")} `;
  return phrases.every((phrase) => text.includes(` ${phrase.join(" ")} `));
}

// `db` is what the search needs from the library store:
//   catalogue(config)                     the books, their languages and sizes
//   countWords(config, stems)             passages that contain each word, or
//                                         null without a word index
//   detectLanguage(text)                  the name of a language, or null
//   embed(config, texts, purpose)         one vector per text
//   mark(config, question, texts)         how well each text answers it, by the
//                                         reranker, on a scale of its own
//   matchWords(config, groups)            the best passages by words
//   nearest(config, vector, k, fileIds)   the closest passages
//   passages(config, ids, withVectors)    texts with their stored vectors
//   samplePassages(config, stems)         texts from all over the library that
//                                         contain any of the words
function createRetrieval(db) {
  let nameIndex = null;

  async function embedAll(config, texts, purpose) {
    const batches = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      batches.push(texts.slice(i, i + EMBED_BATCH));
    }
    const vectors = [];
    for (const batch of batches) {
      vectors.push(...(await db.embed(config, batch, purpose)));
    }
    return vectors.map(unit);
  }

  const embedNames = remember((config, labels) =>
    embedAll(config, labels, "document"),
  );

  // The vectors of the short stretches of each text.
  const embedStretches = remember(async (config, texts) => {
    const cut = texts.map((text) => splitStretches(text, STRETCH_CHARS));
    const vectors = await embedAll(config, cut.flat(), "document");
    let cursor = 0;
    return cut.map((stretches) =>
      vectors
        .slice(cursor, (cursor += stretches.length))
        .map((vector) => Float32Array.from(vector)),
    );
  });

  function namesOf(catalogue) {
    if (nameIndex?.key !== catalogue.key) {
      nameIndex = { key: catalogue.key, ...buildNameIndex(catalogue.files) };
    }
    return nameIndex;
  }

  // "The death of the author" is not about "Various Authors", nor "a young
  // woman" about Pliny the Younger. A word of the question is somebody's name
  // when the reader writes it as one. Otherwise the books tell: a name stays
  // the same in every language, but is an ordinary word in one of them at most.
  async function onlyNames(config, catalogue, question, versions, matches) {
    const said = (match) =>
      Array.from(match.found.values(), (found) => found.from);
    const words = unique(matches.flatMap(said));
    const asWritten = capitalsInside(question, words);
    const doubtful = words.filter((word) => !asWritten.get(word).capitals);
    const passages = await db.samplePassages(
      config,
      unique(doubtful.map(stemWord)),
    );
    const uses = new Map();
    for (const { fileId, text } of passages) {
      const language = catalogue.languageOf.get(fileId);
      for (const [word, found] of capitalsInside(text, doubtful)) {
        const key = `${language}|${word}`;
        const sum = uses.get(key) || { capitals: 0, total: 0 };
        sum.capitals += found.capitals;
        sum.total += found.total;
        uses.set(key, sum);
      }
    }
    const isOrdinaryIn = (word, language) => {
      const { capitals, total } = uses.get(`${language}|${word}`) || {};
      return total >= ENOUGH_USES && capitals < total / 2;
    };
    const ordinary = new Set(
      doubtful.filter((word) => {
        const saidIn = Object.keys(versions).filter((language) =>
          splitWords(versions[language]).includes(word),
        );
        return (
          saidIn.length > 0 &&
          saidIn.every((language) => isOrdinaryIn(word, language))
        );
      }),
    );
    return matches.filter(
      (match) => !said(match).every((word) => ordinary.has(word)),
    );
  }

  // How much of each text is in the words taken out of it, from 0 to 1.
  async function sharesByMeaning(config, split) {
    const texts = unique(
      split
        .filter(({ taken }) => taken)
        .flatMap(({ text, taken, rest }) => [text, taken, rest]),
    ).filter((text) => splitWords(text).length);
    const vectors = await embedAll(config, texts, "query");
    const vectorOf = new Map(texts.map((text, i) => [text, vectors[i]]));
    return split.map(({ text, taken, rest }) => {
      if (!vectorOf.has(taken)) return 0;
      if (!vectorOf.has(rest)) return 1;
      return shareOfMeaning(
        ...[text, taken, rest].map((part) => vectorOf.get(part)),
      );
    });
  }

  // The same by what their words are worth.
  async function sharesByWords(config, catalogue, split) {
    const counts = await db.countWords(
      config,
      unique(split.flatMap(({ text }) => stemWords(text))),
    );
    return split.map(({ language, taken, rest }) => {
      const [mine, others] = [taken, rest].map((part) =>
        unique(stemWords(part)).reduce(
          (sum, stem) => sum + telling(catalogue, counts, language, stem),
          0,
        ),
      );
      return mine / (mine + others || 1);
    });
  }

  // One telling word may be no title at all: "aura", "the road". It has to be
  // given as a title. Two of them that stand together are one.
  async function realTitles(config, catalogue, titles) {
    const doubtful = titles.filter(({ isTitle }) => !isTitle);
    const counts = await db.countWords(
      config,
      unique(doubtful.flatMap(({ title }) => stemWords(title))),
    );
    return titles.filter(({ id, title, isTitle }) => {
      const language = catalogue.languageOf.get(id);
      const isTelling = (stem) => telling(catalogue, counts, language, stem);
      return isTitle || stemWords(title).filter(isTelling).length > 1;
    });
  }

  // How far the question is about each title in it, about each quotation and,
  // in every language, about its names. `sharesOf` weighs texts that were split.
  async function subjectsOf(
    config,
    catalogue,
    question,
    versions,
    books,
    sharesOf,
  ) {
    const splitEach = (words) =>
      Object.entries(versions).map(([language, text]) => ({
        language,
        ...takeOut(text, words),
      }));
    const titles = await realTitles(config, catalogue, books.titles);
    const quoted = quotedIn(question, versions, books.called);
    const split = [
      splitEach(books.called),
      ...titles.map(({ words }) => splitEach(words)),
      ...quoted.map((quotation) => [quotation]),
    ];
    const shares = (await sharesOf(split.flat())).map(isAbout);
    const [names, ...others] = split.map((texts) =>
      shares.splice(0, texts.length),
    );
    const about = others.map((values) => largest(values));
    return {
      names,
      titles: titles.map((title, i) => ({ ...title, about: about[i] })),
      quoted: quoted.map(({ phrases }, i) => ({
        phrases,
        about: about[titles.length + i],
      })),
    };
  }

  // Everything that can be worked out from the question alone.
  async function understand(config, catalogue, question, versions) {
    const languages = Object.keys(versions);
    const texts = languages.map((language) => versions[language]);
    const words = texts.map(questionWords);
    const single = unique(words.flat());
    const vectors = await embedAll(config, [...texts, ...single], "query");
    const wordVector = new Map(
      single.map((word, i) => [word, vectors[texts.length + i]]),
    );
    const names = namesOf(catalogue);
    const asked = askedNames([question, ...texts]);

    const authorMatches = matchNames(names.authors, names.authorWords, asked)
      .map((match) => {
        const surname = largest(
          match.item.surnames.map((word) => match.found.get(word)?.same || 0),
        );
        return {
          ...match,
          known: Math.max(surname, match.share > 0.6 ? match.share : 0),
        };
      })
      .filter((match) => match.known >= 0.78)
      .sort((a, b) => b.known - a.known || b.share - a.share)
      .slice(0, MAX_NAME_CHECKS);
    const titleMatches = titlesInQuestion(names, asked, [question, ...texts])
      .filter(
        (match) =>
          match.together >= 2 ||
          match.item.forms.some((words) => words.length === 1),
      )
      .sort((a, b) => b.share - a.share)
      .slice(0, MAX_NAME_CHECKS);

    const authorSample = spreadSample(names.authors, NAME_SAMPLE);
    const titleSample = spreadSample(names.titles, NAME_SAMPLE);
    const label = (item) => item.label;
    const nameList = [
      ...authorSample.map(label),
      ...titleSample.map(label),
      ...authorMatches.map((match) => match.item.label),
      ...titleMatches.map((match) => match.item.label),
    ];
    const nameVectorList = await embedNames(config, nameList);
    const closest = (vector) =>
      Math.max(...languages.map((_language, i) => dot(vectors[i], vector)));
    let cursor = 0;
    const take = (count) => {
      const part = nameVectorList.slice(cursor, cursor + count);
      cursor += count;
      return part;
    };
    // A name is compared with the others, not with itself or with the books of
    // an author who may be meant: in a small library those that stand out would
    // raise the level they have to stand out from.
    const meant = new Set(
      [...authorMatches, ...titleMatches].flatMap((match) => match.item.files),
    );
    const others = (sample) =>
      take(sample.length).filter(
        (_vector, i) => !sample[i].files.some((id) => meant.has(id)),
      );
    const authorSampleVectors = others(authorSample);
    const titleSampleVectors = others(titleSample);
    const authorLevel = nameLevel(authorSampleVectors.map(closest));
    const titleLevel = nameLevel(titleSampleVectors.map(closest));
    const standsOut = (vector, level) =>
      (closest(vector) - level.mean) / level.spread;

    const authorVectors = take(authorMatches.length);
    const authors = await onlyNames(
      config,
      catalogue,
      question,
      versions,
      authorMatches.filter(
        (_match, i) =>
          standsOut(authorVectors[i], authorLevel) >= AUTHOR_CLOSENESS,
      ),
    );
    const titleVectors = take(titleMatches.length);
    const works = closestTitles(
      titleMatches.filter((match, i) => {
        const closeness = standsOut(titleVectors[i], titleLevel);
        if (match.together >= 2) return closeness >= TITLE_CLOSENESS;
        return closeness >= ONE_WORD_TITLE_CLOSENESS;
      }),
    );
    const books = namedBooks(names, authors, works, [question, ...texts]);

    const parts = {};
    languages.forEach((language, i) => {
      const importance = new Map(
        words[i].map((word) => [word, dot(wordVector.get(word), vectors[i])]),
      );
      const most = largest(importance.values(), 1e-6);
      const plain = takeOut(texts[i], books.words).rest;
      let subject = words[i].filter(
        (word) =>
          importance.get(word) >= SUBJECT_SHARE * most &&
          !splitWords(word).some((part) => books.words.has(part)),
      );
      if (!subject.length) {
        subject = words[i]
          .filter((word) => !splitWords(word).some((w) => books.parts.has(w)))
          .sort((a, b) => importance.get(b) - importance.get(a))
          .slice(0, 2);
      }
      const importanceOfStem = new Map();
      for (const [word, value] of importance) {
        const share = Math.min(
          1,
          Math.max(0.02, value / (FULL_IMPORTANCE_SHARE * most)),
        );
        for (const stem of stemWords(word)) {
          importanceOfStem.set(
            stem,
            Math.max(share, importanceOfStem.get(stem) || 0),
          );
        }
      }
      parts[language] = {
        text: texts[i],
        vector: vectors[i],
        spread: nameLevel(
          titleSampleVectors.map((vector) => dot(vectors[i], vector)),
        ).spread,
        plain: nameWords(plain).length ? plain : texts[i],
        subject: subject.join(" ") || texts[i],
        subjectStems: new Set(
          words[i]
            .filter((word) => importance.get(word) >= SUBJECT_SHARE * most)
            .flatMap(splitWords)
            .filter((word) => word.length > 1 && !books.parts.has(word))
            .map(stemWord),
        ),
        importance: importanceOfStem,
      };
    });
    const subjects = await subjectsOf(
      config,
      catalogue,
      question,
      versions,
      books,
      (split) => sharesByMeaning(config, split),
    );
    if (books.named.size) {
      const inside = await embedAll(
        config,
        languages.flatMap((language) => [
          parts[language].plain,
          parts[language].subject,
        ]),
        "query",
      );
      languages.forEach((language, i) => {
        const besides = unit(addVectors(inside[2 * i], inside[2 * i + 1]));
        // "What is this book about?" is a question about all of the book:
        // without its title nothing would be left of it.
        const about = subjects.names[i];
        parts[language].insideVector = unit(
          besides.map(
            (value, k) => (1 - about) * value + about * vectors[i][k],
          ),
        );
      });
    }
    return {
      byMeaning: true,
      languages,
      parts,
      books,
      titles: subjects.titles,
      quoted: subjects.quoted,
      nameStems: new Set(Array.from(books.words).flatMap(stemWords)),
      authors: authors.map((match) => match.item.label),
      works: works.map((match) => match.item.label),
    };
  }

  // The same without an embedding model: a word matters as much as it is rare,
  // and only names written as they are in the library are recognised.
  async function understandByWords(config, catalogue, question, versions) {
    const names = namesOf(catalogue);
    const languages = Object.keys(versions);
    const texts = Object.values(versions);
    const asked = askedNames([question, ...texts]);
    const authors = await onlyNames(
      config,
      catalogue,
      question,
      versions,
      matchNames(names.authors, names.authorWords, asked).filter((match) =>
        match.item.surnames.some((word) => match.found.get(word)?.same === 1),
      ),
    );
    const works = closestTitles(
      titlesInQuestion(names, asked, [question, ...texts]).filter(
        (match) => match.together >= 2,
      ),
    );
    const books = namedBooks(names, authors, works, [question, ...texts]);
    const parts = {};
    for (const language of languages) {
      const text = versions[language];
      const plain = takeOut(text, books.words).rest;
      parts[language] = {
        text,
        plain: nameWords(plain).length ? plain : text,
        subjectStems: new Set(
          splitWords(text)
            .filter((word) => word.length > 1 && !books.parts.has(word))
            .map(stemWord),
        ),
        importance: new Map(
          questionWords(text)
            .flatMap(stemWords)
            .map((stem) => [stem, 1]),
        ),
      };
    }
    const { titles, quoted } = await subjectsOf(
      config,
      catalogue,
      question,
      versions,
      books,
      (split) => sharesByWords(config, catalogue, split),
    );
    return {
      byMeaning: false,
      languages,
      parts,
      books,
      titles,
      quoted,
      nameStems: new Set(Array.from(books.words).flatMap(stemWords)),
      authors: authors.map((match) => match.item.label),
      works: works.map((match) => match.item.label),
    };
  }

  // The word index does not know in which order a passage has its words, so
  // those that have all the words of a quotation are read.
  async function thoseThatSay(config, rows, phrases) {
    const found = [];
    for (let i = 0; i < rows.length; i += READ_AT_ONCE) {
      const batch = rows.slice(i, i + READ_AT_ONCE);
      const ids = batch.map((row) => row.id);
      const said = new Set(
        (await db.passages(config, ids, false))
          .filter(({ passage }) => saysPhrases(wordsOf(passage), phrases))
          .map(({ passage }) => passage.chunkId),
      );
      found.push(...batch.filter((row) => said.has(row.id)));
    }
    return found;
  }

  // Every search of the library, as ranked lists of passage ids with a weight.
  // Null when it can be searched neither by meaning nor by words.
  async function search(config, catalogue, understood, options) {
    const { scope, pasted } = options;
    const { languages, parts, books, quoted } = understood;
    const { languageOf } = catalogue;
    const ownVersion = (fileId) => {
      const language = languageOf.get(fileId);
      return parts[language] ? language : languages[0];
    };
    const namedInScope = Array.from(books.named).filter(
      (id) => !scope.length || scope.includes(id),
    );
    const groups = languages.map((language) => ({
      stems: unique(stemWords(parts[language].text)),
      fileIds: scope,
      limit: LIBRARY_DEPTH,
    }));
    if (namedInScope.length) {
      for (const language of languages) {
        groups.push({
          stems: unique(stemWords(parts[language].plain)),
          fileIds: namedInScope,
          limit: NAMED_BOOKS_DEPTH,
        });
      }
    }
    for (const { phrases } of quoted) {
      const allOf = unique(phrases.flat());
      groups.push({
        stems: unique(
          languages.flatMap((_language, i) => groups[i].stems),
        ).filter((stem) => !allOf.includes(stem)),
        phrases,
        allOf,
        fileIds: scope,
        limit: phrases.some((phrase) => phrase.length > 1)
          ? QUOTATION_DEPTH
          : LIBRARY_DEPTH,
      });
    }
    // Its rarest words find a pasted text that comes from the library.
    if (pasted.length) {
      groups.push({
        stems: unique(pasted),
        fileIds: scope,
        limit: PASTED_TEXT_DEPTH,
      });
    }
    const counts = await db.countWords(
      config,
      unique(groups.flatMap((group) => group.stems)),
    );
    if (!counts && !understood.byMeaning) return null;
    const tooCommon = Math.max(
      COMMON_WORD_SHARE * catalogue.passages,
      COMMON_WORD_PASSAGES,
    );
    const isCommon = (stem) => (counts?.get(stem) || 0) > tooCommon;
    const worth = (stem) =>
      isCommon(stem) ? 0 : rarity(counts?.get(stem) || 0, catalogue.passages);
    const [byWords, wide, inside] = await Promise.all([
      counts
        ? db.matchWords(
            config,
            groups.map((group) => ({
              ...group,
              words: group.stems
                .map((stem) => [stem, worth(stem)])
                .filter(([, weight]) => weight > 0)
                .sort((a, b) => b[1] - a[1])
                .slice(0, MAX_LOOKED_UP_WORDS),
            })),
          )
        : [],
      understood.byMeaning
        ? Promise.all(
            languages.map((language) =>
              db.nearest(config, parts[language].vector, LIBRARY_DEPTH, scope),
            ),
          )
        : [],
      understood.byMeaning && namedInScope.length
        ? Promise.all(
            languages.map((language) =>
              db.nearest(
                config,
                parts[language].insideVector,
                NAMED_BOOKS_DEPTH,
                namedInScope,
              ),
            ),
          )
        : [],
    ]);
    for (const [i, { phrases }] of groups.entries()) {
      if (!phrases || !byWords[i]?.length) continue;
      const said = await thoseThatSay(config, byWords[i], phrases);
      // Misquoted, its words are still worth something.
      byWords[i] = (said.length ? said : byWords[i]).slice(0, LIBRARY_DEPTH);
    }
    const own = (rows, language) =>
      rows.filter((row) => ownVersion(row.fileId) === language);
    const lists = [
      ...wide.map((rows, i) => ({
        weight: 1,
        ids: own(rows, languages[i]).map((row) => row.id),
      })),
      ...byWords.map((rows) => ({ weight: 1, ids: rows.map((row) => row.id) })),
      {
        weight: 2,
        ids: inside
          .flatMap((rows, i) => own(rows, languages[i]))
          .sort((a, b) => a.distance - b.distance)
          .slice(0, NAMED_BOOKS_DEPTH)
          .map((row) => row.id),
      },
    ];
    const levels = wide.map(
      (rows) => rows[Math.min(rows.length, LEVEL_RANK) - 1]?.id || 0,
    );
    return { lists, levels, counts, isCommon, ownVersion };
  }

  function fuse(lists) {
    const ranks = new Map();
    for (const { weight, ids } of lists) {
      ids.forEach((id, i) => {
        ranks.set(id, (ranks.get(id) || 0) + weight / (RANK_CONSTANT + 1 + i));
      });
    }
    return Array.from(ranks)
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, MAX_CANDIDATES);
  }

  // The signals every candidate is scored on.
  async function weighCandidates(
    config,
    catalogue,
    understood,
    found,
    { pasted },
  ) {
    const { languages, parts, books, titles, quoted, byMeaning } = understood;
    const fused = new Map(fuse(found.lists));
    const rows = await db.passages(
      config,
      unique([...fused.keys(), ...found.levels.filter(Boolean)]),
      byMeaning,
    );
    const byId = new Map(rows.map((row) => [row.passage.chunkId, row]));
    const levels = languages.map(
      (language, i) =>
        closenessTo(
          byId.get(found.levels[i])?.vector,
          parts[language].vector,
        ) || 0,
    );
    const stems = new Map();
    const stemsOf = (passage) => {
      if (!stems.has(passage.chunkId)) {
        stems.set(passage.chunkId, wordsOf(passage));
      }
      return stems.get(passage.chunkId);
    };
    // Without the keyword index the candidates themselves say what is rare.
    let passages = catalogue.passages;
    let counts = found.counts;
    if (!counts) {
      passages = rows.length;
      counts = new Map();
      for (const row of rows) {
        for (const stem of new Set(stemsOf(row.passage))) {
          counts.set(stem, (counts.get(stem) || 0) + 1);
        }
      }
    }
    const worth = (stem) => rarity(counts.get(stem) || 0, passages);
    const wanted = Object.fromEntries(
      languages.map((language) => [
        language,
        new Map(
          Array.from(parts[language].importance)
            .map(([stem, share]) => [stem, share * worth(stem)])
            .filter(([, weight]) => weight > 0),
        ),
      ]),
    );
    const subjects = languages.map((language) => {
      const { text, subjectStems } = parts[language];
      return subjectPhrase(text, (stem) =>
        subjectStems.has(stem) && !found.isCommon(stem)
          ? wanted[language].get(stem)
          : 0,
      );
    });
    const authorOf = new Map(
      catalogue.files.map(({ id, author }) => [id, author]),
    );
    // A passage of the book the question is about, or one of another book that
    // speaks of it by its title and its author.
    const isOfBook = (book, { fileId, text }, words) =>
      book.id === fileId ||
      ([...words, ...surnames(authorOf.get(fileId)).map(stemWord)].some(
        (word) => book.author.includes(word),
      ) &&
        givesTitle(text, book.title));
    const nothing = new Set();
    const pastedRuns = shingles(pasted);
    const candidates = [];
    for (const [id, ranks] of fused) {
      if (!byId.has(id)) continue;
      const { passage, vector } = byId.get(id);
      const { fileId } = passage;
      const own = languages.indexOf(found.ownVersion(fileId));
      const inside = books.named.has(fileId);
      const closeness = languages.map((language, i) => {
        const part = parts[language];
        const near = closenessTo(
          vector,
          inside ? part.insideVector : part.vector,
        );
        return near === null ? 0 : (near - levels[i]) / part.spread;
      });
      const others = closeness.filter((_value, i) => i !== own);
      const words = stemsOf(passage);
      candidates.push({
        passage,
        chunkId: passage.chunkId,
        fileId,
        language: catalogue.languageOf.get(fileId),
        words,
        own,
        inside,
        levels,
        signals: {
          ranks,
          meaning: closeness[own],
          meaningOther: others.length ? Math.max(...others) : closeness[own],
          coverage: coverage(
            words,
            wanted[languages[own]],
            inside ? understood.nameStems : nothing,
          ),
          // Without the model a name may be an everyday word.
          byAuthor: byMeaning && books.byAuthor.has(fileId) ? 1 : 0,
          aboutAuthor: byMeaning && books.aboutAuthor.has(fileId) ? 1 : 0,
          inTitle: byMeaning && books.inTitle.has(fileId) ? 1 : 0,
          itself: largest(
            titles.map((book) =>
              book.about && isOfBook(book, passage, words) ? book.about : 0,
            ),
          ),
          saysSubject: saidTogether(words, subjects[own]),
          capitals: capitalShare(passage.text),
          quoted: largest(
            quoted.map(({ phrases, about }) =>
              about && saysPhrases(words, phrases) ? about : 0,
            ),
          ),
          pasted: pasted.length && repeats(shingles(words), pastedRuns) ? 1 : 0,
        },
      });
    }
    compareCapitals(candidates);
    for (const candidate of candidates) {
      candidate.score = weigh(candidate.signals, FIRST_WEIGHTS);
    }
    return candidates.sort(byScore);
  }

  async function readClosely(config, understood, candidates) {
    const { languages, parts } = understood;
    const stretches = await embedStretches(
      config,
      candidates.map((candidate) => candidate.passage.text),
    );
    candidates.forEach((candidate, position) => {
      const mine = stretches[position];
      if (!mine.length) return;
      const closeness = languages.map((language, i) => {
        const part = parts[language];
        const question = candidate.inside ? part.insideVector : part.vector;
        return mine.map(
          (vector) =>
            (dot(vector, question) - candidate.levels[i]) / part.spread,
        );
      });
      candidate.extract = bestPart(
        splitStretches(candidate.passage.text, STRETCH_CHARS),
        mine.map((_vector, n) => Math.max(...closeness.map((of) => of[n]))),
        EXTRACT_CHARS,
      );
      for (const values of closeness) values.sort((a, b) => b - a);
      const own = closeness[candidate.own];
      const others = closeness.filter((_value, i) => i !== candidate.own);
      candidate.signals.stretch = own[0];
      candidate.signals.stretches = (own[0] + (own[1] ?? own[0])) / 2;
      candidate.signals.stretchOther = others.length
        ? Math.max(...others.map((values) => values[0]))
        : own[0];
      candidate.score = weigh(candidate.signals, SECOND_WEIGHTS);
    });
    return candidates.sort(byScore);
  }

  // The words expected in a right answer that the question does not have.
  async function expectedWords(question, versions, { complete, signal }) {
    if (typeof complete !== "function") return [];
    const prompt = expectedWordsPrompt(question, Object.keys(versions));
    try {
      const reply = await withTimeout(
        (stop) =>
          complete([{ role: "user", content: prompt }], { signal: stop }),
        EXPECTED_TIMEOUT_MS,
        signal,
      );
      const asked = new Set(Object.values(versions).flatMap(stemWords));
      const labels = Object.keys(versions).map((name) => `${name}:`);
      const said = labels.reduce(
        (text, label) => text.replaceAll(label, " "),
        withoutThought(reply),
      );
      return unique(stemWords(said)).filter((stem) => !asked.has(stem));
    } catch (error) {
      signal?.throwIfAborted();
      console.warn(
        `[library] the words of an answer could not be told: ${error.message}`,
      );
      return [];
    }
  }

  // How much of them each passage has, compared with the others.
  async function compareExpected(config, catalogue, stems, candidates) {
    const counts = await db.countWords(config, stems);
    if (!counts || !candidates.length) return;
    const worth = stems
      .map((stem) => [stem, rarity(counts.get(stem) || 0, catalogue.passages)])
      .filter(([, value]) => value > PLAIN_WORD);
    const sums = candidates.map(({ words }) => {
      const has = new Set(words);
      return worth.reduce(
        (sum, [stem, value]) => sum + (has.has(stem) ? value : 0),
        0,
      );
    });
    const mean = average(sums);
    const spread = Math.sqrt(average(sums.map((sum) => (sum - mean) ** 2)));
    if (!spread) return;
    candidates.forEach((candidate, i) => {
      candidate.expected = (sums[i] - mean) / spread;
    });
  }

  // A reranker reads the question and a passage together, which tells better than
  // their vectors whether one answers the other. It is slow, so it gets the best
  // ones only, and the others count as the worst of these.
  async function readWithReranker(config, versions, candidates) {
    const best = candidates.slice(0, MARKED);
    const marks = new Map();
    for (const [i, question] of Object.values(versions).entries()) {
      const mine = best.filter((candidate) => candidate.own === i);
      if (!mine.length) continue;
      const texts = mine.map((candidate) => candidate.passage.text);
      const given = await db.mark(config, question, texts);
      mine.forEach((candidate, n) => marks.set(candidate, given[n]));
    }
    const all = Array.from(marks.values());
    const mean = average(all);
    const spread =
      Math.sqrt(average(all.map((mark) => (mark - mean) ** 2))) || 1;
    for (const candidate of candidates) {
      const mark = marks.get(candidate) ?? Math.min(...all);
      candidate.signals.mark = (mark - mean) / spread;
      candidate.score += MARK_WEIGHT * candidate.signals.mark;
    }
    return candidates.sort(byScore);
  }

  // The book the question may be about: the only one it is asked of, or the one
  // whose title it gives. Words that may be no title, such as "aura", come after
  // the others. Then the reader's own words count: "la metamorfosis" is "La
  // metamorfosis" before "Metamorfosis". Of several with one title, the one in
  // the reader's language.
  function bookAskedAbout(
    { titles, books },
    catalogue,
    scope,
    question,
    versions,
  ) {
    const { files, languageOf } = catalogue;
    const file = (wanted) => files.find(({ id }) => id === wanted);
    if (scope.length === 1) return file(scope[0]);
    const asked = db.detectLanguage(question);
    const about = new Map(titles.map((title) => [title.id, title.about]));
    const [best] = books.titles
      .filter(({ id }) => !scope.length || scope.includes(id))
      .map(({ id, title }) => ({
        id,
        fits: [
          Number(about.has(id)),
          wordsOfTitle(question, title),
          about.get(id) || 0,
          largest(
            Object.values(versions).map((text) => wordsOfTitle(text, title)),
          ),
          Number(languageOf.get(id) === asked),
        ],
      }))
      .sort((a, b) => {
        const i = a.fits.findIndex((value, k) => value !== b.fits[k]);
        return i < 0 ? 0 : b.fits[i] - a.fits[i];
      });
    return best && file(best.id);
  }

  // The pages of a book that a question about its end, its beginning or one of
  // its chapters is answered from. None for all other questions.
  async function pagesOfPlace(config, book, question, room, ask) {
    const place = placeIn(await ask(placePrompt(question, book)));
    if (!place) return [];
    const parts = partsOf(await db.outline(config, book.id));
    let pages = [];
    if (place !== "part") {
      pages = pagesAt(place, parts, room);
    } else if (parts.some(({ name }) => name)) {
      const part = await ask(partPrompt(question, partNames(parts, question)));
      pages = pagesAcross(pagesOfPart(part, parts), room);
    }
    const ids = pages.map(({ id }) => id);
    const rows = await db.passages(config, ids, false);
    const byId = new Map(rows.map(({ passage }) => [passage.chunkId, passage]));
    return ids.map((id) => ({ ...byId.get(id), place }));
  }

  // Null when the embedding model does not answer and there is no word index.
  async function retrieve(message, options) {
    const { config, complete, earlier, signal } = options;
    const { limit = 15, maxChars = Infinity } = options;
    const started = Date.now();
    const catalogue = await db.catalogue(config);
    if (!catalogue.passages) return { passages: [], report: {} };
    const { question, about } = await ownQuestion({
      message,
      complete,
      stopped: signal,
    });
    const asked = db.detectLanguage(question);
    const languages = Object.entries(catalogue.languages)
      .filter(([, share]) => share >= MAIN_LANGUAGE_SHARE)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_LANGUAGES)
      .map(([language]) => language);
    const versions = await questionVersions({
      question,
      asked,
      languages,
      complete,
      earlier,
      about,
      detectLanguage: db.detectLanguage,
      countWords: (stems) => db.countWords(config, stems),
      stopped: signal,
    });
    const times = {};
    const lap = (name) => {
      const spent = Object.values(times).reduce((sum, ms) => sum + ms, 0);
      times[name] = Date.now() - started - spent;
      signal?.throwIfAborted();
    };
    lap("question");
    // Asked for while the search goes on. Its failure is looked at below.
    // What only makes sense with something else is completed in the versions.
    const whole =
      earlier || about
        ? versions[asked] || Object.values(versions)[0]
        : question;
    const expecting = expectedWords(whole, versions, options);
    expecting.catch(() => {});
    let understood;
    try {
      understood = await understand(config, catalogue, question, versions);
    } catch (error) {
      console.warn(
        `[library] the embedding model does not answer, searching by words only: ${error.message}`,
      );
      understood = await understandByWords(
        config,
        catalogue,
        question,
        versions,
      );
    }
    lap("understand");
    const wanted = {
      scope: options.fileIds || [],
      pasted: question === message ? [] : stemWords(endsOf(message)),
    };
    const book = bookAskedAbout(
      understood,
      catalogue,
      wanted.scope,
      question,
      versions,
    );
    const ask = async (prompt) => {
      const messages = [{ role: "user", content: prompt }];
      const reply = await withTimeout(
        (stop) => complete(messages, { signal: stop }),
        MODEL_TIMEOUT_MS,
        signal,
      );
      return withoutThought(reply);
    };
    const [found, pages] = await Promise.all([
      search(config, catalogue, understood, wanted),
      book && typeof complete === "function"
        ? pagesOfPlace(
            config,
            book,
            question,
            {
              passages: Math.ceil(limit * PLACE_SHARE),
              chars: maxChars * PLACE_SHARE,
            },
            ask,
          ).catch((error) => {
            signal?.throwIfAborted();
            console.warn(
              `[library] the place in the book could not be looked up: ${error.message}`,
            );
            return [];
          })
        : [],
    ]);
    if (!found) return null;
    lap("search");
    const candidates = await weighCandidates(
      config,
      catalogue,
      understood,
      found,
      wanted,
    );
    lap("weigh");
    const depth = Math.max(SECOND_READING, Math.ceil(limit * 1.5));
    let ranked = withoutRepeats(candidates, depth);
    if (understood.byMeaning) {
      try {
        ranked = await readClosely(config, understood, ranked);
      } catch (error) {
        console.warn(
          `[library] the best passages could not be read a second time: ${error.message}`,
        );
      }
    }
    lap("read");
    if (config.search?.rerankerModel && ranked.length) {
      try {
        ranked = await readWithReranker(config, versions, ranked);
      } catch (error) {
        console.warn(
          `[library] the reranker does not answer, going on without it: ${error.message}`,
        );
      }
      lap("rerank");
    }
    const expected = await expecting;
    if (expected.length) {
      await compareExpected(config, catalogue, expected, ranked);
    }
    lap("expect");
    const given = new Set(pages.map(({ chunkId }) => chunkId));
    const best = pickPassages(
      ranked.filter(({ chunkId }) => !given.has(chunkId)),
      limit - pages.length,
    );
    return {
      passages: [
        ...pages,
        ...best.map(({ passage, score, extract }, index) => ({
          ...passage,
          score,
          // The closest passages are given whole, and so are all of them to who
          // asks about a book as a whole.
          ...(extract &&
          index >= Math.ceil(limit * FIRST_SHARE) &&
          !understood.titles.some(({ about }) => about)
            ? { extract }
            : {}),
        })),
      ],
      candidates: options.explain ? candidates : undefined,
      report: {
        // A long message has its question before or after another text.
        language:
          (question !== message && db.detectLanguage(message)) ||
          languageAsked({
            question,
            asked,
            versions,
            called: understood.books.called,
            detectLanguage: db.detectLanguage,
          }),
        versions,
        authors: understood.authors,
        works: understood.works,
        subject: Object.fromEntries(
          understood.languages.map((language) => [
            language,
            understood.parts[language].subject,
          ]),
        ),
        place: pages[0]?.place || "",
        times,
      },
    };
  }

  return { retrieve };
}

module.exports = {
  LANGUAGE_CODES,
  LONG_MESSAGE,
  bestPart,
  createRetrieval,
  followUpPrompt,
  parseVersions,
  questionVersions,
  translationPrompt,
};
