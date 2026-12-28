const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const zlib = require("zlib");
const { MODE_IDS } = require("../assets/js/00-modes.js");
const { execFile, spawn, spawnSync } = require("child_process");
const { Worker } = require("worker_threads");
const {
  extractEpub,
  parseOpfMetadata,
  isReferenceDenseChunk,
} = require("./epub");

const { DATA_DIR } = require("../data-dir.js");
const {
  detectLanguage,
  questionLanguage,
} = require("../routes/reply-language.js");
const { keywordText, rarity, splitWords, stemWord } = require("./words");
const { chapterOf, nameChapters } = require("./chapters");
const { buildPassages } = require("./passages");
const { passagesWithMissingText } = require("./missing");
const { PLACES } = require("./place");
const { LONG_MESSAGE, createRetrieval } = require("./retrieval");
const CONFIG_FILE = path.join(DATA_DIR, "library-config.json");
const DEFAULT_CONFIG_FILE = path.join(__dirname, "config.default.json");
const SCHEMA_FILE = path.join(__dirname, "schema.sql");
const SQLITE_TIMEOUT_MS = 120000;
const SQLITE_MAX_BUFFER = 64 * 1024 * 1024;
const EMBEDDING_RETRY_ATTEMPTS = 3;
const EMBEDDING_RETRY_BASE_DELAY_MS = 500;
const EMBEDDING_DOCUMENT_MAX_CHARS = 1200;
const DEFAULT_HYBRID_CANDIDATE_LIMIT = 80;
const DEFAULT_RRF_K = 60;
const DEFAULT_METADATA_CAP = 0.45;
const DEFAULT_SOURCE_HINT_CAP = 0.75;
const SEMANTIC_BRIDGE_RESULT_LIMIT = 40;
const SEMANTIC_BRIDGE_TERM_LIMIT = 14;
const SEMANTIC_DOMINANT_WEIGHT = 2.75;
const STRICT_FTS_DEFAULT_WEIGHT = 3.0;
const SOURCE_STRICT_FTS_DEFAULT_WEIGHT = 3.25;
const SEARCH_MODE_KEYS = MODE_IDS;
const SOURCE_SKIP_DIRS = new Set([
  ".git",
  ".obsidian",
  ".trash",
  "node_modules",
  "dist",
  "release",
]);
const SOURCE_SKIP_FILES = new Set([
  "cover.jpg",
  "cover.jpeg",
  "cover.png",
  "cover.webp",
  "metadata.opf",
]);
const MIN_EPUB_TEXT_CHARS = 800;
const MIN_EPUB_PARAGRAPHS = 3;
const SEARCH_STOP_WORDS = new Set([
  "about",
  "according",
  "algo",
  "al",
  "algun",
  "alguna",
  "algunas",
  "algunos",
  "and",
  "book",
  "books",
  "busca",
  "causa",
  "causas",
  "cause",
  "causes",
  "cual",
  "cuales",
  "cuando",
  "cuanto",
  "cuantos",
  "como",
  "de",
  "del",
  "dime",
  "diferente",
  "diferentes",
  "donde",
  "el",
  "en",
  "era",
  "eran",
  "es",
  "esa",
  "ese",
  "eso",
  "esta",
  "este",
  "from",
  "fue",
  "fueron",
  "how",
  "in",
  "is",
  "la",
  "las",
  "libro",
  "los",
  "mi",
  "mis",
  "obra",
  "obras",
  "origin",
  "origins",
  "origen",
  "origenes",
  "para",
  "por",
  "que",
  "quien",
  "quienes",
  "se",
  "ser",
  "segun",
  "son",
  "sobre",
  "su",
  "sus",
  "that",
  "the",
  "this",
  "toda",
  "todas",
  "todo",
  "todos",
  "un",
  "una",
  "unas",
  "unos",
  "all",
  "possible",
  "posible",
  "posibles",
  "various",
  "what",
  "where",
  "who",
  "why",
]);

const RETRIEVAL_WEAK_TERMS = new Set([
  "argue",
  "argued",
  "believe",
  "believed",
  "claim",
  "claimed",
  "creia",
  "decir",
  "defendia",
  "dice",
  "did",
  "dijo",
  "does",
  "escribe",
  "escribio",
  "explain",
  "explained",
  "explains",
  "explica",
  "explicaba",
  "explico",
  "feel",
  "happen",
  "happens",
  "happened",
  "ocurre",
  "ocurria",
  "ocurrio",
  "kill",
  "killed",
  "matar",
  "mato",
  "opina",
  "opinaba",
  "opinar",
  "opinion",
  "pensaba",
  "piensa",
  "practicaba",
  "practiced",
  "practise",
  "practised",
  "say",
  "said",
  "says",
  "think",
  "thinking",
  "thought",
  "view",
  "views",
  "write",
  "writes",
  "wrote",
]);

function normalizeEarlySearchTerm(term) {
  return String(term || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[_-]+/g, " ")
    .replace(/[^\p{L}\p{N}\s/]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function uniqueEarlyTerms(terms, limit = 64) {
  const seen = new Set();
  const result = [];
  for (const term of Array.isArray(terms) ? terms : []) {
    const normalized = normalizeEarlySearchTerm(term);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
    if (result.length >= limit) break;
  }
  return result;
}

const CROSS_LINGUAL_EQUIVALENT_GROUPS = [
  ["arab", "arabe", "arabes"],
  ["apollodorus", "apolodoro"],
  ["atom", "atomo", "atomos"],
  ["bestiality", "bestialismo", "zoofilia", "zoophilia"],
  ["biblioteca", "library"],
  ["comedy", "comedia", "comedias"],
  ["conquest", "conquista"],
  ["daughter", "hija"],
  ["evolution", "evolucion"],
  ["father", "padre"],
  ["genealogy", "genealogia", "linaje"],
  ["gravity", "gravedad"],
  ["indies", "indias"],
  ["labour", "labor", "trabajo"],
  ["law", "laws", "ley", "leyes"],
  ["light", "luz"],
  ["literature", "literatura"],
  ["metamorphosis", "metamorfosis"],
  ["meursault", "mersault"],
  ["mother", "madre"],
  ["myth", "myths", "mito", "mitos", "mitologia", "mythology"],
  ["natural", "natural"],
  ["new", "nueva", "nuevas", "nuevo", "nuevos"],
  ["novel", "novela"],
  ["origin", "origen", "origenes", "origins"],
  ["parentage", "descendencia"],
  ["poetry", "poesia"],
  ["opposition", "oposicion"],
  ["relativity", "relatividad"],
  ["religious", "religioso", "religiosa", "religion"],
  ["science", "ciencia"],
  ["scientific", "cientifico", "cientifica"],
  ["selection", "seleccion"],
  ["sphinx", "esfinge"],
  ["species", "especie", "especies"],
  ["time", "tiempo"],
  ["tragedy", "tragedia"],
  ["typographer", "typographers", "tipografo", "tipografos", "tipografia"],
  ["zoophilia", "zoofilia", "bestialismo"],
];

const CROSS_LINGUAL_EQUIVALENTS = new Map();
for (const group of CROSS_LINGUAL_EQUIVALENT_GROUPS) {
  const normalizedGroup = Array.from(
    new Set(
      group.map((term) => normalizeEarlySearchTerm(term)).filter(Boolean),
    ),
  );
  for (const term of normalizedGroup) {
    CROSS_LINGUAL_EQUIVALENTS.set(
      term,
      uniqueEarlyTerms([
        ...(CROSS_LINGUAL_EQUIVALENTS.get(term) || []),
        ...normalizedGroup.filter((candidate) => candidate !== term),
      ]),
    );
  }
}

const QUERY_CONCEPTS = [
  {
    name: "genealogy",
    triggers: [
      "genealogia",
      "genealogias",
      "genealogico",
      "genealogica",
      "descendencia",
      "linaje",
      "parentage",
      "genealogy",
      "lineage",
    ],
    expansions: [
      "genealogia",
      "descendencia",
      "linaje",
      "hija",
      "hijo",
      "hijas",
      "hijos",
      "padre",
      "madre",
      "padres",
      "progenitores",
      "parentage",
      "lineage",
      "daughter",
      "father",
      "mother",
      "parents",
    ],
  },
  {
    name: "origin",
    triggers: [
      "origen",
      "origenes",
      "procedencia",
      "nacimiento",
      "origin",
      "origins",
      "source",
    ],
    expansions: [
      "origen",
      "origenes",
      "procedencia",
      "nacimiento",
      "descendencia",
      "linaje",
      "hija",
      "hijo",
      "origin",
      "origins",
      "parentage",
      "lineage",
    ],
  },
  {
    name: "variants",
    triggers: [
      "variante",
      "variantes",
      "version",
      "versiones",
      "tradicion",
      "tradiciones",
      "posible",
      "posibles",
      "todo",
      "todos",
      "toda",
      "todas",
      "variant",
      "variants",
      "version",
      "versions",
      "tradition",
      "traditions",
      "possible",
      "all",
    ],
    expansions: [
      "variante",
      "variantes",
      "version",
      "versiones",
      "tradicion",
      "tradiciones",
      "distinta",
      "distintas",
      "variant",
      "variants",
      "version",
      "versions",
      "tradition",
      "traditions",
    ],
  },
];

let cachedSqlitePath = null;
let cachedSqliteExtensionPath = null;
const sqliteInfoCache = new Map();

function readEmbeddedAsset(assetName) {
  try {
    const sea = require("node:sea");
    if (sea.isSea()) return sea.getAsset(assetName, "utf8");
  } catch (_error) {
    // Expected outside a single-executable build: node:sea is unavailable.
  }
  return null;
}

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function expandHome(value) {
  if (typeof value !== "string") return "";
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

// Dive ships the official sqlite-vec loadable extension for the current
// platform (assets/ is asar-unpacked, so this is a real on-disk path in the
// packaged app). An explicit, existing configured path always wins; the
// bundled copy is the zero-setup fallback.
const BUNDLED_VEC_EXTENSION = path.join(
  __dirname,
  "..",
  "assets",
  "sqlite-vec",
  `${process.platform}-${process.arch}`,
  process.platform === "win32"
    ? "vec0.dll"
    : process.platform === "darwin"
      ? "vec0.dylib"
      : "vec0.so",
);

function resolveVecExtensionPath(configured) {
  const explicit = expandHome(String(configured || "").trim());
  try {
    if (explicit && fs.existsSync(explicit)) return explicit;
    if (fs.existsSync(BUNDLED_VEC_EXTENSION)) return BUNDLED_VEC_EXTENSION;
  } catch (_e) {
    // Unreadable path; fall back to whatever the user configured.
  }
  return explicit;
}

function clampNumber(value, min, max, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function loadDefaultConfig() {
  const embedded = readEmbeddedAsset("library/config.default.json");
  if (typeof embedded === "string") return JSON.parse(embedded);
  return JSON.parse(fs.readFileSync(DEFAULT_CONFIG_FILE, "utf8"));
}

function mergeConfig(base, override) {
  const next = {
    ...base,
    ...(override || {}),
    chunking: { ...base.chunking, ...(override?.chunking || {}) },
    search: { ...base.search, ...(override?.search || {}) },
    searchModes: Object.fromEntries(
      SEARCH_MODE_KEYS.map((modeKey) => [
        modeKey,
        {
          ...(base.searchModes?.[modeKey] || {}),
          ...(override?.searchModes?.[modeKey] || {}),
        },
      ]),
    ),
    embedding: { ...base.embedding, ...(override?.embedding || {}) },
    chatIntegration: {
      ...base.chatIntegration,
      ...(override?.chatIntegration || {}),
    },
    chatModes: Object.fromEntries(
      SEARCH_MODE_KEYS.map((modeKey) => [
        modeKey,
        {
          ...(base.chatModes?.[modeKey] || {}),
          ...(override?.chatModes?.[modeKey] || {}),
        },
      ]),
    ),
    watch: { ...base.watch, ...(override?.watch || {}) },
  };
  next.sources = Array.isArray(override?.sources)
    ? override.sources
    : base.sources;
  return next;
}

function normalizeExtensions(extensions) {
  if (!Array.isArray(extensions)) return [".txt"];
  const normalized = extensions
    .map((extension) =>
      String(extension || "")
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean)
    .map((extension) =>
      extension.startsWith(".") ? extension : `.${extension}`,
    );
  return normalized.length ? Array.from(new Set(normalized)) : [".txt"];
}

function hasExactExtensions(extensions, expected) {
  if (extensions.length !== expected.length) return false;
  const extensionSet = new Set(extensions);
  return expected.every((extension) => extensionSet.has(extension));
}

function normalizeSourceExtensions(source, sourcePath, extensions) {
  const oldDefaultBooksPath = path.normalize(path.join(os.homedir(), "Libros"));
  const isOldBooksDefault =
    source.name === "Books" &&
    source.type === "book" &&
    path.normalize(sourcePath) === oldDefaultBooksPath &&
    hasExactExtensions(extensions, [".epub", ".txt"]);
  return isOldBooksDefault ? [".epub"] : extensions;
}

function normalizeChatIntegration(raw, searchConfig = {}) {
  const maxLimit = clampNumber(searchConfig.maxLimit, 1, 50, 50);
  // Saved configs that still carry the old defaults (5 passages / 12000
  // chars) are migrated to the new defaults, mirroring the legacy
  // search.maxLimit migration in normalizeConfig.
  const usesLegacyChatDefaults =
    Number(raw?.limit) === 5 && Number(raw?.maxContextChars) === 12000;
  return {
    enabled: raw?.enabled === true,
    limit: usesLegacyChatDefaults
      ? 20
      : clampNumber(raw?.limit, 1, maxLimit, 20),
    maxContextChars: usesLegacyChatDefaults
      ? 30000
      : clampNumber(raw?.maxContextChars, 1000, 50000, 30000),
    includeSourcePaths: raw?.includeSourcePaths !== false,
  };
}

function normalizeChatModeSettings(raw, fallback = {}) {
  return {
    enabled:
      raw && typeof raw === "object" && "enabled" in raw
        ? raw.enabled === true
        : fallback.enabled === true,
  };
}

function normalizeChatModes(raw, fallback = {}) {
  return Object.fromEntries(
    SEARCH_MODE_KEYS.map((modeKey) => [
      modeKey,
      normalizeChatModeSettings(raw?.[modeKey], fallback),
    ]),
  );
}

function normalizeSearchAlgorithmOverride(raw, fallback) {
  return {
    rrfK: clampNumber(raw?.rrfK, 1, 100, fallback.rrfK),
    semanticWeight: clampNumber(
      raw?.semanticWeight,
      0,
      3,
      fallback.semanticWeight,
    ),
    keywordWeight: clampNumber(
      raw?.keywordWeight,
      0,
      3,
      fallback.keywordWeight,
    ),
    metadataWeight: clampNumber(
      raw?.metadataWeight,
      0,
      3,
      fallback.metadataWeight,
    ),
    sourceWeight: clampNumber(raw?.sourceWeight, 0, 3, fallback.sourceWeight),
    contentKeywordBonus: clampNumber(
      raw?.contentKeywordBonus,
      0,
      1,
      fallback.contentKeywordBonus,
    ),
    metadataKeywordBonus: clampNumber(
      raw?.metadataKeywordBonus,
      0,
      1,
      fallback.metadataKeywordBonus,
    ),
    maxPassagesPerSource: clampNumber(
      raw?.maxPassagesPerSource,
      1,
      50,
      fallback.maxPassagesPerSource,
    ),
  };
}

// Returns a config whose `search` block carries the per-mode algorithm
// overrides for the given chat mode (ollama | pi | cloud). Unknown or
// missing modes fall back to the shared search settings unchanged.
function resolveSearchConfigForMode(config, mode) {
  const modeKey = String(mode || "")
    .trim()
    .toLowerCase();
  const override = config?.searchModes?.[modeKey];
  if (!override || !SEARCH_MODE_KEYS.includes(modeKey)) return config;
  return { ...config, search: { ...config.search, ...override } };
}

function normalizeVectorQuantization(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  return normalized === "float" || normalized === "float32"
    ? "float32"
    : "int8";
}

// The defaults a saved configuration started from. Before version 2 the settings
// advised against keyword search, because its index held the whole text once
// more. What was chosen then says nothing about the small one there is now.
const CONFIG_VERSION = 2;

function normalizeConfig(rawConfig) {
  const defaults = loadDefaultConfig();
  const hasExplicitChatModes =
    rawConfig &&
    typeof rawConfig === "object" &&
    Object.prototype.hasOwnProperty.call(rawConfig, "chatModes");
  const merged = mergeConfig(defaults, rawConfig || {});
  // The shipped default ("~/dive/library.sqlite") means "the library in Dive's
  // data folder", so it follows DIVE_DATA_DIR. Read literally, every instance
  // started with its own data folder — a test server, a second copy of Dive —
  // opened the user's live library instead of its own, and could index into
  // it. A path the user chose themselves is kept as it is.
  const chosenDatabasePath =
    typeof merged.databasePath === "string" ? merged.databasePath.trim() : "";
  const databasePath =
    !chosenDatabasePath || chosenDatabasePath === defaults.databasePath
      ? path.join(DATA_DIR, "library.sqlite")
      : expandHome(chosenDatabasePath);
  const rawSearchMaxLimit = Number(merged.search?.maxLimit);
  const usesLegacySearchMaxLimit =
    rawSearchMaxLimit === 20 && Number(defaults.search?.maxLimit) === 50;
  const search = {
    keywordEnabled:
      Number(merged.version) < CONFIG_VERSION ||
      merged.search?.keywordEnabled === true,
    rerankerModel: String(merged.search?.rerankerModel || "").trim(),
    defaultLimit: clampNumber(merged.search?.defaultLimit, 1, 50, 5),
    maxLimit: usesLegacySearchMaxLimit
      ? 50
      : clampNumber(merged.search?.maxLimit, 1, 50, 50),
    maxContextChars: clampNumber(
      merged.search?.maxContextChars,
      1000,
      50000,
      12000,
    ),
    rrfK: clampNumber(merged.search?.rrfK, 1, 100, 60),
    semanticWeight: clampNumber(merged.search?.semanticWeight, 0, 3, 1.0),
    keywordWeight: clampNumber(merged.search?.keywordWeight, 0, 3, 1.1),
    metadataWeight: clampNumber(merged.search?.metadataWeight, 0, 3, 0.8),
    sourceWeight: clampNumber(merged.search?.sourceWeight, 0, 3, 1.2),
    contentKeywordBonus: clampNumber(
      merged.search?.contentKeywordBonus,
      0,
      1,
      0.16,
    ),
    metadataKeywordBonus: clampNumber(
      merged.search?.metadataKeywordBonus,
      0,
      1,
      0.06,
    ),
    maxPassagesPerSource: clampNumber(
      merged.search?.maxPassagesPerSource,
      1,
      50,
      5,
    ),
  };
  // Per-mode search algorithm overrides. Each mode is materialized with the
  // full field set, seeded from the shared search settings so existing
  // single-config tuning carries into all three modes.
  const searchModes = Object.fromEntries(
    SEARCH_MODE_KEYS.map((modeKey) => [
      modeKey,
      normalizeSearchAlgorithmOverride(merged.searchModes?.[modeKey], search),
    ]),
  );
  const rawChunking = merged.chunking || {};
  const usesLegacyChunkDefaults =
    (Number(rawChunking.targetChars) === 1800 &&
      Number(rawChunking.overlapChars) === 220 &&
      Number(rawChunking.minChars) === 120 &&
      Number(rawChunking.maxChars) === 2800) ||
    (Number(rawChunking.targetChars) === 4200 &&
      Number(rawChunking.overlapChars) === 120 &&
      Number(rawChunking.minChars) === 300 &&
      Number(rawChunking.maxChars) === 6500);
  const chunkingSource = usesLegacyChunkDefaults ? {} : rawChunking;
  const chunking = {
    targetChars: clampNumber(chunkingSource.targetChars, 500, 10000, 2400),
    overlapChars: clampNumber(chunkingSource.overlapChars, 0, 2000, 0),
    minChars: clampNumber(chunkingSource.minChars, 20, 2000, 300),
    maxChars: clampNumber(chunkingSource.maxChars, 500, 20000, 3200),
  };
  const sources = (Array.isArray(merged.sources) ? merged.sources : [])
    .map((source, index) => {
      const rawSourcePath = String(source?.path || "").trim();
      const unescapedPath = rawSourcePath.replace(/\\([\s~()\[\]{}*?])/g, "$1");
      const sourcePath = expandHome(unescapedPath);
      const sourceName = String(source?.name || `Source ${index + 1}`).trim();
      const sourceType =
        String(source?.type || "document").trim() || "document";
      const extensions = normalizeExtensions(source?.extensions);
      return {
        name: sourceName,
        type: sourceType,
        path: sourcePath,
        extensions: normalizeSourceExtensions(
          { name: sourceName, type: sourceType },
          sourcePath,
          extensions,
        ),
      };
    })
    .filter((source) => source.path);
  const embedding = {
    enabled: merged.embedding?.enabled === true,
    model:
      String(merged.embedding?.model || "").trim() || defaults.embedding.model,
    ollamaBaseUrl:
      String(merged.embedding?.ollamaBaseUrl || "").trim() ||
      defaults.embedding.ollamaBaseUrl,
    batchSize: clampNumber(merged.embedding?.batchSize, 1, 64, 16),
    dimensions: clampNumber(merged.embedding?.dimensions, 0, 4096, 0),
    quantization: normalizeVectorQuantization(merged.embedding?.quantization),
    sqliteVecExtensionPath: resolveVecExtensionPath(
      merged.embedding?.sqliteVecExtensionPath,
    ),
  };
  const watch = {
    enabled: merged.watch?.enabled === true,
    debounceMs: clampNumber(merged.watch?.debounceMs, 250, 60000, 2000),
    rescanIntervalMs: clampNumber(
      merged.watch?.rescanIntervalMs,
      5000,
      3600000,
      60000,
    ),
  };
  const chatIntegration = normalizeChatIntegration(
    merged.chatIntegration,
    search,
  );

  return {
    version: CONFIG_VERSION,
    databasePath,
    sources,
    chunking,
    search,
    searchModes,
    embedding,
    chatIntegration,
    chatModes: normalizeChatModes(
      hasExplicitChatModes ? merged.chatModes : null,
      {
        enabled: chatIntegration.enabled,
      },
    ),
    watch,
  };
}

function ensureConfigFile() {
  ensureDataDir();
  if (!fs.existsSync(CONFIG_FILE)) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(loadDefaultConfig(), null, 2));
  }
}

function loadLibraryConfig() {
  ensureConfigFile();
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")));
  } catch (_error) {
    return normalizeConfig(loadDefaultConfig());
  }
}

function saveLibraryConfig(nextConfig) {
  ensureDataDir();
  const current = loadLibraryConfig();
  const normalized = normalizeConfig(mergeConfig(current, nextConfig || {}));
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(normalized, null, 2));
  return normalized;
}

function saveLibraryChatSettings(rawSettings) {
  const current = loadLibraryConfig();
  const chatIntegration = normalizeChatIntegration(
    {
      ...current.chatIntegration,
      ...(rawSettings || {}),
    },
    current.search,
  );
  return saveLibraryConfig({ ...current, chatIntegration });
}

// Dive bundles the official sqlite.org shell (extension loading enabled) so
// vector indexing works with zero setup. It sits right after the explicit
// SQLITE3_PATH override; a Homebrew/system install remains a fallback.
const BUNDLED_SQLITE_CLI = path.join(
  __dirname,
  "..",
  "assets",
  "sqlite-tools",
  `${process.platform}-${process.arch}`,
  process.platform === "win32" ? "sqlite3.exe" : "sqlite3",
);

function bundledSqliteCandidate() {
  try {
    if (!fs.existsSync(BUNDLED_SQLITE_CLI)) return null;
    // Archive/packaging steps can drop the executable bit — restore it.
    try {
      fs.accessSync(BUNDLED_SQLITE_CLI, fs.constants.X_OK);
    } catch (_e) {
      fs.chmodSync(BUNDLED_SQLITE_CLI, 0o755);
    }
    return BUNDLED_SQLITE_CLI;
  } catch (_e) {
    return null;
  }
}

function sqliteCandidatePaths() {
  const platformCandidates =
    process.platform === "darwin"
      ? [
          "/opt/homebrew/opt/sqlite/bin/sqlite3",
          "/usr/local/opt/sqlite/bin/sqlite3",
          "/opt/homebrew/bin/sqlite3",
          "/usr/local/bin/sqlite3",
          "/usr/bin/sqlite3",
          "sqlite3",
        ]
      : process.platform === "win32"
        ? ["sqlite3.exe", "sqlite3"]
        : [
            "/usr/local/bin/sqlite3",
            "/usr/bin/sqlite3",
            "/bin/sqlite3",
            "sqlite3",
          ];
  const candidates = [
    process.env.SQLITE3_PATH,
    bundledSqliteCandidate(),
    ...platformCandidates,
  ].filter(Boolean);
  return Array.from(new Set(candidates));
}

function sqliteInstallHint() {
  if (process.platform === "darwin") {
    return "Install Homebrew SQLite or set SQLITE3_PATH to a sqlite3 binary that was not built with OMIT_LOAD_EXTENSION.";
  }
  if (process.platform === "win32") {
    return "Install the SQLite command-line tools for Windows and set SQLITE3_PATH to sqlite3.exe.";
  }
  return "Install the sqlite3 package for your Linux distribution or set SQLITE3_PATH to a compatible sqlite3 binary.";
}

