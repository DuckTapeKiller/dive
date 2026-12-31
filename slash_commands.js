const COMMANDS = {
  db: { type: "database", label: "database-only" },
  wiki: { type: "skill", skillName: "wikipedia", label: "wikipedia" },
  wikipedia: { type: "skill", skillName: "wikipedia", label: "wikipedia" },
  britannica: { type: "skill", skillName: "britannica", label: "britannica" },
  larousse: { type: "skill", skillName: "larousse", label: "larousse" },
  scholarpedia: {
    type: "skill",
    skillName: "scholarpedia",
    label: "scholarpedia",
  },
  book_search: {
    type: "skill",
    skillName: "book_search",
    label: "book search",
  },
  deep_research: {
    type: "skill",
    skillName: "deep_research",
    label: "deep research",
  },
  academic_search: {
    type: "skill",
    skillName: "academic_search",
    label: "academic search",
  },
  fetch_paper: {
    type: "skill",
    skillName: "fetch_paper",
    label: "fetch paper",
  },
  wiktionary: { type: "skill", skillName: "wiktionary", label: "wiktionary" },
  etymology: {
    type: "skill",
    skillName: "deep_etymology",
    label: "etymology",
  },
  deep_etymology: {
    type: "skill",
    skillName: "deep_etymology",
    label: "deep etymology",
  },
  duckduckgo: {
    type: "skill",
    skillName: "duckduckgo",
    label: "duckduckgo",
  },
  scrape: { type: "skill", skillName: "web_scraper", label: "web scraper" },
  web_scraper: {
    type: "skill",
    skillName: "web_scraper",
    label: "web scraper",
  },
  read: { type: "skill", skillName: "read_aloud", label: "read aloud" },
  read_aloud: { type: "skill", skillName: "read_aloud", label: "read aloud" },
  calc: { type: "skill", skillName: "calculator", label: "calculator" },
  calculator: { type: "skill", skillName: "calculator", label: "calculator" },
  time: { type: "skill", skillName: "time_and_date", label: "time/date" },
  time_and_date: {
    type: "skill",
    skillName: "time_and_date",
    label: "time/date",
  },
  factcheck: { type: "skill", skillName: "fact_check", label: "fact check" },
  fact_check: { type: "skill", skillName: "fact_check", label: "fact check" },
  notes: { type: "skill", skillName: "local_notes", label: "local notes" },
  local_notes: {
    type: "skill",
    skillName: "local_notes",
    label: "local notes",
  },
  book: { type: "skill", skillName: "book_search", label: "book search" },
  isbn: { type: "skill", skillName: "book_search", label: "book search" },
  shell: { type: "skill", skillName: "shell_command", label: "shell" },
  remember: {
    type: "skill",
    skillName: "remember_lesson",
    label: "remember lesson",
  },
  remember_lesson: {
    type: "skill",
    skillName: "remember_lesson",
    label: "remember lesson",
  },
};

const INPUT_SKILL_NAMES = new Set([
  "wikipedia",
  "britannica",
  "larousse",
  "scholarpedia",
  "book_search",
  "deep_research",
  "academic_search",
  "fetch_paper",
  "wiktionary",
  "deep_etymology",
  "duckduckgo",
  "web_scraper",
  "read_aloud",
  "calculator",
  "time_and_date",
  "fact_check",
  "local_notes",
  "remember_lesson",
]);

// `pluginCommands` is the caller's mode-scoped command→skill snapshot (see
// plugins.getPluginCommandSnapshot). There is deliberately no fallback to the
// global plugin registry: a plugin installed but not activated for the calling
// mode must not be reachable by slash command.
function parseSlashCommand(message, pluginCommands = null) {
  const raw = typeof message === "string" ? message : "";
  const match = raw.match(/^\s*\/([a-z][a-z0-9_-]*)\b\s*([\s\S]*)$/i);
  if (!match) return null;
  const commandName = match[1].toLowerCase();
  const pluginSkillName =
    pluginCommands && typeof pluginCommands === "object"
      ? pluginCommands[commandName]
      : null;
  const config =
    COMMANDS[commandName] ||
    (pluginSkillName
      ? { type: "skill", skillName: pluginSkillName, label: commandName }
      : null);
  if (!config) return null;
  const input = String(match[2] || "").trim();
  return {
    name: commandName,
    type: config.type,
    skillName: config.skillName || null,
    label: config.label,
    input,
    original: raw,
  };
}

function parseLanguagePrefix(input, fallbackLanguage = "en") {
  const text = String(input || "").trim();
  const match = text.match(/^(en|es|fr)\s*:\s*([\s\S]+)$/i);
  if (!match) return { language: fallbackLanguage, text };
  return {
    language: match[1].toLowerCase(),
    text: match[2].trim(),
  };
}

function requiredInput(input, commandName) {
  const text = String(input || "").trim();
  if (!text) {
    throw new Error(`/${commandName} requires a query.`);
  }
  return text;
}

function isStringSchema(property) {
  if (!property || typeof property !== "object") return false;
  return (
    property.type === "string" ||
    (Array.isArray(property.type) && property.type.includes("string"))
  );
}

