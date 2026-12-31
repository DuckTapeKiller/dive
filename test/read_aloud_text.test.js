// What Read Aloud takes from a link, a document or a pasted text: only what a
// person would read out, in the order it is written, cut into passages.
const assert = require("node:assert");
const test = require("node:test");

const { zip } = require("./helpers/zip.js");
const text = require("../server/read-aloud-text.js");

const spokenOf = (reading) => reading.segments.map((s) => s.text).join(" ");
const markdown = (value) =>
  text.fromFile({ name: "note.md", buffer: Buffer.from(value) }, process.env);

test("Markdown is read without its marks, code, tables or footnotes", async () => {
  const reading = await markdown(
    [
      "---",
      "tags: [walk]",
      "---",
      "# Morning walk",
      "",
      "The *old* road runs past [the mill](https://example.com/mill).[^1] See [[Places/Mill|the mill note]].",
      "",
      "```js",
      'console.log("never read this");',
      "```",
      "",
      "- First, the gate.",
      "- Then the bridge.",
      "",
      "[^1]: A footnote nobody should hear.",
    ].join("\n"),
  );
  assert.equal(
    spokenOf(reading),
    "Morning walk The old road runs past the mill. See the mill note. First, the gate. Then the bridge.",
  );
  assert.equal(reading.title, "note");
  assert.deepEqual(reading.blocks[0], {
    type: "heading",
    text: "Morning walk",
  });
});

test("an article keeps its text in order and loses the page around it", () => {
  const paragraph = (words) =>
    `<p>${words} ${"The river was low that summer and the boats lay on the sand. ".repeat(4)}</p>`;
  const reading = text.articleFromHtml(
    `<html lang="en"><head><title>Low water</title></head><body>
      <nav><a href="/">Home</a><a href="/shop">Shop</a></nav>
      <article><h1>Low water</h1>${paragraph("First part.")}
      <h2>The boats</h2>${paragraph("Second part.")}
      <script>track()</script></article>
      <footer>Subscribe to our newsletter</footer></body></html>`,
    "https://example.com/low-water",
  );
  const all = JSON.stringify(reading);
  assert.ok(all.indexOf("First part.") < all.indexOf("The boats"));
  assert.ok(all.indexOf("The boats") < all.indexOf("Second part."));
  assert.doesNotMatch(all, /Shop|track\(\)|newsletter/);
});

test("the language is found, also for a single short sentence", async () => {
  const language = async (value) => (await text.fromText(value)).language;
  assert.equal(await language("La lectura ha sido detenida."), "spanish");
  assert.equal(await language("The reading has stopped."), "english");
  assert.equal(
    await language("El mar estaba tranquilo y la calle, vacía como nunca."),
    "spanish",
  );
});

test("no passage is long, none is empty, and nothing is lost", async () => {
  const sentence =
    "Dr. Hale, who had lived there since 1902, said that the mill was older than the road.";
  const value = `${Array(40).fill(sentence).join(" ")}\n\n${"word ".repeat(400)}`;
  const reading = await text.fromText(value);
  for (const { text: passage } of reading.segments) {
    assert.ok(passage.trim());
    assert.ok(passage.length <= 420, `${passage.length} characters`);
  }
  const squeeze = (v) => v.replace(/\s+/g, "");
  assert.equal(squeeze(spokenOf(reading)), squeeze(value));
  // "Dr." does not end a sentence.
  assert.ok(!reading.segments.some((s) => /Dr\.$/.test(s.text)));
});

test("an empty text and an unknown kind of file are refused in plain words", async () => {
  await assert.rejects(text.fromText("  \n "), /link or some text/);
  await assert.rejects(
    text.fromFile({ name: "photo.png", buffer: Buffer.from("x") }, process.env),
    (error) => error.statusCode >= 400 && error.message.length > 10,
  );
});

test("bullets and footnote numbers from old formats are not read", async (t) => {
  if (process.platform !== "darwin") return t.skip("textutil is part of macOS");
  const rtf =
    "{\\rtf1\\ansi The road runs down to the sea.1 It was built in 1784.\\par \\bullet  First, the gate.\\par}";
  const reading = await text.fromFile(
    { name: "note.rtf", buffer: Buffer.from(rtf) },
    process.env,
  );
  assert.equal(
    spokenOf(reading),
    "The road runs down to the sea. It was built in 1784. First, the gate.",
  );
});

test("a Word document is read without its footnotes or deleted words", async () => {
  const run = (value) => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`;
  const document = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${run("The gate")}</w:p>
      <w:p>${run("It was ")}<w:del><w:r><w:delText>never </w:delText></w:r></w:del>${run("open.")}<w:r><w:footnoteReference w:id="1"/></w:r></w:p>
    </w:body></w:document>`;
  const reading = await text.fromFile(
    {
      name: "gate.docx",
      buffer: zip({
        "word/document.xml": document,
        "word/styles.xml": `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`,
      }),
    },
    process.env,
  );
  assert.equal(spokenOf(reading), "The gate It was open.");
  assert.equal(reading.blocks[0].type, "heading");
});