function inspectSqlitePath(candidate) {
  if (sqliteInfoCache.has(candidate)) return sqliteInfoCache.get(candidate);
  const versionResult = spawnSync(candidate, ["-version"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (versionResult.status !== 0) {
    const unavailable = { available: false, path: candidate };
    sqliteInfoCache.set(candidate, unavailable);
    return unavailable;
  }
  const compileResult = spawnSync(
    candidate,
    [":memory:", "PRAGMA compile_options;"],
    {
      encoding: "utf8",
      timeout: 5000,
    },
  );
  const compileOptions =
    compileResult.status === 0 ? String(compileResult.stdout || "") : "";
  const info = {
    available: true,
    path: candidate,
    version: String(versionResult.stdout || "").trim(),
    supportsLoadExtension: !/\bOMIT_LOAD_EXTENSION\b/.test(compileOptions),
  };
  sqliteInfoCache.set(candidate, info);
  return info;
}

function findSqlitePath(options = {}) {
  const requireLoadExtension = options.requireLoadExtension === true;
  if (requireLoadExtension && cachedSqliteExtensionPath) {
    return cachedSqliteExtensionPath;
  }
  if (!requireLoadExtension && cachedSqlitePath) return cachedSqlitePath;

  for (const candidate of sqliteCandidatePaths()) {
    const info = inspectSqlitePath(candidate);
    if (!info.available) continue;
    if (requireLoadExtension && !info.supportsLoadExtension) {
      continue;
    }
    if (requireLoadExtension) cachedSqliteExtensionPath = candidate;
    else cachedSqlitePath = candidate;
    return candidate;
  }
  return null;
}

function requireSqlitePath(options = {}) {
  const sqlitePath = findSqlitePath(options);
  if (!sqlitePath) {
    if (options.requireLoadExtension === true) {
      throw new Error(
        `Semantic search requires a SQLite binary with loadable extension support. ${sqliteInstallHint()}`,
      );
    }
    throw new Error(`sqlite3 was not found. ${sqliteInstallHint()}`);
  }
  return sqlitePath;
}

function quoteDotPath(filePath) {
  return `"${String(filePath).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function extensionLoadCommand(extensionPath) {
  if (!extensionPath) return "";
  return `.load ${quoteDotPath(extensionPath)}\n`;
}

// Something else may be writing at the same time, and whoever waits for it can be
// unlucky several times in a row. SQLite lets a transaction wait only when that
// begins with BEGIN IMMEDIATE: a plain BEGIN fails at once if opening the word
// index has already read something.
function runSqliteScript(dbPath, script, options = {}) {
  const sqlitePath = requireSqlitePath({
    requireLoadExtension: Boolean(options.loadExtensionPath),
  });
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const prefix =
    ".bail on\n.timeout 60000\n" +
    extensionLoadCommand(options.loadExtensionPath) +
    (options.json ? ".mode json\n" : "");
  return new Promise((resolve, reject) => {
    const child = spawn(sqlitePath, [dbPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("sqlite3 timed out."));
    }, options.timeoutMs || SQLITE_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > SQLITE_MAX_BUFFER) {
        child.kill("SIGTERM");
        reject(new Error("sqlite3 output exceeded the safety limit."));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(
          new Error((stderr || `sqlite3 exited with code ${code}`).trim()),
        );
      }
    });
    // It stops reading at the first error, which "close" reports.
    child.stdin.on("error", () => {});
    child.stdin.end(`${prefix}${script}\n`);
  });
}

function runSqliteJson(dbPath, sql, options = {}) {
  if (options.loadExtensionPath) {
    return runSqliteScript(dbPath, sql, { ...options, json: true }).then(
      parseSqliteJson,
    );
  }
  const sqlitePath = requireSqlitePath();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  return new Promise((resolve, reject) => {
    execFile(
      sqlitePath,
      ["-cmd", ".timeout 5000", "-json", dbPath, sql],
      {
        encoding: "utf8",
        timeout: SQLITE_TIMEOUT_MS,
        maxBuffer: SQLITE_MAX_BUFFER,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error((stderr || error.message).trim()));
          return;
        }
        try {
          resolve(parseSqliteJson(stdout));
        } catch (parseError) {
          reject(parseError);
        }
      },
    );
  });
}

function parseSqliteJson(stdout) {
  const trimmed = String(stdout || "").trim();
  if (!trimmed) return [];
  return JSON.parse(trimmed);
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  return `'${String(value)
    .replace(/\u0000/g, "")
    .replace(/'/g, "''")}'`;
}

function sqlInteger(value, fallback = 0) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? String(parsed) : String(fallback);
}

function sqlBlob(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return "NULL";
  return `X'${buffer.toString("hex")}'`;
}

function compressChunkText(text) {
  const raw = Buffer.from(String(text || ""), "utf8");
  return {
    encoding: "deflate",
    rawBytes: raw.length,
    compressed: zlib.deflateSync(raw, { level: 6 }),
  };
}

function decompressChunkText(row) {
  const fallback = String(row?.text || "");
  const encoding = String(row?.textEncoding || row?.text_encoding || "plain");
  const hex = String(row?.textCompressedHex || row?.text_compressed_hex || "");
  if (!hex || encoding === "plain") return fallback;
  try {
    const compressed = Buffer.from(hex, "hex");
    if (encoding === "deflate")
      return zlib.inflateSync(compressed).toString("utf8");
  } catch (_error) {
    return fallback;
  }
  return fallback;
}

// One at a time: two questions asked together right after an update would both
// try to add the same column.
let databaseSetup = Promise.resolve();
function initDatabase(config = loadLibraryConfig()) {
  const setup = databaseSetup.then(() => setUpDatabase(config));
  databaseSetup = setup.catch(() => {});
  return setup;
}

async function setUpDatabase(config) {
  const embeddedSchema = readEmbeddedAsset("library/schema.sql");
  const schema =
    typeof embeddedSchema === "string"
      ? embeddedSchema
      : fs.readFileSync(SCHEMA_FILE, "utf8");
  await runSqliteScript(config.databasePath, schema);
  await ensureTableColumn(
    config.databasePath,
    "library_files",
    "author",
    "TEXT",
  );
  await ensureTableColumn(
    config.databasePath,
    "library_files",
    "index_signature",
    "TEXT NOT NULL DEFAULT ''",
  );
  await ensureTableColumn(
    config.databasePath,
    "library_files",
    "language",
    "TEXT NOT NULL DEFAULT ''",
  );
  await ensureTableColumn(
    config.databasePath,
    "library_files",
    "chapter_rules",
    "TEXT NOT NULL DEFAULT ''",
  );
  await ensureTableColumn(
    config.databasePath,
    "library_files",
    "passage_rules",
    "TEXT NOT NULL DEFAULT ''",
  );
  await ensureTableColumn(
    config.databasePath,
    "library_chunks",
    "text_compressed",
    "BLOB",
  );
  await ensureTableColumn(
    config.databasePath,
    "library_chunks",
    "text_encoding",
    "TEXT NOT NULL DEFAULT 'plain'",
  );
  await ensureTableColumn(
    config.databasePath,
    "library_chunks",
    "text_size",
    "INTEGER NOT NULL DEFAULT 0",
  );
  await migrateLegacyEmbeddingTable(config.databasePath);
  await ensureKeywordIndexState(config);
}

async function ensureTableColumn(dbPath, tableName, columnName, columnType) {
  const exists = async () => {
    const rows = await runSqliteJson(
      dbPath,
      `PRAGMA table_info(${tableName});`,
    );
    return rows.some((row) => row.name === columnName);
  };
  if (await exists()) return;
  try {
    await runSqliteScript(
      dbPath,
      `ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnType};`,
    );
  } catch (error) {
    // Another program, such as the indexer, may just have added it.
    if (!(await exists())) throw error;
  }
}

async function migrateLegacyEmbeddingTable(dbPath) {
  const rows = await runSqliteJson(
    dbPath,
    "PRAGMA table_info(library_embeddings);",
  );
  const hasLegacyJson = rows.some((row) => row.name === "embedding_json");
  if (!hasLegacyJson) return;
  await runSqliteScript(
    dbPath,
    `PRAGMA foreign_keys = OFF;
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS library_embeddings_next (
  chunk_id INTEGER PRIMARY KEY REFERENCES library_chunks(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR REPLACE INTO library_embeddings_next(chunk_id, model, dimensions, created_at)
SELECT chunk_id, model, dimensions, created_at
FROM library_embeddings
WHERE chunk_id IN (SELECT id FROM library_chunks);
DROP TABLE library_embeddings;
ALTER TABLE library_embeddings_next RENAME TO library_embeddings;
COMMIT;
PRAGMA foreign_keys = ON;
CREATE INDEX IF NOT EXISTS library_embeddings_model_idx ON library_embeddings(model);`,
  );
}

// The word index: the words of every passage as library/words.js compares them.
// It replaces library_chunks_fts, which held the text as it was written.
// It need not keep the words it is given, but only since SQLite 3.43 can a
// passage be taken out of an index that does not. Where Dive has no SQLite of
// its own it may find an older one, and the index keeps them.
function wordIndexSql() {
  const removable = [
    findSqlitePath(),
    findSqlitePath({ requireLoadExtension: true }),
  ]
    .filter(Boolean)
    .every((sqlitePath) => {
      const { version } = inspectSqlitePath(sqlitePath);
      const [major, minor] = version.split(".").map(Number);
      return major > 3 || (major === 3 && minor >= 43);
    });
  return `CREATE VIRTUAL TABLE IF NOT EXISTS library_words USING fts5(
  words,
  ${removable ? "content='', contentless_delete=1," : ""}
  detail=none,
  tokenize='ascii'
);`;
}
const PASSAGE_BATCH = 2000;
const MERGE_PAGES = 1000;
// How a word is written is read off this many passages from each part of the
// library. SQLite joins at most 500 parts in one query.
const SAMPLE_PARTS = 12;
const SAMPLE_PASSAGES = 40;
const SAMPLE_WORDS = 20;

async function ensureKeywordIndexState(config) {
  const unused =
    config.search?.keywordEnabled === true
      ? "library_chunks_fts"
      : "library_words";
  await runSqliteScript(
    config.databasePath,
    `DROP TRIGGER IF EXISTS library_chunks_ai;
DROP TRIGGER IF EXISTS library_chunks_ad;
DROP TRIGGER IF EXISTS library_chunks_au;
DROP VIEW IF EXISTS library_chunks_fts_source;
DROP TABLE IF EXISTS ${unused};
${config.search?.keywordEnabled === true ? wordIndexSql() : ""}`,
  );
}

function insertWordsSql(rows) {
  if (!rows.length) return "";
  const values = rows
    .map((row) => `(${sqlInteger(row.id)}, ${sqlLiteral(row.words)})`)
    .join(",\n");
  // The join leaves out passages that were removed in the meantime.
  return `INSERT OR REPLACE INTO library_words(rowid, words)
SELECT c.id, given.column2
FROM (VALUES ${values}) AS given
JOIN library_chunks c ON c.id = given.column1;`;
}

async function countPassagesWithoutWords(config) {
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT (SELECT COUNT(*) FROM library_chunks) -
  (SELECT COUNT(*) FROM library_words_docsize) AS missing;`,
  );
  return Math.max(0, Number(rows[0]?.missing || 0));
}

// Joins the parts that the word index grew in, which makes it smaller and faster
// to search. This is what "optimize" does, but in small steps, so that nobody
// who wants to write has to wait for long. The minus takes in all the parts.
async function joinWordIndexParts(config) {
  let pages = -MERGE_PAGES;
  let changes;
  do {
    changes = await runSqliteScript(
      config.databasePath,
      `INSERT INTO library_words(library_words, rank) VALUES ('merge', ${pages});
SELECT total_changes();`,
    );
    pages = MERGE_PAGES;
  } while (Number(changes) > 1);
}

// Adds every passage the word index lacks: all of them after an update that
// changes the index or when keyword search is switched on, none otherwise.
async function fillWordIndex(config, options = {}) {
  if (config.search?.keywordEnabled !== true) return 0;
  await ensureKeywordIndexState(config);
  const total = await countPassagesWithoutWords(config);
  let last = 0;
  let filled = 0;
  while (filled < total) {
    assertNotCancelled(options);
    const rows = await runSqliteJson(
      config.databasePath,
      `SELECT
  c.id AS id,
  c.heading AS heading,
  c.text AS text,
  hex(c.text_compressed) AS textCompressedHex,
  c.text_encoding AS textEncoding
FROM library_chunks c
WHERE c.id > ${sqlInteger(last)}
  AND NOT EXISTS (SELECT 1 FROM library_words_docsize d WHERE d.id = c.id)
ORDER BY c.id
LIMIT ${PASSAGE_BATCH};`,
    );
    if (!rows.length) break;
    await runSqliteScript(
      config.databasePath,
      insertWordsSql(
        rows.map((row) => ({
          id: row.id,
          words: keywordText(row.heading, decompressChunkText(row)),
        })),
      ),
    );
    last = rows[rows.length - 1].id;
    filled += rows.length;
    options.onProgress?.({ filled, total });
  }
  if (filled > total / 2 && filled > PASSAGE_BATCH) {
    await joinWordIndexParts(config);
  }
  return filled;
}

// The fill that is running, so that everything that needs the index waits for
// the same one.
let wordIndexFill = null;

const WORKER_FILE = path.join(__dirname, "worker.js");
const LONG_TASKS = { addMissingText, fillWordIndex, renameChapters };

// How many searches are running and when the last one ended, in seconds. In
// shared memory, so that the threads can let them go first.
const searches = new Int32Array(new SharedArrayBuffer(8));
const TIME_TO_ANSWER = 120;

function secondsNow() {
  return Math.floor(Date.now() / 1000);
}

// The model that answers uses the same processor, so it gets some time as well.
async function letSearchesGoFirst(shared) {
  if (!shared) return;
  while (
    Atomics.load(shared, 0) > 0 ||
    secondsNow() - Atomics.load(shared, 1) < TIME_TO_ANSWER
  ) {
    await sleep(500);
  }
}

// A whole library takes minutes, so the server hands this to a thread of its own
// and keeps answering. The single-file build has no worker file and does it
// here.
function runInThread(task, config, onProgress = () => {}) {
  if (!fs.existsSync(WORKER_FILE)) {
    return LONG_TASKS[task](config, { onProgress, searches });
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_FILE, {
      workerData: { task, config, searches },
    });
    worker.on("message", onProgress);
    worker.on("error", reject);
    worker.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${task} stopped with code ${code}`)),
    );
  });
}

async function completeWordIndex(config) {
  if (config.search?.keywordEnabled !== true) return;
  if (wordIndexFill) {
    await wordIndexFill.finished;
    return;
  }
  const missing = await countPassagesWithoutWords(config);
  if (!missing) return;
  if (missing <= PASSAGE_BATCH) {
    await fillWordIndex(config);
    return;
  }
  const fill = { filled: 0, total: missing, finished: null };
  const onProgress = (progress) => Object.assign(fill, progress);
  fill.finished = runInThread("fillWordIndex", config, onProgress).finally(
    () => {
      wordIndexFill = null;
    },
  );
  wordIndexFill = fill;
  await fill.finished;
}

// The rules in chapters.js that a book got its chapter names from.
const CHAPTER_RULES = "contents-1";

function booksNamedByOlderRules(config) {
  return runSqliteJson(
    config.databasePath,
    `SELECT id, path FROM library_files
WHERE chapter_rules <> ${sqlLiteral(CHAPTER_RULES)}
ORDER BY id;`,
  );
}

// The passages of a book, read some at a time: SQLite does not hand over the text
// of the largest books in one answer.
async function* passagesOfBook(config, fileId) {
  let last = -1;
  let rows;
  do {
    rows = await runSqliteJson(
      config.databasePath,
      `SELECT
  c.id AS id,
  c.chunk_index AS chunkIndex,
  c.heading AS heading,
  c.start_line AS startLine,
  c.end_line AS endLine,
  c.text AS text,
  hex(c.text_compressed) AS textCompressedHex,
  c.text_encoding AS textEncoding
FROM library_chunks c
WHERE c.file_id = ${sqlInteger(fileId)}
  AND c.chunk_index > ${sqlInteger(last)}
ORDER BY c.chunk_index
LIMIT ${PASSAGE_BATCH};`,
    );
    for (const row of rows) yield { ...row, text: decompressChunkText(row) };
    last = rows[rows.length - 1]?.chunkIndex;
  } while (rows.length === PASSAGE_BATCH);
}

// The chapter names that the passages of a book would get now, as far as they
// differ. None when the book no longer has the text the passages were cut from.
async function newChapterNames(config, file) {
  const paragraphs = namedParagraphs(await readLibraryDocument(file));
  const indexAt = new Map(
    paragraphs.map(({ startLine }, index) => [startLine, index]),
  );
  const renamed = [];
  for await (const passage of passagesOfBook(config, file.id)) {
    const { id, text, startLine, endLine } = passage;
    const from = indexAt.get(startLine);
    const opening = text.split("\n", 1)[0].slice(0, 80).trim();
    if (!paragraphs[from]?.text.includes(opening)) return [];
    let to = from;
    while (paragraphs[to + 1]?.startLine <= endLine) to += 1;
    const heading = chapterOf(paragraphs.slice(from, to + 1));
    if (heading === passage.heading) continue;
    renamed.push({ id, heading, words: keywordText(heading, text) });
  }
  return renamed;
}

// Gives the books that an earlier version indexed the chapter names they would
// get now. Their passages and vectors stay as they are.
async function renameChapters(config, options = {}) {
  const files = await booksNamedByOlderRules(config);
  let renamed = 0;
  for (const [index, file] of files.entries()) {
    assertNotCancelled(options);
    // The disk with the books may not be connected. There is a next time.
    if (!fs.existsSync(file.path)) continue;
    try {
      const rows = await newChapterNames(config, file);
      await runSqliteScript(config.databasePath, renameSql(config, file, rows));
      renamed += rows.length;
    } catch (error) {
      console.warn(
        `[library] "${path.basename(file.path)}" keeps its chapter names for now: ${error.message}`,
      );
    }
    options.onProgress?.({ done: index + 1, total: files.length });
  }
  if (renamed > PASSAGE_BATCH && config.search?.keywordEnabled === true) {
    await joinWordIndexParts(config);
  }
  return renamed;
}

function renameSql(config, file, rows) {
  const values = rows
    .map(
      (row) =>
        `(${sqlInteger(row.id)}, ${sqlLiteral(row.heading)}, ${sqlLiteral(row.words)})`,
    )
    .join(",\n");
  // Not a book that was indexed again in the meantime: its passages are others.
  const isOlder = `EXISTS (
  SELECT 1 FROM library_files
  WHERE id = ${sqlInteger(file.id)}
    AND path = ${sqlLiteral(file.path)}
    AND chapter_rules <> ${sqlLiteral(CHAPTER_RULES)}
)`;
  const rename = `CREATE TEMP TABLE renamed(
  id INTEGER PRIMARY KEY, heading TEXT, words TEXT
);
INSERT INTO renamed
SELECT column1, column2, column3 FROM (VALUES ${values})
WHERE ${isOlder};
UPDATE library_chunks
SET heading = (SELECT r.heading FROM renamed r WHERE r.id = library_chunks.id)
WHERE id IN (SELECT id FROM renamed);
${
  config.search?.keywordEnabled === true
    ? "INSERT OR REPLACE INTO library_words(rowid, words) SELECT id, words FROM renamed;"
    : ""
}`;
  return `BEGIN IMMEDIATE;
${rows.length ? rename : ""}
UPDATE library_files SET chapter_rules = ${sqlLiteral(CHAPTER_RULES)}
WHERE id = ${sqlInteger(file.id)} AND path = ${sqlLiteral(file.path)};
COMMIT;`;
}

let chapterNaming = null;

async function completeChapterNames(config) {
  if (chapterNaming) return chapterNaming;
  const books = await booksNamedByOlderRules(config);
  if (!books.length) return undefined;
  chapterNaming = runInThread("renameChapters", config).finally(() => {
    chapterNaming = null;
  });
  return chapterNaming;
}

// The rules in passages.js, which leave nothing out. A book without them may
// have lost text: see missing.js.
const PASSAGE_RULES = "whole-1";

function booksWithOlderPassages(config) {
  return runSqliteJson(
    config.databasePath,
    `SELECT id, path, size_bytes AS sizeBytes, mtime_ms AS mtimeMs
FROM library_files
WHERE passage_rules <> ${sqlLiteral(PASSAGE_RULES)}
ORDER BY id;`,
  );
}

// The text that a book has and its passages have not, as passages that come
// after them.
async function missingPassages(config, file) {
  const document = await readLibraryDocument(file);
  let last = -1;
  async function* stored() {
    for await (const passage of passagesOfBook(config, file.id)) {
      last = passage.chunkIndex;
      yield passage;
    }
  }
  const missing = await passagesWithMissingText(
    buildChunks(document, chunkingFor(config)),
    stored(),
  );
  return missing.map((passage, index) => ({
    ...passage,
    chunkIndex: last + 1 + index,
  }));
}

// Adds what an earlier version cut off the books. Their other passages stay as
// they are. What has been added is no longer missing, so this can stop anywhere
// and go on another time.
async function addMissingText(config, options = {}) {
  const withVectors = Boolean(await getIndexedEmbeddingModel(config));
  // The library has vectors that cannot be used now. The new passages would be
  // the only ones without.
  if (withVectors && !(await hasStoredVectors(config))) return 0;
  const files = await booksWithOlderPassages(config);
  const [{ total }] = await runSqliteJson(
    config.databasePath,
    "SELECT COUNT(*) AS total FROM library_files;",
  );
  const before = total - files.length;
  let added = 0;
  for (const [index, file] of files.entries()) {
    assertNotCancelled(options);
    options.onProgress?.({ done: before + index, total });
    // The disk with the books may not be connected. A book that changed is cut
    // anew by the next index run.
    const stat = await fs.promises.stat(file.path).catch(() => null);
    if (!stat || !isSameFile(file, stat)) continue;
    try {
      await letSearchesGoFirst(options.searches);
      const passages = await missingPassages(config, file);
      const { batchSize } = config.embedding;
      for (let start = 0; start < passages.length; start += batchSize) {
        const batch = passages.slice(start, start + batchSize);
        await letSearchesGoFirst(options.searches);
        await addPassages(config, file, batch, withVectors);
        added += batch.length;
      }
      await runSqliteScript(
        config.databasePath,
        `UPDATE library_files SET passage_rules = ${sqlLiteral(PASSAGE_RULES)}
WHERE id = ${sqlInteger(file.id)} AND path = ${sqlLiteral(file.path)};`,
      );
    } catch (error) {
      console.warn(
        `[library] "${path.basename(file.path)}" is not complete yet: ${error.message}`,
      );
      // The embedding model does not answer, and would not for the next book.
      if (error.refused === false) {
        options.onProgress?.({ interrupted: true });
        break;
      }
    }
  }
  if (added > PASSAGE_BATCH && config.search?.keywordEnabled === true) {
    await joinWordIndexParts(config);
  }
  return added;
}

async function addPassages(config, file, passages, withVectors) {
  const vectors = withVectors
    ? await embedAnyLength(
        config,
        passages.map((passage) => passage.text),
      )
    : [];
  // Nothing, which fails, when the book was indexed again in the meantime.
  const bookId = `(
  SELECT id FROM library_files
  WHERE id = ${sqlInteger(file.id)}
    AND path = ${sqlLiteral(file.path)}
    AND passage_rules <> ${sqlLiteral(PASSAGE_RULES)}
)`;
  const rows = passages.flatMap((passage, index) => [
    insertPassageSql(config, bookId, {
      ...passage,
      storedText: compressChunkText(passage.text),
    }),
    withVectors
      ? insertVectorSql(config, passageIdSql(bookId, passage), vectors[index])
      : "",
  ]);
  await runSqliteScript(
    config.databasePath,
    `BEGIN IMMEDIATE;
${rows.join("\n")}
UPDATE library_files SET chunk_count = chunk_count + ${passages.length}
WHERE id = ${bookId};
COMMIT;`,
    {
      loadExtensionPath: withVectors
        ? config.embedding.sqliteVecExtensionPath
        : "",
    },
  );
}

let textCompletion = null;

// False when the embedding model does not answer and the rest has to wait.
function completeMissingText(config) {
  if (textCompletion) return textCompletion.finished;
  const state = { done: 0, total: 1, interrupted: false };
  const run = async () => {
    const books = await booksWithOlderPassages(config);
    if (books.length) {
      await runInThread("addMissingText", config, (progress) =>
        Object.assign(state, progress),
      );
    }
    return !state.interrupted;
  };
  state.finished = run().finally(() => {
    textCompletion = null;
  });
  textCompletion = state;
  return state.finished;
}

// Brings the database of an earlier version up to what the search uses: the
// language of every book, the word index, the names of the chapters and the
// text that was cut off. Nothing to do on later starts. False when it has to be
// done again later because the embedding model does not answer.
async function prepareLibrary() {
  const config = loadLibraryConfig();
  if (!findSqlitePath() || !fs.existsSync(config.databasePath)) return true;
  await initDatabase(config);
  await learnBookLanguages(config);
  await completeWordIndex(config);
  await completeChapterNames(config);
  return completeMissingText(config);
}

const LANGUAGE_SAMPLES = [0.25, 0.5, 0.75];
const LANGUAGE_SAMPLE_CHARS = 2000;
const UNKNOWN_LANGUAGE = "Unknown";

// The language most of a book is in, judged from a few places inside it.
function bookLanguage(texts) {
  const votes = new Map();
  for (const text of texts) {
    const language = detectLanguage(
      String(text || "").slice(0, LANGUAGE_SAMPLE_CHARS),
    );
    if (language) votes.set(language, (votes.get(language) || 0) + 1);
  }
  const [best] = Array.from(votes).sort((a, b) => b[1] - a[1]);
  return best ? best[0] : UNKNOWN_LANGUAGE;
}

function sampleForLanguage(items) {
  return LANGUAGE_SAMPLES.map(
    (share) => items[Math.floor(items.length * share)],
  ).filter(Boolean);
}

// Books indexed before languages were recorded get theirs here.
async function learnBookLanguages(config) {
  const batch = 1000;
  for (;;) {
    const rows = await runSqliteJson(
      config.databasePath,
      `SELECT
  f.id AS fileId,
  c.text AS text,
  hex(c.text_compressed) AS textCompressedHex,
  c.text_encoding AS textEncoding
FROM (
  SELECT id, chunk_count FROM library_files
  WHERE language = '' ORDER BY id LIMIT ${batch}
) f
LEFT JOIN library_chunks c ON c.file_id = f.id AND c.chunk_index IN (
  ${LANGUAGE_SAMPLES.map((share) => `CAST(f.chunk_count * ${share} AS INTEGER)`).join(", ")}
);`,
    );
    if (!rows.length) return;
    const texts = new Map();
    for (const row of rows) {
      const id = Number(row.fileId);
      if (!texts.has(id)) texts.set(id, []);
      texts.get(id).push(decompressChunkText(row));
    }
    const updates = Array.from(
      texts,
      ([id, samples]) =>
        `UPDATE library_files SET language = ${sqlLiteral(bookLanguage(samples))} WHERE id = ${sqlInteger(id)};`,
    );
    await runSqliteScript(
      config.databasePath,
      `BEGIN IMMEDIATE;\n${updates.join("\n")}\nCOMMIT;`,
    );
  }
}

function isVectorSearchConfigured(config) {
  return Boolean(
    config.embedding?.enabled === true &&
    config.embedding.sqliteVecExtensionPath &&
    fs.existsSync(config.embedding.sqliteVecExtensionPath) &&
    findSqlitePath({ requireLoadExtension: true }),
  );
}

function vectorStorageMode(config) {
  return normalizeVectorQuantization(config.embedding?.quantization);
}

// The embedding model the STORED vectors were built with, or "" when the
// library has none yet.
//
// This is the fact that decides whether changing the configured embedding model
// is free or destructive: with vectors on disk, a different name means indexing
// will drop them all and search will meanwhile compare two unrelated vector
// spaces. Anything about to rewrite `embedding.model` asks this first, so it is
// deliberately cheap — one row from a table with three of them, and no schema
// creation. A database that has never been indexed has no such table, which
// reads as "nothing stored" rather than an error.
async function getIndexedEmbeddingModel(config) {
  const dbPath = config?.databasePath;
  if (!dbPath || !fs.existsSync(dbPath)) return "";
  const rows = await runSqliteJson(
    dbPath,
    "SELECT value FROM library_vector_meta WHERE key = 'model' LIMIT 1;",
  ).catch((error) => {
    // "no such table" is the normal answer before the first index run. Any
    // other failure is not something to guess past: report it, so the caller
    // blocks the rename instead of risking it.
    if (/no such table/i.test(error.message || "")) return [];
    throw error;
  });
  return String(rows[0]?.value || "");
}

function vectorColumnType(config, dimensions) {
  const prefix = vectorStorageMode(config) === "int8" ? "int8" : "float";
  return `${prefix}[${sqlInteger(dimensions, 0)}]`;
}

function vectorSqlExpression(config, vectorJson) {
  const literal = sqlLiteral(vectorJson);
  // L2-normalize before storing/matching. The vec0 column uses the default L2
  // distance, and the int8 'unit' quantizer assumes components in [-1, 1].
  // Some embedding models (e.g. bge-m3 via Ollama) return UN-normalized vectors
  // (norm ~27, ~20% of components > 1); without normalization 'unit' clips
  // those components to +-127, corrupting the ranking (cross-lingual matches,
  // whose score margins are small, get scrambled). Normalizing fixes this and
  // makes L2 order equal cosine order. It is a no-op for models that already
  // return unit vectors (e.g. nomic-embed-text), so it is safe for every model.
  if (vectorStorageMode(config) === "int8") {
    return `vec_quantize_int8(vec_normalize(vec_f32(${literal})), 'unit')`;
  }
  return `vec_normalize(vec_f32(${literal}))`;
}

// The embedding loop calls this once per batch; the answer only changes when
// the database, model, dimensions, or quantization change, so cache it and
// save two sqlite3 process spawns per batch on large index runs.
let ensuredVectorTableKey = "";

async function ensureVectorTable(config, dimensions) {
  if (!isVectorSearchConfigured(config)) return false;
  const dimensionText = sqlInteger(dimensions, 0);
  if (dimensionText === "0") return false;
  const cacheKey = [
    config.databasePath,
    config.embedding.model,
    dimensionText,
    vectorStorageMode(config),
  ].join("|");
  if (ensuredVectorTableKey === cacheKey) return true;
  const existingRows = await runSqliteJson(
    config.databasePath,
    "SELECT key, value FROM library_vector_meta WHERE key IN ('dimensions', 'model', 'quantization');",
  );
  const existingMeta = Object.fromEntries(
    existingRows.map((row) => [row.key, row.value]),
  );
  const existingDimensions = existingMeta.dimensions;
  const existingModel = existingMeta.model;
  const existingQuantization = existingMeta.quantization || "float32";
  const quantization = vectorStorageMode(config);
  const shouldReset =
    (existingDimensions && existingDimensions !== dimensionText) ||
    (existingModel && existingModel !== config.embedding.model) ||
    (existingQuantization && existingQuantization !== quantization);
  const resetSql = shouldReset
    ? "DROP TABLE IF EXISTS library_chunks_vec;\nDELETE FROM library_vector_meta WHERE key IN ('dimensions', 'model', 'quantization');\nDELETE FROM library_embeddings;\n"
    : "";
  await runSqliteScript(
    config.databasePath,
    `${resetSql}
CREATE VIRTUAL TABLE IF NOT EXISTS library_chunks_vec USING vec0(
  chunk_id INTEGER PRIMARY KEY,
  embedding ${vectorColumnType(config, dimensionText)}
);
INSERT OR REPLACE INTO library_vector_meta(key, value) VALUES ('dimensions', ${sqlLiteral(dimensionText)});
INSERT OR REPLACE INTO library_vector_meta(key, value) VALUES ('model', ${sqlLiteral(config.embedding.model)});
INSERT OR REPLACE INTO library_vector_meta(key, value) VALUES ('quantization', ${sqlLiteral(quantization)});
`,
    { loadExtensionPath: config.embedding.sqliteVecExtensionPath },
  );
  ensuredVectorTableKey = cacheKey;
  return true;
}

async function pruneVectorTable(config) {
  if (!isVectorSearchConfigured(config)) return;
  try {
    await runSqliteScript(
      config.databasePath,
      "DELETE FROM library_chunks_vec WHERE chunk_id NOT IN (SELECT id FROM library_chunks);",
      { loadExtensionPath: config.embedding.sqliteVecExtensionPath },
    );
  } catch (error) {
    // Orphaned vector rows are not fatal, but they waste space and skew
    // results, so a repeated failure here should be visible.
    console.warn(
      "[library] could not prune orphaned vector rows:",
      error.message,
    );
  }
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function hashJson(value) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex");
}

function buildIndexSignature(config) {
  return hashJson({
    schema: 4,
    // v3: leaf-block extraction — nested <blockquote>/<li> paragraphs are no
    // longer duplicated once per nesting level. Bumping re-chunks every file.
    extractor: "epub-cleanup-v3",
    storage: {
      textEncoding: "deflate",
    },
    chunking: {
      targetChars: config.chunking.targetChars,
      overlapChars: config.chunking.overlapChars,
      minChars: config.chunking.minChars,
      maxChars: config.chunking.maxChars,
    },
  });
}

function createCancelledError() {
  const error = new Error("Library indexing was cancelled.");
  error.cancelled = true;
  return error;
}

function assertNotCancelled(options) {
  if (typeof options.shouldCancel === "function" && options.shouldCancel()) {
    throw createCancelledError();
  }
}

function fileTitle(filePath) {
  return path.basename(filePath, path.extname(filePath)).replace(/[_-]+/g, " ");
}

function cleanParagraph(text) {
  return String(text || "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function isBoilerplateParagraph(paragraph) {
  const normalized = paragraph.toLowerCase().replace(/\s+/g, " ").trim();
  return (
    normalized === "contents" ||
    normalized === "table of contents" ||
    normalized === "copyright" ||
    normalized === "cover" ||
    normalized === "title page"
  );
}

function stripFrontmatter(text) {
  return String(text || "").replace(/^---\n[\s\S]*?\n---\n?/, "");
}

function paragraphsWithLineNumbers(text) {
  const normalized = stripFrontmatter(text)
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "");
  const lines = normalized.split("\n");
  const paragraphs = [];
  let buffer = [];
  let startLine = 1;

  function flush(endLine) {
    if (!buffer.length) return;
    const raw = buffer.join("\n");
    const clean = cleanParagraph(raw);
    if (clean && !isBoilerplateParagraph(clean)) {
      paragraphs.push({ text: clean, startLine, endLine });
    }
    buffer = [];
  }

  lines.forEach((line, index) => {
    if (!line.trim()) {
      flush(index);
      startLine = index + 2;
      return;
    }
    if (!buffer.length) startLine = index + 1;
    buffer.push(line);
  });
  flush(lines.length);
  return paragraphs;
}

// A good place to start a passage, but no name for a chapter: see chapters.js.
function looksLikeTitle(paragraph) {
  const text = paragraph.text.trim();
  return (
    /^[\p{Lu}\p{N} ,.'’"“”«»:;¡!¿?–—-]{4,90}$/u.test(text) &&
    /\p{Lu}/u.test(text)
  );
}

function namedParagraphs(document) {
  return nameChapters(
    paragraphsWithLineNumbers(document.text),
    document.chapters,
  );
}

const CHARS_PER_TOKEN = 4;

function estimateTokens(text) {
  return Math.ceil(String(text || "").length / CHARS_PER_TOKEN);
}

function buildChunks(document, chunking, droppedSink) {
  const passages = buildPassages(namedParagraphs(document), {
    max: chunking.targetChars,
    min: Math.min(chunking.minChars, chunking.targetChars / 4),
    looksLikeTitle,
  });
  // Index, bibliography and case-list pages are dropped, but ONLY on a content
  // signal: the passage itself must be dominated by page-reference entries. A
  // back-matter-sounding heading is not enough, because in many editions
  // "SUMARIO" or "Contenido" heads real translated text, and the heading stays
  // active across that prose.
  const kept = passages.filter((passage) => {
    if (!isReferenceDenseChunk(passage.text)) return true;
    droppedSink?.push({
      heading: passage.heading,
      text: passage.text,
      reason: "page-refs",
    });
    return false;
  });
  return kept.map((passage, chunkIndex) => ({
    chunkIndex,
    heading: passage.heading,
    text: passage.text,
    tokenEstimate: estimateTokens(passage.text),
    startLine: passage.startLine,
    endLine: passage.endLine,
  }));
}

// How long the passages of a book are. A passage longer than the embedding
// model reads would be found by its first and last lines only.
function chunkingFor(config) {
  if (config.embedding?.enabled !== true) return config.chunking;
  const { documentMaxChars } = embeddingModelProfile(config.embedding.model);
  return {
    ...config.chunking,
    targetChars: Math.min(config.chunking.targetChars, documentMaxChars),
  };
}

function collectSourceFiles(config) {
  const files = [];
  for (const source of config.sources) {
    if (!fs.existsSync(source.path)) {
      console.warn(`[Library] Source path not found: ${source.path}`);
      continue;
    }
    const root = fs.realpathSync(source.path);
    const stack = [root];
    const extensionSet = new Set(source.extensions);
    while (stack.length) {
      const current = stack.pop();
      let entries = [];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch (error) {
        console.warn(
          `[Library] Could not read directory ${current}: ${error.message}`,
        );
        continue;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".") && entry.name !== ".notes") continue;
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (!SOURCE_SKIP_DIRS.has(entry.name.toLowerCase()))
            stack.push(fullPath);
          continue;
        }
        // Dirent.isFile() is false for symlinks, which silently dropped
        // symlinked books. Follow file symlinks; deliberately do NOT follow
        // directory symlinks (cycle risk).
        let isFileEntry = entry.isFile();
        if (!isFileEntry && entry.isSymbolicLink()) {
          try {
            isFileEntry = fs.statSync(fullPath).isFile();
          } catch {
            isFileEntry = false;
          }
        }
        if (!isFileEntry) continue;
        if (SOURCE_SKIP_FILES.has(entry.name.toLowerCase())) continue;
        if (extensionSet.has(path.extname(entry.name).toLowerCase())) {
          files.push({ path: fullPath, source });
        }
      }
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

async function getExistingFile(config, filePath) {
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT
  id,
  size_bytes AS sizeBytes,
  mtime_ms AS mtimeMs,
  sha256,
  index_signature AS indexSignature,
  chunk_count AS chunkCount
FROM library_files
WHERE path = ${sqlLiteral(filePath)}
LIMIT 1;`,
  );
  return rows[0] || null;
}

function isSameFile(indexed, stat) {
  return (
    Number(indexed.sizeBytes) === stat.size &&
    Number(indexed.mtimeMs) === Math.round(stat.mtimeMs)
  );
}

function existingFileCanBeReused(existing, stat, indexSignature) {
  if (!existing || !isSameFile(existing, stat)) return false;
  // The signature encodes the extractor version and chunking geometry. A
  // mismatch MUST re-chunk the file, or config/extractor changes silently
  // apply only to new books and the library ends up inconsistently chunked.
  return existing.indexSignature === indexSignature;
}

function createDocumentSkipError(message) {
  const error = new Error(message);
  error.skipDocument = true;
  return error;
}

function isDocumentSkipError(error) {
  return (
    error?.skipDocument === true ||
    /EPUB did not contain extractable spine text/i.test(error?.message || "")
  );
}

function countParagraphBlocks(text) {
  return String(text || "")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean).length;
}

function assertReadableEpubText(filePath, text) {
  const compactChars = String(text || "")
    .replace(/\s+/g, " ")
    .trim().length;
  const paragraphCount = countParagraphBlocks(text);
  if (
    compactChars < MIN_EPUB_TEXT_CHARS ||
    paragraphCount < MIN_EPUB_PARAGRAPHS
  ) {
    throw createDocumentSkipError(
      `EPUB has too little extractable text after cleanup (${compactChars} chars, ${paragraphCount} paragraphs): ${path.basename(filePath)}`,
    );
  }
}

function readCalibreMetadataFallback(filePath) {
  const metadataPath = path.join(path.dirname(filePath), "metadata.opf");
  if (!fs.existsSync(metadataPath))
    return { title: "", author: "", warning: "" };
  try {
    const metadata = parseOpfMetadata(fs.readFileSync(metadataPath, "utf8"));
    return {
      title: metadata.title || "",
      author: metadata.author || "",
      warning: "",
    };
  } catch (error) {
    return {
      title: "",
      author: "",
      warning: `Could not read metadata.opf fallback: ${error.message}`,
    };
  }
}

async function readLibraryDocument(file) {
  const extension = path.extname(file.path).toLowerCase();
  if (extension === ".epub") {
    const epub = await extractEpub(file.path);
    const fallback = readCalibreMetadataFallback(file.path);
    assertReadableEpubText(file.path, epub.text);
    return {
      title: epub.title || fallback.title || fileTitle(file.path),
      author: epub.author || fallback.author || "",
      text: epub.text,
      chapters: epub.chapters,
      warnings: [
        ...(epub.warnings || []),
        ...(fallback.warning ? [fallback.warning] : []),
      ],
      format: "epub",
    };
  }

  const text = fs.readFileSync(file.path, "utf8");
  return {
    title: fileTitle(file.path),
    author: "",
    text,
    warnings: [],
    format: extension.replace(/^\./, "") || "text",
  };
}

function passageIdSql(bookId, { chunkIndex }) {
  return `(
  SELECT id FROM library_chunks
  WHERE file_id = ${bookId} AND chunk_index = ${sqlInteger(chunkIndex)}
)`;
}

// `bookId` is SQL that finds the book.
function insertPassageSql(config, bookId, chunk) {
  const passage = `INSERT INTO library_chunks(
  file_id,
  chunk_index,
  heading,
  text,
  text_compressed,
  text_encoding,
  text_size,
  token_estimate,
  start_line,
  end_line
) VALUES (
  ${bookId},
  ${sqlInteger(chunk.chunkIndex)},
  ${sqlLiteral(chunk.heading)},
  '',
  ${sqlBlob(chunk.storedText.compressed)},
  ${sqlLiteral(chunk.storedText.encoding)},
  ${sqlInteger(chunk.storedText.rawBytes)},
  ${sqlInteger(chunk.tokenEstimate)},
  ${sqlInteger(chunk.startLine, "NULL")},
  ${sqlInteger(chunk.endLine, "NULL")}
);`;
  if (config.search?.keywordEnabled !== true) return passage;
  return `${passage}
INSERT INTO library_words(rowid, words) VALUES (
  ${passageIdSql(bookId, chunk)},
  ${sqlLiteral(keywordText(chunk.heading, chunk.text))}
);`;
}

async function upsertFileChunks(
  config,
  file,
  document,
  fileHash,
  stat,
  chunks,
  indexSignature,
) {
  const storedChunks = chunks.map((chunk) => ({
    ...chunk,
    storedText: compressChunkText(chunk.text),
  }));
  const bookId = `(SELECT id FROM library_files WHERE path = ${sqlLiteral(file.path)})`;
  const chunkSql = storedChunks
    .map((chunk) => insertPassageSql(config, bookId, chunk))
    .join("\n");
  // Vector rows are deleted INSIDE the same transaction that replaces the
  // chunks. Deleting them beforehand left a window where a failed transaction
  // orphaned stale vectors, and SQLite rowid reuse could then pair an old
  // embedding with a new, unrelated chunk until the gap-repair pass ran.
  const vectorConfigured = isVectorSearchConfigured(config);
  await runSqliteScript(
    config.databasePath,
    `PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;
${
  vectorConfigured
    ? `DELETE FROM library_chunks_vec
WHERE chunk_id IN (
  SELECT c.id
  FROM library_chunks c
  JOIN library_files f ON f.id = c.file_id
  WHERE f.path = ${sqlLiteral(file.path)}
);`
    : ""
}
${
  config.search?.keywordEnabled === true
    ? `DELETE FROM library_words
WHERE rowid IN (
  SELECT c.id
  FROM library_chunks c
  JOIN library_files f ON f.id = c.file_id
  WHERE f.path = ${sqlLiteral(file.path)}
);`
    : ""
}
DELETE FROM library_files WHERE path = ${sqlLiteral(file.path)};
INSERT INTO library_files(
  source_name,
  source_type,
  path,
  title,
  author,
  size_bytes,
  mtime_ms,
  sha256,
  index_signature,
  language,
  chapter_rules,
  passage_rules,
  indexed_at,
  chunk_count
) VALUES (
  ${sqlLiteral(file.source.name)},
  ${sqlLiteral(file.source.type)},
  ${sqlLiteral(file.path)},
  ${sqlLiteral(document.title || fileTitle(file.path))},
  ${sqlLiteral(document.author || "")},
  ${sqlInteger(stat.size)},
  ${sqlInteger(Math.round(stat.mtimeMs))},
  ${sqlLiteral(fileHash)},
  ${sqlLiteral(indexSignature)},
  ${sqlLiteral(bookLanguage(sampleForLanguage(chunks).map((chunk) => chunk.text)))},
  ${sqlLiteral(CHAPTER_RULES)},
  ${sqlLiteral(PASSAGE_RULES)},
  CURRENT_TIMESTAMP,
  ${sqlInteger(chunks.length)}
);
${chunkSql}
COMMIT;`,
    {
      loadExtensionPath: vectorConfigured
        ? config.embedding.sqliteVecExtensionPath
        : "",
    },
  );
  return {
    textBytes: storedChunks.reduce(
      (sum, chunk) => sum + chunk.storedText.rawBytes,
      0,
    ),
    compressedBytes: storedChunks.reduce(
      (sum, chunk) => sum + chunk.storedText.compressed.length,
      0,
    ),
  };
}

function normalizeOllamaBaseUrl(baseUrl) {
  return String(baseUrl || "http://127.0.0.1:11434").replace(/\/+$/, "");
}

// Per-model embedding behaviour:
// - documentMaxChars: how much chunk text fits in the model's context
//   window. nomic-embed-text-v2-moe and mxbai are 512-token models, so the
//   safe budget is ~1200 chars (head+tail excerpt for longer chunks).
//   bge-m3 takes 8192 tokens, so whole chunks (max ~6500 chars) fit in one
//   vector with no excerpting.
// - matryoshka: whether vectors may be truncated to the configured Vector
//   Dims. bge-m3 and mxbai are NOT Matryoshka-trained — truncating them
//   silently destroys retrieval quality, so their native dimensions are
//   always used regardless of the Vector Dims setting.
function embeddingModelProfile(model) {
  const normalized = String(model || "").toLowerCase();
  if (normalized.includes("nomic-embed-text")) {
    return {
      queryPrefix: "search_query: ",
      documentPrefix: "search_document: ",
      nativeDimensions: 768,
      matryoshka: true,
      documentMaxChars: EMBEDDING_DOCUMENT_MAX_CHARS,
    };
  }
  if (normalized.includes("mxbai")) {
    return {
      queryPrefix: "Represent this sentence for searching relevant passages: ",
      documentPrefix: "",
      nativeDimensions: 1024,
      matryoshka: false,
      documentMaxChars: EMBEDDING_DOCUMENT_MAX_CHARS,
    };
  }
  if (normalized.includes("bge-m3")) {
    return {
      queryPrefix: "",
      documentPrefix: "",
      nativeDimensions: 1024,
      matryoshka: false,
      documentMaxChars: 7000,
    };
  }
  return {
    queryPrefix: "",
    documentPrefix: "",
    nativeDimensions: 768,
    matryoshka: false,
    documentMaxChars: EMBEDDING_DOCUMENT_MAX_CHARS,
  };
}

function embeddingDimensionsFor(config) {
  const profile = embeddingModelProfile(config?.embedding?.model);
  if (!profile.matryoshka) return 0;
  return Math.max(0, Number(config?.embedding?.dimensions || 0));
}

// The dimensions actually stored for the active model: configured Vector
// Dims for Matryoshka models, native dimensions otherwise. Used by missing-
// embedding scans and status so a non-Matryoshka model with a stale Vector
// Dims setting does not make every row look permanently missing.
function expectedEmbeddingDimensions(config) {
  const profile = embeddingModelProfile(config?.embedding?.model);
  if (!profile.matryoshka) return profile.nativeDimensions || 0;
  return (
    Math.max(0, Number(config?.embedding?.dimensions || 0)) ||
    profile.nativeDimensions ||
    0
  );
}

function compactDocumentEmbeddingText(config, text) {
  const cleanText = String(text || "");
  const profile = embeddingModelProfile(config?.embedding?.model);
  const maxChars = Math.max(
    100,
    Number(profile.documentMaxChars) || EMBEDDING_DOCUMENT_MAX_CHARS,
  );
  if (cleanText.length <= maxChars) return cleanText;
  const separator = "\n\n...\n\n";
  const budget = Math.max(100, maxChars - separator.length);
  const headChars = Math.ceil(budget / 2);
  const tailChars = Math.floor(budget / 2);
  return `${cleanText.slice(0, headChars)}${separator}${cleanText.slice(-tailChars)}`;
}

function formatEmbeddingInput(config, text, purpose) {
  const cleanText =
    purpose === "document"
      ? compactDocumentEmbeddingText(config, text)
      : String(text || "");
  const profile = embeddingModelProfile(config.embedding.model);
  const prefix =
    purpose === "query" ? profile.queryPrefix : profile.documentPrefix;
  return `${prefix}${cleanText}`;
}

function normalizeVector(vector, dimensions) {
  if (!Array.isArray(vector)) return [];
  const numeric = vector
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value));
  const desiredDimensions = Number(dimensions) || 0;
  const trimmed =
    desiredDimensions > 0 && numeric.length > desiredDimensions
      ? numeric.slice(0, desiredDimensions)
      : numeric;
  const length = Math.sqrt(
    trimmed.reduce((sum, value) => sum + value * value, 0),
  );
  if (!length) return trimmed;
  return trimmed.map((value) => value / length);
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readOllamaError(response) {
  let body = "";
  try {
    body = await response.text();
  } catch (_error) {
    // The body is unreadable; the caller reports the status code alone.
  }
  if (!body) return "";
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed?.error === "string") return parsed.error;
  } catch (_error) {
    // Not JSON; fall through to the raw text below.
  }
  return body.slice(0, 500);
}

