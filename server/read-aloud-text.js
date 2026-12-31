"use strict";

// Read Aloud: turns a link, a document or pasted text into what will be heard.
//
// Everything becomes the same two lists. `blocks` are the paragraphs and
// headings, as they are shown; `segments` are the passages the voice speaks one
// at a time, each a sentence or a few short ones. What nobody wants to hear —
// menus, footnote numbers, addresses, tables, code — is left out here.

const { execFile } = require("child_process");
const cheerio = require("cheerio");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const yauzl = require("yauzl");
const { detectLanguage } = require("../routes/reply-language.js");

const MAX_CHARS = 3_000_000;
// Below this, what came back is a menu or a cookie notice, not an article.
const ARTICLE_MIN_CHARS = 500;
const SEGMENT_MIN = 80;
const SEGMENT_MAX = 320;

const DOCUMENT_EXTENSIONS = [
  ".docx",
  ".doc",
  ".rtf",
  ".odt",
  ".pdf",
  ".epub",
  ".md",
  ".markdown",
  ".txt",
  ".html",
  ".htm",
];

function fail(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function tidy(text) {
  return String(text || "")
    .replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ---- HTML ---------------------------------------------------------------

const BLOCKS = new Set(
  (
    "address article aside blockquote body br center dd details div dl dt " +
    "fieldset footer h1 h2 h3 h4 h5 h6 header hr li main ol p section " +
    "summary table tbody td tfoot th thead tr ul"
  ).split(" "),
);
const UNHEARD =
  "script,style,noscript,template,nav,form,button,select,svg,math,iframe," +
  "object,audio,video,figure,figcaption,pre,head," +
  "[aria-hidden=true],[hidden],.mw-editsection,.reference,.noprint,.hatnote";
// A table is data and is left out, except for cells that hold prose: many old
// pages and documents lay out their text in one.
const PROSE_CELL = 80;

function htmlBlocks(html) {
  const $ = cheerio.load(html);
  $(UNHEARD).remove();
  // Footnote numbers. "1st" and "m²" also use <sup> and are kept.
  $("sup").each((_, el) => {
    const text = $(el).text().trim();
    const number = /^[[(]?(\d{1,3}|[*†‡§]+)[\])]?$/.test(text);
    if ((number && $(el).find("a").length) || /^\[.{1,4}\]$/.test(text)) {
      $(el).remove();
    }
  });
  const blocks = [];
  let line = "";
  let breaks = 0;
  const flush = (heading, cell) => {
    const text = tidy(line);
    line = "";
    breaks = 0;
    if (!/[\p{L}\p{N}]/u.test(text)) return;
    if (cell && text.length < PROSE_CELL) return;
    blocks.push({ type: heading ? "heading" : "text", text });
  };
  // In the order of the page, whatever is nested in what.
  const walk = (node, heading, cell) => {
    if (node.type === "text") {
      if (node.data.trim()) breaks = 0;
      line += node.data;
      return;
    }
    const tag = node.name || "";
    if (tag === "br") {
      // Two in a row are how many pages write a paragraph.
      breaks += 1;
      if (breaks > 1) flush(heading, cell);
      else line += " ";
      return;
    }
    const block = BLOCKS.has(tag);
    const isHeading = heading || /^h[1-6]$/.test(tag);
    const isCell = cell || tag === "td" || tag === "th";
    if (block) flush(heading, cell);
    for (const child of node.children || []) walk(child, isHeading, isCell);
    if (block) flush(isHeading, isCell);
  };
  walk($("body")[0], false, false);
  flush(false, false);
  return blocks;
}

// ---- Markdown and plain text ---------------------------------------------

let marked;
async function markdownBlocks(source) {
  marked ||= await import("marked");
  const text = source
    .replace(/^\ufeff?---\r?\n[\s\S]*?\r?\n(---|\.\.\.)\r?\n/, "")
    .replace(/%%[\s\S]*?%%/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!\[\[[^\]]*\]\]/g, "")
    .replace(/\[\[(?:[^\]|]*\|)?([^\]|]+)\]\]/g, "$1")
    .replace(/^\[\^[^\]]+\]:.*(?:\n[ \t]+.*)*/gm, "")
    .replace(/\[\^[^\]]+\]/g, "")
    // An Obsidian callout: its title is a line of its own.
    .replace(/^((?:\s*>)+)\s*\[![^\]]+\][+-]?[ \t]*(.*)$/gm, "$1 $2\n$1")
    .replace(/==([^=\n]+)==/g, "$1")
    .replace(/\s\^[\w-]+$/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  return htmlBlocks(marked.marked.parse(text, { async: false, gfm: true }));
}

