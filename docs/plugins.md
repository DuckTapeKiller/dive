# Plugins

A plugin adds tools — and optionally slash commands — without changing the
application. They live in `~/dive/plugins`, and Settings lists them under Tools
as External tools.

**[PLUGINS.md](../PLUGINS.md) is the authoring reference**: the export shape,
`plugin.json`, the parameter schema, confirmation flags, timeouts, and a worked
example. Read that to write one. This page covers the parts around it.

## Trust

A plugin is a plain Node module running inside the Dive server with full local
access — the Obsidian model. Only install code you trust.

A broken plugin does not take the app down: load and execution errors are
isolated and shown beside the plugin in Settings.

## Drafts and approval

The `propose_plugin` tool lets a model write a plugin. It never installs one.

```
propose_plugin  →  ~/dive/plugin-drafts/     (not on the load path)
      approve   →  ~/dive/plugins/           (loaded, runs)
```

Drafts are inert. Nothing scans `plugin-drafts/`, and a draft name cannot escape
that directory — `test/skills_untested.test.js` pins the traversal case.

| Endpoint                           | Purpose                      |
| ---------------------------------- | ---------------------------- |
| `GET /api/plugins/drafts`          | List drafts                  |
| `POST /api/plugins/drafts/approve` | Move a draft into `plugins/` |
| `POST /api/plugins/drafts/delete`  | Discard                      |

**Read a draft before approving it.** Approval is the moment model-written code
gains the server's privileges. This is the one step in Dive where that happens,
and it is deliberately manual.

## Loading

Plugins are discovered at startup and on `POST /api/plugins/reload`, so you can
iterate without restarting. `GET /api/plugins` lists what loaded and what failed.

## Updating from GitHub

A plugin folder that is a clone of a git repository can be updated without a new Dive (`plugin-sources.js`). Settings → Tools → External tools shows where each plugin comes from; CHECK FOR UPDATES fetches each repository and lists the new version and its commits; UPDATE fast-forwards that one plugin and reloads the plugins. ADD FROM GITHUB clones `https://github.com/owner/repo` into the plugins folder and keeps it only if it has an `index.js`.

Nothing happens on its own: plugin code runs with full local access, so every update and every addition waits for the user and says where the code comes from. An update only fast-forwards. A folder with local edits, or with commits the repository does not have, is left alone and the user is told why; untracked files such as `.DS_Store` do not count. Git runs without a shell and never prompts for a password. Only https GitHub addresses of the form owner/repo are accepted. `test/plugin_sources.test.js` covers each case against a real local repository.

| Endpoint                          | Purpose                                 |
| --------------------------------- | --------------------------------------- |
| `POST /api/plugins/check-updates` | What is new in each plugin's repository |
| `POST /api/plugins/update`        | Fast-forward one plugin (`{ name }`)    |
| `POST /api/plugins/install`       | Clone a GitHub repository (`{ url }`)   |

## Mode scoping

Plugin tools are subject to the same per-mode configuration as built-in ones,
and they are not available in Pi.

Plugin slash commands resolve from a **mode-scoped snapshot** with deliberately
no fallback to the global registry. A plugin installed but not activated for the
calling mode must not be reachable by typing its command — that fallback would
be a per-mode isolation hole.

## Slash commands

A command in a plugin's `commands` map runs its tool with the text typed after
the command, placed in one argument of the tool's JSON schema:

1. the only required string property, when exactly one is required;
2. otherwise the first string property, in declaration order;
3. otherwise a property named `input`.

With nothing typed after the command, the tool gets no arguments. If the chosen
argument is required, the command is refused with an error instead. When a
tool has several optional strings, declare the main one first: the humaniser
plugin's `text` comes before `voice_sample`, so `/humanise some text` fills
`text`.

Before this rule existed, every plugin command failed with "Unsupported slash
command", because only native tools had an argument mapping.

## Routing rules

A plugin tool may export `rule`, one sentence that says when the model must call it. Dive gathers the rules of the enabled plugin tools under "MANDATORY TOOL ROUTING", ahead of the general tool rules (`pluginRoutingRulesText` in `routes/chat.js`); for Ollama, whose tool prompt the client builds, the server adds them to the system message. Rules stay out of the tool schema sent to the model server. `test/plugin_rules.test.js` covers loading and the snapshot.

The gallery-dl and yt-dlp plugins carry one each. Without them gemma E2B, asked to "descarga esta imagen https://…", answered with links and refused the gallery tool every time the user insisted.

## Confirmation

A plugin tool can require confirmation. `skillRequiresShellConfirmation` honours
that alongside `shell_command` and custom shell tools, so a plugin that shells
out gets the same gate as the built-in path.

Plugin tools are **not** eligible for the composer launcher; that allowlist is
fixed and built-in only.

## Questions and passing a request on

`context.askUser({ title, message, options })` puts a question to the user while the tool runs, in the approval dialog but without its time limit (`askUserToChoose` in `routes/chat.js`). `context.handOver(name, args)` has Dive run another plugin's tool as soon as this one has answered, as a step of its own and with its own approval. It works once per call, so two tools cannot send a request round in circles.

Neither is left to the model, because a small one passed questions on wrongly or not at all, said that a video had been downloaded when it had only been told which tool does that, and has no tools to call after a typed command. A download that goes on in the background has neither.

The yt-dlp and gallery-dl plugins use both. When a site refuses visitors, the user is asked in which browser they are signed in to it. An address with only photos goes from yt-dlp to gallery-dl, and one with only a video the other way. `test/tool_question.test.js` covers the questions and the hand-over.