function formatOllamaHttpError(status, detail) {
  return detail
    ? `Ollama embedding request failed (${status}): ${detail}`
    : `Ollama embedding request failed (${status}).`;
}

// Whether the server is there but finds a text too long. Some say so with a
// 400 or a 413, llama.cpp and Ollama with a 500; the same 500 can also be a
// model that has just crashed, and that is no reason to cut a text.
function isTooLong(status, detail) {
  if ([400, 413, 422].includes(status)) return true;
  return status >= 500 && /too (large|long|many)|\bexceeds?\b/i.test(detail);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function embeddingServer(config) {
  return normalizeOllamaBaseUrl(config.embedding.ollamaBaseUrl).replace(
    /\/v\d+$/,
    "",
  );
}

// The embedding server can be Ollama OR any OpenAI-compatible server
// (LM Studio, llama.cpp). The endpoint chain tries, in order:
//   1. POST {base}/api/embed        (Ollama native, batched)
//   2. POST {base}/v1/embeddings    (OpenAI-compatible: LM Studio, llama.cpp)
//   3. POST {base}/api/embeddings   (Ollama legacy, one text per call)
// so pointing the Embedding Server URL at http://127.0.0.1:1234 makes the
// whole library pipeline work with LM Studio and no Ollama installed.
async function embedTexts(config, texts, purpose = "document") {
  const baseUrl = embeddingServer(config);
  const model = config.embedding.model;
  const inputs = texts.map((text) =>
    formatEmbeddingInput(config, text, purpose),
  );
  // 0 for non-Matryoshka models (bge-m3, mxbai): keep native dimensions and
  // never truncate, regardless of the configured Vector Dims.
  const requestedDimensions = embeddingDimensionsFor(config);
  const body = { model, input: inputs };
  if (requestedDimensions > 0) body.dimensions = requestedDimensions;
  const errors = [];
  let refused = false;

  // 1) Ollama native batched endpoint. A wrong-shape 200 (e.g. LM Studio
  // answering /api/embed with its own payload) falls through to the next
  // endpoint instead of failing the batch.
  try {
    const res = await fetchWithTimeout(`${baseUrl}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      const payload = await res.json().catch(() => null);
      if (
        Array.isArray(payload?.embeddings) &&
        payload.embeddings.length === inputs.length
      ) {
        const vectors = payload.embeddings.map((vector) =>
          normalizeVector(vector, requestedDimensions),
        );
        if (vectors.every((vector) => vector.length)) return vectors;
      }
      errors.push("api/embed returned an unexpected response shape");
    } else {
      const detail = await readOllamaError(res);
      refused = refused || isTooLong(res.status, detail);
      errors.push(formatOllamaHttpError(res.status, detail));
    }
  } catch (e) {
    errors.push(`api/embed: ${e.message}`);
  }

  // 2) OpenAI-compatible embeddings (LM Studio, llama.cpp server), so the
  // whole library pipeline works with no Ollama installed.
  try {
    const res = await fetchWithTimeout(`${baseUrl}/v1/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      const payload = await res.json().catch(() => null);
      if (Array.isArray(payload?.data)) {
        const byIndex = [...payload.data].sort(
          (a, b) => (a?.index ?? 0) - (b?.index ?? 0),
        );
        const vectors = byIndex.map((item) =>
          normalizeVector(item?.embedding, requestedDimensions),
        );
        if (
          vectors.length === inputs.length &&
          vectors.every((vector) => vector.length)
        ) {
          return vectors;
        }
      }
      errors.push("v1/embeddings returned an unexpected response shape");
    } else {
      const detail = await readOllamaError(res);
      refused = refused || isTooLong(res.status, detail);
      errors.push(`v1/embeddings failed (${res.status}): ${detail}`);
    }
  } catch (e) {
    errors.push(`v1/embeddings: ${e.message}`);
  }

  // 3) Ollama legacy endpoint, one text per call.
  try {
    const embeddings = [];
    for (const text of inputs) {
      const res = await fetchWithTimeout(`${baseUrl}/api/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, prompt: text }),
      });
      if (!res.ok) {
        throw new Error(
          formatOllamaHttpError(res.status, await readOllamaError(res)),
        );
      }
      const payload = await res.json();
      if (!Array.isArray(payload.embedding)) {
        throw new Error("response did not include a vector");
      }
      embeddings.push(normalizeVector(payload.embedding, requestedDimensions));
    }
    return embeddings;
  } catch (e) {
    errors.push(`api/embeddings: ${e.message}`);
  }

  throw Object.assign(
    new Error(
      `Embedding failed at ${baseUrl} (tried api/embed, v1/embeddings, api/embeddings): ${[...new Set(errors)].join(" | ")}`,
    ),
    { refused },
  );
}

let rerankerFailed = false;

// How well each text answers the question, by a model that is made to tell. The
// marks have a scale of their own.
async function markTexts(config, question, texts) {
  try {
    const res = await fetchWithTimeout(`${embeddingServer(config)}/v1/rerank`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: config.search.rerankerModel,
        query: question,
        documents: texts,
      }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await readOllamaError(res)}`);
    const { results } = await res.json();
    const marks = [];
    for (const { index, relevance_score: mark } of results) marks[index] = mark;
    if (!texts.every((_text, index) => Number.isFinite(marks[index]))) {
      throw new Error("some passages have no mark");
    }
    rerankerFailed = false;
    return marks;
  } catch (error) {
    rerankerFailed = true;
    throw error;
  }
}

const SHORTER_TEXT_SHARE = 0.85;
const SHORTER_TEXT_ATTEMPTS = 8;

// A model takes so many tokens, and how many a text has depends on its
// language and its symbols: 1,200 characters of footnotes can be too many. A
// batch the server refuses is sent again text by text, and a text it still
// refuses is shortened until it fits.
async function embedAnyLength(config, texts, purpose = "document") {
  try {
    return await embedTexts(config, texts, purpose);
  } catch (error) {
    if (!error.refused) throw error;
    if (texts.length > 1) {
      const vectors = [];
      for (const text of texts) {
        vectors.push(...(await embedAnyLength(config, [text], purpose)));
      }
      return vectors;
    }
    let text =
      purpose === "document"
        ? compactDocumentEmbeddingText(config, texts[0])
        : String(texts[0] || "");
    for (let i = 0; i < SHORTER_TEXT_ATTEMPTS; i += 1) {
      text = text.slice(0, Math.floor(text.length * SHORTER_TEXT_SHARE));
      if (!text) break;
      try {
        return await embedTexts(config, [text], purpose);
      } catch (shorterError) {
        if (!shorterError.refused) throw shorterError;
      }
    }
    throw error;
  }
}

function emitEmbeddingIssue(options, issue) {
  if (typeof options.onError !== "function") return;
  options.onError({
    kind: "embedding_error",
    timestamp: new Date().toISOString(),
    ...issue,
  });
}

// `chunkId` is the number of a passage or SQL that finds it.
function insertVectorSql(config, chunkId, vector, vectorTableReady = true) {
  const embedding = `INSERT OR REPLACE INTO library_embeddings(chunk_id, model, dimensions, created_at)
VALUES (${chunkId}, ${sqlLiteral(config.embedding.model)}, ${sqlInteger(vector.length)}, CURRENT_TIMESTAMP);`;
  if (!vectorTableReady) return embedding;
  // The vector table knows no REPLACE. A vector may be left of a passage that
  // had this number before.
  return `${embedding}
DELETE FROM library_chunks_vec WHERE chunk_id = ${chunkId};
INSERT INTO library_chunks_vec(chunk_id, embedding)
VALUES (${chunkId}, ${vectorSqlExpression(config, JSON.stringify(vector))});`;
}

async function embedAndStoreBatch(config, batch) {
  const vectors = await embedAnyLength(
    config,
    batch.map((row) => decompressChunkText(row)),
    "document",
  );
  const firstVector = vectors.find((vector) => Array.isArray(vector));
  const dimensions = firstVector?.length || 0;
  const vectorTableReady = await ensureVectorTable(config, dimensions);
  const insertSql = vectors
    .map((vector, index) =>
      insertVectorSql(
        config,
        sqlInteger(batch[index].id),
        vector,
        vectorTableReady,
      ),
    )
    .join("\n");
  await runSqliteScript(
    config.databasePath,
    `BEGIN IMMEDIATE;\n${insertSql}\nCOMMIT;`,
    {
      loadExtensionPath: vectorTableReady
        ? config.embedding.sqliteVecExtensionPath
        : "",
    },
  );
  return vectors.length;
}

async function embedBatchWithRetries(config, batch, options, meta = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= EMBEDDING_RETRY_ATTEMPTS; attempt += 1) {
    assertNotCancelled(options);
    try {
      const embedded = await embedAndStoreBatch(config, batch);
      return { embedded, errors: 0, errorMessage: "" };
    } catch (error) {
      lastError = error;
      if (attempt < EMBEDDING_RETRY_ATTEMPTS) {
        await sleep(EMBEDDING_RETRY_BASE_DELAY_MS * attempt);
      }
    }
  }

  if (batch.length > 1) {
    let embedded = 0;
    let errors = 0;
    let errorMessage = lastError?.message || "";
    for (const row of batch) {
      const result = await embedBatchWithRetries(config, [row], options, {
        ...meta,
        batchSize: 1,
        chunkIds: [row.id],
      });
      embedded += result.embedded;
      errors += result.errors;
      errorMessage = result.errorMessage || errorMessage;
    }
    return { embedded, errors, errorMessage };
  }

  const errorMessage = lastError?.message || "Unknown embedding error.";
  emitEmbeddingIssue(options, {
    filePath: meta.filePath || "",
    batchStart: meta.batchStart || 0,
    batchSize: batch.length,
    chunkIds: batch.map((row) => row.id),
    error: errorMessage,
  });
  console.warn(
    `Embedding failed for ${meta.filePath || "unknown file"}: ${errorMessage}`,
  );
  return { embedded: 0, errors: batch.length, errorMessage };
}

async function embedFileChunks(config, filePath, options = {}) {
  if (config.embedding.enabled !== true || options.embeddingReady !== true) {
    return { embedded: 0, errors: 0 };
  }
  const expectedDimensions = Math.max(
    0,
    Number(options.dimensions || expectedEmbeddingDimensions(config) || 0),
  );
  const vectorTableConfigured = isVectorSearchConfigured(config);
  const missingEmbeddingFilter =
    options.onlyMissing === true
      ? vectorTableConfigured
        ? `AND (
  NOT EXISTS (
    SELECT 1
    FROM library_embeddings e
    WHERE e.chunk_id = c.id
      AND e.model = ${sqlLiteral(config.embedding.model)}
      AND e.dimensions = ${sqlInteger(expectedDimensions)}
  )
  OR NOT EXISTS (
    SELECT 1
    FROM library_chunks_vec v
    WHERE v.chunk_id = c.id
  )
)`
        : `AND NOT EXISTS (
  SELECT 1
  FROM library_embeddings e
  WHERE e.chunk_id = c.id
    AND e.model = ${sqlLiteral(config.embedding.model)}
    AND e.dimensions = ${sqlInteger(expectedDimensions)}
)`
      : "";
  // Page the fetch: pull only the lightweight chunk-id list first, then load
  // text per batch below. Selecting every chunk's text + hex(text_compressed)
  // in one query overflows the 64MB sqlite output buffer on very large books
  // (e.g. "Delphi Complete Works" volumes with tens of thousands of chunks).
  const idRows = await runSqliteJson(
    config.databasePath,
    `SELECT c.id
FROM library_chunks c
JOIN library_files f ON f.id = c.file_id
WHERE f.path = ${sqlLiteral(filePath)}
${missingEmbeddingFilter}
ORDER BY c.chunk_index;`,
    vectorTableConfigured && options.onlyMissing === true
      ? { loadExtensionPath: config.embedding.sqliteVecExtensionPath }
      : {},
  );
  const pendingIds = idRows.map((row) => row.id);
  let embedded = 0;
  let errors = 0;

  const skippedCount = Math.max(
    0,
    (options.totalChunks || 0) - pendingIds.length,
  );
  if (skippedCount > 0 && typeof options.onBatch === "function") {
    options.onBatch({
      embeddedDelta: 0,
      errorsDelta: 0,
      skippedDelta: skippedCount,
    });
  }
  for (
    let index = 0;
    index < pendingIds.length;
    index += config.embedding.batchSize
  ) {
    assertNotCancelled(options);
    const idBatch = pendingIds.slice(index, index + config.embedding.batchSize);
    // Load text only for this batch's ids, so no single query can exceed the
    // sqlite output buffer no matter how large the book is.
    const batch = await runSqliteJson(
      config.databasePath,
      `SELECT
  c.id,
  c.text,
  hex(c.text_compressed) AS textCompressedHex,
  c.text_encoding AS textEncoding
FROM library_chunks c
WHERE c.id IN (${idBatch.map((id) => sqlInteger(id)).join(", ")})
ORDER BY c.chunk_index;`,
    );
    const result = await embedBatchWithRetries(config, batch, options, {
      filePath,
      batchStart: index,
      batchSize: batch.length,
      chunkIds: batch.map((row) => row.id),
    });
    embedded += result.embedded;
    errors += result.errors;
    if (typeof options.onBatch === "function") {
      options.onBatch({
        embeddedDelta: result.embedded,
        errorsDelta: result.errors,
        errorMessage: result.errorMessage,
      });
    }
  }
  return { embedded, errors };
}

async function getFileEmbeddingGaps(config, filePath, dimensions) {
  if (config.embedding.enabled !== true) {
    return { chunks: 0, missing: 0, longest: 0 };
  }
  const expectedDimensions = Math.max(
    0,
    Number(dimensions || expectedEmbeddingDimensions(config) || 0),
  );
  const vectorTableConfigured = isVectorSearchConfigured(config);
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT
  COUNT(c.id) AS chunks,
  COALESCE(MAX(c.token_estimate), 0) AS longest,
  COALESCE(SUM(CASE WHEN e.chunk_id IS NULL${vectorTableConfigured ? " OR v.chunk_id IS NULL" : ""} THEN 1 ELSE 0 END), 0) AS missing
FROM library_chunks c
JOIN library_files f ON f.id = c.file_id
LEFT JOIN library_embeddings e
  ON e.chunk_id = c.id
 AND e.model = ${sqlLiteral(config.embedding.model)}
 AND e.dimensions = ${sqlInteger(expectedDimensions)}
${
  vectorTableConfigured
    ? `LEFT JOIN library_chunks_vec v
  ON v.chunk_id = c.id
`
    : ""
}WHERE f.path = ${sqlLiteral(filePath)};`,
    vectorTableConfigured
      ? { loadExtensionPath: config.embedding.sqliteVecExtensionPath }
      : {},
  );
  return {
    chunks: Math.max(0, Number(rows[0]?.chunks || 0)),
    missing: Math.max(0, Number(rows[0]?.missing || 0)),
    // In tokens, as they are estimated here.
    longest: Number(rows[0]?.longest || 0),
  };
}

async function pruneMissingFiles(config, livePaths) {
  const rows = await runSqliteJson(
    config.databasePath,
    "SELECT path FROM library_files ORDER BY path;",
  );
  const live = new Set(livePaths);
  // Prune policy per stored row:
  //   - path no longer under ANY configured source  -> prune (source removed)
  //   - under a configured root that is UNAVAILABLE -> keep (e.g. the external
  //     drive is unmounted; the books are not gone, they are unreachable)
  //   - under an available root but missing on disk -> prune (file deleted)
  const configuredRoots = (config.sources || [])
    .map((source) => {
      const raw = String(source.path || "").trim();
      if (!raw) return null;
      try {
        const exists = fs.existsSync(raw);
        return { path: exists ? fs.realpathSync(raw) : raw, exists };
      } catch {
        return { path: raw, exists: false };
      }
    })
    .filter(Boolean);
  const rootOf = (filePath) =>
    configuredRoots.find(
      (root) =>
        filePath === root.path || filePath.startsWith(root.path + path.sep),
    );
  const missing = rows
    .map((row) => row.path)
    .filter((filePath) => {
      if (live.has(filePath)) return false;
      const owner = rootOf(filePath);
      if (!owner) return true;
      if (!owner.exists) return false;
      return !fs.existsSync(filePath);
    });
  if (!missing.length) return 0;
  const vectorConfigured = isVectorSearchConfigured(config);
  const deleteSql = missing
    .map(
      (filePath) =>
        `${
          vectorConfigured
            ? `DELETE FROM library_chunks_vec
WHERE chunk_id IN (
  SELECT c.id
  FROM library_chunks c
  JOIN library_files f ON f.id = c.file_id
  WHERE f.path = ${sqlLiteral(filePath)}
);`
            : ""
        }
${
  config.search?.keywordEnabled === true
    ? `DELETE FROM library_words
WHERE rowid IN (
  SELECT c.id
  FROM library_chunks c
  JOIN library_files f ON f.id = c.file_id
  WHERE f.path = ${sqlLiteral(filePath)}
);`
    : ""
}
DELETE FROM library_files WHERE path = ${sqlLiteral(filePath)};`,
    )
    .join("\n");
  await runSqliteScript(
    config.databasePath,
    `PRAGMA foreign_keys = ON;\nBEGIN IMMEDIATE;\n${deleteSql}\nCOMMIT;`,
    {
      loadExtensionPath: vectorConfigured
        ? config.embedding.sqliteVecExtensionPath
        : "",
    },
  );
  await pruneVectorTable(config);
  return missing.length;
}

function summarizeIndexProgress(stats, updates = {}) {
  const scanned = Number(stats.scanned || 0);
  const processed = Number(stats.processed || 0);
  const chunks = Number(stats.chunks || 0);
  const embedded = Number(stats.embedded || 0);
  const embeddingsSkipped = Number(stats.embeddingsSkipped || 0);
  const embeddingErrors = Number(stats.embeddingErrors || 0);
  const phase = updates.phase || "indexing";
  const percent =
    phase === "completed"
      ? 100
      : scanned > 0
        ? Math.min(99, Math.floor((processed / scanned) * 100))
        : 0;
  return {
    phase,
    percent,
    scanned,
    processed,
    currentFile: updates.currentFile || null,
    currentFileIndex: updates.currentFileIndex || 0,
    indexed: Number(stats.indexed || 0),
    skipped: Number(stats.skipped || 0),
    pruned: Number(stats.pruned || 0),
    chunks,
    textBytes: Number(stats.textBytes || 0),
    compressedBytes: Number(stats.compressedBytes || 0),
    embedded,
    embeddingsSkipped,
    embeddingErrors,
    embeddingPending: Math.max(
      0,
      chunks - embedded - embeddingsSkipped - embeddingErrors,
    ),
    warnings: Array.isArray(stats.warnings) ? stats.warnings.length : 0,
    skippedDocuments: Array.isArray(stats.skippedDocuments)
      ? stats.skippedDocuments.length
      : 0,
    errors: Array.isArray(stats.errors) ? stats.errors.length : 0,
    recentErrors: Array.isArray(stats.recentErrors)
      ? stats.recentErrors.slice(-5)
      : [],
    embeddingPreflightError: stats.embeddingPreflightError || "",
    embeddingReady: stats.embeddingReady === true,
    estimatedFinalBytes:
      processed > 0
        ? Math.round(
            ((Number(stats.compressedBytes || 0) +
              chunks *
                Math.max(0, Number(stats.embeddingDimensions || 0)) *
                Math.max(1, Number(stats.vectorBytesPerDimension || 4))) /
              processed) *
              scanned,
          )
        : 0,
    ...updates,
  };
}

function emitIndexProgress(options, stats, updates = {}) {
  if (typeof options.onProgress !== "function") return;
  options.onProgress(summarizeIndexProgress(stats, updates));
}

function recordIndexIssue(stats, options, issue) {
  const entry = {
    timestamp: new Date().toISOString(),
    ...issue,
  };
  stats.recentErrors.push(entry);
  stats.recentErrors = stats.recentErrors.slice(-10);
  if (typeof options.onError === "function") {
    options.onError(entry);
  }
  return entry;
}

async function checkEmbeddingPreflight(config) {
  if (config.embedding.enabled !== true) {
    return { ready: false, error: "" };
  }
  if (!config.embedding.sqliteVecExtensionPath) {
    return {
      ready: false,
      error:
        "sqlite-vec extension path is not configured. Semantic embeddings were skipped.",
    };
  }
  if (!fs.existsSync(config.embedding.sqliteVecExtensionPath)) {
    return {
      ready: false,
      error: `sqlite-vec extension was not found at ${config.embedding.sqliteVecExtensionPath}. Semantic embeddings were skipped.`,
    };
  }
  const extensionSqlitePath = findSqlitePath({ requireLoadExtension: true });
  if (!extensionSqlitePath) {
    return {
      ready: false,
      error: `Semantic search requires SQLite with loadable extension support. ${sqliteInstallHint()}`,
    };
  }
  try {
    const vectors = await embedTexts(config, ["embedding preflight"], "query");
    const firstVector = vectors.find((vector) => Array.isArray(vector));
    if (!firstVector?.length) {
      return {
        ready: false,
        error: "Embedding model returned no vector during preflight.",
      };
    }
    await ensureVectorTable(config, firstVector.length);
    return { ready: true, dimensions: firstVector.length, error: "" };
  } catch (error) {
    return {
      ready: false,
      error: `Embedding preflight failed: ${error.message}`,
    };
  }
}

async function compactDatabase(config) {
  await runSqliteScript(
    config.databasePath,
    `PRAGMA wal_checkpoint(TRUNCATE);
VACUUM;
PRAGMA optimize;`,
    { timeoutMs: 15 * 60 * 1000 },
  );
}

function sampleSourceFiles(files, sampleLimit) {
  const limit = clampNumber(sampleLimit, 1, 1000, 150);
  if (files.length <= limit) return files;
  const sampled = [];
  const seen = new Set();
  const step = files.length / limit;
  for (let index = 0; index < limit; index += 1) {
    const file = files[Math.floor(index * step)];
    if (file && !seen.has(file.path)) {
      sampled.push(file);
      seen.add(file.path);
    }
  }
  return sampled;
}

function summarizeChunkStorage(chunks) {
  return chunks.reduce(
    (summary, chunk) => {
      const stored = compressChunkText(chunk.text);
      summary.textBytes += stored.rawBytes;
      summary.compressedBytes += stored.compressed.length;
      return summary;
    },
    { textBytes: 0, compressedBytes: 0 },
  );
}

function estimatedEmbeddingDimensions(config) {
  return (
    expectedEmbeddingDimensions(config) ||
    embeddingModelProfile(config.embedding?.model).nativeDimensions ||
    768
  );
}

function vectorBytesPerDimension(config) {
  return vectorStorageMode(config) === "int8" ? 1 : 4;
}

async function estimateLibraryIndex(options = {}) {
  const config = options.config || loadLibraryConfig();
  const files = collectSourceFiles(config);
  const sampleFiles = sampleSourceFiles(files, options.sampleLimit || 150);
  const sample = {
    files: 0,
    chunks: 0,
    textBytes: 0,
    compressedBytes: 0,
    errors: [],
    skippedDocuments: [],
    outliers: [],
  };

  for (const file of sampleFiles) {
    try {
      const document = await readLibraryDocument(file);
      const chunks = buildChunks(document, chunkingFor(config));
      const storage = summarizeChunkStorage(chunks);
      sample.files += 1;
      sample.chunks += chunks.length;
      sample.textBytes += storage.textBytes;
      sample.compressedBytes += storage.compressedBytes;
      sample.outliers.push({
        path: file.path,
        title: document.title || fileTitle(file.path),
        chunks: chunks.length,
        textBytes: storage.textBytes,
        compressedBytes: storage.compressedBytes,
      });
    } catch (error) {
      if (isDocumentSkipError(error)) {
        sample.skippedDocuments.push({
          path: file.path,
          reason: error.message,
        });
      } else {
        sample.errors.push({ path: file.path, error: error.message });
      }
    }
  }

  const scale = sample.files > 0 ? files.length / sample.files : 0;
  const estimatedChunks = Math.round(sample.chunks * scale);
  const estimatedTextBytes = Math.round(sample.textBytes * scale);
  const estimatedCompressedBytes = Math.round(sample.compressedBytes * scale);
  const vectorBytes =
    config.embedding.enabled === true
      ? estimatedChunks *
        estimatedEmbeddingDimensions(config) *
        vectorBytesPerDimension(config)
      : 0;
  const keywordBytes =
    config.search.keywordEnabled === true
      ? Math.round(estimatedTextBytes * 0.25)
      : 0;
  const overheadBytes = Math.round(
    (estimatedCompressedBytes + vectorBytes + keywordBytes) * 0.2,
  );

  sample.outliers.sort((a, b) => b.chunks - a.chunks);
  return {
    files: files.length,
    sampledFiles: sample.files,
    sampleSkippedDocuments: sample.skippedDocuments.length,
    sampleErrors: sample.errors.length,
    estimatedChunks,
    estimatedTextBytes,
    estimatedCompressedBytes,
    estimatedVectorBytes: vectorBytes,
    estimatedKeywordBytes: keywordBytes,
    estimatedOverheadBytes: overheadBytes,
    estimatedTotalBytes:
      estimatedCompressedBytes + vectorBytes + keywordBytes + overheadBytes,
    config: {
      chunking: config.chunking,
      search: config.search,
      embedding: {
        enabled: config.embedding.enabled,
        model: config.embedding.model,
        dimensions: config.embedding.dimensions,
        estimatedDimensions: estimatedEmbeddingDimensions(config),
        quantization: vectorStorageMode(config),
      },
    },
    outliers: sample.outliers.slice(0, 10),
    errors: sample.errors.slice(0, 10),
    skippedDocuments: sample.skippedDocuments.slice(0, 10),
  };
}

// PID lockfile next to the database: the CLI indexer (npm run library:index)
// and the in-app job were free to run concurrently, racing each other into
// "database is locked" file errors. A stale lock (dead pid) is taken over.
function acquireIndexLock(config) {
  const lockPath = `${config.databasePath}.indexlock`;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const fd = fs.openSync(lockPath, "wx");
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    let ownerPid = 0;
    try {
      ownerPid = Number.parseInt(fs.readFileSync(lockPath, "utf8"), 10);
    } catch {
      ownerPid = 0;
    }
    let alive = false;
    if (Number.isFinite(ownerPid) && ownerPid > 0 && ownerPid !== process.pid) {
      try {
        process.kill(ownerPid, 0);
        alive = true;
      } catch (killError) {
        alive = killError.code === "EPERM";
      }
    }
    if (alive) {
      const busy = new Error(
        `Another library indexing run (pid ${ownerPid}) is already working on this database.`,
      );
      busy.statusCode = 409;
      throw busy;
    }
    fs.writeFileSync(lockPath, String(process.pid));
  }
  return () => {
    try {
      const owner = Number.parseInt(fs.readFileSync(lockPath, "utf8"), 10);
      if (owner === process.pid) fs.unlinkSync(lockPath);
    } catch {
      /* already gone */
    }
  };
}

async function indexLibrary(options = {}) {
  const config = options.config || loadLibraryConfig();
  const releaseLock = acquireIndexLock(config);
  try {
    return await runIndexLibrary(config, options);
  } finally {
    releaseLock();
  }
}

async function runIndexLibrary(config, options) {
  const force = options.force === true;
  await initDatabase(config);
  const files = collectSourceFiles(config);
  // Resuming by PATH is robust against the file list changing while the app
  // was down: a numeric offset into the re-sorted list would silently skip
  // files added before the crash point. The in-flight file is re-processed
  // (its per-file transaction makes that safe).
  const resumeFromPath =
    typeof options.resumeFromPath === "string" && options.resumeFromPath
      ? options.resumeFromPath
      : "";
  let startFileIndex = 0;
  if (resumeFromPath) {
    const resumeIndex = files.findIndex(
      (file) => file.path.localeCompare(resumeFromPath) >= 0,
    );
    startFileIndex = resumeIndex >= 0 ? resumeIndex : files.length;
  } else {
    startFileIndex = Math.max(
      0,
      Math.min(
        files.length,
        Number.isFinite(Number(options.startFileIndex))
          ? Math.floor(Number(options.startFileIndex))
          : 0,
      ),
    );
  }
  const resumeProgress =
    options.resumeProgress && typeof options.resumeProgress === "object"
      ? options.resumeProgress
      : {};
  const resumeNumber = (key, fallback = 0) => {
    if (startFileIndex <= 0) return fallback;
    const value = Number(resumeProgress[key]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const stats = {
    scanned: files.length,
    processed: startFileIndex,
    resumedFromFileIndex: startFileIndex,
    indexed: resumeNumber("indexed"),
    skipped: resumeNumber("skipped"),
    pruned: 0,
    chunks: resumeNumber("chunks"),
    textBytes: resumeNumber("textBytes"),
    compressedBytes: resumeNumber("compressedBytes"),
    embedded: resumeNumber("embedded"),
    embeddingsSkipped: resumeNumber("embeddingsSkipped"),
    embeddingErrors: resumeNumber("embeddingErrors"),
    embeddingReady: false,
    embeddingDimensions: config.embedding.dimensions || 0,
    vectorBytesPerDimension: vectorBytesPerDimension(config),
    embeddingPreflightError: "",
    warnings: [],
    skippedDocuments: [],
    errors: [],
    recentErrors: [],
    databasePath: config.databasePath,
  };

  emitIndexProgress(options, stats, { phase: "keyword-indexing" });
  const words = completeWordIndex(config);
  // It carries on by itself when the run is cancelled.
  while (!(await Promise.race([words.then(() => true), sleep(500)]))) {
    assertNotCancelled(options);
  }

  emitIndexProgress(options, stats, { phase: "embedding-preflight" });
  assertNotCancelled(options);
  const embeddingPreflight = await checkEmbeddingPreflight(config);
  const embeddingReady = embeddingPreflight.ready === true;
  stats.embeddingReady = embeddingReady;
  if (embeddingPreflight.dimensions) {
    stats.embeddingDimensions = embeddingPreflight.dimensions;
  }
  stats.embeddingPreflightError = embeddingPreflight.error || "";
  const indexSignature = buildIndexSignature(config);

  for (
    let fileIndex = startFileIndex;
    fileIndex < files.length;
    fileIndex += 1
  ) {
    const file = files[fileIndex];
    emitIndexProgress(options, stats, {
      phase: "indexing",
      currentFile: file.path,
      currentFileIndex: fileIndex + 1,
    });
    assertNotCancelled(options);
    try {
      const stat = fs.statSync(file.path);
      const existing = await getExistingFile(config, file.path);
      const gaps =
        existing && embeddingReady
          ? await getFileEmbeddingGaps(
              config,
              file.path,
              stats.embeddingDimensions,
            )
          : { chunks: 0, missing: 0, longest: 0 };
      // Passages that were cut before there was an embedding model, or for one
      // that reads more, are cut again while no vector is lost by it.
      const canBeReused =
        !force &&
        !(
          gaps.missing === gaps.chunks &&
          gaps.longest > chunkingFor(config).targetChars / CHARS_PER_TOKEN
        );
      if (
        canBeReused &&
        existingFileCanBeReused(existing, stat, indexSignature)
      ) {
        stats.skipped += 1;
        if (embeddingReady) {
          if (gaps.missing > 0) {
            stats.chunks += gaps.missing;
            emitIndexProgress(options, stats, {
              phase: "embedding",
              currentFile: file.path,
              currentFileIndex: fileIndex + 1,
            });
            await embedFileChunks(config, file.path, {
              embeddingReady,
              onlyMissing: true,
              totalChunks: gaps.chunks,
              dimensions: stats.embeddingDimensions,
              shouldCancel: options.shouldCancel,
              onError: (entry) => {
                const issue = recordIndexIssue(stats, options, entry);
                emitIndexProgress(options, stats, {
                  phase: "embedding",
                  currentFile: file.path,
                  currentFileIndex: fileIndex + 1,
                  lastEmbeddingError: issue.error || issue.reason || "",
                });
              },
              onBatch: (batchStats) => {
                stats.embedded += batchStats.embeddedDelta || 0;
                stats.embeddingErrors += batchStats.errorsDelta || 0;
                stats.embeddingsSkipped += batchStats.skippedDelta || 0;
                emitIndexProgress(options, stats, {
                  phase: "embedding",
                  currentFile: file.path,
                  currentFileIndex: fileIndex + 1,
                  lastEmbeddingError: batchStats.errorMessage || "",
                });
              },
            });
          }
        }
        continue;
      }
      const fileHash = await hashFile(file.path);
      if (
        canBeReused &&
        existing &&
        existing.sha256 === fileHash &&
        existing.indexSignature === indexSignature
      ) {
        await runSqliteScript(
          config.databasePath,
          `UPDATE library_files SET size_bytes = ${sqlInteger(stat.size)}, mtime_ms = ${sqlInteger(Math.round(stat.mtimeMs))} WHERE path = ${sqlLiteral(file.path)};`,
        );
        stats.skipped += 1;
        if (embeddingReady) {
          if (gaps.missing > 0) {
            stats.chunks += gaps.missing;
            emitIndexProgress(options, stats, {
              phase: "embedding",
              currentFile: file.path,
              currentFileIndex: fileIndex + 1,
            });
            await embedFileChunks(config, file.path, {
              embeddingReady,
              onlyMissing: true,
              totalChunks: gaps.chunks,
              dimensions: stats.embeddingDimensions,
              shouldCancel: options.shouldCancel,
              onError: (entry) => {
                const issue = recordIndexIssue(stats, options, entry);
                emitIndexProgress(options, stats, {
                  phase: "embedding",
                  currentFile: file.path,
                  currentFileIndex: fileIndex + 1,
                  lastEmbeddingError: issue.error || issue.reason || "",
                });
              },
              onBatch: (batchStats) => {
                stats.embedded += batchStats.embeddedDelta || 0;
                stats.embeddingErrors += batchStats.errorsDelta || 0;
                stats.embeddingsSkipped += batchStats.skippedDelta || 0;
                emitIndexProgress(options, stats, {
                  phase: "embedding",
                  currentFile: file.path,
                  currentFileIndex: fileIndex + 1,
                  lastEmbeddingError: batchStats.errorMessage || "",
                });
              },
            });
          }
        }
        continue;
      }
      const document = await readLibraryDocument(file);
      const chunks = buildChunks(document, chunkingFor(config));
      const storageStats = await upsertFileChunks(
        config,
        file,
        document,
        fileHash,
        stat,
        chunks,
        indexSignature,
      );
      stats.indexed += 1;
      stats.chunks += chunks.length;
      stats.textBytes += storageStats.textBytes || 0;
      stats.compressedBytes += storageStats.compressedBytes || 0;
      stats.embeddingsSkipped += embeddingReady ? 0 : chunks.length;
      for (const warning of document.warnings || []) {
        stats.warnings.push({ path: file.path, warning });
      }
      await embedFileChunks(config, file.path, {
        embeddingReady,
        onlyMissing: true,
        totalChunks: chunks.length,
        dimensions: stats.embeddingDimensions,
        shouldCancel: options.shouldCancel,
        onError: (entry) => {
          const issue = recordIndexIssue(stats, options, entry);
          emitIndexProgress(options, stats, {
            phase: "embedding",
            currentFile: file.path,
            currentFileIndex: fileIndex + 1,
            lastEmbeddingError: issue.error || issue.reason || "",
          });
        },
        onBatch: (batchStats) => {
          stats.embedded += batchStats.embeddedDelta || 0;
          stats.embeddingErrors += batchStats.errorsDelta || 0;
          stats.embeddingsSkipped += batchStats.skippedDelta || 0;
          emitIndexProgress(options, stats, {
            phase: "embedding",
            currentFile: file.path,
            currentFileIndex: fileIndex + 1,
            lastEmbeddingError: batchStats.errorMessage || "",
          });
        },
      });
    } catch (error) {
      if (error?.cancelled) throw error;
      if (isDocumentSkipError(error)) {
        stats.skippedDocuments.push({ path: file.path, reason: error.message });
        recordIndexIssue(stats, options, {
          kind: "document_skipped",
          filePath: file.path,
          reason: error.message,
        });
        continue;
      }
      stats.errors.push({ path: file.path, error: error.message });
      recordIndexIssue(stats, options, {
        kind: "file_error",
        filePath: file.path,
        error: error.message,
      });
    } finally {
      stats.processed += 1;
      emitIndexProgress(options, stats, {
        phase: "indexing",
        currentFile: file.path,
        currentFileIndex: fileIndex + 1,
      });
    }
  }

  assertNotCancelled(options);
  if (options.prune !== false) {
    emitIndexProgress(options, stats, { phase: "pruning" });
    stats.pruned = await pruneMissingFiles(
      config,
      files.map((file) => file.path),
    );
  }
  assertNotCancelled(options);
  // VACUUM rewrites the whole database file — minutes on a multi-GB library.
  // Only worth it when this run actually re-indexed or pruned something.
  if (options.compact !== false && (stats.indexed > 0 || stats.pruned > 0)) {
    emitIndexProgress(options, stats, { phase: "compacting" });
    await compactDatabase(config);
  }
  emitIndexProgress(options, stats, { phase: "completed", percent: 100 });
  return stats;
}

function normalizeSearchText(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[_-]+/g, " ")
    .replace(/[^\p{L}\p{N}"\s/]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasNormalizedSearchTerm(haystack, term) {
  const normalizedTerm = normalizeSearchText(term);
  if (!normalizedTerm) return false;
  if (normalizedTerm.includes(" ")) return haystack.includes(normalizedTerm);
  return ` ${haystack} `.includes(` ${normalizedTerm} `);
}

function normalizeRetrievalQuoteMarks(text) {
  return String(text || "")
    .replace(/[\u00ab\u00bb\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'");
}

// Lightweight language detector. Returns "es", "en", or "" (unknown).
// Two cheap, fast signals:
//   1. Spanish-only diacritics / punctuation → "es"
//   2. Common stop-word counts ("el la los las de y que" vs "the and of to a")
// The goal is "is the chunk language probably the same as the query?",
// not perfect language ID. Unknown is treated as a match.
const SPANISH_STOPWORDS = new Set([
  "el",
  "la",
  "los",
  "las",
  "un",
  "una",
  "unos",
  "unas",
  "de",
  "del",
  "y",
  "o",
  "u",
  "que",
  "porque",
  "como",
  "pero",
  "si",
  "no",
  "es",
  "son",
  "fue",
  "fueron",
  "ser",
  "estar",
  "se",
  "su",
  "sus",
  "lo",
  "les",
  "me",
  "te",
  "nos",
  "con",
  "sin",
  "por",
  "para",
  "entre",
  "más",
  "muy",
  "ya",
  "sobre",
  "cuando",
  "donde",
  "quien",
  "quién",
  "cuál",
  "cómo",
]);
const ENGLISH_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "but",
  "if",
  "of",
  "to",
  "in",
  "on",
  "at",
  "by",
  "for",
  "from",
  "as",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "that",
  "this",
  "these",
  "those",
  "with",
  "without",
  "into",
  "about",
  "over",
  "under",
  "than",
  "then",
  "there",
  "here",
  "what",
  "when",
  "where",
  "why",
  "how",
  "who",
  "whose",
  "which",
  "not",
  "no",
  "yes",
  "do",
  "does",
  "did",
  "have",
  "has",
  "had",
]);
const SPANISH_DIACRITICS = /[áéíóúüñ¿¡]/i;
function detectLanguageHint(text) {
  const raw = String(text || "");
  if (!raw) return "";
  if (SPANISH_DIACRITICS.test(raw)) return "es";
  const tokens = raw.toLowerCase().match(/[\p{L}]{2,}/gu);
  if (!tokens || tokens.length < 3) return "";
  let es = 0;
  let en = 0;
  for (const token of tokens) {
    if (SPANISH_STOPWORDS.has(token)) es += 1;
    else if (ENGLISH_STOPWORDS.has(token)) en += 1;
  }
  if (es === 0 && en === 0) return "";
  if (es >= en * 2 && es >= 2) return "es";
  if (en >= es * 2 && en >= 2) return "en";
  return "";
}

// Cap on how much same-language bias the bonus stage is allowed to apply.
// 1.0 means full bonus (legacy behaviour); 0.25 means a 75% reduction when
// the chunk language clearly differs from the query language.
const CROSS_LINGUAL_BONUS_FACTOR = 0.25;
function crossLingualMultiplier(queryLang, chunkLang) {
  if (!queryLang || !chunkLang) return 1;
  if (queryLang === chunkLang) return 1;
  return CROSS_LINGUAL_BONUS_FACTOR;
}

function extractSearchTerms(query) {
  const terms = normalizeSearchText(query).match(/[\p{L}\p{N}]{2,}/gu) || [];
  const filtered = terms.filter((term) => !SEARCH_STOP_WORDS.has(term));
  const useful = filtered.length ? filtered : terms;
  return Array.from(new Set(useful)).slice(0, 16);
}

function extractQuotedTerms(query) {
  const matches = [];
  const raw = normalizeRetrievalQuoteMarks(query);
  const patterns = [/"([^"]+)"/gu, /'([^']+)'/gu];
  for (const pattern of patterns) {
    let match = null;
    while ((match = pattern.exec(raw)) !== null) {
      matches.push(match[1]);
    }
  }
  return matches
    .map((match) => normalizeSearchText(match).trim())
    .filter((term) => term.length >= 2);
}

// Extract the raw (non-normalized) spans inside any quote style. Used to
// build the user-instruction half of a quote-restricted query — preserving
// original case/punctuation for the LLM prompt.
function extractQuotedSpansRaw(query) {
  const raw = normalizeRetrievalQuoteMarks(query);
  const spans = [];
  const patterns = [/"([^"]+)"/gu, /'([^']+)'/gu];
  for (const pattern of patterns) {
    let match = null;
    while ((match = pattern.exec(raw)) !== null) {
      spans.push({
        start: match.index,
        end: match.index + match[0].length,
        text: match[1],
      });
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

// Splits a raw chat query into the part used for retrieval (vector + FTS +
// metadata) and the part passed to the LLM as instruction. When quotes are
// present, only quoted spans are embedded; everything outside the quotes is
// treated as user instruction. When no quotes are present, behavior is
// unchanged: the whole query is the retrieval query and there is no extra
// instruction. Empty / whitespace-only quotes degrade to the default, and so
// does a long message: the quotes in it belong to a text the user has pasted.
function splitQueryForRetrieval(query) {
  const raw = normalizeRetrievalQuoteMarks(query);
  if (!raw.trim()) {
    return { retrievalQuery: raw, userInstruction: "", hasQuotedScope: false };
  }
  const spans = raw.length > LONG_MESSAGE ? [] : extractQuotedSpansRaw(raw);
  if (!spans.length) {
    return { retrievalQuery: raw, userInstruction: "", hasQuotedScope: false };
  }
  const quotedJoined = spans
    .map((span) => span.text.trim())
    .filter(Boolean)
    .join(" ");
  if (!quotedJoined) {
    return { retrievalQuery: raw, userInstruction: "", hasQuotedScope: false };
  }
  let outsideText = "";
  let cursor = 0;
  for (const span of spans) {
    outsideText += raw.slice(cursor, span.start);
    cursor = span.end;
  }
  outsideText += raw.slice(cursor);
  const userInstruction = outsideText.replace(/\s+/g, " ").trim();
  return {
    retrievalQuery: quotedJoined,
    userInstruction,
    hasQuotedScope: true,
    quotedPhrases: spans
      .map((span) => normalizeSearchText(span.text).trim())
      .filter((term) => term.length >= 2),
  };
}

function uniqueTerms(terms, limit = 32) {
  const seen = new Set();
  const result = [];
  for (const term of Array.isArray(terms) ? terms : []) {
    const normalized = normalizeSearchText(term);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
    if (result.length >= limit) break;
  }
  return result;
}

function equivalentTermsFor(term) {
  const normalized = normalizeSearchText(term);
  if (!normalized) return [];
  return uniqueTerms(
    [normalized, ...(CROSS_LINGUAL_EQUIVALENTS.get(normalized) || [])],
    16,
  );
}

function expandEquivalentTerms(terms, limit = 64) {
  return uniqueTerms(
    (Array.isArray(terms) ? terms : []).flatMap((term) =>
      equivalentTermsFor(term),
    ),
    limit,
  );
}

function splitSearchTerms(text) {
  return normalizeSearchText(text).match(/[\p{L}\p{N}]{2,}/gu) || [];
}

function isConceptTrigger(term) {
  return QUERY_CONCEPTS.some((concept) => concept.triggers.includes(term));
}

function getConceptExpansions(terms) {
  const expansions = [];
  const concepts = [];
  for (const concept of QUERY_CONCEPTS) {
    if (concept.triggers.some((trigger) => terms.includes(trigger))) {
      concepts.push(concept.name);
      expansions.push(...concept.expansions);
    }
  }
  return {
    concepts: uniqueTerms(concepts, 12),
    expansions: uniqueTerms(expansions, 48),
  };
}

function buildQuoteScopeGroups(quotedPhrases) {
  return (Array.isArray(quotedPhrases) ? quotedPhrases : [])
    .map((phrase) => {
      const phrases = uniqueTerms([phrase], 24);
      const terms = uniqueTerms(
        phrases
          .flatMap(splitSearchTerms)
          .flatMap((term) => equivalentTermsFor(term))
          .filter((term) => !SEARCH_STOP_WORDS.has(term)),
        48,
      );
      return { phrases, terms };
    })
    .filter((group) => group.phrases.length || group.terms.length);
}

function isStrictFacetTerm(term) {
  const normalized = normalizeSearchText(term);
  if (!normalized || normalized.length < 3) return false;
  if (SEARCH_STOP_WORDS.has(normalized)) return false;
  if (RETRIEVAL_WEAK_TERMS.has(normalized)) return false;
  if (isConceptTrigger(normalized)) return false;
  return true;
}

function buildFacetGroups(terms, limit = 4) {
  const groups = [];
  const seen = new Set();
  for (const term of uniqueTerms(terms, 32)) {
    if (!isStrictFacetTerm(term)) continue;
    const equivalents = expandEquivalentTerms([term], 12).filter(
      (candidate) => candidate.length >= 3,
    );
    if (!equivalents.length) continue;
    const key = equivalents.slice().sort().join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push(equivalents);
    if (groups.length >= limit) break;
  }
  return groups;
}

function buildSourceFacetGroups(sourceHints = []) {
  const groups = [];
  const seen = new Set();
  for (const hint of Array.isArray(sourceHints) ? sourceHints : []) {
    const terms = expandEquivalentTerms(
      [
        ...(hint.sourceTerms || hint.terms || []),
        ...(hint.titleHint ? [] : splitSearchTerms(hint.label || "")),
        ...splitSearchTerms(hint.author || ""),
      ],
      32,
    ).filter((term) => term.length >= 3 && !SEARCH_STOP_WORDS.has(term));
    if (!terms.length) continue;
    const key = terms.slice().sort().join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push(terms.slice(0, 12));
    if (groups.length >= 3) break;
  }
  return groups;
}

function buildSearchPlan(query, sourceHints = [], options = {}) {
  const supportingQuery = options.supportingQuery || "";
  const allTerms = uniqueTerms(splitSearchTerms(query), 48);
  const supportingTerms = uniqueTerms(
    splitSearchTerms(supportingQuery).filter(
      (term) => !SEARCH_STOP_WORDS.has(term) && !RETRIEVAL_WEAK_TERMS.has(term),
    ),
    24,
  );
  const quotedPhrases = Array.isArray(options.quotedPhrases)
    ? uniqueTerms(options.quotedPhrases, 24)
    : extractQuotedTerms(query);
  const quotedTerms = uniqueTerms(quotedPhrases.flatMap(splitSearchTerms), 48);
  const sourceTerms = getSourceHintTermSet(sourceHints);
  const nonSourceTerms = allTerms.filter(
    (term) => !isSourceHintTerm(term, sourceTerms),
  );
  const usefulTerms = nonSourceTerms.filter(
    (term) => !SEARCH_STOP_WORDS.has(term) && !RETRIEVAL_WEAK_TERMS.has(term),
  );
  const conceptInputTerms = uniqueTerms([...allTerms, ...quotedTerms], 96);
  const conceptPlan = getConceptExpansions(conceptInputTerms);
  const quotedPrimaryTerms = quotedTerms.filter(
    (term) =>
      !SEARCH_STOP_WORDS.has(term) &&
      !RETRIEVAL_WEAK_TERMS.has(term) &&
      !isConceptTrigger(term) &&
      !isSourceHintTerm(term, sourceTerms),
  );
  const primaryTerms = uniqueTerms(
    [
      ...quotedPrimaryTerms,
      ...usefulTerms.filter((term) => !isConceptTrigger(term)),
    ],
    24,
  );
  const fallbackTerms = uniqueTerms(
    usefulTerms.length
      ? usefulTerms
      : extractSearchTerms(query).filter(
          (term) => !isSourceHintTerm(term, sourceTerms),
        ),
    16,
  );
  const effectivePrimaryTerms = primaryTerms.length
    ? primaryTerms
    : fallbackTerms;
  const expansionTerms = uniqueTerms(
    conceptPlan.expansions.filter(
      (term) =>
        !isSourceHintTerm(term, sourceTerms) &&
        !effectivePrimaryTerms.includes(term),
    ),
    64,
  );
  const ftsTerms = effectivePrimaryTerms.length
    ? effectivePrimaryTerms
    : uniqueTerms([...quotedTerms, ...expansionTerms, ...fallbackTerms], 16);
  const lexicalExpansionTerms = expandEquivalentTerms(
    [...effectivePrimaryTerms, ...quotedTerms],
    80,
  ).filter((term) => !effectivePrimaryTerms.includes(term));
  const sourceFacetGroups = buildSourceFacetGroups(sourceHints);
  const topicFacetGroups = buildFacetGroups(
    uniqueTerms(
      [
        ...quotedPrimaryTerms,
        ...effectivePrimaryTerms,
        ...supportingTerms,
      ].filter((term) => !isSourceHintTerm(term, sourceTerms)),
      24,
    ),
    sourceFacetGroups.length ? 4 : 3,
  );
  const strictFacetGroups = sourceFacetGroups.length
    ? [...sourceFacetGroups, ...topicFacetGroups.slice(0, 4)]
    : topicFacetGroups.slice(0, 3);
  return {
    allTerms,
    quotedPhrases,
    quotedTerms,
    quoteScopeGroups: buildQuoteScopeGroups(quotedPhrases),
    hasQuotedScope: options.hasQuotedScope === true,
    concepts: conceptPlan.concepts,
    primaryTerms: effectivePrimaryTerms,
    supportingTerms,
    expansionTerms: uniqueTerms(
      [...expansionTerms, ...lexicalExpansionTerms],
      96,
    ),
    lexicalExpansionTerms,
    metadataTerms: uniqueTerms(
      [
        ...effectivePrimaryTerms,
        ...quotedPrimaryTerms,
        ...lexicalExpansionTerms.slice(0, 24),
      ],
      24,
    ),
    ftsTerms: uniqueTerms(
      [...ftsTerms, ...lexicalExpansionTerms.slice(0, 12)],
      24,
    ),
    scoringTerms: uniqueTerms(
      [
        ...effectivePrimaryTerms,
        ...expansionTerms,
        ...lexicalExpansionTerms,
        ...supportingTerms,
      ],
      80,
    ),
    sourceFacetGroups,
    topicFacetGroups,
    strictFacetGroups,
    hasTitleSourceHint: sourceHints.some((hint) => hint?.titleHint === true),
  };
}

function isSemanticBridgeTerm(term) {
  if (!term) return false;
  if (SEARCH_STOP_WORDS.has(term)) return false;
  return term.length >= 4 || /^\d{4}$/u.test(term);
}

function buildSemanticBridgeTerms(results, limit = SEMANTIC_BRIDGE_TERM_LIMIT) {
  const docCounts = new Map();
  const termCounts = new Map();
  const semanticResults = Array.isArray(results)
    ? results.slice(0, SEMANTIC_BRIDGE_RESULT_LIMIT)
    : [];
  for (const result of semanticResults) {
    const text = [
      result?.title,
      result?.author,
      result?.heading,
      String(result?.text || "").slice(0, 1800),
    ]
      .filter(Boolean)
      .join(" ");
    const terms = splitSearchTerms(text).filter(isSemanticBridgeTerm);
    const uniqueResultTerms = new Set(terms);
    for (const term of uniqueResultTerms) {
      docCounts.set(term, (docCounts.get(term) || 0) + 1);
    }
    for (const term of terms) {
      termCounts.set(term, (termCounts.get(term) || 0) + 1);
    }
  }

  const minDocs = semanticResults.length >= 3 ? 2 : 1;
  return Array.from(docCounts.entries())
    .filter(([, docCount]) => docCount >= minDocs)
    .map(([term, docCount]) => ({
      term,
      score: docCount * 4 + Math.min(termCounts.get(term) || 0, 12),
    }))
    .sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      return a.term.localeCompare(b.term);
    })
    .map((item) => item.term)
    .slice(0, limit);
}

function addSemanticBridgeTermsToPlan(plan, bridgeTerms) {
  const terms = uniqueTerms(bridgeTerms, SEMANTIC_BRIDGE_TERM_LIMIT);
  if (!terms.length) return plan;
  return {
    ...plan,
    semanticBridgeTerms: terms,
    expansionTerms: uniqueTerms([...(plan.expansionTerms || []), ...terms], 96),
    scoringTerms: uniqueTerms([...(plan.scoringTerms || []), ...terms], 96),
  };
}

function normalizeSourceHint(raw) {
  if (!raw) return null;
  const label = String(raw.title || raw.label || raw.name || "").trim();
  const author = String(raw.author || "").trim();
  const filePath = String(raw.path || "").trim();
  const text = [label, author, filePath, raw.text || ""]
    .filter(Boolean)
    .join(" ");
  const sourceText =
    raw.titleHint === true
      ? [author, filePath, raw.text || ""].filter(Boolean).join(" ")
      : text;
  const terms = extractSearchTerms(text).filter((term) => term.length > 2);
  const sourceTerms = extractSearchTerms(sourceText).filter(
    (term) => term.length > 2,
  );
  if (!label && !author && !filePath && !terms.length) return null;
  return {
    label,
    author,
    path: filePath,
    terms,
    sourceTerms,
    titleHint: raw.titleHint === true,
  };
}

function cleanSourceHintLabel(raw) {
  return String(raw || "")
    .replace(
      /\b(?:cual|cu[aá]l|que|qu[eé]|what|who|where|when|how|why|did|does|do)\b.*$/iu,
      "",
    )
    .replace(
      /^(?:el|la|los|las|the|a|an|autor|author|filosofo|filosofa|philosopher|writer|escritor|escritora)\s+/iu,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
}

function extractQuerySourceHints(query) {
  const hints = [];
  const patterns = [
    /\bseg[uú]n\s+([^,.;:?!\n]{3,80})/giu,
    /\baccording\s+to\s+([^,.;:?!\n]{3,80})/giu,
    /\b(?:libro|obra|book|work)\s+["“”']?([^"“”'\n]{3,100})["“”']?/giu,
    /\bwhat\s+(?:did|does|do)\s+([^,.;:?!\n]{3,80}?)\s+(?:say|think|write|argue|claim|believe|feel|explain|thought|wrote|said|argued|claimed|believed|explained|explains)\s+(?:about|of|regarding)\b/giu,
    /\bqu[eé]\s+(?:dijo|dice|opinaba|opino|opin[oó]|pensaba|piensa|escribio|escribi[oó]|argumentaba|afirmaba|creia|cre[ií]a|explica|explicaba|explico|explic[oó])\s+([^,.;:?!\n]{3,80}?)\s+(?:sobre|de|acerca\s+de|respecto\s+a)\b/giu,
  ];
  for (const pattern of patterns) {
    let match = null;
    while ((match = pattern.exec(query)) !== null) {
      const raw = cleanSourceHintLabel(match[1]);
      const hint = normalizeSourceHint({ label: raw });
      if (hint) hints.push(hint);
    }
  }
  const titleAuthorPatterns = [
    {
      pattern:
        /\b(?:en|in)\s+["“”']?(?:el|la|los|las|the)?\s*([^"“”',.;:?!\n]{3,90}?)["“”']?\s+(?:de|by)\s+([A-ZÁÉÍÓÚÑ][^,.;:?!\n]{2,80})/giu,
      build: (match) => ({ label: match[1], author: match[2] }),
    },
    {
      pattern:
        /\b([A-ZÁÉÍÓÚÑ][\p{L}ÁÉÍÓÚáéíóúñÑ]+)(?:'s|’s)\s+([^,.;:?!\n]{3,90})/gu,
      build: (match) => ({ label: match[2], author: match[1] }),
    },
    {
      pattern:
        /\bwhat\s+is\s+([A-ZÁÉÍÓÚÑ][\p{L}ÁÉÍÓÚáéíóúñÑ]+)\s+([^,.;:?!\n]{3,90}?)\s+about\b/giu,
      build: (match) => ({ label: match[2], author: match[1] }),
    },
  ];
  for (const { pattern, build } of titleAuthorPatterns) {
    let match = null;
    while ((match = pattern.exec(query)) !== null) {
      const raw = build(match);
      const hint = normalizeSourceHint({
        label: cleanSourceHintLabel(raw.label),
        author: cleanSourceHintLabel(raw.author),
        titleHint: true,
      });
      if (hint) hints.push(hint);
    }
  }
  return hints;
}

function mergeSourceHints(query, providedHints = []) {
  const hints = [
    ...extractQuerySourceHints(query),
    ...(Array.isArray(providedHints) ? providedHints : []).map(
      normalizeSourceHint,
    ),
  ].filter(Boolean);
  const seen = new Set();
  const deduped = [];
  for (const hint of hints) {
    const key = `${hint.path}|${hint.label}|${hint.author}|${hint.terms.join(" ")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(hint);
  }
  return deduped.slice(0, 5);
}

function sourceHintResolvedFileIds(sourceHints = []) {
  return uniqueIntegerList(
    (Array.isArray(sourceHints) ? sourceHints : []).flatMap(
      (hint) => hint?.resolvedFileIds || [],
    ),
    80,
  );
}

function uniqueIntegerList(values, limit = 100) {
  const seen = new Set();
  const result = [];
  for (const value of Array.isArray(values) ? values : []) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isInteger(parsed) || parsed <= 0 || seen.has(parsed)) continue;
    seen.add(parsed);
    result.push(parsed);
    if (result.length >= limit) break;
  }
  return result;
}