function looksLikeMarkdown(text) {
  return (
    /^#{1,6} \S/m.test(text) ||
    /\[[^\]\n]+\]\(https?:[^)\s]+\)/.test(text) ||
    /\*\*[^*\n]+\*\*/.test(text) ||
    /^---\r?\n[\s\S]*?\r?\n---\r?\n/.test(text)
  );
}

const endsSentence = (text) => /[.!?…:;][)\]"'”’»]*$/.test(text.trim());

function looksLikeHeading(text) {
  return text.length <= 80 && !endsSentence(text) && !/[,–—-]$/.test(text);
}

function plainBlocks(source) {
  const text = source.replace(/\r\n?/g, "\n").replace(/^\ufeff/, "");
  const lines = text.split("\n").filter((line) => line.trim());
  // Lines cut at a fixed width belong together; otherwise a line is a
  // paragraph of its own.
  const lengths = lines.map((line) => line.trimEnd().length);
  const longest = Math.max(0, ...lengths);
  const wrapped =
    longest <= 100 &&
    lines.length > 3 &&
    lengths.filter((length) => length > longest * 0.7).length >
      lines.length * 0.5;
  const parts = wrapped ? text.split(/\n\s*\n/) : text.split("\n");
  return parts
    .map((part) => tidy(part.replace(/(\p{Ll})-\n(\p{Ll})/gu, "$1$2")))
    .filter((part) => /[\p{L}\p{N}]/u.test(part))
    .map((part) => ({
      type: looksLikeHeading(part) && parts.length > 1 ? "heading" : "text",
      text: part,
    }));
}

const textBlocks = async (text) =>
  looksLikeMarkdown(text) ? markdownBlocks(text) : plainBlocks(text);

// ---- PDF ------------------------------------------------------------------

