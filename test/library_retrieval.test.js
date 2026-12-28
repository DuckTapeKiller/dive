// The search by meaning (library/retrieval.js) on a real database: small EPUBs
// in two languages are indexed with the bundled SQLite and searched. The
// embedding model is a stand-in that knows which words mean the same in both
// languages, so the results depend on the search and not on a model.
const assert = require("assert");
const { execFileSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { zip } = require("./helpers/zip");

// Must be set before store.js resolves its files from the data directory.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dive-retrieval-test-"));
process.env.DIVE_DATA_DIR = dataDir;

const {
  buildChatLibraryContext,
  getLibraryStatus,
  indexLibrary,
  loadLibraryConfig,
  normalizeConfig,
  prepareLibrary,
  retrieveFromLibrary,
  saveLibraryConfig,
  searchLibrary,
} = require("../library/store");
const {
  bestPart,
  parseVersions,
  questionVersions,
  translationPrompt,
} = require("../library/retrieval");
const { stemWords } = require("../library/words");
const defaultConfig = require("../library/config.default.json");

// ------------------------------------------------------- the embedding model

const DIMENSIONS = 768;
const SAME_MEANING = [
  ["fascism", "fascismo", "fascist", "fascista"],
  ["dictators", "dictadores", "dictator", "dictador"],
  ["thought", "think", "pensaba", "opinion", "opinaba"],
  ["dreams", "sueños", "dream", "sueño"],
  ["childhood", "infancia", "child", "niño"],
  ["bread", "pan"],
  ["oven", "horno"],
  ["crowd", "masa", "masses"],
  ["author", "autor", "autores"],
  ["harbour", "puerto"],
  ["fever", "fiebre"],
  ["medicine", "medicina"],
  ["ship", "barco"],
  ["white", "blanco"],
  ["pasajero", "pasajes"],
];
const MEANING = new Map(
  SAME_MEANING.flatMap((words, i) => words.map((word) => [word, `m${i}`])),
);
const SMALL_WORDS = new Set(
  "a about an and at by did does for he his in is it mean of on that the they to was what who with con de del el en la las los por que quién qué se significa su trata un una vio y".split(
    " ",
  ),
);
const LONGEST_INPUT = 1210;

const directions = new Map();
function direction(meaning) {
  if (!directions.has(meaning)) {
    let seed = 2166136261;
    for (const char of meaning) {
      seed = Math.imul(seed ^ char.codePointAt(0), 16777619) >>> 0;
    }
    directions.set(
      meaning,
      Array.from({ length: DIMENSIONS }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 2 ** 32 - 0.5;
      }),
    );
  }
  return directions.get(meaning);
}

function embedding(text) {
  const sum = new Array(DIMENSIONS).fill(0);
  for (const word of text.toLowerCase().match(/\p{L}+/gu) || []) {
    if (word === "search" || word === "query" || word === "document") continue;
    const weight = SMALL_WORDS.has(word) ? 0.1 : 1;
    direction(MEANING.get(word) || word).forEach((value, i) => {
      sum[i] += weight * value;
    });
  }
  const length = Math.hypot(...sum) || 1;
  return sum.map((value) => value / length);
}

// Requests it refuses because it is still loading its model, and what it was
// asked to read. The reranker is on the same server.
let loading = 0;
let read = [];
let rerank = null;
const embedder = http.createServer((req, res) => {
  let body = "";
  req.on("data", (part) => {
    body += part;
  });
  req.on("end", () => {
    if (req.url === "/v1/rerank" && rerank) {
      res.end(JSON.stringify(rerank(JSON.parse(body))));
      return;
    }
    if (req.url !== "/v1/embeddings") {
      res.writeHead(404).end();
      return;
    }
    const { input } = JSON.parse(body);
    read.push(...input);
    if (loading > 0) {
      loading -= 1;
      res.writeHead(503).end('{"error":"Loading model"}');
      return;
    }
    if (input.some((text) => text.length > LONGEST_INPUT)) {
      res.writeHead(400).end('{"error":"the input is too large"}');
      return;
    }
    res.end(
      JSON.stringify({
        data: input.map((text, index) => ({
          index,
          embedding: embedding(text),
        })),
      }),
    );
  });
});

// ----------------------------------------------------------------- the books

function epub({ title, author, chapters }) {
  const names = chapters.map((_chapter, i) => `c${i}`);
  return zip({
    "META-INF/container.xml":
      '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    "book.opf": `<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>${title}</dc:title><dc:creator>${author}</dc:creator></metadata><manifest>${names.map((name) => `<item id="${name}" href="${name}.xhtml" media-type="application/xhtml+xml"/>`).join("")}</manifest><spine>${names.map((name) => `<itemref idref="${name}"/>`).join("")}</spine></package>`,
    ...Object.fromEntries(
      chapters.map(([heading, ...paragraphs], i) => [
        `${names[i]}.xhtml`,
        `<html><body><h1>${heading}</h1>${paragraphs.map((text) => `<p>${text}</p>`).join("")}</body></html>`,
      ]),
    ),
  });
}

const BOOKS = {
  "transition.epub": {
    title: "Civilization in Transition",
    author: "Carl Gustav Jung",
    chapters: [
      [
        "After the Catastrophe",
        "The dictators took hold of a crowd that no longer knew itself, and fascism gave the masses an old god in a new uniform. Whoever had looked closely at the soul of the nation could have seen the storm gather years before it broke.",
      ],
      [
        "On Dreams",
        "In dreams the soul speaks in pictures. A dream about a river seldom means the river, and the patient who tells it knows more than he admits to the doctor who listens to him in the evening.",
      ],
    ],
  },
  "recuerdos.epub": {
    title: "Recuerdos, sueños, pensamientos",
    author: "Carl Gustav Jung",
    chapters: [
      [
        "Los años oscuros",
        "Los dictadores hablaban a una masa que ya no pensaba por sí misma. El fascismo me pareció una posesión, un viento antiguo que arrastraba a pueblos enteros, y así lo dije a quienes me preguntaron en aquellos años.",
      ],
      [
        "Infancia",
        "En mi infancia jugaba solo junto al lago. El niño que fui guardaba un secreto en el desván, y ninguna persona de la casa supo nunca lo que escondía entre las vigas del tejado.",
      ],
    ],
  },
  "historia.epub": {
    title: "Breve historia política",
    author: "Ana Belmonte",
    chapters: [
      [
        "El siglo veinte",
        "El fascismo llegó al poder con el apoyo de los terratenientes y de una parte de la industria. Los sindicatos fueron disueltos en pocos meses y la prensa quedó en manos del partido.",
      ],
      [
        "Del oficio",
        "Un libro sobrevive a quien lo firma. Tras la muerte del autor queda un nombre en la cubierta, y se discute con el autor como si viviera: que el autor quiso esto, que el autor calló aquello, que nadie leyó bien a su autor. Con Jung pasó lo mismo, y todavía hay quien escribe contra Jung, quien jura por Jung, quien sueña con Jung y quien no ha abierto un libro de Jung.",
      ],
      [
        "Las urnas",
        "La voluntad del pueblo cabía en una caja de madera, y el alcalde la abría de noche con dos testigos. El poder no cambiaba de manos.",
      ],
      [
        "Un cuaderno",
        "En el cuaderno que dejó en la pensión de la montaña, entre recetas, cuentas y nombres de estaciones, una línea dice que todo lo que vive es voluntad de poder, y debajo hay una fecha y un dibujo de un puente.",
      ],
    ],
  },
  "canciones.epub": {
    title: "Canciones del puerto",
    author: "Varios Autores",
    chapters: [
      [
        "Despedida",
        "Cantaban los hombres en el muelle la muerte de un marinero, y las mujeres respondían desde la orilla con otra canción más lenta, la que se guardaba para los barcos que no iban a volver.",
      ],
    ],
  },
  "baking.epub": {
    title: "The Patient Baker",
    author: "Ruth Alder",
    chapters: [
      [
        "Crusts",
        "Good bread asks for a hot oven and for time. Leave the dough under a cloth, fold it twice and do not open the oven door before the crust has taken its colour, however good it smells.",
      ],
    ],
  },
  "panes.epub": {
    title: "Panes de pueblo",
    author: "Luis Herrera",
    chapters: [
      [
        "La corteza",
        "El pan pide un horno muy caliente y tiempo. La masa reposa bajo un paño, se pliega dos veces y nadie abre la puerta del horno hasta que la corteza ha tomado color, por bien que huela.",
      ],
    ],
  },
};