function intersectOrUseFileIds(baseIds, extraIds) {
  const base = uniqueIntegerList(baseIds, 1000);
  const extra = uniqueIntegerList(extraIds, 1000);
  if (base.length && extra.length) {
    const extraSet = new Set(extra);
    return base.filter((id) => extraSet.has(id));
  }
  return base.length ? base : extra;
}

function levenshteinDistance(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  if (left === right) return 0;
  if (!left.length) return right.length;
  if (!right.length) return left.length;
  const prev = Array.from({ length: right.length + 1 }, (_v, i) => i);
  const curr = Array(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= right.length; j += 1) prev[j] = curr[j];
  }
  return prev[right.length];
}

function normalizedSimilarity(a, b) {
  const left = normalizeSearchText(a);
  const right = normalizeSearchText(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (right.includes(left) || left.includes(right)) {
    return (
      Math.min(left.length, right.length) / Math.max(left.length, right.length)
    );
  }
  const maxLength = Math.max(left.length, right.length);
  if (!maxLength) return 0;
  return 1 - levenshteinDistance(left, right) / maxLength;
}

function scoreSourceFileMatch(file, hint) {
  const label = normalizeSearchText(
    [hint.label, hint.author].filter(Boolean).join(" "),
  );
  const baseHintTerms = uniqueTerms(
    [...(hint.terms || []), ...splitSearchTerms(label)].filter(
      (term) => term.length > 2,
    ),
    16,
  );
  const termGroups = baseHintTerms.map((term) => equivalentTermsFor(term));
  const haystack = normalizeSearchText(
    [file.title, file.author, file.path].filter(Boolean).join(" "),
  );
  const titleAuthor = normalizeSearchText(
    [file.title, file.author].filter(Boolean).join(" "),
  );
  let score = 0;
  if (hint.path && hint.path === file.path) score += 3;
  const labelInTitleAuthor = Boolean(label && titleAuthor.includes(label));
  const labelInHaystack = Boolean(label && haystack.includes(label));
  if (labelInTitleAuthor) score += 2.5;
  if (labelInHaystack) score += 1.5;
  const matchedGroups = termGroups.filter((group) =>
    group.some((term) => hasNormalizedSearchTerm(haystack, term)),
  );
  if (termGroups.length) {
    score += (matchedGroups.length / termGroups.length) * 1.6;
    if (matchedGroups.length >= Math.min(2, termGroups.length)) score += 0.5;
  }
  let bestSimilarity = 0;
  if (label) {
    const pieces = [file.title, file.author, path.basename(file.path || "")]
      .filter(Boolean)
      .map(normalizeSearchText);
    bestSimilarity = Math.max(
      ...pieces.map((piece) => normalizedSimilarity(label, piece)),
      0,
    );
    score += bestSimilarity * 1.25;
  }
  if (
    termGroups.length >= 2 &&
    matchedGroups.length < 2 &&
    !labelInTitleAuthor &&
    !labelInHaystack &&
    bestSimilarity < 0.72
  ) {
    return 0;
  }
  return score;
}

async function resolveSourceHints(config, sourceHints = []) {
  if (!sourceHints.length) return [];
  let rows = [];
  try {
    rows = await runSqliteJson(
      config.databasePath,
      `SELECT id, title, author, path
FROM library_files
ORDER BY lower(path);`,
    );
  } catch (_error) {
    return sourceHints;
  }
  return sourceHints.map((hint) => {
    const scored = rows
      .map((row) => ({
        id: Number(row.id),
        title: row.title || "",
        author: row.author || "",
        path: row.path || "",
        score: scoreSourceFileMatch(row, hint),
      }))
      .filter((item) => item.id > 0 && item.score >= 0.9)
      .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
      .slice(0, 40);
    const resolvedTerms = expandEquivalentTerms(
      [
        ...(hint.terms || []),
        ...splitSearchTerms(hint.label || hint.author || ""),
      ],
      48,
    );
    return {
      ...hint,
      terms: uniqueTerms([...(hint.terms || []), ...resolvedTerms], 64),
      resolvedFileIds: scored.map((item) => item.id),
      resolvedPaths: scored.map((item) => item.path),
    };
  });
}

function getSourceHintTermSet(sourceHints = []) {
  return new Set(
    (Array.isArray(sourceHints) ? sourceHints : [])
      .flatMap((hint) => hint?.sourceTerms || hint?.terms || [])
      .filter((term) => term.length > 2),
  );
}

function isSourceHintTerm(term, sourceTerms) {
  if (sourceTerms.has(term)) return true;
  for (const sourceTerm of sourceTerms) {
    if (sourceTerm.length <= 2) continue;
    if (sourceTerm.includes(term) || term.includes(sourceTerm)) return true;
  }
  return false;
}

function queryRefersToPreviousSource(query) {
  return /\b(ese|esa|este|esta|that|previous)\s+(libro|obra|book|work|source)\b/i.test(
    normalizeSearchText(query),
  );
}

function buildFtsQuery(query, sourceHints = [], plan = null) {
  const queryPlan = plan || buildSearchPlan(query, sourceHints);
  return queryPlan.ftsTerms
    .slice(0, 12)
    .map(ftsTermQuery)
    .filter(Boolean)
    .join(" OR ");
}

function ftsTermQuery(term) {
  const word = splitWords(term).join("");
  return word.length < 2 ? "" : `"${stemWord(word)}"`;
}

function ftsFacetGroupQuery(group) {
  const terms = uniqueTerms(group, 16).map(ftsTermQuery).filter(Boolean);
  if (!terms.length) return "";
  if (terms.length === 1) return terms[0];
  return `(${terms.join(" OR ")})`;
}

function buildStrictFtsQuery(groups, minGroups = 2) {
  const parts = (Array.isArray(groups) ? groups : [])
    .map(ftsFacetGroupQuery)
    .filter(Boolean);
  if (parts.length < minGroups) return "";
  return parts.join(" AND ");
}

function normalizeResult(row, kind) {
  return {
    chunkId: Number(row.chunkId),
    fileId: Number(row.fileId || row.file_id || 0),
    title: row.title || path.basename(row.path || ""),
    author: row.author || "",
    path: row.path || "",
    sourceType: row.sourceType || "",
    heading: row.heading || "",
    text: decompressChunkText(row),
    snippet: row.snippet || "",
    score: Number(row.score || 0),
    kind,
  };
}

// Book filter: chat requests may restrict retrieval to specific
// library_files ids. Sanitized to at most 10 positive integers.
const LIBRARY_FILE_FILTER_MAX = 10;

function sanitizeLibraryFileIds(value) {
  if (!Array.isArray(value)) return [];
  const ids = [];
  for (const item of value) {
    const id = Number.parseInt(item, 10);
    if (!Number.isInteger(id) || id <= 0 || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length >= LIBRARY_FILE_FILTER_MAX) break;
  }
  return ids;
}

function fileIdFilterSql(fileIds, column) {
  if (!Array.isArray(fileIds) || !fileIds.length) return "";
  return ` AND ${column} IN (${fileIds.map((id) => sqlInteger(id)).join(", ")})`;
}

async function searchLibraryFiles(query, options = {}) {
  const config = options.config || loadLibraryConfig();
  if (!fs.existsSync(config.databasePath)) return [];
  const term = String(query || "")
    .trim()
    .toLowerCase();
  if (!term) return [];
  const limit = clampNumber(options.limit, 1, 50, 12);
  const like = sqlLiteral(`%${term}%`);
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT f.id AS id, f.title AS title, f.author AS author, f.path AS path
FROM library_files f
WHERE lower(f.title) LIKE ${like} OR lower(f.author) LIKE ${like}
ORDER BY lower(f.title)
LIMIT ${sqlInteger(limit)};`,
  );
  return rows.map((row) => ({
    id: Number(row.id),
    title:
      String(row.title || "").trim() ||
      path.basename(String(row.path || "")) ||
      "Untitled",
    author: String(row.author || "").trim(),
    path: String(row.path || ""),
  }));
}

async function searchFts(
  config,
  query,
  limit,
  sourceHints = [],
  plan = null,
  fileIds = [],
) {
  if (config.search?.keywordEnabled !== true) return [];
  const ftsQuery = buildFtsQuery(query, sourceHints, plan);
  if (!ftsQuery) return [];
  return searchFtsQuery(config, ftsQuery, limit, "keyword", fileIds);
}

async function searchFtsQuery(
  config,
  ftsQuery,
  limit,
  kind = "keyword",
  fileIds = [],
) {
  if (config.search?.keywordEnabled !== true || !ftsQuery) return [];
  // The index keeps no word positions, so bm25() gives every passage the same
  // score. Passages are ranked by how rare the words they contain are.
  const stems = Array.from(
    new Set(Array.from(ftsQuery.matchAll(/"([^"]+)"/g), (match) => match[1])),
  );
  const [counts, passages] = await Promise.all([
    countWords(config, stems),
    countPassages(config),
  ]);
  const words = stems
    .filter((stem) => counts.get(stem))
    .map((stem) => [stem, rarity(counts.get(stem), passages)]);
  if (!words.length) return [];
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT
  ${rowSelectSql()},
  '' AS snippet,
  CASE
    WHEN lower(c.heading) = 'notas' THEN 6
    WHEN lower(c.heading) LIKE 'bibliograf%' THEN 6
    ELSE 0
  END - hit.score AS score
FROM (${wordMatchSql({ words, fileIds, matching: ftsQuery })}) AS hit
JOIN library_chunks c ON c.id = hit.id
JOIN library_files f ON f.id = c.file_id
ORDER BY score, c.id
LIMIT ${sqlInteger(limit)};`,
  );
  return rows.map((row) => normalizeResult(row, kind));
}