// A plugin command hands the text typed after it to ONE argument of the plugin
// skill's JSON schema:
//   1. its only required string property, when exactly one is required;
//   2. otherwise its first string property, in declaration order;
//   3. otherwise a property named "input".
// Rule 2 is there because real plugins declare several optional strings with
// the main one first: the humaniser plugin's `text` before `voice_sample`.
// With nothing typed the skill gets no arguments, unless the chosen argument is
// required, in which case the command is refused.
function pluginSlashCommandArguments(pluginSkill, input, commandName) {
  const schema = pluginSkill?.def?.function?.parameters;
  const properties =
    schema?.properties &&
    typeof schema.properties === "object" &&
    !Array.isArray(schema.properties)
      ? schema.properties
      : {};
  const required = Array.isArray(schema?.required) ? schema.required : [];
  const stringNames = Object.keys(properties).filter((name) =>
    isStringSchema(properties[name]),
  );
  const requiredStrings = stringNames.filter((name) => required.includes(name));
  const target =
    requiredStrings.length === 1
      ? requiredStrings[0]
      : stringNames[0] || "input";
  if (!input) {
    if (required.includes(target)) {
      throw new Error(`/${commandName} requires ${target}.`);
    }
    return {};
  }
  return { [target]: input };
}

// `pluginSkills` is the calling mode's plugin skill snapshot
// (plugins.getPluginSkillSnapshot, filtered by that mode's skills config). A
// plugin command is only ever resolved against it, never the global registry.
function buildForcedSkillToolCall(command, pluginSkills = null) {
  if (!command || command.type !== "skill") {
    throw new Error("A skill slash command is required.");
  }
  const input = String(command.input || "").trim();
  let args = {};

  switch (command.skillName) {
    case "wikipedia": {
      const parsed = parseLanguagePrefix(requiredInput(input, command.name));
      args = { query: parsed.text, language: parsed.language };
      break;
    }
    case "britannica":
    case "larousse":
    case "scholarpedia":
    case "book_search":
    case "deep_research":
    case "academic_search":
    case "duckduckgo":
      args = { query: requiredInput(input, command.name) };
      break;
    case "wiktionary": {
      const parsed = parseLanguagePrefix(requiredInput(input, command.name));
      args = { word: parsed.text, language: parsed.language };
      break;
    }
    case "deep_etymology": {
      const parsed = parseLanguagePrefix(requiredInput(input, command.name));
      args = { word: parsed.text, language: parsed.language };
      break;
    }
    case "duckduckgo":
      args = { query: requiredInput(input, command.name) };
      break;
    case "web_scraper":
      args = { url: requiredInput(input, command.name) };
      break;
    case "fetch_paper":
      args = { url_or_doi: requiredInput(input, command.name) };
      break;
    case "read_aloud": {
      const source = requiredInput(input, command.name);
      args = /^(pause|resume|stop)$/i.test(source)
        ? { action: source.toLowerCase() }
        : { source };
      break;
    }
    case "calculator":
      args = { expression: requiredInput(input, command.name) };
      break;
    case "time_and_date":
      args = input ? { timezone: input } : {};
      break;
    case "fact_check": {
      const parsed = parseLanguagePrefix(requiredInput(input, command.name));
      args = { claim: parsed.text, language: parsed.language };
      break;
    }
    case "remember_lesson":
      args = { lesson: requiredInput(input, command.name) };
      break;
    case "local_notes":
      if (!input || /^read\b/i.test(input)) {
        args = { action: "read" };
      } else if (/^append\b/i.test(input)) {
        args = {
          action: "append",
          content: input.replace(/^append\b\s*/i, "").trim(),
        };
      } else {
        args = { action: "append", content: input };
      }
      break;
    case "shell_command":
      args = { command: requiredInput(input, command.name) };
      break;
    case "download_images_with_gallery_dl":
    case "download_media_with_ytdlp":
      args = downloadArguments(
        requiredInput(input, command.name),
        command.name,
        command.skillName === "download_media_with_ytdlp",
      );
      break;
    default: {
      const pluginSkill = Array.isArray(pluginSkills)
        ? pluginSkills.find(
            (skill) => skill && skill.name === command.skillName,
          )
        : null;
      if (!pluginSkill) {
        throw new Error(`Unsupported slash command: /${command.name}`);
      }
      args = pluginSlashCommandArguments(pluginSkill, input, command.name);
      break;
    }
  }

  return {
    function: {
      name: command.skillName,
      arguments: JSON.stringify(args),
    },
  };
}

// The panels send what was selected as JSON; a person types an address, with
// "audio" or "video" next to it if they want.
function downloadArguments(text, commandName, takesMode) {
  try {
    const args = JSON.parse(text);
    if (args && typeof args === "object" && !Array.isArray(args)) return args;
  } catch (_error) {
    // Typed by a person.
  }
  const address = /https?:\/\/[^\s<>"']+/gi;
  const urls = text.match(address);
  if (!urls) throw new Error(`/${commandName} needs a web address.`);
  const mode = /\b(?:(audio)|v[ií]deos?)\b/i.exec(text.replace(address, " "));
  return takesMode && mode
    ? { urls, mode: mode[1] ? "audio" : "video" }
    : { urls };
}

function isDatabaseSlashCommand(command) {
  return command?.type === "database";
}

function isSkillSlashCommand(command) {
  return command?.type === "skill";
}

module.exports = {
  buildForcedSkillToolCall,
  isDatabaseSlashCommand,
  isSkillSlashCommand,
  parseSlashCommand,
  INPUT_SKILL_NAMES,
};