// Dive leaves out books with hardly any text, so every book also gets a chapter
// about something no test asks for.
const FILLER = {
  English: [
    "ferry",
    "lighthouse",
    "orchard",
    "carpenter",
    "blizzard",
    "violin",
    "harbour",
    "quarry",
  ].map(
    (thing) =>
      `The ${thing} was the first thing travellers noticed when they reached the valley, and for many years nobody there could remember who had put it in that place or why it had been kept in such good order through every winter.`,
  ),
  Spanish: [
    "campanario",
    "molino",
    "telégrafo",
    "acueducto",
    "naranjal",
    "taller",
    "embarcadero",
    "mirador",
  ].map(
    (cosa) =>
      `El ${cosa} era lo primero que veían los viajeros cuando llegaban al valle, y durante muchos años nadie supo decir quién lo había puesto en aquel sitio ni por qué seguía tan bien cuidado después de cada invierno.`,
  ),
};
for (const book of Object.values(BOOKS)) {
  const spanish = /\b(el|la|los)\b/i.test(book.chapters[0][1]);
  book.chapters.push(
    spanish
      ? ["El valle", ...FILLER.Spanish]
      : ["The Valley", ...FILLER.English],
  );
}

const booksDir = path.join(dataDir, "books");
let ready = "";

async function sql(statement, file = "") {
  const { databasePath, sqliteExtensionPath } = await getLibraryStatus();
  const output = execFileSync(
    sqliteExtensionPath,
    ["-json", file || databasePath, statement],
    { encoding: "utf8" },
  );
  return output.trim() ? JSON.parse(output) : [];
}

function config(overrides = {}) {
  return normalizeConfig({
    ...defaultConfig,
    sources: [
      { name: "Books", type: "book", path: booksDir, extensions: [".epub"] },
    ],
    search: { ...defaultConfig.search, keywordEnabled: true },
    embedding: {
      ...defaultConfig.embedding,
      enabled: true,
      model: "two-language-stand-in",
      ollamaBaseUrl: `http://127.0.0.1:${embedder.address().port}`,
    },
    ...overrides,
  });
}