function rowSelectSql() {
  return `c.id AS chunkId,
  f.id AS fileId,
  f.title AS title,
  f.author AS author,
  f.path AS path,
  f.source_type AS sourceType,
  c.heading AS heading,
  c.text AS text,
  hex(c.text_compressed) AS textCompressedHex,
  c.text_encoding AS textEncoding`;
}

async function searchMetadata(
  config,
  query,
  limit,
  sourceHints = [],
  plan = null,
  fileIds = [],
) {
  const queryPlan = plan || buildSearchPlan(query, sourceHints);
  const terms = queryPlan.metadataTerms.filter((term) => term.length > 2);
  const hintTerms = sourceHints.flatMap((hint) => hint.terms || []);
  const allTerms = Array.from(new Set([...terms, ...hintTerms])).slice(0, 16);
  if (!allTerms.length) return [];
  const conditions = allTerms.map((term) => {
    const like = sqlLiteral(`%${term}%`);
    return `(lower(f.title) LIKE ${like}
 OR lower(f.author) LIKE ${like}
 OR lower(f.path) LIKE ${like}
 OR lower(c.heading) LIKE ${like})`;
  });
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT
  ${rowSelectSql()},
  0 AS score
FROM library_chunks c
JOIN library_files f ON f.id = c.file_id
WHERE (${conditions.join(" OR ")})${fileIdFilterSql(fileIds, "f.id")}
ORDER BY lower(f.path), c.chunk_index
LIMIT ${sqlInteger(limit)};`,
  );
  return rows.map((row) => normalizeResult(row, "metadata"));
}

function sourceHintFileConditions(sourceHints) {
  const exactIds = sourceHintResolvedFileIds(sourceHints).map(
    (id) => `f.id = ${sqlInteger(id)}`,
  );
  const exactPaths = sourceHints
    .flatMap((hint) => [hint.path, ...(hint.resolvedPaths || [])])
    .filter(Boolean)
    .map((filePath) => `f.path = ${sqlLiteral(filePath)}`);
  const exactConditions = [...exactIds, ...exactPaths];
  if (exactConditions.length) return exactConditions;
  const fuzzyTerms = Array.from(
    new Set(sourceHints.flatMap((hint) => hint.terms || [])),
  )
    .filter((term) => term.length > 2)
    .slice(0, 12);
  const fuzzy = fuzzyTerms.map((term) => {
    const like = sqlLiteral(`%${term}%`);
    return `(lower(f.title) LIKE ${like} OR lower(f.author) LIKE ${like} OR lower(f.path) LIKE ${like})`;
  });
  return fuzzy;
}

async function searchSourceDeepScan(
  config,
  query,
  limit,
  sourceHints = [],
  plan = null,
  fileIds = [],
) {
  if (!sourceHints.length) return [];
  const conditions = sourceHintFileConditions(sourceHints);
  if (!conditions.length) return [];
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT
  ${rowSelectSql()},
  0 AS score
FROM library_chunks c
JOIN library_files f ON f.id = c.file_id
WHERE f.id IN (
  SELECT id FROM library_files f
  WHERE (${conditions.join(" OR ")})${fileIdFilterSql(fileIds, "f.id")}
  ORDER BY lower(path)
  LIMIT 20
)
ORDER BY f.path, c.chunk_index
LIMIT 5000;`,
  );
  const queryPlan = plan || buildSearchPlan(query, sourceHints);
  const queryLang = detectLanguageHint(query);
  return rows
    .map((row) => normalizeResult(row, "source"))
    .map((result) => {
      const contentScore = computePlannedContentBonus(
        result.text,
        queryPlan,
        config,
        queryLang,
      );
      const headingScore = computePlannedContentBonus(
        result.heading,
        queryPlan,
        config,
        queryLang,
      );
      const sourceScore = computeSourceHintBoost(result, sourceHints, true);
      const penalty = computePassagePenalty(result, query);
      return {
        result,
        contentScore,
        score: sourceScore + contentScore * 2 + headingScore - penalty,
      };
    })
    .filter(
      (item) =>
        !queryPlan.primaryTerms.length ||
        item.contentScore > 0 ||
        resultHasPrimaryTerm(item.result, queryPlan),
    )
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => ({ ...item.result, score: item.score }));
}