function pdfBlocks(raw) {
  const pages = raw
    .replace(/\r\n?/g, "\n")
    .split("\f")
    .map((page) => page.split("\n").map((line) => line.trimEnd()));
  // A line that opens or closes page after page is a running head or a number.
  const mark = (line) => line.trim().replace(/\d+/g, "#").toLowerCase();
  const edges = new Map();
  const edgeLines = (page) => {
    const at = page.map((l, i) => (l.trim() ? i : -1)).filter((i) => i >= 0);
    return new Set([...at.slice(0, 2), ...at.slice(-2)]);
  };
  for (const page of pages) {
    for (const key of new Set([...edgeLines(page)].map((i) => mark(page[i])))) {
      edges.set(key, (edges.get(key) || 0) + 1);
    }
  }
  const often = Math.max(3, pages.length * 0.2);
  const paragraphs = [];
  let openAtPageEnd = false;
  for (const page of pages) {
    const at = edgeLines(page);
    const kept = page.filter(
      (line, i) =>
        !at.has(i) ||
        !(
          /^\s*[-–—]?\s*(\d{1,4}|[ivxlc]{1,7})\s*[-–—]?\s*$/i.test(line) ||
          edges.get(mark(line)) >= often
        ),
    );
    const parts = kept
      .join("\n")
      .split(/\n\s*\n/)
      .map((part) => part.trim())
      .filter(Boolean);
    parts.forEach((part, i) => {
      const last = paragraphs.length - 1;
      if (i === 0 && openAtPageEnd && /^[\p{Ll}(«“"]/u.test(part)) {
        paragraphs[last] += `\n${part}`;
      } else {
        paragraphs.push(part);
      }
    });
    if (parts.length) openAtPageEnd = !endsSentence(parts[parts.length - 1]);
  }
  return paragraphs
    .map((part) => tidy(part.replace(/(\p{Ll})[-\u00ad]\n(\p{Ll})/gu, "$1$2")))
    .filter((text) => /\p{L}{2}/u.test(text))
    .map((text) => ({
      type: looksLikeHeading(text) ? "heading" : "text",
      text,
    }));
}

// ---- Word, OpenDocument, RTF ----------------------------------------------

function readZipEntries(filePath, wanted) {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(fail("The document could not be opened."));
      const found = {};
      zip.on("error", reject);
      zip.on("end", () => resolve(found));
      zip.on("entry", (entry) => {
        if (!wanted.includes(entry.fileName)) return zip.readEntry();
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return reject(streamError);
          const chunks = [];
          stream.on("data", (chunk) => chunks.push(chunk));
          stream.on("error", reject);
          stream.on("end", () => {
            found[entry.fileName] = Buffer.concat(chunks).toString("utf8");
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

async function docxBlocks(filePath) {
  const files = await readZipEntries(filePath, [
    "word/document.xml",
    "word/styles.xml",
  ]);
  if (!files["word/document.xml"]) {
    throw fail("This is not a Word document Dive can read.");
  }
  const headings = new Set();
  const styles = cheerio.load(files["word/styles.xml"] || "", { xml: true });
  styles("w\\:style").each((_, el) => {
    const name = styles(el).find("w\\:name").attr("w:val") || "";
    if (
      styles(el).find("w\\:outlineLvl").length ||
      /^(heading \d|title)$/i.test(name)
    ) {
      headings.add(styles(el).attr("w:styleId"));
    }
  });
  const $ = cheerio.load(files["word/document.xml"], { xml: true });
  // A text box is written twice, the second time for old versions of Word.
  $("mc\\:Fallback, w\\:del, w\\:moveFrom").remove();
  const blocks = [];
  $("w\\:p").each((_, el) => {
    let text = "";
    $(el)
      .find("w\\:t, w\\:tab, w\\:br, w\\:cr, w\\:noBreakHyphen")
      .each((__, run) => {
        // A paragraph inside a text box is visited on its own.
        if ($(run).closest("w\\:p")[0] !== el) return;
        if (run.tagName === "w:t") text += $(run).text();
        else if (run.tagName === "w:noBreakHyphen") text += "-";
        else text += " ";
      });
    text = tidy(text);
    if (!/[\p{L}\p{N}]/u.test(text)) return;
    const properties = $(el).children("w\\:pPr");
    const style = properties.children("w\\:pStyle").attr("w:val") || "";
    if (/code|verbatim/i.test(style)) return;
    if (text.length < PROSE_CELL && $(el).closest("w\\:tc").length) return;
    const heading =
      headings.has(style) || properties.children("w\\:outlineLvl").length > 0;
    blocks.push({ type: heading ? "heading" : "text", text });
  });
  return blocks;
}

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: 60000, maxBuffer: 256 * 1024 * 1024, env },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

// ---- What is said ----------------------------------------------------------

// The passage as the voice gets it: the same words without what would be read
// out as noise.
function spoken(text) {
  return tidy(
    text
      .replace(/\[(?:\d{1,3}(?:[,–-]\s*\d{1,3})*|[a-z]|edit|editar)\]/gi, "")
      .replace(/\[(?:citation needed|cita requerida)\]/gi, "")
      .replace(/\(?\bhttps?:\/\/\S+/g, "")
      .replace(/\S+@\S+\.\w+/g, "")
      .replace(/\{\w{1,6}\}/g, "")
      .replace(
        /\p{Extended_Pictographic}[\ufe0f\u200d\p{Emoji_Modifier}]*/gu,
        "",
      )
      .replace(/[*_`#|~^<>{}\\]+/g, " ")
      .replace(/\s+([,.;:!?])/g, "$1"),
  );
}

// A full stop after these does not end the sentence.
const ABBREVIATION =
  /(?:^|[\s(])(?:\p{Lu}|Mr|Mrs|Ms|Dr|Prof|St|vs|No|vol|pp?|ed|eds|cf|e\.g|i\.e|etc|ca|c|fig|Sr|Sra|Srta|Dra|D|Dña|Ud|Uds|núm|n\.º|art|cap|pág|págs|p\. ej|EE|aprox|av|Lic|Ing)\.$/u;

function sentences(text, locale) {
  const parts = [];
  for (const { segment } of new Intl.Segmenter(locale, {
    granularity: "sentence",
  }).segment(text)) {
    const last = parts.length - 1;
    if (last >= 0 && ABBREVIATION.test(parts[last].trim())) {
      parts[last] += segment;
    } else {
      parts.push(segment);
    }
  }
  return parts.map((part) => part.trim()).filter(Boolean);
}

// A sentence too long to speak in one breath, cut at its own pauses.
function cut(sentence) {
  if (sentence.length <= SEGMENT_MAX) return [sentence];
  const middle = sentence.length / 2;
  let best = -1;
  for (const marks of [/[;:]\s|\s[—–]\s/g, /,\s/g, /\s/g]) {
    for (const match of sentence.matchAll(marks)) {
      const at = match.index + match[0].length;
      if (Math.abs(at - middle) < Math.abs(best - middle)) best = at;
    }
    if (best > sentence.length * 0.2 && best < sentence.length * 0.8) break;
    best = -1;
  }
  if (best < 0) best = Math.floor(middle);
  return [
    ...cut(sentence.slice(0, best).trim()),
    ...cut(sentence.slice(best).trim()),
  ].filter(Boolean);
}

function segmentBlock(text, locale) {
  const segments = [];
  for (const piece of sentences(text, locale).flatMap(cut)) {
    const last = segments.length - 1;
    // Very short sentences are spoken together: alone they sound clipped.
    if (
      last >= 0 &&
      segments[last].length + piece.length < SEGMENT_MAX &&
      (segments[last].length < SEGMENT_MIN || piece.length < 25)
    ) {
      segments[last] += ` ${piece}`;
    } else {
      segments.push(piece);
    }
  }
  return segments;
}

const LANGUAGES = {
  English: "english",
  Spanish: "spanish",
  French: "french",
  Portuguese: "portuguese",
  Italian: "italian",
  German: "german",
};
const LOCALES = {
  english: "en",
  spanish: "es",
  french: "fr",
  portuguese: "pt",
  italian: "it",
  german: "de",
  russian: "ru",
  chinese: "zh",
  japanese: "ja",
  korean: "ko",
};

// For a text too short to be certain about ("La lectura ha terminado."): a
// voice has to be chosen all the same, and a Spanish sentence in an English
// voice is worse than a guess.
function likely(text) {
  const count = (re) => text.match(re)?.length || 0;
  const spanish =
    count(
      /(?<!\p{L})(la|el|los|las|de|del|al|que|en|se|lo|un|una|su|es|ha|por|con|y)(?!\p{L})/giu,
    ) +
    count(/\p{L}{2}(ción|dad|mente|ado|ada|ido|ida|ando|iendo)s?(?!\p{L})/giu);
  const english =
    count(
      /(?<!\p{L})(the|is|are|was|to|of|and|in|it|you|i|we|that|for|with|on|at|this|has|a)(?!\p{L})/giu,
    ) + count(/\p{L}{2}(ing|tion|ed|ly|ness)s?(?!\p{L})/giu);
  return spanish > english ? "spanish" : "english";
}

function languageOf(text) {
  const letters = text.match(/\p{L}/gu)?.length || 0;
  const share = (re) => (text.match(re)?.length || 0) / (letters || 1);
  if (share(/[\u3040-\u30ff]/g) > 0.1) return "japanese";
  if (share(/\p{Script=Hangul}/gu) > 0.3) return "korean";
  if (share(/\p{Script=Han}/gu) > 0.3) return "chinese";
  if (share(/\p{Script=Cyrillic}/gu) > 0.3) return "russian";
  return LANGUAGES[detectLanguage(text)] || null;
}

// From the middle too: a book opens with pages of names and dates.
function sample(blocks) {
  const text = blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  const middle = Math.floor(text.length / 2);
  return `${text.slice(0, 6000)}\n${text.slice(middle, middle + 6000)}`;
}

function compose({ title, source = "", kind, blocks, language }) {
  let total = 0;
  const kept = [];
  for (const block of blocks) {
    if (!spoken(block.text)) continue;
    // The same line twice running is a title repeated by the page.
    if (kept[kept.length - 1]?.text === block.text) continue;
    total += block.text.length;
    if (total > MAX_CHARS) break;
    kept.push(block);
  }
  while (kept.length > 1 && kept[kept.length - 1].type === "heading")
    kept.pop();
  if (!kept.length) throw fail("There is no text to read here.", 422);
  const main = language || languageOf(sample(kept)) || likely(sample(kept));
  const segments = [];
  kept.forEach((block, index) => {
    // A long passage in another language is read by that language's voice.
    let own = main;
    if (block.type === "text" && block.text.length >= 160) {
      own = languageOf(block.text) || main;
    }
    const pieces = segmentBlock(block.text, LOCALES[own]);
    pieces.forEach((text, i) => {
      const segment = { block: index, text };
      if (own !== main) segment.language = own;
      if (i === pieces.length - 1) {
        segment.pause = block.type === "heading" ? 0.7 : 0.55;
      }
      segments.push(segment);
    });
  });
  const first = kept.find((block) => block.type === "heading") || kept[0];
  const name = tidy(title) || first.text;
  return {
    title: name.length > 140 ? `${name.slice(0, 137).trimEnd()}…` : name,
    source,
    kind,
    language: main,
    blocks: kept.map(({ type, text }) => ({ type, text })),
    segments,
  };
}

// ---- The three ways in ------------------------------------------------------

// Lists that close an article and are not part of it.
const APPENDIX =
  /^(references|notes|footnotes|citations|sources|bibliography|further reading|see also|external links|related (articles|posts|stories)|referencias|notas|notas y referencias|bibliografía|véase también|enlaces externos|artículos relacionados)$/i;

function dropAppendices(blocks) {
  const at = blocks.findIndex(
    (block, i) =>
      i > blocks.length * 0.3 &&
      block.type === "heading" &&
      APPENDIX.test(block.text),
  );
  return at > 0 ? blocks.slice(0, at) : blocks;
}

const size = (blocks) => blocks.reduce((sum, b) => sum + b.text.length, 0);

function articleFromHtml(html, url) {
  const { Readability } = require("@mozilla/readability");
  const { parseHTML } = require("linkedom");
  const { document } = parseHTML(html);
  // Readability turns some of these into plain text, so they go first.
  for (const el of document.querySelectorAll(
    ".mw-editsection, sup.reference, .noprint, .infobox, .navbox, .hatnote",
  )) {
    el.remove();
  }
  const article = new Readability(document, { charThreshold: 200 }).parse();
  if (!article?.content) return null;
  const blocks = dropAppendices(htmlBlocks(article.content));
  const title = tidy(article.title);
  if (title && !(blocks[0]?.text === title)) {
    blocks.unshift({ type: "heading", text: title });
  }
  return { title, blocks, site: tidy(article.siteName) || hostOf(url) };
}

function hostOf(url) {
  return new URL(url).hostname.replace(/^www\./, "");
}

function normalizeUrl(raw) {
  const value = String(raw || "").trim();
  if (/\s/.test(value) || !value) return null;
  const candidate = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  if (
    !/^https?:\/\//i.test(value) &&
    !/^(www\.|[\w-]+(\.[\w-]+)*\.[a-z]{2,}\/)/i.test(value)
  ) {
    return null;
  }
  try {
    return new URL(candidate).toString();
  } catch {
    return null;
  }
}

function whyNot(problem, url) {
  if (/HTTP (404|410)/.test(problem)) {
    return `There is no page at that link any more (${hostOf(url)} says it does not exist).`;
  }
  if (/HTTP 429/.test(problem)) {
    return `${hostOf(url)} is getting too many requests just now. Try again in a minute.`;
  }
  if (/ENOTFOUND|EAI_AGAIN/.test(problem)) {
    return `Dive could not find ${hostOf(url)}. Check the link and your connection.`;
  }
  return `${hostOf(url)} does not let Dive read that page. Copy its text and paste it here instead.`;
}

async function fromUrl(rawUrl, web = require("../skills/research.js")) {
  const url = normalizeUrl(rawUrl);
  if (!url) throw fail("That is not a link Dive can open.");
  if (/\.pdf$|^\/pdf\//i.test(new URL(url).pathname)) {
    let buffer;
    try {
      buffer = await web.fetchBinaryGuarded(url, {
        timeout: 60000,
        maxBytes: 200 * 1024 * 1024,
      });
    } catch (error) {
      throw fail(whyNot(error.message, url), 422);
    }
    const name = `${decodeURIComponent(path.basename(new URL(url).pathname)).replace(/\.pdf$/i, "")}.pdf`;
    return { ...(await fromFile({ name, buffer })), source: url, kind: "link" };
  }
  let article = null;
  let problem = "";
  try {
    const html = await web.fetchHtml(url, {
      headers: { "User-Agent": web.pickWebUa() },
      failOnHttpError: true,
      timeout: 20000,
    });
    if (!web.CHALLENGE_PAGE_RE?.test(html.slice(0, 5000))) {
      article = articleFromHtml(html, url);
    }
  } catch (error) {
    problem = error.message;
  }
  const broken =
    article && article.blocks.some((b) => b.text.includes("\ufffd"));
  if (!article || broken || size(article.blocks) < ARTICLE_MIN_CHARS) {
    // The page needs a browser or turned Dive away: the same readers the chat
    // uses, which end in rendering it and in the web archives.
    const page = await web.readUrlContent(url, MAX_CHARS);
    if (page.ok) {
      const title = page.text.match(/^Title:\s*(.+)$/m)?.[1];
      const body = page.text.replace(
        /^[\s\S]{0,2000}?^Markdown Content:\s*\n/m,
        "",
      );
      const blocks = dropAppendices(await textBlocks(body));
      if (!article || broken || size(blocks) > size(article.blocks)) {
        article = {
          title: tidy(title) || article?.title || "",
          blocks,
          site: hostOf(url),
        };
      }
    } else if (!article) {
      problem ||= page.error;
    }
  }
  if (!article || !article.blocks.length) throw fail(whyNot(problem, url), 422);
  return compose({
    title: article.title || article.site,
    source: url,
    kind: "link",
    blocks: article.blocks,
  });
}

async function withTemporaryFile(buffer, extension, use) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "dive-read-aloud-"));
  const file = path.join(folder, `document${extension}`);
  try {
    fs.writeFileSync(file, buffer);
    return await use(file);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

async function fromFile({ name, buffer, source = "" }, env = process.env) {
  const extension = path.extname(name || "").toLowerCase();
  if (!DOCUMENT_EXTENSIONS.includes(extension)) {
    throw fail(
      `Dive cannot read ${extension || "this kind of"} files aloud. It reads Word, PDF, EPUB, Markdown, text, RTF, OpenDocument and web pages.`,
      415,
    );
  }
  let title = tidy(path.basename(name, path.extname(name)).replace(/_/g, " "));
  let blocks;
  if ([".md", ".markdown"].includes(extension)) {
    blocks = await markdownBlocks(buffer.toString("utf8"));
  } else if (extension === ".txt") {
    blocks = await textBlocks(buffer.toString("utf8"));
  } else if ([".html", ".htm"].includes(extension)) {
    const html = buffer.toString("utf8");
    const article = articleFromHtml(html, "https://localhost/");
    blocks = article?.blocks.length ? article.blocks : htmlBlocks(html);
    title = article?.title || title;
  } else {
    blocks = await withTemporaryFile(buffer, extension, async (file) => {
      if (extension === ".docx") return docxBlocks(file);
      if (extension === ".pdf") {
        let raw;
        try {
          raw = await run("pdftotext", ["-enc", "UTF-8", file, "-"], env);
        } catch (error) {
          throw fail(
            error.code === "ENOENT"
              ? "Reading a PDF needs pdftotext (brew install poppler)."
              : "Dive could not read this PDF.",
            422,
          );
        }
        const found = pdfBlocks(raw);
        if (size(found) < 40) {
          throw fail(
            "This PDF holds pictures of pages, not text, so there is nothing to read yet. Run text recognition (OCR) on it first.",
            422,
          );
        }
        return found;
      }
      if (extension === ".epub") {
        const { extractEpub } = require("../library/epub.js");
        const book = await extractEpub(file);
        title = tidy(book.title) || title;
        return book.text
          .split(/\n+/)
          .map((line) => ({
            type: /^# /.test(line) ? "heading" : "text",
            text: tidy(line.replace(/^# /, "")),
          }))
          .filter((block) => block.text);
      }
      // Word before 2007, RTF and OpenDocument: macOS converts them itself.
      if (process.platform !== "darwin") {
        throw fail(`Reading ${extension} files needs a Mac. Save it as .docx.`);
      }
      try {
        const html = await run("/usr/bin/textutil", [
          "-convert",
          "html",
          "-stdout",
          file,
        ]);
        // It writes list bullets and footnote numbers as ordinary characters.
        return htmlBlocks(html)
          .map((block) => ({
            ...block,
            text: block.text
              .replace(/^[•◦▪‣⁃]\s*/, "")
              .replace(/(\p{L}[.,;:!?»”"’)]*)\d{1,3}(?=\s|$)/gu, (all, word) =>
                /[.,;:!?»”"’)]$/.test(word) ? word : all,
              ),
          }))
          .filter((block) => block.text);
      } catch {
        throw fail("Dive could not open this document.", 422);
      }
    });
  }
  return compose({ title, source: source || name, kind: "document", blocks });
}

async function fromText(text, title = "") {
  const value = String(text || "");
  if (!value.trim()) throw fail("Paste a link or some text first.");
  const blocks = await textBlocks(value);
  const reading = compose({ title, kind: "text", blocks });
  if (!tidy(title)) {
    const opening = reading.blocks[0].text;
    reading.title =
      opening.length > 70
        ? `${opening.slice(0, 70).replace(/\s+\S*$/, "")}…`
        : opening;
  }
  return reading;
}

// Pasted into one box: a link by itself is opened, anything else is read.
async function fromInput(value, title) {
  const url = normalizeUrl(value);
  return url ? fromUrl(url) : fromText(value, title);
}

const newId = () => crypto.randomBytes(8).toString("hex");

module.exports = {
  DOCUMENT_EXTENSIONS,
  LOCALES,
  articleFromHtml,
  compose,
  fromFile,
  fromInput,
  fromText,
  fromUrl,
  languageOf,
  newId,
  normalizeUrl,
  pdfBlocks,
  plainBlocks,
  segmentBlock,
  spoken,
};