test.before(async () => {
  fs.mkdirSync(booksDir, { recursive: true });
  for (const [name, book] of Object.entries(BOOKS)) {
    fs.writeFileSync(path.join(booksDir, name), epub(book));
  }
  await new Promise((resolve) => embedder.listen(0, "127.0.0.1", resolve));
  saveLibraryConfig(config());
  try {
    await indexLibrary({ config: loadLibraryConfig(), compact: false });
    const { embedding: state } = await getLibraryStatus();
    if (!state.sqliteVecConfigured) ready = "no sqlite-vec for this system";
  } catch (error) {
    if (!/sqlite3 was not found|contentless_delete/i.test(error.message)) {
      throw error;
    }
    ready = error.message;
  }
});
test.after(() => {
  embedder.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// What a chat model answers when it is asked to write the question in both
// languages.
const TRANSLATIONS = {
  "What did Jung think of fascism?": "¿Qué pensaba Jung del fascismo?",
  "¿Qué pensaba Jung del fascismo?": "What did Jung think of fascism?",
  "How hot is the oven for bread?": "¿Cómo de caliente está el horno del pan?",
  'What does "God is dead" mean?': "¿Qué significa «Dios ha muerto»?",
  '¿Qué medicina daban contra la fiebre en el "barco blanco"?':
    'What medicine did they give against fever on the "white ship"?',
  "What is The Lantern about?": "¿De qué trata The Lantern?",
  'What is "The Lantern" about?': "¿De qué trata «The Lantern»?",
  "Paul Reed on The Lantern": "Paul Reed sobre The Lantern",
  "What is Childhood Dreams about?": "¿De qué trata Childhood Dreams?",
  "who wrote about stormy nights?": "¿quién escribió sobre noches de tormenta?",
  "Summarise The Lantern by Nora Field": "Resume The Lantern de Nora Field",
  "What does Nora Field say about letters?":
    "¿Qué dice Nora Field sobre las cartas?",
  "What is Aura about?": "¿De qué trata Aura?",
  'What is "Aura" about?': "¿De qué trata «Aura»?",
  "what is aura": "¿Qué es aura?",
  'What does "aura" mean?': "¿Qué significa «aura»?",
  "¿De qué trata El pasajero?": "What is El pasajero about?",
};
function translator(asked = [], place = () => "any") {
  return async ([{ content }]) => {
    if (!/Question: /.test(content)) return place(content);
    asked.push(content);
    const question = content.match(/Question: (.*)$/s)[1];
    const other = TRANSLATIONS[question];
    const [en, es] = /[¿ñ]/.test(question)
      ? [other, question]
      : [question, other];
    return JSON.stringify({ en, es });
  };
}
const titles = (passages) => passages.map((passage) => passage.title);

// ---------------------------------------------------------------- the search

test("a question finds the answer in both languages, whichever it is asked in", async (t) => {
  if (ready) return t.skip(ready);
  for (const question of [
    "What did Jung think of fascism?",
    "¿Qué pensaba Jung del fascismo?",
  ]) {
    const { passages, report } = await retrieveFromLibrary(question, {
      complete: translator(),
      limit: 5,
    });
    assert.deepStrictEqual(report.authors, ["Carl Gustav Jung"], question);
    assert.deepStrictEqual(
      titles(passages.slice(0, 2)).sort(),
      ["Civilization in Transition", "Recuerdos, sueños, pensamientos"],
      question,
    );
    for (const passage of passages.slice(0, 2)) {
      assert.match(passage.text, /fascism/i, question);
    }
  }
});

test("without a model to translate it, or when the model fails, the question is searched as it is", async (t) => {
  if (ready) return t.skip(ready);
  const question = "What did Jung think of fascism?";
  for (const complete of [
    undefined,
    async () => {
      throw new Error("the model is not loaded");
    },
    async () => "I am sorry, I cannot do that.",
  ]) {
    const { passages, report } = await retrieveFromLibrary(question, {
      complete,
      limit: 3,
    });
    assert.deepStrictEqual(report.versions, { English: question });
    assert.match(passages[0].text, /fascism/i);
    assert.strictEqual(passages[0].author, "Carl Gustav Jung");
  }
});

test("a question that names nobody is answered by any book", async (t) => {
  if (ready) return t.skip(ready);
  const { passages, report } = await retrieveFromLibrary(
    "How hot is the oven for bread?",
    { complete: translator(), limit: 2 },
  );
  assert.deepStrictEqual(report.authors, []);
  assert.deepStrictEqual(titles(passages).sort(), [
    "Panes de pueblo",
    "The Patient Baker",
  ]);
});

test("an ordinary word is not taken for an author's name", async (t) => {
  if (ready) return t.skip(ready);
  const { passages, report } = await retrieveFromLibrary(
    "la muerte del autor",
    { limit: 3 },
  );
  assert.deepStrictEqual(report.authors, []);
  assert.strictEqual(passages[0].heading, "Del oficio");
  const asked = await retrieveFromLibrary("que pensaba jung del fascismo", {
    limit: 3,
  });
  assert.deepStrictEqual(asked.report.authors, ["Carl Gustav Jung"]);
  const written = await retrieveFromLibrary("canciones de Autores", {
    limit: 3,
  });
  assert.deepStrictEqual(written.report.authors, ["Varios Autores"]);
  // A name stays as it is in the other language, an ordinary word does not.
  for (const [english, authors] of [
    ["the death of Autor", ["Varios Autores"]],
    ["the death of the writer", []],
  ]) {
    const { report: translated } = await retrieveFromLibrary(
      "la muerte del autor",
      {
        limit: 3,
        complete: async () =>
          JSON.stringify({ es: "la muerte del autor", en: english }),
      },
    );
    assert.deepStrictEqual(translated.authors, authors, english);
  }
});

test("words that belong together are looked for together", async (t) => {
  if (ready) return t.skip(ready);
  for (const question of [
    "la voluntad de poder",
    "¿Qué es la voluntad de poder?",
    "¿Qué industria tiene voluntad de poder?",
  ]) {
    const { passages } = await retrieveFromLibrary(question, { limit: 3 });
    assert.match(passages[0].text, /voluntad de poder/, question);
  }
});

test("only the chosen books are searched", async (t) => {
  if (ready) return t.skip(ready);
  const [{ id }] = await sql(
    "SELECT id FROM library_files WHERE title = 'Breve historia política';",
  );
  const passages = await searchLibrary("What did Jung think of fascism?", {
    fileIds: [id],
    limit: 5,
    complete: translator(),
  });
  assert.ok(passages.length > 0);
  assert.ok(passages.every((passage) => passage.fileId === id));
});

test("a passage that says the quoted words comes first", async (t) => {
  if (ready) return t.skip(ready);
  const passages = await searchLibrary(
    'What did Jung think of fascism? "la puerta del horno"',
    { limit: 5 },
  );
  assert.strictEqual(passages[0].title, "Panes de pueblo");
});

// A library with a very long book, where words are as rare as in a real one.
const QUOTATION = "un barco en la isla del faro";
const again = (text) => `${text} `.repeat(Math.ceil(900 / text.length));
const NOVELS = {
  "noches.epub": {
    title: "Las noches",
    author: "Inés Rivas",
    chapters: [
      [
        "Diario",
        ...Array.from(
          { length: 400 },
          (_night, i) =>
            `Noche ${i + 1}. ${again("¿Quién vio en la isla un barco? Nadie vio un barco del faro.")}`,
        ),
        `${again("El barco dejó cartas en la isla y volvió sin nadie.")} En el dorso pone: ${QUOTATION}.`,
        again("El barco blanco entró en la bahía con las velas rotas."),
        again("Dios no contesta al muerto, y el muerto no pregunta por Dios."),
        `${again("El cura cerró el libro y miró a los hombres del muelle.")} Dios ha muerto, dijo.`,
      ],
    ],
  },
  "letters.epub": {
    title: "Letters Home",
    author: "Ann Cole",
    chapters: [
      [
        "Letters",
        ...Array.from({ length: 100 }, (_letter, i) => {
          const subject = i % 3 ? "nothing" : "stormy nights";
          const verb = i % 50 ? "say" : "mean";
          return `Letter ${i + 1}. ${again(`Who wrote that this is about ${subject}, and what does it ${verb}?`)}`;
        }),
      ],
    ],
  },
  "lantern.epub": {
    title: "The Lantern: A Novel",
    author: "Nora Field",
    chapters: [
      [
        "One",
        again("The Lantern is the story of a keeper and of the sea."),
        again(
          "They talked about sails, names, boots, clocks, storms, wool, rope, salt and winter.",
        ),
        again("Her brother left for the city and never answered a letter."),
      ],
    ],
  },
  "harbour.epub": {
    title: "Harbour Songs",
    author: "Nora Field",
    chapters: [
      [
        "One",
        `${again("The boats are back and the women sing on the quay.")} One of them held up the lantern.`,
        `${again("The baker counts his loaves and closes early.")} The lantern went out.`,
        `${again("A letter from her brother lies between two songs.")} It was in The Lantern that he had left.`,
      ],
    ],
  },
  "storm.epub": {
    title: "Stormy Nights",
    author: "Lena Moss",
    chapters: [
      [
        "One",
        again("A cook counts the plates and shuts the kitchen."),
        again("Her sister paints a chair green and sells it to a tailor."),
      ],
    ],
  },
  "dreams.epub": {
    title: "Childhood Dreams",
    author: "Olga Prat",
    chapters: [
      [
        "Uno",
        again("Nadie en el pueblo sabe leer y las cartas se amontonan."),
        again("Una niña anota los sueños de su infancia en una pared."),
        again("¿De qué trata, y por qué?"),
      ],
    ],
  },
  "pasajero.epub": {
    title: "El pasajero",
    author: "Marta Gil",
    chapters: [
      [
        "Uno",
        again("Subió al tren sin billete y nadie le preguntó adónde iba."),
        again("En la última estación lo esperaba una mujer con un paraguas."),
      ],
    ],
  },
  "pasajes.epub": {
    title: "Pasajes",
    author: "Julio Rey",
    chapters: [
      [
        "Uno",
        again("Las galerías de cristal cierran a las nueve de la noche."),
        again("Un hombre vende sellos junto a la escalera de hierro."),
      ],
    ],
  },
  "aura.epub": {
    title: "Aura",
    author: "Elsa Montes",
    chapters: [
      [
        "Uno",
        again(
          "The old woman shows him a room without windows; what does she mean?",
        ),
        again(
          "At night he translates the letters of a general who died long ago.",
        ),
      ],
    ],
  },
  "essays.epub": {
    title: "Winter Essays",
    author: "Paul Reed",
    chapters: [
      [
        "Doors",
        `The lantern that Reed hangs by the door burns all winter. ${again("Letters wait on a table and snow covers the stairs.")}`,
        again("Against fever the doctor of the ship gave a medicine of bark."),
        `${again("A museum sells copies, posters, postcards, stamps and mugs to its visitors.")} So a painting loses its aura.`,
        `${again("Nobody buys a book in winter, and those who do read it in spring.")} That year Field published The Lantern.`,
        `${again("Old men quarrel over the weather until the wine is finished.")} One of them, Paul, says that God is dead.`,
      ],
    ],
  },
};
let novels = null;
async function libraryOfNovels() {
  if (novels) return novels;
  const folder = path.join(dataDir, "novels");
  fs.mkdirSync(folder);
  for (const [name, book] of Object.entries(NOVELS)) {
    fs.writeFileSync(path.join(folder, name), epub(book));
  }
  novels = config({
    databasePath: path.join(dataDir, "novels.sqlite"),
    sources: [
      { name: "Books", type: "book", path: folder, extensions: [".epub"] },
    ],
  });
  const { chunks } = await indexLibrary({ config: novels, compact: false });
  assert.ok(chunks > 350, `${chunks} passages`);
  return novels;
}

test("a quotation is found among hundreds of passages that have its words", async (t) => {
  if (ready) return t.skip(ready);
  const [first] = await searchLibrary(`¿Quién vio "${QUOTATION}"?`, {
    config: await libraryOfNovels(),
    limit: 5,
  });
  assert.ok(first.text.includes(QUOTATION), first.text);
});

test("a quotation is looked for as each language has it", async (t) => {
  if (ready) return t.skip(ready);
  const passages = await searchLibrary('What does "God is dead" mean?', {
    config: await libraryOfNovels(),
    complete: translator(),
    limit: 5,
  });
  const [first, second] = passages.map(({ text }) => text);
  assert.match(`${first} ${second}`, /God is dead/);
  assert.match(`${first} ${second}`, /Dios ha muerto/);
});

test("a term between quotation marks does not take over a question that asks more", async (t) => {
  if (ready) return t.skip(ready);
  const [first] = await searchLibrary(
    '¿Qué medicina daban contra la fiebre en el "barco blanco"?',
    {
      config: await libraryOfNovels(),
      complete: translator(),
      limit: 5,
    },
  );
  assert.match(first.text, /Against fever/);
});

test("a question about a book is answered from the book, by its short title", async (t) => {
  if (ready) return t.skip(ready);
  for (const question of [
    "What is The Lantern about?",
    'What is "The Lantern" about?',
  ]) {
    const { passages, report } = await retrieveFromLibrary(question, {
      config: await libraryOfNovels(),
      complete: translator(),
      limit: 5,
    });
    assert.deepStrictEqual(report.works, ["Nora Field — The Lantern: A Novel"]);
    // First what the book says of itself, not where it says "about".
    assert.match(passages[0].text, /the story of a keeper/, question);
  }
});

test("what a book is about is asked of the whole question, not of the words around its title", async (t) => {
  if (ready) return t.skip(ready);
  const [first] = await searchLibrary("What is Childhood Dreams about?", {
    config: await libraryOfNovels(),
    complete: translator(),
    limit: 5,
  });
  assert.match(first.text, /sueños de su infancia/);
});

test("plain words that are also a title are not a book", async (t) => {
  if (ready) return t.skip(ready);
  const { candidates, report } = await retrieveFromLibrary(
    "who wrote about stormy nights?",
    {
      config: await libraryOfNovels(),
      complete: translator(),
      limit: 5,
      explain: true,
    },
  );
  assert.deepStrictEqual(report.works, ["Lena Moss — Stormy Nights"]);
  assert.ok(candidates.some(({ passage }) => passage.title === "Letters Home"));
  assert.ok(candidates.every(({ signals }) => !signals.itself));
});

test("a book that is not by the author asked about stands back", async (t) => {
  if (ready) return t.skip(ready);
  const { passages, report } = await retrieveFromLibrary(
    "Paul Reed on The Lantern",
    {
      config: await libraryOfNovels(),
      complete: translator(),
      limit: 5,
    },
  );
  assert.deepStrictEqual(report.works, ["Nora Field — The Lantern: A Novel"]);
  const byReed = passages.filter(({ title }) => title === "Winter Essays");
  assert.ok(byReed.length >= 4, `${byReed.length} of 5 by Paul Reed`);
});

test("an author named with one of their books does not bring in the others", async (t) => {
  if (ready) return t.skip(ready);
  const signalsOf = async (question) => {
    const { candidates } = await retrieveFromLibrary(question, {
      config: await libraryOfNovels(),
      complete: translator(),
      limit: 5,
      explain: true,
    });
    return (title) =>
      candidates.filter(({ passage }) => passage.title.startsWith(title));
  };
  const named = await signalsOf("Summarise The Lantern by Nora Field");
  assert.ok(named("Harbour Songs").length >= 3);
  assert.ok(named("The Lantern").every(({ signals }) => signals.byAuthor));
  assert.ok(named("Harbour Songs").every(({ signals }) => !signals.byAuthor));
  // "the lantern" and "The lantern went out" are not the title of a book.
  for (const { passage, signals } of named("Harbour Songs")) {
    const speaksOfIt = passage.text.includes("The Lantern");
    assert.strictEqual(signals.itself > 0, speaksOfIt, passage.text);
  }

  const all = await signalsOf("What does Nora Field say about letters?");
  for (const title of ["The Lantern", "Harbour Songs"]) {
    assert.ok(all(title).length, title);
    assert.ok(all(title).every(({ signals }) => signals.byAuthor));
  }
});

test("the search tells the language of a question from its own words, not from a title", async (t) => {
  if (ready) return t.skip(ready);
  for (const [question, en, es, language] of [
    [
      "who is it that Las noches de la isla is about",
      "who is it that Las noches de la isla is about",
      "¿de quién trata Las noches de la isla?",
      "English",
    ],
    [
      "resumeme the lantern de nora field",
      "Summarise The Lantern by Nora Field",
      "Resume El farol de Nora Field",
      "Spanish",
    ],
    // Without accents or question marks only the translations tell it.
    [
      "claudiano poeta latino",
      "Claudian Latin poet",
      "claudiano poeta latino",
      "Spanish",
    ],
    [
      "Claudian Latin poet",
      "Claudian Latin poet",
      "claudiano poeta latino",
      "English",
    ],
    // Neither a title nor a name says who asks for it.
    ["Aura", "Aura", "Aura", ""],
    ["Nietzsche", "Nietzsche", "Nietzsche", ""],
  ]) {
    const { report } = await retrieveFromLibrary(question, {
      config: await libraryOfNovels(),
      complete: async () => JSON.stringify({ en, es }),
      limit: 1,
    });
    assert.strictEqual(report.language, language, question);
  }
});

test("what another book says of the book asked about counts too", async (t) => {
  if (ready) return t.skip(ready);
  const passages = await searchLibrary("What is The Lantern about?", {
    config: await libraryOfNovels(),
    complete: translator(),
    limit: 5,
  });
  const found = passages.map(({ text }) => text);
  const review = found.findIndex((text) => /Field published/.test(text));
  const unrelated = found.findIndex((text) => /hangs by the door/.test(text));
  assert.ok(review >= 0, "the review is missing");
  assert.ok(unrelated < 0 || unrelated > review, `unrelated at ${unrelated}`);
});

test("a word that is also a title is a book when it is written as one", async (t) => {
  if (ready) return t.skip(ready);
  for (const [question, title] of [
    ["What is Aura about?", "Aura"],
    ['What is "Aura" about?', "Aura"],
    ["what is aura", "Winter Essays"],
    ['What does "aura" mean?', "Winter Essays"],
  ]) {
    const { passages, report } = await retrieveFromLibrary(question, {
      config: await libraryOfNovels(),
      complete: translator(),
      limit: 5,
    });
    assert.deepStrictEqual(report.works, ["Elsa Montes — Aura"], question);
    assert.strictEqual(passages[0].title, title, question);
  }
});

test("a title that only resembles the one asked for is another book", async (t) => {
  if (ready) return t.skip(ready);
  const { report } = await retrieveFromLibrary("¿De qué trata El pasajero?", {
    config: await libraryOfNovels(),
    complete: translator(),
    limit: 5,
  });
  assert.deepStrictEqual(report.works, ["Marta Gil — El pasajero"]);
});

// A model that tells the question from the text around it.
function messageReader({ question, about }, asked = []) {
  const translate = translator(asked);
  return async (messages, options) => {
    const [{ content }] = messages;
    if (!content.startsWith("A reader sent this message")) {
      return translate(messages, options);
    }
    asked.push(content);
    return JSON.stringify({ about, question });
  };
}

test("a pasted text does not drown the question that comes with it", async (t) => {
  if (ready) return t.skip(ready);
  // What the text quotes is not what the reader quotes.
  const text = `The mayor said "la puerta del horno" and left. ${"Nobody had seen the letter from the ministry before that day. ".repeat(60)}`;
  const question = "What did Jung think of fascism?";
  for (const message of [`${text}\n\n${question}`, `${question}\n\n${text}`]) {
    const asked = [];
    const { passages, report } = await retrieveFromLibrary(message, {
      complete: messageReader({ question, about: "" }, asked),
      limit: 3,
    });
    assert.deepStrictEqual(report.versions, {
      English: question,
      Spanish: TRANSLATIONS[question],
    });
    assert.deepStrictEqual(report.authors, ["Carl Gustav Jung"]);
    assert.match(passages[0].text, /fascism/i);
    // The model is shown both ends of the message, not all of it.
    assert.strictEqual(asked.length, 3);
    assert.ok(asked[2].length < 1000, `${asked[2].length} characters`);
    assert.ok(asked[0].includes(question));
    assert.ok(asked[0].length < 2500, `${asked[0].length} characters`);
  }
});

test("a question about a pasted text is searched with what the text is about", async (t) => {
  if (ready) return t.skip(ready);
  const text = "They marched past the station in the rain, all in step. ";
  const asked = [];
  const { passages } = await retrieveFromLibrary(
    `${text.repeat(20)}\n\nWould Jung agree with this?`,
    {
      complete: async ([{ content }]) => {
        asked.push(content);
        return [
          '{"about": "The text is about fascism.", "question": "Would Jung agree with this?"}',
          "What did Jung think of fascism?",
          `{"en": "What did Jung think of fascism?", "es": "${TRANSLATIONS["What did Jung think of fascism?"]}"}`,
        ][asked.length - 1];
      },
      limit: 3,
    },
  );
  assert.strictEqual(asked.length, 4);
  assert.match(asked[1], /The text is about fascism\./);
  assert.match(asked[1], /Would Jung agree with this\?/);
  assert.match(passages[0].text, /fascism/i);
});

test("a pasted text that comes from the library is recognised", async (t) => {
  if (ready) return t.skip(ready);
  const { title, chapters } = BOOKS["historia.epub"];
  const text = chapters.slice(0, 4).map(([, paragraph]) => paragraph);
  const message = `${text.join("\n\n")}\n\nWho wrote this?`;
  const about = "It is about bread.";
  for (const complete of [
    messageReader({ question: "Who wrote this?", about }),
    undefined,
  ]) {
    const passages = await searchLibrary(message, { complete, limit: 3 });
    assert.deepStrictEqual(titles(passages), [title, title, title]);
  }
});

test("the words of a right answer choose the later places, not the first ones", async (t) => {
  if (ready) return t.skip(ready);
  const question = "What did Jung think of fascism?";
  const search = async (limit, words) => {
    const { passages } = await retrieveFromLibrary(question, {
      limit,
      complete: async ([{ content }]) =>
        content.includes("Which names and words")
          ? words
          : JSON.stringify({ en: question, es: TRANSLATIONS[question] }),
    });
    return passages;
  };
  const all = await search(40, "");
  const usual = all.slice(0, 6);
  // The next passage with a word that no other one has.
  const words = (passage) => new Set(passage.text.match(/\p{L}{7,}/gu) || []);
  const [wanted, word] = all.slice(6).flatMap((passage) =>
    Array.from(words(passage))
      .filter((one) => all.every((p) => p === passage || !words(p).has(one)))
      .slice(0, 1)
      .map((one) => [passage, one]),
  )[0];
  const chosen = await search(6, `English: ${word}\nSpanish: ${word}`);
  const ids = (passages) => passages.map(({ chunkId }) => chunkId);
  assert.ok(!ids(usual).includes(wanted.chunkId));
  assert.ok(ids(chosen).includes(wanted.chunkId), word);
  assert.deepStrictEqual(ids(chosen).slice(0, 2), ids(usual).slice(0, 2));
});

test("the closest passages are given whole, the later ones in part", async (t) => {
  if (ready) return t.skip(ready);
  const { passages } = await retrieveFromLibrary("fascismo Jung", { limit: 6 });
  assert.deepStrictEqual(
    passages.map((passage) => "extract" in passage),
    [false, false, true, true, true, true],
  );
});

test("a model that cannot tell the words of an answer does not stop the search", async (t) => {
  if (ready) return t.skip(ready);
  const question = "What did Jung think of fascism?";
  const passages = await searchLibrary(question, {
    limit: 3,
    complete: async ([{ content }]) => {
      if (content.includes("Which names and words")) throw new Error("busy");
      return JSON.stringify({ en: question, es: TRANSLATIONS[question] });
    },
  });
  assert.match(passages[0].text, /fascism/i);
});

test("the part of a passage closest to the question is taken with its neighbours", () => {
  const parts = ["a".repeat(500), "b".repeat(500), "c".repeat(500), "d"];
  assert.strictEqual(
    bestPart(parts, [0.1, 0.9, 0.3, 0], 1100),
    `…\n${parts[1]}\n${parts[2]}\n${parts[3]}`,
  );
  assert.strictEqual(bestPart(parts, [0.9, 0.1, 0, 0], 600), `${parts[0]}\n…`);
  assert.strictEqual(bestPart(["all of it"], [0], 5), "all of it");
});

test("a result holds the passage and nothing of the search's own work", async (t) => {
  if (ready) return t.skip(ready);
  const [passage] = await searchLibrary("fascismo Jung", { limit: 1 });
  assert.deepStrictEqual(Object.keys(passage).sort(), [
    "author",
    "chunkId",
    "fileId",
    "heading",
    "kind",
    "path",
    "score",
    "snippet",
    "sourceType",
    "text",
    "title",
  ]);
});

test("a follow-up is searched with what it refers to", async (t) => {
  if (ready) return t.skip(ready);
  const asked = [];
  const { passages, report } = await retrieveFromLibrary("And his childhood?", {
    limit: 3,
    earlier: {
      questions: ["What did Jung think of fascism?"],
      answer: "He called it an archetype.",
    },
    complete: async ([{ content }]) => {
      asked.push(content);
      if (asked.length === 1) return '"What was the childhood of Jung?"\n';
      return '{"en": "What was the childhood of Jung?", "es": "¿Cómo fue la infancia de Jung?"}';
    },
  });
  assert.strictEqual(asked.length, 3);
  // The words of an answer are asked for with the question made whole.
  assert.match(asked[2], /^Question: What was the childhood of Jung\?\n/);
  assert.match(asked[0], /What did Jung think of fascism\?/);
  assert.match(asked[0], /And his childhood\?/);
  assert.match(asked[0], /He called it an archetype\./);
  assert.match(asked[1], /Question: What was the childhood of Jung\?$/);
  assert.strictEqual(
    report.versions.English,
    "What was the childhood of Jung?",
  );
  assert.strictEqual(passages[0].heading, "Infancia");
});

test("a book the reader names is found though the model changes its title", async (t) => {
  if (ready) return t.skip(ready);
  const offline = config();
  offline.embedding.ollamaBaseUrl = "http://127.0.0.1:9";
  for (const settings of [config(), offline]) {
    const { report } = await retrieveFromLibrary(
      "¿Y qué dicen las Canciones del puerto de la muerte?",
      {
        config: settings,
        earlier: { questions: ["¿Qué cantan los marineros?"] },
        complete: async ([{ content }]) =>
          content.includes("Question: ")
            ? `{"en": "What do the Harbour Canciones say about death?", "es": "¿Qué dicen las Harbour Canciones de la muerte?"}`
            : "¿Qué dicen las Harbour Canciones de la muerte?",
      },
    );
    assert.deepStrictEqual(report.works, [
      "Varios Autores — Canciones del puerto",
    ]);
  }
});

test("a book is not cut short: its passages hold every word of it", async (t) => {
  if (ready) return t.skip(ready);
  const letters = (text) => text.replace(/[^\p{L}]+/gu, "");
  for (const passage of BOOKS["historia.epub"].chapters.flat()) {
    const found = await searchLibrary(passage, { limit: 5 });
    assert.ok(
      found.some((result) => letters(result.text).includes(letters(passage))),
      passage,
    );
  }
});

// ------------------------------------------------------- a place in a book

// Neither the words nor the meaning of these questions are those of the pages
// that answer them.
const askedOfPlace = (place, part) => (prompt) =>
  prompt.startsWith("A reader asks about the book") ? place : part;

test("how a book ends is answered from its last pages", async (t) => {
  if (ready) return t.skip(ready);
  const { passages, report } = await retrieveFromLibrary(
    "How does The Patient Baker end?",
    { complete: translator([], askedOfPlace("last")), limit: 6 },
  );
  assert.strictEqual(report.place, "last");
  assert.strictEqual(passages.length, 6);
  const pages = passages.filter((passage) => passage.place === "last");
  assert.ok(pages.length > 0 && pages.length <= 4, `${pages.length} pages`);
  assert.deepStrictEqual(passages.slice(0, pages.length), pages);
  assert.ok(pages.every((page) => page.title === "The Patient Baker"));
  assert.match(pages[pages.length - 1].text, /The quarry was the first thing/);
  const given = passages.map((passage) => passage.chunkId);
  assert.strictEqual(new Set(given).size, given.length, "given twice");
});

test("the last pages leave room for others, and are not cut off", async (t) => {
  if (ready) return t.skip(ready);
  const question = "How does The Patient Baker end?";
  const complete = translator([], askedOfPlace("last"));
  const pagesIn = (passages) => passages.filter(({ place }) => place);
  const { passages } = await retrieveFromLibrary(question, {
    complete,
    limit: 3,
  });
  assert.strictEqual(passages.length, 3);
  assert.strictEqual(pagesIn(passages).length, 2);
  const { contextResults } = await buildChatLibraryContext(
    question,
    { enabled: true, limit: 12, maxContextChars: 1500 },
    { complete },
  );
  const pages = pagesIn(contextResults);
  assert.ok(pages.length > 0 && pages.length < contextResults.length);
  assert.strictEqual(pages.at(-1).text, pagesIn(passages).at(-1).text);
  assert.match(pages.at(-1).text, /The quarry was the first thing/);
});

test("a chapter that is named is given from its first page", async (t) => {
  if (ready) return t.skip(ready);
  const { passages } = await retrieveFromLibrary(
    "What happens in the chapter On Dreams of Civilization in Transition?",
    { complete: translator([], askedOfPlace("part", "On Dreams")), limit: 6 },
  );
  assert.strictEqual(passages[0].place, "part");
  assert.strictEqual(passages[0].heading, "On Dreams");
  assert.match(passages[0].text, /In dreams the soul speaks in pictures/);
});

test("other questions, and a model that fails, leave the search as it is", async (t) => {
  if (ready) return t.skip(ready);
  const question = "What is The Patient Baker about?";
  const search = (place) =>
    retrieveFromLibrary(question, {
      complete: translator([], place),
      limit: 4,
    });
  const usual = await search(() => "any");
  assert.strictEqual(usual.report.place, "");
  for (const place of [
    askedOfPlace("part", "none"),
    () => {
      throw new Error("the model is gone");
    },
  ]) {
    assert.deepStrictEqual((await search(place)).passages, usual.passages);
  }
});

test("a title that could be an ordinary word is one if the model says so", async (t) => {
  if (ready) return t.skip(ready);
  const withNovels = await libraryOfNovels();
  const asked = [];
  const search = (place) =>
    retrieveFromLibrary("como termina aura", {
      config: withNovels,
      complete: translator([], (prompt) => {
        asked.push(prompt);
        return place;
      }),
      limit: 4,
    });
  const { passages } = await search("last");
  assert.strictEqual(passages[0].title, "Aura");
  assert.strictEqual(passages[0].place, "last");
  assert.match(asked[0], /the book "Aura" by [^"]+: "como termina aura"/);
  assert.ok((await search("any")).passages.every(({ place }) => !place));
});

test("of two titles that share a word, the one the reader writes is meant", async (t) => {
  if (ready) return t.skip(ready);
  const folder = path.join(dataDir, "alike");
  fs.mkdirSync(folder);
  for (const [name, title, author] of [
    ["a.epub", "Herencia", "Elsa Montes"],
    ["b.epub", "La herencia", "Paul Reed"],
  ]) {
    const chapters = [
      ["Uno", `${title}, primera parte.`, ...FILLER.Spanish],
      ["Dos", `${title}, segunda parte.`, ...FILLER.Spanish],
    ];
    fs.writeFileSync(
      path.join(folder, name),
      epub({ title, author, chapters }),
    );
  }
  const alike = config({
    databasePath: path.join(dataDir, "alike.sqlite"),
    sources: [
      { name: "Books", type: "book", path: folder, extensions: [".epub"] },
    ],
  });
  await indexLibrary({ config: alike, compact: false });
  for (const [question, en, es, title] of [
    [
      "como termina la herencia",
      "How does the inheritance end?",
      "",
      "La herencia",
    ],
    ["How does Herencia end?", "", "¿Cómo termina La Herencia?", "Herencia"],
    ["como termina herencia", "How does inheritance end?", "", "Herencia"],
    [
      "how does the legacy end",
      "",
      "¿Cómo termina la herencia?",
      "La herencia",
    ],
    [
      "How does La herencia end?",
      "How does the estate end?",
      "¿Cómo termina La herencia?",
      "La herencia",
    ],
  ]) {
    const { passages } = await retrieveFromLibrary(question, {
      config: alike,
      complete: async ([{ content }]) => {
        if (!/Question: /.test(content)) {
          // In the reader's words: the title may be lost in a translation.
          assert.ok(content.includes(`"${question}"`), content);
          return "last";
        }
        return JSON.stringify({ en: en || question, es: es || question });
      },
      limit: 4,
    });
    assert.strictEqual(passages[0].place, "last", question);
    assert.strictEqual(passages[0].title, title, question);
  }
});

test("a question that names no book is not asked for a place", async (t) => {
  if (ready) return t.skip(ready);
  let asked = 0;
  await retrieveFromLibrary("What did Jung think of fascism?", {
    complete: translator([], () => {
      asked += 1;
      return "last";
    }),
  });
  assert.strictEqual(asked, 0);
});

test("the model is told which pages of the book it is given", async (t) => {
  if (ready) return t.skip(ready);
  const { contextMessage } = await buildChatLibraryContext(
    "How does The Patient Baker end?",
    { enabled: true, limit: 6 },
    { complete: translator([], askedOfPlace("last")) },
  );
  // Next to the question, where small models read best: after all others.
  const [others, pages, ...more] = contextMessage.content.split(
    /The passages from here on are the last pages of .*/,
  );
  assert.deepStrictEqual(more, []);
  assert.match(others, /^Work: /m);
  assert.strictEqual(
    pages.match(/^Work: /gm).length,
    pages.match(/^Work: The Patient Baker/gm).length,
  );
  assert.match(pages, /The quarry was the first thing/);
  // Before the pages and after them, never with each of them: small models copy
  // that into the answer as if it were the source.
  const passages = pages.replace(/\nThese were the last pages .*$/, "");
  assert.notStrictEqual(passages, pages);
  assert.doesNotMatch(passages, /last|pages|part/i);
  // What the model has to do stands next to the page that it needs.
  const beginning = await buildChatLibraryContext(
    "How does The Patient Baker begin?",
    { enabled: true, limit: 6 },
    { complete: translator([], askedOfPlace("first")) },
  );
  assert.match(
    beginning.contextMessage.content,
    /When you say how it begins, .*\n\nWork: The Patient Baker/,
  );
  assert.doesNotMatch(beginning.contextMessage.content, /These were the/);
});

// ------------------------------------------------------------- the reranker

const withReranker = async (search) => {
  const usual = loadLibraryConfig();
  saveLibraryConfig({
    ...usual,
    search: { ...usual.search, rerankerModel: "a-reranker" },
  });
  try {
    return await search();
  } finally {
    saveLibraryConfig(usual);
    rerank = null;
  }
};
const FASCISM = "What did Jung think of fascism?";
const ask = (options) =>
  retrieveFromLibrary(FASCISM, { complete: translator(), ...options });

test("a reranker moves up the passages it finds best", async (t) => {
  if (ready) return t.skip(ready);
  const usual = await ask({ limit: 10 });
  const wanted = usual.passages[4].text;
  const asked = [];
  rerank = (request) => {
    asked.push(request);
    // In an order and on a scale of its own.
    const results = request.documents.map((text, index) => ({
      index,
      relevance_score: text === wanted ? 70 : 40 + index / 100,
    }));
    return { results: results.reverse() };
  };
  const { passages } = await withReranker(() => ask({ limit: 10 }));
  const place = passages.findIndex(({ text }) => text === wanted);
  assert.ok(place < 4, `it was the fifth and is now number ${place + 1}`);
  assert.deepStrictEqual(
    passages.map(({ chunkId }) => chunkId).sort(),
    usual.passages.map(({ chunkId }) => chunkId).sort(),
  );
  // Every passage with the question in its own language.
  assert.deepStrictEqual(asked.map(({ query }) => query).sort(), [
    FASCISM,
    "¿Qué pensaba Jung del fascismo?",
  ]);
  assert.ok(asked.every(({ model }) => model === "a-reranker"));
  const documents = asked.flatMap((request) => request.documents);
  assert.ok(documents.length <= 20, `${documents.length} passages read`);
});

test("without its answer the search is as usual, and the status says so", async (t) => {
  if (ready) return t.skip(ready);
  const usual = await ask({ limit: 10 });
  for (const answer of [
    null,
    () => ({ error: "no such model" }),
    ({ documents }) => ({
      results: documents.slice(1).map((_text, index) => ({
        index,
        relevance_score: 1,
      })),
    }),
  ]) {
    rerank = answer;
    await withReranker(async () => {
      assert.deepStrictEqual(
        (await ask({ limit: 10 })).passages,
        usual.passages,
      );
      assert.strictEqual(
        (await getLibraryStatus()).search.rerankerFailed,
        true,
      );
    });
  }
  assert.strictEqual((await getLibraryStatus()).search.rerankerFailed, false);
});

// ------------------------------------------------- the database and its state

test("a library made by an earlier version is brought up to date by itself", async (t) => {
  if (ready) return t.skip(ready);
  const [before] = await sql("SELECT COUNT(*) AS n FROM library_chunks;");
  await sql(`DROP TABLE library_words;
CREATE VIRTUAL TABLE library_chunks_fts USING fts5(title, heading, text);
UPDATE library_files SET language = '';`);

  // Until the words are back the search goes by meaning alone.
  const found = await searchLibrary("What did Jung think of fascism?", {
    complete: translator(),
    limit: 2,
  });
  assert.match(found[0].text, /fascism/i);

  await prepareLibrary();
  const [after] = await sql("SELECT COUNT(*) AS n FROM library_words_docsize;");
  assert.strictEqual(after.n, before.n);
  assert.deepStrictEqual(
    await sql(
      "SELECT name FROM sqlite_master WHERE name LIKE 'library_chunks_fts%';",
    ),
    [],
  );
  assert.deepStrictEqual(
    await sql(
      "SELECT language, COUNT(*) AS n FROM library_files GROUP BY 1 ORDER BY 1;",
    ),
    [
      { language: "English", n: 2 },
      { language: "Spanish", n: 4 },
    ],
  );
});

test("two questions asked at once on an old database both get an answer", async (t) => {
  if (ready) return t.skip(ready);
  await sql("ALTER TABLE library_files DROP COLUMN language;");
  const answers = await Promise.all(
    ["What did Jung think of fascism?", "How hot is the oven for bread?"].map(
      (question) =>
        retrieveFromLibrary(question, { complete: translator(), limit: 1 }),
    ),
  );
  assert.ok(answers.every(({ passages }) => passages.length === 1));
});

test("a text the embedding model finds too long is shortened, not skipped", async (t) => {
  if (ready) return t.skip(ready);
  // One unbroken paragraph right at the limit, which the prefix-free stand-in
  // refuses until it is shortened.
  const long = `${"word ".repeat(238)}harpsichord`;
  fs.writeFileSync(
    path.join(booksDir, "long.epub"),
    epub({
      title: "A Very Long Title That Makes Everything Longer",
      author: "Somebody Else",
      chapters: [["One", long, `${long}. ${long}.`, ...FILLER.English]],
    }),
  );
  await indexLibrary({ config: loadLibraryConfig(), compact: false });
  const status = await getLibraryStatus();
  assert.strictEqual(status.embedding.missingCount, 0);
  assert.strictEqual(status.files, 7);
});

test("a server that is still loading its model is not taken to refuse a long text", async (t) => {
  if (ready) return t.skip(ready);
  const question = "What did Jung think of fascism?";
  loading = 2;
  read = [];
  const passages = await searchLibrary(question, {
    complete: translator(),
    limit: 1,
  });
  loading = 0;
  assert.match(passages[0].text, /fascism/i);
  assert.deepStrictEqual(
    read.filter((text) => /What did Jung/.test(text) && !text.endsWith("?")),
    [],
  );
});

test("books indexed before there was an embedding model are cut again to fit it", async (t) => {
  if (ready) return t.skip(ready);
  const databasePath = path.join(dataDir, "by-words.sqlite");
  const longest = async () => {
    const [row] = await sql(
      "SELECT MAX(token_estimate) * 4 AS n, COUNT(*) AS passages, (SELECT COUNT(*) FROM library_embeddings) AS vectors FROM library_chunks;",
      databasePath,
    );
    return row;
  };
  const byWords = config({
    databasePath,
    embedding: { ...defaultConfig.embedding, enabled: false },
  });
  const byMeaning = config({ databasePath });
  await indexLibrary({ config: byWords, compact: false });
  assert.ok((await longest()).n > 1200);
  await indexLibrary({ config: byMeaning, compact: false });
  const state = await longest();
  assert.ok(state.n <= 1200, `a passage of ${state.n} characters`);
  assert.strictEqual(state.vectors, state.passages);
  // Once there are vectors, nothing is thrown away: not by the next run, and
  // not by a run without the model.
  for (const next of [byMeaning, byWords]) {
    const { indexed } = await indexLibrary({ config: next, compact: false });
    assert.strictEqual(indexed, 0);
  }
  assert.deepStrictEqual(await longest(), state);
});

test("a search the reader has stopped ends at once", async (t) => {
  if (ready) return t.skip(ready);
  const reader = new AbortController();
  const started = Date.now();
  let asked = null;
  const search = searchLibrary("What did Jung think of fascism?", {
    signal: reader.signal,
    complete: (_messages, { signal }) => {
      asked = signal;
      reader.abort();
      return new Promise(() => {});
    },
  });
  await assert.rejects(search, { name: "AbortError" });
  assert.ok(asked.aborted, "the model was left writing");
  assert.ok(Date.now() - started < 10000, "it waited for the model");
});

test("with the embedding server down the library is still searched, by words", async (t) => {
  if (ready) return t.skip(ready);
  const offline = config();
  offline.embedding.ollamaBaseUrl = "http://127.0.0.1:9";
  const passages = await searchLibrary("fascismo Jung", {
    config: offline,
    limit: 5,
  });
  assert.ok(passages.some((passage) => /fascismo/i.test(passage.text)));
});

// ------------------------------------------------------------ the translation

test("the languages of the prompt do not depend on the order they are given in", () => {
  assert.strictEqual(
    translationPrompt("Why?", ["Spanish", "English"]),
    translationPrompt("Why?", ["English", "Spanish"]),
  );
});

test("a reply is read even when a small model breaks the JSON", () => {
  const codes = ["en", "es"];
  const wanted = { en: "Who?", es: "¿Quién?" };
  assert.deepStrictEqual(
    parseVersions('```json\n{"en": "Who?", "es": "¿Quién?"}\n```', codes),
    wanted,
  );
  assert.deepStrictEqual(
    parseVersions('{"en": "Who?", "es": "¿Quién?",,}', codes),
    wanted,
  );
  assert.deepStrictEqual(parseVersions("no idea", codes), {});
  assert.deepStrictEqual(parseVersions('{"en": "", "es": 3}', codes), {});
});

test("a name garbled while a question is completed is still searched for", async () => {
  const replies = [
    "What did William Wittowitz write about Pindar?",
    '{"en": "-", "es": "¿Qué escribió William Wittowitz sobre Píndaro?"}',
  ];
  const versions = await questionVersions({
    question: "What did Wilamowitz write about Pindar?",
    asked: "English",
    languages: ["English", "Spanish"],
    earlier: { questions: ["Who was Homer?"], answer: "" },
    complete: async () => replies.shift(),
  });
  assert.match(versions.English, /wilamowitz/i);
});

test("a question completed in another language keeps its words in its own", async () => {
  const replies = [
    "What did people think of the lyrical ballads?",
    '{"en": "What did people think of the lyrical ballads?", "es": "¿Qué opinaba la gente de las baladas líricas?"}',
  ];
  const versions = await questionVersions({
    question: "q opinaba la gente de las baladas liricas",
    asked: null,
    languages: ["English", "Spanish"],
    earlier: { questions: ["Who was Homer?"], answer: "" },
    complete: async () => replies.shift(),
  });
  assert.deepStrictEqual(versions, {
    English: "What did people think of the lyrical ballads?",
    Spanish: "¿Qué opinaba la gente de las baladas líricas?",
  });
});

test("the reader's own words are searched for, not the model's version of them", async () => {
  const versions = await questionVersions({
    question: "What did Jumg write about Wotan?",
    asked: "English",
    languages: ["English", "Spanish"],
    complete: async () =>
      '{"en": "What did Jung write about Woden?", "es": "¿Qué escribió Jung sobre Wotan?"}',
  });
  assert.deepStrictEqual(versions, {
    English: "What did Jumg write about Wotan?",
    Spanish: "¿Qué escribió Jung sobre Wotan?",
  });
});

test("a question that mixes languages is put into each of them", async () => {
  const english = "What does Nietsche mean when he says that God is dead?";
  const spanish = "¿Qué quiere decir Nietsche cuando dice que Dios ha muerto?";
  const versionsOf = (question) =>
    questionVersions({
      question,
      asked: "English",
      languages: ["English", "Spanish"],
      complete: async () => JSON.stringify({ en: english, es: spanish }),
    });
  assert.deepStrictEqual(
    await versionsOf("What does Nietsche mean cuando dice que Dios ha muerto?"),
    { English: english, Spanish: spanish },
  );
  // A word that is in neither of them is still searched for.
  const { English } = await versionsOf(
    "What does Zaratustra mean cuando dice que Dios ha muerto?",
  );
  assert.strictEqual(English, `${english} zaratustra`);
});

test("a translation in the wrong language is asked for once more", async () => {
  const asked = [];
  const versions = await questionVersions({
    question: "que pensaba jung del fascismo en aquellos años",
    asked: "Spanish",
    languages: ["Spanish", "English"],
    detectLanguage: (text) => (/pensaba/.test(text) ? "Spanish" : null),
    complete: async ([{ content }]) => {
      asked.push(content);
      return asked.length === 1
        ? '{"en": "¿Qué pensaba Jung del fascismo en aquellos años?", "es": "¿Qué pensaba Jung del fascismo?"}'
        : '{"en": "What did Jung think of fascism in those years?"}';
    },
  });
  assert.deepStrictEqual(versions, {
    Spanish: "que pensaba jung del fascismo en aquellos años",
    English: "What did Jung think of fascism in those years?",
  });
  // The second time only for the language that is missing, and with the
  // spelling the model has put right.
  assert.strictEqual(asked.length, 2);
  assert.match(asked[1], /in English\..*¿Qué pensaba Jung/s);
  assert.doesNotMatch(asked[1], /Spanish/);
});

test("what a model thinks before it answers is not searched for", async () => {
  const replies = [
    "<think>They mean Jung, not the other one.</think>\n\nWhat did Jung say about religion?",
    '<think>The shape is {"en": "...", "es": "..."}.</think>{"en": "What did Jung say about religion?", "es": "¿Qué dijo Jung de la religión?"}',
  ];
  const versions = await questionVersions({
    question: "And about religion?",
    asked: "English",
    languages: ["English", "Spanish"],
    earlier: { questions: ["What did Jung think of fascism?"], answer: "" },
    complete: async () => replies.shift(),
  });
  assert.deepStrictEqual(versions, {
    English: "What did Jung say about religion?",
    Spanish: "¿Qué dijo Jung de la religión?",
  });
});

test("typing mistakes are put right, rare names are left alone", async () => {
  const inTheLibrary = "what jung hearn think thought fascism ghost heard";
  const versionsOf = async (question, english, words = inTheLibrary) =>
    questionVersions({
      question,
      asked: "English",
      languages: ["English", "Spanish"],
      complete: async () => JSON.stringify({ en: english, es: "¿Qué?" }),
      countWords: async () =>
        words && new Map(stemWords(words).map((stem) => [stem, 9])),
    });
  const { English: corrected } = await versionsOf(
    "What did Jung thought of fascsim?",
    "What did Jung think of Fascism?",
  );
  assert.strictEqual(corrected, "What did Jung thought of Fascism?");
  const { English: name } = await versionsOf(
    "Hearn thought of ghosts",
    "He heard the thought of ghosts",
  );
  assert.strictEqual(name, "Hearn thought of ghosts");
  // Without a word index nobody knows what a mistake is.
  const { English: unknown } = await versionsOf("fascsim", "Fascism", null);
  assert.strictEqual(unknown, "fascsim");
});

test("no word of the question is lost when the model garbles it", async () => {
  const versionsOf = (question, reply) =>
    questionVersions({
      question,
      asked: null,
      languages: ["Spanish", "English"],
      complete: async () => reply,
    });
  assert.deepStrictEqual(
    await versionsOf(
      "lo siniestro en Freud",
      '{"es": "El neurótico en Freud", "en": "The neurotic in Freud"}',
    ),
    { Spanish: "lo siniestro en Freud", English: "The neurotic in Freud" },
  );
  assert.deepStrictEqual(
    await versionsOf("panóptico", '{"es": "La cárcel", "en": "The prison"}'),
    { Spanish: "La cárcel panoptico", English: "The prison" },
  );
  assert.deepStrictEqual(await versionsOf("panopticon", '{"en": "Prison"}'), {
    English: "Prison panopticon",
  });
});

test("a follow-up completed in the wrong language is not taken for the right one", async () => {
  const replies = [
    "¿Otros escritores dicen lo mismo sobre el verde de la primavera?",
    '{"en": "Do other writers say the same about the green of spring?", "es": "¿Otros escritores opinan igual del verde de la primavera?"}',
  ];
  const versions = await questionVersions({
    question: "Do other writers say the same?",
    asked: "English",
    languages: ["English", "Spanish"],
    earlier: { questions: ["¿Qué opinaba del verde de la primavera?"] },
    complete: async () => replies.shift(),
  });
  assert.deepStrictEqual(versions, {
    English: "Do other writers say the same about the green of spring?",
    Spanish: "¿Otros escritores dicen lo mismo sobre el verde de la primavera?",
  });
});

test("a follow-up about 'this book' is completed with the book of the last answer", async () => {
  const asked = [];
  await questionVersions({
    question: "What else does this book say?",
    asked: "English",
    languages: ["English"],
    earlier: {
      questions: ["What did Joan Mitchell think of green?"],
      answer: "She found it irritating.",
      book: { title: "Bluets", author: "Maggie Nelson" },
    },
    complete: async ([{ content }]) => {
      asked.push(content);
      return "What else does Bluets say?";
    },
  });
  assert.match(asked[0], /“Bluets” by Maggie Nelson/);
  assert.match(asked[0], /She found it irritating\./);
});

test("a follow-up is written out in full even when the library has one language", async () => {
  const asked = [];
  const versions = await questionVersions({
    question: "¿Y de Góngora?",
    asked: "Spanish",
    languages: ["Spanish"],
    earlier: { questions: ["¿Qué opinaba Borges de Quevedo?"] },
    complete: async ([{ content }]) => {
      asked.push(content);
      return "«¿Qué opinaba Borges de Góngora?»";
    },
  });
  assert.strictEqual(asked.length, 1);
  assert.match(asked[0], /as one question in Spanish/);
  assert.deepStrictEqual(versions, {
    Spanish: "¿Qué opinaba Borges de Góngora?",
  });
});

test("a follow-up keeps its own words when the model goes on and on", async () => {
  const versions = await questionVersions({
    question: "And of religion?",
    asked: "English",
    languages: ["English"],
    earlier: { questions: ["What did Jung think of fascism?"], answer: "" },
    complete: async () => "Let me think about this. ".repeat(100),
  });
  assert.deepStrictEqual(versions, { English: "And of religion?" });
});

test("a follow-up that was completed is used even if it cannot be translated", async () => {
  const replies = ["What did Jung think of religion?"];
  const versions = await questionVersions({
    question: "And of religion?",
    asked: "English",
    languages: ["English", "Spanish"],
    earlier: { questions: ["What did Jung think of fascism?"], answer: "" },
    complete: async () => {
      if (!replies.length) throw new Error("the model stopped");
      return replies.pop();
    },
  });
  assert.deepStrictEqual(versions, {
    English: "What did Jung think of religion?",
  });
});

test("a library in one language needs no translation", async () => {
  const versions = await questionVersions({
    question: "What did Jung write?",
    asked: "English",
    languages: ["English"],
    complete: async () => {
      throw new Error("must not be asked");
    },
  });
  assert.deepStrictEqual(versions, { English: "What did Jung write?" });
});

test("a question in a language the library does not have is still translated", async () => {
  const versions = await questionVersions({
    question: "Que pensait Jung du fascisme ?",
    asked: "French",
    languages: ["English", "Spanish"],
    complete: async () =>
      '{"en": "What did Jung think of fascism?", "es": "¿Qué pensaba Jung del fascismo?", "fr": "Que pensait Jung du fascisme ?"}',
  });
  assert.strictEqual(versions.English, "What did Jung think of fascism?");
  assert.strictEqual(versions.Spanish, "¿Qué pensaba Jung del fascismo?");
});