async function searchSourceHeadings(
  config,
  limit,
  sourceHints = [],
  plan = null,
  fileIds = [],
) {
  const sourceIds = intersectOrUseFileIds(
    fileIds,
    sourceHintResolvedFileIds(sourceHints),
  );
  if (!sourceIds.length) return [];
  const queryPlan = plan || buildSearchPlan("", sourceHints);
  const terms = uniqueTerms(
    (queryPlan.topicFacetGroups || []).flatMap((group) => group),
    32,
  ).filter((term) => term.length > 2);
  if (!terms.length) return [];
  const conditions = terms.map((term) => {
    const like = sqlLiteral(`%${term}%`);
    return `lower(c.heading) LIKE ${like}`;
  });
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT
  ${rowSelectSql()},
  0 AS score
FROM library_chunks c
JOIN library_files f ON f.id = c.file_id
WHERE c.file_id IN (${sourceIds.map((id) => sqlInteger(id)).join(", ")})
  AND (${conditions.join(" OR ")})
ORDER BY f.path, c.chunk_index
LIMIT ${sqlInteger(limit)};`,
  );
  return rows.map((row) => normalizeResult(row, "source-heading"));
}

// ---------------------------------------------------------------------------
// What library/retrieval.js reads from the database
// ---------------------------------------------------------------------------

async function countPassages(config) {
  const rows = await runSqliteJson(
    config.databasePath,
    "SELECT COALESCE(SUM(chunk_count), 0) AS passages FROM library_files;",
  );
  return Number(rows[0]?.passages || 0);
}

// The books, with the share of the passages that is in each language. The key
// changes when the books do.
async function readCatalogue(config) {
  await learnBookLanguages(config);
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT id, title, author, path, language, chunk_count AS passages
FROM library_files ORDER BY id;`,
  );
  const files = rows.map((row) => ({
    id: Number(row.id),
    title: row.title || path.basename(row.path || ""),
    author: row.author || "",
    language: row.language,
    passages: Number(row.passages || 0),
  }));
  const passages = files.reduce((sum, file) => sum + file.passages, 0);
  const languages = {};
  for (const file of files) {
    if (file.language === UNKNOWN_LANGUAGE) continue;
    languages[file.language] =
      (languages[file.language] || 0) + file.passages / passages;
  }
  return {
    key: hashJson(rows),
    files,
    passages,
    languages,
    languageOf: new Map(files.map((file) => [file.id, file.language])),
  };
}

function insideFilesSql(fileIds, column) {
  if (!fileIds?.length) return "";
  return ` AND ${column} IN (
  SELECT id FROM library_chunks
  WHERE file_id IN (${fileIds.map((id) => sqlInteger(id)).join(", ")})
)`;
}

async function nearestPassages(config, vector, limit, fileIds = []) {
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT near.chunk_id AS id, c.file_id AS fileId, near.distance AS distance
FROM (
  SELECT chunk_id, distance FROM library_chunks_vec
  WHERE embedding MATCH ${vectorSqlExpression(config, JSON.stringify(vector))}
    AND k = ${sqlInteger(limit)}${insideFilesSql(fileIds, "chunk_id")}
) AS near
JOIN library_chunks c ON c.id = near.chunk_id
ORDER BY near.distance;`,
    { loadExtensionPath: config.embedding.sqliteVecExtensionPath },
  );
  return rows.map((row) => ({
    id: Number(row.id),
    fileId: Number(row.fileId),
    distance: Number(row.distance),
  }));
}

// How many passages contain each word. Words that no passage has are left out.
async function countWords(config, stems) {
  if (!stems.length) return new Map();
  const rows = await runSqliteJson(
    config.databasePath,
    `CREATE VIRTUAL TABLE temp.word_counts USING fts5vocab(main, library_words, row);
SELECT term, doc AS passages FROM temp.word_counts
WHERE term IN (${stems.map((stem) => sqlLiteral(stem)).join(", ")});`,
  );
  return new Map(rows.map((row) => [row.term, Number(row.passages)]));
}

// Not while the word index is off or still being filled: the search then does
// without words, because the books already in it would win every time.
async function hasEveryWord(config) {
  if (config.search?.keywordEnabled !== true || wordIndexFill) return false;
  return !(await countPassagesWithoutWords(config));
}

async function countWordsWhenReady(config, stems) {
  return (await hasEveryWord(config)) ? countWords(config, stems) : null;
}

// Passages with any of these words, some from every part of the library.
function samplePassagesSql(stems) {
  const samples = stems.flatMap((stem) =>
    Array.from(
      { length: SAMPLE_PARTS },
      (_value, part) => `SELECT id FROM (
  SELECT rowid AS id FROM library_words
  WHERE library_words MATCH ${sqlLiteral(`"${stem}"`)}
    AND rowid >= (SELECT low + (high - low) * ${part} / ${SAMPLE_PARTS} FROM ends)
  ORDER BY rowid LIMIT ${SAMPLE_PASSAGES}
)`,
    ),
  );
  return `WITH ends AS (
  SELECT
    (SELECT MIN(id) FROM library_chunks) AS low,
    (SELECT MAX(id) FROM library_chunks) AS high
)
SELECT
  file_id AS fileId,
  text,
  hex(text_compressed) AS textCompressedHex,
  text_encoding AS textEncoding
FROM library_chunks
WHERE id IN (
${samples.join("\nUNION\n")}
);`;
}

async function samplePassages(config, stems) {
  if (!stems.length || !(await hasEveryWord(config))) return [];
  const rows = [];
  for (let i = 0; i < stems.length; i += SAMPLE_WORDS) {
    rows.push(
      ...(await runSqliteJson(
        config.databasePath,
        samplePassagesSql(stems.slice(i, i + SAMPLE_WORDS)),
      )),
    );
  }
  return rows.map((row) => ({
    fileId: Number(row.fileId),
    text: decompressChunkText(row),
  }));
}

// Passages by the total worth of the different words they contain, among those
// that match a query, if there is one.
function wordMatchSql({ words, fileIds, matching, limit }) {
  const inside = insideFilesSql(fileIds, "rowid");
  const most = limit ? `LIMIT ${sqlInteger(limit)}` : "";
  const having = (query, worth) => `SELECT rowid AS id, ${worth} AS worth
FROM library_words WHERE library_words MATCH ${sqlLiteral(query)}${inside}`;
  const hits = words.map(([stem, worth]) =>
    having(
      matching ? `"${stem}" AND (${matching})` : `"${stem}"`,
      Number(worth).toFixed(5),
    ),
  );
  // What matches needs none of the words.
  if (matching) hits.push(`SELECT * FROM (${having(matching, 0)} ${most})`);
  return `SELECT id, SUM(worth) AS score FROM (${hits.join("\nUNION ALL\n")})
GROUP BY id
${limit ? `ORDER BY score DESC, id ${most}` : ""}`;
}

async function matchWords(config, groups) {
  return Promise.all(
    groups.map(async (group) => {
      if (!group.words.length && !group.allOf?.length) return [];
      const rows = await runSqliteJson(
        config.databasePath,
        `${wordMatchSql({
          ...group,
          matching: (group.allOf || [])
            .map((stem) => `"${stem}"`)
            .join(" AND "),
        })};`,
      );
      return rows.map((row) => ({
        id: Number(row.id),
        score: Number(row.score),
      }));
    }),
  );
}

function vectorFromHex(config, hex) {
  if (!hex) return null;
  const bytes = Uint8Array.from(Buffer.from(hex, "hex"));
  return vectorStorageMode(config) === "int8"
    ? new Int8Array(bytes.buffer)
    : new Float32Array(bytes.buffer);
}

async function readPassages(config, ids, withVectors) {
  if (!ids.length) return [];
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT
  ${rowSelectSql()}${withVectors ? ",\n  hex(v.embedding) AS vectorHex" : ""}
FROM library_chunks c
JOIN library_files f ON f.id = c.file_id
${withVectors ? "LEFT JOIN library_chunks_vec v ON v.chunk_id = c.id" : ""}
WHERE c.id IN (${ids.map((id) => sqlInteger(id)).join(", ")});`,
    withVectors
      ? { loadExtensionPath: config.embedding.sqliteVecExtensionPath }
      : {},
  );
  return rows.map((row) => ({
    passage: normalizeResult(row, "library"),
    vector: vectorFromHex(config, row.vectorHex),
  }));
}

// The passages of a book as they follow each other in it. Those that were added
// later have the last numbers.
function readOutline(config, fileId) {
  return runSqliteJson(
    config.databasePath,
    `SELECT id, heading, token_estimate * ${CHARS_PER_TOKEN} AS size
FROM library_chunks
WHERE file_id = ${sqlInteger(fileId)}
ORDER BY start_line, chunk_index;`,
  );
}

const retrieval = createRetrieval({
  catalogue: readCatalogue,
  countWords: countWordsWhenReady,
  detectLanguage: questionLanguage,
  embed: embedAnyLength,
  mark: markTexts,
  matchWords,
  nearest: nearestPassages,
  outline: readOutline,
  passages: readPassages,
  samplePassages,
});

async function searchVector(config, query, limit, fileIds = []) {
  if (!isVectorSearchConfigured(config)) return [];
  const queryEmbedding = (await embedTexts(config, [query], "query"))[0];
  if (!Array.isArray(queryEmbedding) || !queryEmbedding.length) return [];
  const vectorJson = JSON.stringify(queryEmbedding);
  // The vec0 KNN picks the k nearest chunks across the whole library and the
  // file filter is applied after the join, so widen k when filtering to keep
  // recall inside the selected books.
  const knnLimit = fileIds.length
    ? Math.min(Math.max(limit * 20, 200), 1000)
    : limit;
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT
  c.id AS chunkId,
  f.id AS fileId,
  f.title AS title,
  f.author AS author,
  f.path AS path,
  f.source_type AS sourceType,
  c.heading AS heading,
  c.text AS text,
  hex(c.text_compressed) AS textCompressedHex,
  c.text_encoding AS textEncoding,
  '' AS snippet,
  v.distance AS score
FROM library_chunks_vec v
JOIN library_chunks c ON c.id = v.chunk_id
JOIN library_files f ON f.id = c.file_id
WHERE v.embedding MATCH ${vectorSqlExpression(config, vectorJson)}
  AND k = ${sqlInteger(knnLimit)}${fileIdFilterSql(fileIds, "c.file_id")}
ORDER BY v.distance
LIMIT ${sqlInteger(limit)};`,
    { loadExtensionPath: config.embedding.sqliteVecExtensionPath },
  );
  return rows.map((row) => normalizeResult(row, "semantic"));
}

function candidateKey(result) {
  return String(result?.chunkId || "");
}

function computeSourceHintBoost(result, sourceHints = [], strong = false) {
  if (!sourceHints.length) return 0;
  const haystack = normalizeSearchText(
    [result.title, result.author, result.path, result.heading]
      .filter(Boolean)
      .join(" "),
  );
  let boost = 0;
  for (const hint of sourceHints) {
    if (
      result.fileId &&
      Array.isArray(hint.resolvedFileIds) &&
      hint.resolvedFileIds.includes(result.fileId)
    ) {
      boost += strong ? 0.55 : 0.35;
    }
    if (hint.path && hint.path === result.path) {
      boost += strong ? 0.55 : 0.35;
    }
    if (
      Array.isArray(hint.resolvedPaths) &&
      hint.resolvedPaths.includes(result.path)
    ) {
      boost += strong ? 0.5 : 0.3;
    }
    const exact = normalizeSearchText(
      [hint.label, hint.author].filter(Boolean).join(" "),
    );
    if (exact && haystack.includes(exact)) {
      boost += strong ? 0.35 : 0.22;
    }
    for (const term of hint.terms || []) {
      if (term.length > 2 && haystack.includes(term)) {
        boost += strong ? 0.12 : 0.08;
      }
    }
  }
  return Math.min(boost, DEFAULT_SOURCE_HINT_CAP);
}

function computeMetadataBonus(
  result,
  searchTerms,
  quotedTerms,
  sourceHints,
  strongSourceHints,
  config = {},
  queryLang = "",
) {
  const haystack = normalizeSearchText(
    [result.title, result.author, result.path, result.heading]
      .filter(Boolean)
      .join(" "),
  );
  // Source-hint boosts (e.g. "according to Apolodoro") are intentionally
  // language-neutral: they apply at full strength regardless of the
  // chunk's language. Only the term-match bonuses below are damped when
  // the chunk language clearly differs from the query language.
  let bonus = computeSourceHintBoost(result, sourceHints, strongSourceHints);
  const chunkLang = detectLanguageHint(
    [result.title, result.author, result.heading].filter(Boolean).join(" ") ||
      result.text,
  );
  const multiplier = crossLingualMultiplier(queryLang, chunkLang);
  const metadataKeywordBonus =
    (config.search?.metadataKeywordBonus ?? 0.06) * multiplier;
  const exactPhraseBonus = metadataKeywordBonus * 3;
  for (const term of quotedTerms) {
    if (term && haystack.includes(term)) bonus += exactPhraseBonus;
  }
  for (const term of searchTerms) {
    if (SEARCH_STOP_WORDS.has(term)) continue;
    if (haystack.includes(term)) bonus += metadataKeywordBonus;
  }
  return Math.min(bonus, DEFAULT_METADATA_CAP + DEFAULT_SOURCE_HINT_CAP);
}

function computePlannedContentBonus(
  text,
  plan = {},
  config = {},
  queryLang = "",
) {
  const haystack = normalizeSearchText(text);
  if (!haystack) return 0;
  const chunkLang = detectLanguageHint(text);
  const multiplier = crossLingualMultiplier(queryLang, chunkLang);
  let bonus = 0;
  const contentKeywordBonus =
    (config.search?.contentKeywordBonus ?? 0.16) * multiplier;
  const exactPhraseBonus = contentKeywordBonus * 1.75;
  const quotedTermBonus = contentKeywordBonus * 0.75;
  const expansionTermBonus = contentKeywordBonus * 0.25;
  const phraseTerms = uniqueTerms(plan.quotedPhrases || [], 64);
  for (const phrase of phraseTerms) {
    if (phrase && haystack.includes(phrase)) bonus += exactPhraseBonus;
  }
  for (const term of plan.quotedTerms || []) {
    if (term && hasNormalizedSearchTerm(haystack, term))
      bonus += quotedTermBonus;
  }
  for (const term of plan.primaryTerms || []) {
    if (term && hasNormalizedSearchTerm(haystack, term))
      bonus += contentKeywordBonus;
  }
  for (const term of plan.expansionTerms || []) {
    if (term && hasNormalizedSearchTerm(haystack, term))
      bonus += expansionTermBonus;
  }
  for (const term of plan.supportingTerms || []) {
    if (term && hasNormalizedSearchTerm(haystack, term)) {
      bonus += contentKeywordBonus * 0.15;
    }
  }
  return Math.min(bonus, 0.85);
}

function resultHasPrimaryTerm(result, plan = {}) {
  if (!plan.primaryTerms?.length) return true;
  const primaryTerms = expandEquivalentTerms(plan.primaryTerms, 64);
  const haystack = normalizeSearchText(
    [result?.title, result?.author, result?.heading, result?.text]
      .filter(Boolean)
      .join(" "),
  );
  return primaryTerms.some(
    (term) => term && hasNormalizedSearchTerm(haystack, term),
  );
}

function resultHasStrongPrimaryContent(result, plan = {}) {
  if (!plan.primaryTerms?.length) return false;
  const primaryTerms = expandEquivalentTerms(plan.primaryTerms, 64);
  const haystack = normalizeSearchText(
    [result?.heading, result?.text].filter(Boolean).join(" "),
  );
  return primaryTerms.some(
    (term) => term && hasNormalizedSearchTerm(haystack, term),
  );
}

function resultHasExpansionContent(result, plan = {}) {
  if (!plan.expansionTerms?.length) return false;
  const haystack = normalizeSearchText(
    [result?.heading, result?.text].filter(Boolean).join(" "),
  );
  return plan.expansionTerms.some(
    (term) => term && hasNormalizedSearchTerm(haystack, term),
  );
}

function resultMatchesQuoteScope(result, plan = {}) {
  if (!Array.isArray(plan.quoteScopeGroups) || !plan.quoteScopeGroups.length) {
    return true;
  }
  const haystack = normalizeSearchText(
    [result?.title, result?.author, result?.heading, result?.text]
      .filter(Boolean)
      .join(" "),
  );
  return plan.quoteScopeGroups.every((group) => {
    if ((group.phrases || []).some((phrase) => haystack.includes(phrase))) {
      return true;
    }
    const terms = (group.terms || []).filter(Boolean);
    if (!terms.length) return false;
    const matches = terms.filter((term) =>
      hasNormalizedSearchTerm(haystack, term),
    ).length;
    return matches >= Math.min(2, terms.length);
  });
}

function candidateHasSemanticRetrieval(candidate) {
  return (
    candidate?.channels?.has?.("semantic") ||
    candidate?.channels?.has?.("semantic-bridge")
  );
}

function candidateMatchesQuoteScope(candidate, plan = {}) {
  if (!plan.hasQuotedScope) return true;
  if (candidateHasSemanticRetrieval(candidate)) return true;
  return resultMatchesQuoteScope(candidate?.result, plan);
}

function queryRequestsReferenceMaterial(query) {
  return /\b(introducci[oó]n|introduction|pr[oó]logo|prefacio|preface|nota|notas|notes|comentario|commentary|bibliograf[ií]a|bibliography|fuentes|sources)\b/iu.test(
    normalizeSearchText(query),
  );
}

function countPatternMatches(text, pattern, limit = 20) {
  const matches = String(text || "").match(pattern);
  return Math.min(Array.isArray(matches) ? matches.length : 0, limit);
}

function looksLikeReferenceListing(result) {
  const heading = normalizeSearchText(result?.heading || "");
  const text = String(result?.text || "").slice(0, 2200);
  const normalized = normalizeSearchText(text);
  if (
    /\b(bibliografia|bibliography|referencias|references|fuentes|sources)\b/u.test(
      heading,
    )
  ) {
    return true;
  }
  if (
    /\b(bibliografia|bibliography|referencias|references|fuentes|sources)\b/u.test(
      normalized.slice(0, 500),
    )
  ) {
    return true;
  }

  const yearCount = countPatternMatches(text, /\b(?:1[5-9]\d{2}|20\d{2})\b/gu);
  const publisherMarkers = countPatternMatches(
    normalized,
    /\b(?:madrid|barcelona|mexico|paris|london|press|universidad|university|editorial|ediciones|fce|siglo|iberoamericana|vol|vols|eds|ed)\b/gu,
  );
  const citationSeparators = countPatternMatches(
    text,
    /(?:<<|—,|--,|\bet al\.|\b[A-ZÁÉÍÓÚÑ]{3,}[,;])/gu,
  );
  return (
    (yearCount >= 5 && publisherMarkers >= 3) ||
    (yearCount >= 4 && citationSeparators >= 5)
  );
}

function computePassagePenalty(result, query) {
  if (queryRequestsReferenceMaterial(query)) return 0;
  const heading = normalizeSearchText(result?.heading || "");
  let penalty = 0;
  if (
    /\b(introduccion|introduction|prologo|prefacio|preface)\b/u.test(heading)
  ) {
    penalty += 0.18;
  }
  if (/\b(comentario|commentary|focio)\b/u.test(heading)) {
    penalty += 0.18;
  }
  if (/\b(nota|notas|notes)\b/u.test(heading)) {
    penalty += 0.12;
  }
  if (/\b(bibliografia|bibliography|fuentes|sources)\b/u.test(heading)) {
    penalty += 0.1;
  }
  if (looksLikeReferenceListing(result)) {
    penalty += 0.45;
  }
  return Math.min(penalty, 0.65);
}

function queryAsksForDateEvidence(query) {
  return /\b(when|date|established|establish|founded|created|issued|published|approved|promulgated|cuando|fecha|establecio|establecieron|fundado|fundada|creado|creada|emitido|emitida|publicado|publicada|aprobado|aprobada|promulgado|promulgada|promulgaron)\b/u.test(
    normalizeSearchText(query),
  );
}

function queryAsksForOpinionEvidence(query) {
  return /\b(opinion|opinaba|pensaba|think|thought|view|views|stance|position|postura|parecer|creia|defendia|proponia|argumentaba)\b/u.test(
    normalizeSearchText(query),
  );
}

function resultHasDateEvidence(result) {
  const rawText = [result?.heading, result?.text].filter(Boolean).join(" ");
  const normalized = normalizeSearchText(rawText);
  const hasDate =
    /\b\d{1,2}\s+de\s+[a-záéíóúñ]+\s+de\s+\d{3,4}\b/iu.test(rawText) ||
    /\b(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\s+de\s+\d{3,4}\b/iu.test(
      rawText,
    ) ||
    /\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2},?\s+\d{3,4}\b/iu.test(
      rawText,
    ) ||
    /\b(?:1[0-9]{3}|20[0-9]{2})\b/u.test(normalized);
  const hasDateAction =
    /\b(promulgad\w*|establecid\w*|fundad\w*|cread\w*|emitid\w*|publicad\w*|aprobad\w*|decretad\w*|established|founded|created|issued|published|approved|promulgated|decreed)\b/u.test(
      normalized,
    );
  return { hasDate, hasDateAction };
}

function resultHasOpinionEvidence(result) {
  return /\b(opinion|opin\w*|pensab\w*|crei\w*|defend\w*|propon\w*|argument\w*|critic\w*|denunci\w*|conden\w*|rechaz\w*|abol\w*|suspend\w*|restituci\w*|thought|argued|defended|proposed|criticized|criticised|denounced|condemned|rejected|abolished|suspended|restitution)\b/u.test(
    normalizeSearchText(
      [result?.heading, result?.text].filter(Boolean).join(" "),
    ),
  );
}

function computeAnswerEvidenceBonus(result, query) {
  let bonus = 0;
  const asksDate = queryAsksForDateEvidence(query);
  const asksOpinion = queryAsksForOpinionEvidence(query);
  const dateEvidence = resultHasDateEvidence(result);
  const opinionEvidence = resultHasOpinionEvidence(result);
  if (asksDate && dateEvidence.hasDate && dateEvidence.hasDateAction) {
    bonus += 0.55;
  } else if (asksDate && dateEvidence.hasDate) {
    bonus += 0.25;
  }
  if (asksOpinion && opinionEvidence) {
    bonus += 0.3;
  }
  if (asksDate && asksOpinion && dateEvidence.hasDate && opinionEvidence) {
    bonus += 0.15;
  }
  return Math.min(bonus, 0.85);
}

function computeMissingAnswerEvidencePenalty(result, query) {
  let penalty = 0;
  const asksDate = queryAsksForDateEvidence(query);
  const asksOpinion = queryAsksForOpinionEvidence(query);
  const dateEvidence = resultHasDateEvidence(result);
  const opinionEvidence = resultHasOpinionEvidence(result);
  if (asksDate && !dateEvidence.hasDate) {
    penalty += 0.45;
  } else if (asksDate && !dateEvidence.hasDateAction) {
    penalty += 0.2;
  }
  if (asksOpinion && !opinionEvidence) {
    penalty += 0.15;
  }
  return Math.min(penalty, 0.55);
}

function resultFacetHaystack(result) {
  return normalizeSearchText(
    [result?.title, result?.author, result?.path, result?.heading, result?.text]
      .filter(Boolean)
      .join(" "),
  );
}

function resultMatchesFacetGroup(haystack, group) {
  return (Array.isArray(group) ? group : []).some((term) =>
    hasNormalizedSearchTerm(haystack, term),
  );
}

function countMatchedFacetGroups(result, groups = []) {
  const haystack = resultFacetHaystack(result);
  if (!haystack) return 0;
  return (Array.isArray(groups) ? groups : []).filter((group) =>
    resultMatchesFacetGroup(haystack, group),
  ).length;
}

function computeHeadingFacetBonus(result, plan = {}) {
  if (Array.isArray(plan.concepts) && plan.concepts.length) return 0;
  const groups = Array.isArray(plan.topicFacetGroups)
    ? plan.topicFacetGroups
    : [];
  if (!groups.length) return 0;
  const headingHaystack = normalizeSearchText(
    plan.hasTitleSourceHint
      ? result?.heading || ""
      : [result?.title, result?.heading].filter(Boolean).join(" "),
  );
  if (!headingHaystack) return 0;
  const matched = groups.filter((group) =>
    resultMatchesFacetGroup(headingHaystack, group),
  ).length;
  if (!matched) return 0;
  const coverage = matched / groups.length;
  return Math.min(0.9, coverage * 0.55 + (coverage === 1 ? 0.25 : 0));
}

function fuseRankedResults(groups, options = {}) {
  const k = Math.max(1, Number(options.rrfK || DEFAULT_RRF_K));
  const candidates = new Map();
  for (const group of groups) {
    const weight = Number(group.weight || 1);
    for (let index = 0; index < group.results.length; index += 1) {
      const result = group.results[index];
      const key = candidateKey(result);
      if (!key) continue;
      const existing = candidates.get(key) || {
        result,
        score: 0,
        channels: new Set(),
      };
      existing.result = existing.result || result;
      existing.score += weight / (k + index + 1);
      existing.channels.add(group.name);
      candidates.set(key, existing);
    }
  }
  return Array.from(candidates.values());
}

function applyHybridBonuses(
  candidates,
  query,
  sourceHints,
  plan = null,
  config = {},
  answerQuery = query,
) {
  const queryPlan = plan || buildSearchPlan(query, sourceHints);
  const searchTerms = queryPlan.metadataTerms.length
    ? queryPlan.metadataTerms
    : extractSearchTerms(query);
  const strongSourceHints =
    queryRefersToPreviousSource(query) && sourceHints.length > 0;
  const queryLang = detectLanguageHint(query);
  const hasSemanticCandidates = candidates.some((candidate) =>
    candidateHasSemanticRetrieval(candidate),
  );
  return candidates.map((candidate) => {
    const metadataBonus = computeMetadataBonus(
      candidate.result,
      searchTerms,
      queryPlan.quotedPhrases || [],
      sourceHints,
      strongSourceHints,
      config,
      queryLang,
    );
    const contentBonus = computePlannedContentBonus(
      candidate.result.text,
      queryPlan,
      config,
      queryLang,
    );
    const headingBonus = computePlannedContentBonus(
      candidate.result.heading,
      queryPlan,
      config,
      queryLang,
    );
    // primaryContentBonus is a fixed-size kicker (~0.12-0.16) tied to the
    // same content match. Damp it identically so a cross-language hit isn't
    // double-rewarded relative to its damped content bonus.
    const chunkLang = detectLanguageHint(candidate.result.text);
    const primaryContentBonus = resultHasStrongPrimaryContent(
      candidate.result,
      queryPlan,
    )
      ? (config.search?.contentKeywordBonus ?? 0.12) *
        crossLingualMultiplier(queryLang, chunkLang)
      : 0;
    const conceptPenalty =
      queryPlan.concepts.length > 0 &&
      !resultHasExpansionContent(candidate.result, queryPlan)
        ? 0.35
        : 0;
    const passagePenalty = computePassagePenalty(candidate.result, answerQuery);
    const answerEvidenceBonus = computeAnswerEvidenceBonus(
      candidate.result,
      answerQuery,
    );
    const missingAnswerEvidencePenalty = computeMissingAnswerEvidencePenalty(
      candidate.result,
      answerQuery,
    );
    const facetGroupCount = Array.isArray(queryPlan.strictFacetGroups)
      ? queryPlan.strictFacetGroups.length
      : 0;
    const semanticDominantMode =
      Number(config.search?.semanticWeight || 0) >= SEMANTIC_DOMINANT_WEIGHT;
    const matchedFacetGroups = countMatchedFacetGroups(
      candidate.result,
      queryPlan.strictFacetGroups,
    );
    const facetCoverageBonus =
      facetGroupCount > 0 && !semanticDominantMode
        ? (matchedFacetGroups / facetGroupCount) * 0.65
        : 0;
    const facetCoveragePenalty =
      !semanticDominantMode &&
      facetGroupCount >= 2 &&
      matchedFacetGroups < Math.min(2, facetGroupCount)
        ? matchedFacetGroups === 0
          ? 0.75
          : 0.38
        : 0;
    const headingFacetBonus = semanticDominantMode
      ? 0
      : computeHeadingFacetBonus(candidate.result, queryPlan);
    const strictChannelBonus = semanticDominantMode
      ? 0
      : candidate.channels?.has?.("source-heading")
        ? 1.8
        : candidate.channels?.has?.("source-strict")
          ? 1.65
          : candidate.channels?.has?.("strict")
            ? 1.35
            : 0;
    const semanticDominantBonus =
      candidate.channels?.has?.("semantic") && semanticDominantMode ? 1.6 : 0;
    const semanticQuoteScopeBonus =
      queryPlan.hasQuotedScope && candidateHasSemanticRetrieval(candidate)
        ? 0.25
        : 0;
    const metadataOnlyPenalty =
      hasSemanticCandidates &&
      candidate.channels?.size === 1 &&
      candidate.channels?.has?.("metadata")
        ? 0.3
        : 0;
    return {
      ...candidate,
      score:
        candidate.score +
        metadataBonus +
        contentBonus +
        headingBonus +
        primaryContentBonus -
        conceptPenalty -
        passagePenalty +
        answerEvidenceBonus +
        strictChannelBonus +
        semanticDominantBonus +
        facetCoverageBonus +
        headingFacetBonus +
        semanticQuoteScopeBonus -
        missingAnswerEvidencePenalty -
        facetCoveragePenalty -
        metadataOnlyPenalty,
      metadataBonus,
      contentBonus,
      headingBonus,
      primaryContentBonus,
      conceptPenalty,
      passagePenalty,
      answerEvidenceBonus,
      missingAnswerEvidencePenalty,
      strictChannelBonus,
      semanticDominantBonus,
      facetCoverageBonus,
      facetCoveragePenalty,
      headingFacetBonus,
      semanticQuoteScopeBonus,
      metadataOnlyPenalty,
    };
  });
}

function resultMatchesSourceHints(result, sourceHints = []) {
  return computeSourceHintBoost(result, sourceHints, false) > 0;
}

function resultTextFingerprint(result, plan = null) {
  const normalized = normalizeSearchText(result?.text || "");
  if (!normalized) return "";
  for (const term of plan?.primaryTerms || []) {
    const index = normalized.indexOf(term);
    if (index >= 0) {
      const start = Math.max(0, index - 260);
      return normalized.slice(start, start + 700);
    }
  }
  return normalized.slice(0, 700);
}

function diversifyResults(
  scored,
  limit,
  sourceHints = [],
  plan = null,
  config = {},
) {
  const selected = [];
  const perPath = new Map();
  const fingerprints = new Set();
  const maxPerSource = Math.max(
    1,
    Math.min(limit, Number(config.search?.maxPassagesPerSource || 5)),
  );
  const takeUpTo = (maxPerPath, target = limit, predicate = null) => {
    const effectiveMaxPerPath = Math.max(
      1,
      Math.min(limit, Number(maxPerPath || maxPerSource), maxPerSource),
    );
    for (const item of scored) {
      if (selected.length >= target) return;
      if (predicate && !predicate(item)) continue;
      const key = candidateKey(item.result);
      if (selected.some((existing) => candidateKey(existing.result) === key))
        continue;
      const fingerprint = resultTextFingerprint(item.result, plan);
      if (fingerprint && fingerprints.has(fingerprint)) continue;
      const count = perPath.get(item.result.path) || 0;
      if (count >= effectiveMaxPerPath) continue;
      perPath.set(item.result.path, count + 1);
      if (fingerprint) fingerprints.add(fingerprint);
      selected.push(item);
    }
  };
  const diversityTarget = Math.min(limit, Math.max(1, Math.ceil(limit * 0.6)));
  if (
    plan?.strictFacetGroups?.length &&
    Number(config.search?.semanticWeight || 0) < SEMANTIC_DOMINANT_WEIGHT
  ) {
    takeUpTo(
      maxPerSource,
      Math.min(limit, Math.max(3, Math.ceil(limit * 0.5))),
      (item) =>
        item.channels?.has?.("source-heading") ||
        item.channels?.has?.("source-strict") ||
        item.channels?.has?.("strict"),
    );
  }
  if (
    !sourceHints.length &&
    plan?.primaryTerms?.length &&
    Number(config.search?.semanticWeight || 0) < SEMANTIC_DOMINANT_WEIGHT
  ) {
    takeUpTo(
      maxPerSource,
      Math.min(limit, Math.max(3, Math.ceil(limit * 0.45))),
      (item) =>
        resultHasStrongPrimaryContent(item.result, plan) &&
        (!plan.concepts.length || resultHasExpansionContent(item.result, plan)),
    );
  }
  if (sourceHints.length) {
    takeUpTo(
      maxPerSource,
      Math.min(limit, Math.max(3, Math.ceil(limit * 0.45))),
      (item) =>
        resultMatchesSourceHints(item.result, sourceHints) &&
        Number(item.contentBonus || 0) > 0,
    );
  }
  takeUpTo(Math.min(maxPerSource, 2), diversityTarget);
  if (selected.length < limit) takeUpTo(maxPerSource);
  return selected.map((item) => ({
    ...item.result,
    score: item.score,
    channels: Array.from(item.channels || []),
  }));
}

function resultLimit(config, options) {
  return clampNumber(
    options.limit || config.search.defaultLimit,
    1,
    config.search.maxLimit || 20,
    5,
  );
}

async function hasStoredVectors(config) {
  if (!isVectorSearchConfigured(config)) return false;
  const model = await getIndexedEmbeddingModel(config);
  return model === config.embedding.model;
}

// The search described in library/retrieval.js. Null when it cannot be used:
// for a library without vectors, above all.
async function retrieveFromLibrary(query, options = {}) {
  const config = resolveSearchConfigForMode(
    options.config || loadLibraryConfig(),
    options.mode,
  );
  if (!(await hasStoredVectors(config))) return null;
  await initDatabase(config);
  Atomics.add(searches, 0, 1);
  try {
    return await retrieval.retrieve(query, {
      config,
      limit: resultLimit(config, options),
      maxChars: options.maxChars,
      fileIds: sanitizeLibraryFileIds(options.fileIds),
      complete: options.complete,
      earlier: options.earlier,
      signal: options.signal,
      explain: options.explain,
    });
  } finally {
    Atomics.store(searches, 1, secondsNow());
    Atomics.sub(searches, 0, 1);
  }
}

async function searchLibrary(query, options = {}) {
  const { passages } = await searchAndReport(query, options);
  // Whoever searches gets whole passages.
  return passages.map(({ extract: _extract, ...passage }) => passage);
}

async function searchAndReport(query, options) {
  if (!Array.isArray(options.semanticResults)) {
    try {
      const found = await retrieveFromLibrary(query, options);
      if (found) return found;
    } catch (error) {
      options.signal?.throwIfAborted();
      console.warn(
        `[library] the search failed, trying the one for libraries without vectors: ${error.message}`,
      );
    }
  }
  return { passages: await searchWithoutVectors(query, options), report: {} };
}

async function searchWithoutVectors(query, options = {}) {
  const config = resolveSearchConfigForMode(
    options.config || loadLibraryConfig(),
    options.mode,
  );
  await initDatabase(config);
  const limit = resultLimit(config, options);
  const candidateLimit = clampNumber(
    options.candidateLimit || DEFAULT_HYBRID_CANDIDATE_LIMIT,
    Math.max(limit, 10),
    250,
    DEFAULT_HYBRID_CANDIDATE_LIMIT,
  );
  const fileIds = sanitizeLibraryFileIds(options.fileIds);
  // Quote-scoped retrieval: quoted text remains the lexical scope for
  // keyword/metadata/source scans, while semantic search receives the full
  // question so unquoted intent still has weaker vector influence.
  const split = splitQueryForRetrieval(query);
  const lexicalQuery = split.hasQuotedScope ? split.retrievalQuery : query;
  const semanticQuery = split.hasQuotedScope ? query : lexicalQuery;
  const effectiveQuery = lexicalQuery || query;
  const sourceHints = await resolveSourceHints(
    config,
    mergeSourceHints(query, options.sourceHints),
  );
  let plan = buildSearchPlan(effectiveQuery, sourceHints, {
    supportingQuery: split.userInstruction,
    quotedPhrases: split.quotedPhrases,
    hasQuotedScope: split.hasQuotedScope,
  });
  const groups = [];
  let semanticResults = [];

  const strictFtsQuery = buildStrictFtsQuery(plan.strictFacetGroups, 2);
  if (strictFtsQuery) {
    const strictResults = await searchFtsQuery(
      config,
      strictFtsQuery,
      candidateLimit,
      "strict",
      fileIds,
    );
    if (strictResults.length) {
      groups.push({
        name: "strict",
        weight: config.search?.strictWeight ?? STRICT_FTS_DEFAULT_WEIGHT,
        results: strictResults,
      });
    }
  }

  const resolvedSourceFileIds = sourceHintResolvedFileIds(sourceHints);
  const sourceScopedFileIds = intersectOrUseFileIds(
    fileIds,
    resolvedSourceFileIds,
  );
  const sourceStrictQuery =
    sourceScopedFileIds.length && plan.topicFacetGroups.length
      ? buildStrictFtsQuery(plan.topicFacetGroups, 1)
      : "";
  if (sourceStrictQuery) {
    const sourceStrictResults = await searchFtsQuery(
      config,
      sourceStrictQuery,
      candidateLimit,
      "source-strict",
      sourceScopedFileIds,
    );
    if (sourceStrictResults.length) {
      groups.push({
        name: "source-strict",
        weight:
          config.search?.sourceStrictWeight ?? SOURCE_STRICT_FTS_DEFAULT_WEIGHT,
        results: sourceStrictResults,
      });
    }
  }
  const sourceHeadingResults = await searchSourceHeadings(
    config,
    Math.min(candidateLimit, 80),
    sourceHints,
    plan,
    fileIds,
  );
  if (sourceHeadingResults.length) {
    groups.push({
      name: "source-heading",
      weight:
        config.search?.sourceHeadingWeight ??
        SOURCE_STRICT_FTS_DEFAULT_WEIGHT + 0.4,
      results: sourceHeadingResults,
    });
  }

  if (Array.isArray(options.semanticResults)) {
    semanticResults = options.semanticResults;
    groups.push({
      name: "semantic",
      weight: config.search?.semanticWeight ?? 1.0,
      results: semanticResults,
    });
  } else if (isVectorSearchConfigured(config)) {
    try {
      semanticResults = await searchVector(
        config,
        semanticQuery,
        candidateLimit,
        fileIds,
      );
      groups.push({
        name: "semantic",
        weight: config.search?.semanticWeight ?? 1.0,
        results: semanticResults,
      });
    } catch (error) {
      console.warn(
        `Vector search failed; falling back to FTS5: ${error.message}`,
      );
    }
  }

  const semanticBridgeTerms = buildSemanticBridgeTerms(semanticResults);
  if (semanticBridgeTerms.length) {
    plan = addSemanticBridgeTermsToPlan(plan, semanticBridgeTerms);
    const bridgeQuery = semanticBridgeTerms.join(" ");
    const bridgePlan = buildSearchPlan(bridgeQuery, sourceHints, {
      supportingQuery: effectiveQuery,
    });
    const bridgeResults = await searchFts(
      config,
      bridgeQuery,
      candidateLimit,
      sourceHints,
      bridgePlan,
      fileIds,
    );
    if (bridgeResults.length) {
      groups.push({
        name: "semantic-bridge",
        weight: config.search?.semanticBridgeWeight ?? 0.45,
        results: bridgeResults,
      });
    }
  }

  const ftsResults = await searchFts(
    config,
    effectiveQuery,
    candidateLimit,
    sourceHints,
    plan,
    fileIds,
  );
  groups.push({
    name: "keyword",
    weight: config.search?.keywordWeight ?? 1.1,
    results: ftsResults,
  });

  const metadataResults = await searchMetadata(
    config,
    effectiveQuery,
    Math.min(candidateLimit, 120),
    sourceHints,
    plan,
    fileIds,
  );
  groups.push({
    name: "metadata",
    weight: config.search?.metadataWeight ?? 0.8,
    results: metadataResults,
  });

  const sourceResults = await searchSourceDeepScan(
    config,
    effectiveQuery,
    Math.min(candidateLimit, 80),
    sourceHints,
    plan,
    fileIds,
  );
  groups.push({
    name: "source",
    weight: config.search?.sourceWeight ?? 1.2,
    results: sourceResults,
  });

  options.rrfK = config.search?.rrfK ?? 60;
  let candidates = fuseRankedResults(groups, options);
  if (!candidates.length && sourceHints.length) {
    candidates = fuseRankedResults([
      {
        name: "source",
        weight: config.search?.sourceWeight ?? 1.2,
        results: sourceResults,
      },
    ]);
  }

  const scored = applyHybridBonuses(
    candidates,
    effectiveQuery,
    sourceHints,
    plan,
    config,
    query,
  ).sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return String(a.result.path || "").localeCompare(
      String(b.result.path || ""),
    );
  });
  const quoteScoped = split.hasQuotedScope
    ? scored.filter((item) => candidateMatchesQuoteScope(item, plan))
    : scored;
  const scopedScored = quoteScoped.length ? quoteScoped : scored;
  const conceptEvidence = plan.concepts.length
    ? scopedScored.filter(
        (item) =>
          resultHasStrongPrimaryContent(item.result, plan) &&
          resultHasExpansionContent(item.result, plan),
      )
    : [];
  const finalScored =
    conceptEvidence.length >= Math.min(3, limit)
      ? conceptEvidence
      : scopedScored;
  return diversifyResults(finalScored, limit, sourceHints, plan, config);
}

// The numbers of footnotes say nothing without the notes, and small models copy
// them into the answer.
function withoutNoteNumbers(text) {
  return String(text || "")
    .replace(/<<\s*(?=\[\d{1,4}\])/g, "")
    .replace(/\s?\[\d{1,3}\*?\]/g, "")
    .replace(/\s?<<(?=\s|$)/g, "");
}

// `given` is what the model reads of a passage, `text` what the reader sees.
function trimToContextWithStats(results, maxContextChars) {
  const trimmed = [];
  let used = 0;
  for (const result of results) {
    const remaining = maxContextChars - used;
    if (remaining <= 0) break;

    let text = result.extract || result.text;
    if (text.length > remaining) {
      if (remaining < 150) break;
      const cutIdx = text.lastIndexOf(" ", remaining - 4);
      const safeCut = cutIdx > 0 ? cutIdx : Math.max(0, remaining - 4);
      text = text.slice(0, safeCut).trimEnd() + " ...";
    }

    used += text.length;
    trimmed.push({
      ...result,
      text: result.extract ? result.text : text,
      // Only books have them: "[1]" in the reader's own notes may be code.
      given: result.sourceType === "book" ? withoutNoteNumbers(text) : text,
    });
  }
  return {
    trimmed,
    usedChars: used,
    omittedCount: Math.max(
      0,
      (Array.isArray(results) ? results.length : 0) - trimmed.length,
    ),
  };
}

function countUniqueLibrarySources(results) {
  const seen = new Set();
  for (const result of Array.isArray(results) ? results : []) {
    const key =
      result?.path || `${result?.title || ""}|${result?.author || ""}`;
    if (key) seen.add(key);
  }
  return seen.size;
}

function buildLibraryContextPayload(results, options = {}) {
  const maxContextChars = clampNumber(
    options.maxContextChars,
    1000,
    50000,
    12000,
  );
  const trimStats = trimToContextWithStats(results, maxContextChars);
  const trimmed = trimStats.trimmed;
  const strict = options.strict === true;
  if (!trimmed.length) {
    const context = strict
      ? `Strict database-only mode is enabled for this question. No relevant local library passages were retrieved. Tell the user that the local database did not provide enough evidence to answer. Do not use general knowledge, tools, web results, or assumptions.`
      : "";
    return {
      context,
      contextResults: [],
      meta: {
        retrievedCount: Array.isArray(results) ? results.length : 0,
        injectedCount: 0,
        uniqueSourceCount: countUniqueLibrarySources(results),
        maxContextChars,
        usedTextChars: 0,
        contextChars: context.length,
        omittedCount: Array.isArray(results) ? results.length : 0,
      },
    };
  }
  // Not numbered: small models cite the numbers, and the reader does not see
  // them.
  const written = (result) => {
    const sourceLine = `${result.title}${result.author ? ` by ${result.author}` : ""}`;
    // Small models take the name of a chapter for a book. It is given only when
    // the question is about a place in a book.
    const headingLine =
      result.heading && PLACES[result.place]
        ? `\nChapter of this work: ${result.heading}`
        : "";
    return `Work: ${sourceLine}${headingLine}\nText:\n${result.given}`;
  };
  const fromPlace = trimmed.filter(({ place }) => PLACES[place]);
  const said = PLACES[fromPlace[0]?.place];
  const passages = [
    ...trimmed.filter(({ place }) => !PLACES[place]).map(written),
    said?.before,
    ...fromPlace.map(written),
    said?.after,
  ]
    .filter(Boolean)
    .join("\n\n");
  const modeInstruction = strict
    ? "Strict database-only mode is enabled for this question. Answer only from the local library passages below. If the passages do not contain enough evidence, say that the local database did not provide enough evidence. Do not use general knowledge, tools, web results, or assumptions."
    : "Database Context is enabled, so the local library has priority for this question. Local library passages have already been retrieved. Answer from these passages when they contain relevant evidence. Do not call external tools or skills for this turn unless the user explicitly asked for a specific tool. If the passages do not contain the answer, say that the local library did not provide enough evidence.";
  const context = `${modeInstruction} Respond as a careful academic researcher writing for scholars, professors, and advanced readers. Answer naturally and substantively: explain the evidence, distinguish main accounts from variants or notes, identify uncertainty, and teach the user what the passages imply. Do not give a skinny one-line extraction when the passages contain richer context. If the passages contain multiple relevant origins, causes, agents, parentages, locations, source traditions, or variant accounts, explain each distinction clearly. Every factual claim drawn from these passages must name its source inside the body of the answer, using prose attribution such as "According to Apolodoro's Biblioteca..." or "In Colin Wilson's The Outsider...". Do not write vague source-free claims like "there are accounts that say..." when a passage identifies the work or author. Name the work and the author exactly as they stand after "Work:" above the passage that says it, and never credit one work with what another says. This attribution requirement is about naming the author/work/source in the sentence, not about hyperlinks. Keep the response concise but intellectually useful; avoid padding. Do not print passage numbers, bracket citations, local file paths, a "Source:" line, or a "Retrieved passages" section in your final answer. The app displays source files separately below the response.\n\n${passages}`;
  return {
    context,
    contextResults: trimmed,
    meta: {
      retrievedCount: Array.isArray(results) ? results.length : 0,
      injectedCount: trimmed.length,
      uniqueSourceCount: countUniqueLibrarySources(results),
      maxContextChars,
      usedTextChars: trimStats.usedChars,
      contextChars: context.length,
      omittedCount: trimStats.omittedCount,
    },
  };
}

function buildLibraryContext(results, options = {}) {
  return buildLibraryContextPayload(results, options).context;
}

// `complete` sends chat messages to the model that will answer and resolves to
// its reply. The search uses it to put the question into the languages of the
// library; without it the question is searched for as it is. `signal` stops the
// search when the reader gives up.
async function buildChatLibraryContext(
  query,
  requestOptions = {},
  { complete, signal } = {},
) {
  const config = loadLibraryConfig();
  const modeName = String(requestOptions?.mode || "").toLowerCase();
  const modeKey = SEARCH_MODE_KEYS.includes(modeName) ? modeName : "ollama";
  const chatSettings = normalizeChatIntegration(
    {
      ...config.chatIntegration,
      ...(requestOptions || {}),
    },
    config.search,
  );
  chatSettings.strict = requestOptions?.strict === true;
  const requestForcesEnable = requestOptions?.enabled === true;
  if (!requestForcesEnable) {
    const modeSettings = config.chatModes?.[modeKey];
    const modeEnabled =
      modeSettings &&
      typeof modeSettings === "object" &&
      "enabled" in modeSettings
        ? modeSettings.enabled === true
        : config.chatIntegration.enabled === true;
    chatSettings.enabled = chatSettings.enabled && modeEnabled;
  }
  if (!chatSettings.enabled) {
    return { enabled: false, results: [], contextMessage: null };
  }
  const { retrievalQuery, userInstruction, hasQuotedScope } =
    splitQueryForRetrieval(query);
  const { passages: results, report } = await searchAndReport(query, {
    config,
    mode: modeKey,
    limit: chatSettings.limit,
    maxChars: chatSettings.maxContextChars,
    sourceHints: requestOptions?.sourceHints,
    fileIds: requestOptions?.fileIds,
    earlier: requestOptions?.earlier,
    complete,
    signal,
  });
  const payload = buildLibraryContextPayload(results, chatSettings);
  let contextText = payload.context;
  // When the user scoped retrieval with quotes, tell the LLM exactly which
  // part of the message was a search restriction and which part was the
  // instruction to act on the retrieved passages. This keeps the model
  // from re-treating the quoted span as the question.
  if (hasQuotedScope && contextText) {
    const instruction = userInstruction
      ? `The user typed a quoted search scope (${JSON.stringify(retrievalQuery)}) and an instruction outside the quotes: ${JSON.stringify(userInstruction)}. Use the retrieved passages only to satisfy that instruction. Do not answer the quoted text as if it were the question.`
      : `The user typed a quoted search scope (${JSON.stringify(retrievalQuery)}) without a separate instruction. Answer using the retrieved passages and treat the quoted text as the topic, not as a verbatim question.`;
    contextText = `${instruction}\n\n${contextText}`;
  }
  return {
    enabled: true,
    // The language of the question, known from its translations.
    language: report.language || null,
    results,
    contextResults: payload.contextResults,
    contextMeta: payload.meta,
    contextMessage: contextText
      ? { role: "system", content: contextText }
      : null,
    retrievalQuery,
    userInstruction,
    hasQuotedScope,
  };
}

async function getLibraryStatus() {
  const config = loadLibraryConfig();
  const sqlitePath = findSqlitePath();
  const sqliteExtensionPath = findSqlitePath({ requireLoadExtension: true });
  const dbExists = fs.existsSync(config.databasePath);
  const status = {
    configPath: CONFIG_FILE,
    databasePath: config.databasePath,
    sqliteAvailable: !!sqlitePath,
    sqlitePath,
    sqliteCanLoadExtensions: !!sqliteExtensionPath,
    sqliteExtensionPath,
    databaseExists: dbExists,
    sources: config.sources.map((source) => ({
      name: source.name,
      type: source.type,
      path: source.path,
      exists: fs.existsSync(source.path),
      extensions: source.extensions,
    })),
    search: {
      keywordEnabled: config.search.keywordEnabled,
      // Share of the word index that is ready while it is being filled.
      keywordProgress: wordIndexFill
        ? wordIndexFill.filled / wordIndexFill.total
        : null,
      // Share of the books that have been looked at for text that is missing.
      textProgress: textCompletion
        ? textCompletion.done / textCompletion.total
        : null,
      rerankerFailed: Boolean(config.search.rerankerModel) && rerankerFailed,
      defaultLimit: config.search.defaultLimit,
      maxLimit: config.search.maxLimit,
      maxContextChars: config.search.maxContextChars,
      rrfK: config.search.rrfK,
      semanticWeight: config.search.semanticWeight,
      keywordWeight: config.search.keywordWeight,
      metadataWeight: config.search.metadataWeight,
      sourceWeight: config.search.sourceWeight,
      contentKeywordBonus: config.search.contentKeywordBonus,
      metadataKeywordBonus: config.search.metadataKeywordBonus,
      maxPassagesPerSource: config.search.maxPassagesPerSource,
    },
    embedding: {
      enabled: config.embedding.enabled,
      model: config.embedding.model,
      dimensions: config.embedding.dimensions,
      quantization: vectorStorageMode(config),
      sqliteVecConfigured: isVectorSearchConfigured(config),
      sqliteVecExtensionPath: config.embedding.sqliteVecExtensionPath,
      storedDimensions: 0,
      storedModel: "",
      storedQuantization: "",
      ready: false,
      readyCount: 0,
      missingCount: 0,
      vectorRows: 0,
      matchingRows: 0,
      expectedDimensions: 0,
    },
    chatIntegration: config.chatIntegration,
    files: 0,
    chunks: 0,
    embeddings: 0,
    textBytes: 0,
    compressedBytes: 0,
    databaseBytes: dbExists ? fs.statSync(config.databasePath).size : 0,
  };
  if (!sqlitePath || !dbExists) return status;
  try {
    const rows = await runSqliteJson(
      config.databasePath,
      `SELECT
  (SELECT COUNT(*) FROM library_files) AS files,
  (SELECT COUNT(*) FROM library_chunks) AS chunks,
  (SELECT COUNT(*) FROM library_embeddings) AS embeddings,
  (SELECT COALESCE(SUM(text_size), 0) FROM library_chunks) AS textBytes,
  (SELECT COALESCE(SUM(LENGTH(text_compressed)), 0) FROM library_chunks) AS compressedBytes;`,
    );
    status.files = Number(rows[0]?.files || 0);
    status.totalFiles = collectSourceFiles(config).length;
    status.chunks = Number(rows[0]?.chunks || 0);
    status.embeddings = Number(rows[0]?.embeddings || 0);
    status.textBytes = Number(rows[0]?.textBytes || 0);
    status.compressedBytes = Number(rows[0]?.compressedBytes || 0);
    const metaRows = await runSqliteJson(
      config.databasePath,
      "SELECT key, value FROM library_vector_meta WHERE key IN ('dimensions', 'model', 'quantization');",
    );
    const vectorMeta = Object.fromEntries(
      metaRows.map((row) => [row.key, row.value]),
    );
    status.embedding.storedDimensions = Number(vectorMeta.dimensions || 0);
    status.embedding.storedModel = vectorMeta.model || "";
    status.embedding.storedQuantization = vectorMeta.quantization || "";
    const expectedDimensions =
      expectedEmbeddingDimensions(config) ||
      status.embedding.storedDimensions ||
      0;
    status.embedding.expectedDimensions = expectedDimensions;
    const dimensionFilter = expectedDimensions
      ? ` AND e.dimensions = ${sqlInteger(expectedDimensions)}`
      : "";
    const matchingRows = await runSqliteJson(
      config.databasePath,
      `SELECT COUNT(*) AS count
FROM library_embeddings e
JOIN library_chunks c ON c.id = e.chunk_id
WHERE e.model = ${sqlLiteral(config.embedding.model)}${dimensionFilter};`,
    );
    status.embedding.matchingRows = Number(matchingRows[0]?.count || 0);
    status.embedding.readyCount = status.embedding.matchingRows;
    const vectorConfigured = isVectorSearchConfigured(config);
    if (vectorConfigured) {
      try {
        const vectorRows = await runSqliteJson(
          config.databasePath,
          `SELECT COUNT(*) AS count FROM library_chunks_vec;`,
          { loadExtensionPath: config.embedding.sqliteVecExtensionPath },
        );
        status.embedding.vectorRows = Number(vectorRows[0]?.count || 0);
        status.embedding.readyCount = Math.min(
          status.embedding.readyCount,
          status.embedding.vectorRows,
        );
      } catch (vectorError) {
        status.embedding.vectorStatusError = vectorError.message;
        status.embedding.vectorRows = 0;
        status.embedding.readyCount = 0;
      }
    } else {
      status.embedding.readyCount = 0;
    }
    status.embedding.missingCount =
      config.embedding.enabled === true
        ? Math.max(
            0,
            status.chunks -
              (vectorConfigured ? status.embedding.readyCount : 0),
          )
        : 0;
    status.embedding.ready =
      config.embedding.enabled === true &&
      vectorConfigured &&
      status.chunks > 0 &&
      status.embedding.missingCount === 0;
  } catch (error) {
    status.error = error.message;
  }
  return status;
}

async function listIndexedLibraryFiles(options = {}) {
  const config = loadLibraryConfig();
  if (!fs.existsSync(config.databasePath)) return [];
  const extension =
    typeof options.extension === "string" && options.extension.trim()
      ? options.extension.trim().toLowerCase()
      : "";
  const whereClause = extension
    ? `WHERE lower(path) LIKE ${sqlLiteral(`%${extension.startsWith(".") ? extension : `.${extension}`}`)}`
    : "";
  const rows = await runSqliteJson(
    config.databasePath,
    `SELECT
  id,
  source_name AS sourceName,
  source_type AS sourceType,
  path,
  title,
  author,
  size_bytes AS sizeBytes,
  indexed_at AS indexedAt,
  chunk_count AS chunkCount
FROM library_files
${whereClause}
ORDER BY lower(path);`,
  );
  return rows.map((row) => ({
    id: Number(row.id || 0),
    sourceName: row.sourceName || "",
    sourceType: row.sourceType || "",
    path: row.path || "",
    title: row.title || "",
    author: row.author || "",
    sizeBytes: Number(row.sizeBytes || 0),
    indexedAt: row.indexedAt || "",
    chunkCount: Number(row.chunkCount || 0),
  }));
}

module.exports = {
  checkEmbeddingPreflight,
  CONFIG_FILE,
  buildChatLibraryContext,
  buildChunks,
  buildLibraryContext,
  collectSourceFiles,
  estimateLibraryIndex,
  getIndexedEmbeddingModel,
  getLibraryStatus,
  indexLibrary,
  initDatabase,
  listIndexedLibraryFiles,
  loadLibraryConfig,
  prepareLibrary,
  normalizeChatIntegration,
  normalizeConfig,
  saveLibraryChatSettings,
  saveLibraryConfig,
  searchLibrary,
  searchLibraryFiles,
  addMissingText,
  fillWordIndex,
  renameChapters,
  retrieveFromLibrary,
  splitQueryForRetrieval,
  detectLanguageHint,
  embeddingModelProfile,
  expectedEmbeddingDimensions,
};
