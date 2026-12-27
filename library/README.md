# Local Library Research

This folder contains the offline indexing and search layer for Dive.
It reads configured EPUB, TXT, and Markdown sources, builds a SQLite database
in `~/dive/library.sqlite`, and can inject the most relevant passages
into Ollama chats when Local Library Research is enabled in settings. The
default Books source indexes Calibre EPUB files only; note folders can still
index `.md` and `.txt` files.

Passage text is stored compressed. Semantic vector search is the recommended
default, together with the word index, which makes the database about a tenth
larger. How the two are combined is described in
[docs/library.md](../docs/library.md#how-a-question-is-searched).

## Source Safety

The indexer only reads source files. It does not edit, convert, rename, or
delete files in your books or notes folders. EPUBs are opened read-only and
parsed in memory. All generated data is written under `~/dive/`.
Interrupted index jobs are recorded in `~/dive/library-index-job.json`
so the desktop app can resume a running job after reopening. Pressing Pause in
the app marks the job as paused and prevents automatic resume.
Embedding failures, skipped documents, and file-level index errors are written
to `~/dive/library-index-errors.jsonl` for later inspection.

## Setup

1. Keep DRM-free EPUB books in your normal books folder, for example `~/Libros`.
2. Open `~/dive/library-config.json` after the first run and set your
   source paths. Leave any unused source path empty.
3. Run:

```bash
npm run library:index
```

Search from the terminal:

```bash
npm run library:search -- "your question"
```

Keep the index updated while you work:

```bash
npm run library:watch
```

## EPUB Handling

EPUB ingestion follows `META-INF/container.xml`, the OPF manifest, and the OPF
spine reading order. Adjacent Calibre `metadata.opf` files are used only as a
fallback for title and author metadata, never as indexed content. Cover images,
standalone metadata files, PDFs, and image assets are ignored. DRM-protected
EPUBs, image-only comics, and fixed-layout books with too little extractable
text are reported under `skippedDocuments`.

## sqlite-vec

Semantic vector search is optional but recommended for large personal libraries.
To enable it, install sqlite-vec, set `embedding.enabled` to `true`, and set
`embedding.sqliteVecExtensionPath` in `~/dive/library-config.json`.
The indexer stores embeddings with your configured Ollama embedding model and
uses sqlite-vec when the extension is available.

The word index is on unless `search.keywordEnabled` is `false`. Names and rare
terms are found much better with it. Dive builds it in the background from the
passages it already has, corrects the chapter names that earlier versions gave
them and adds the text that those versions cut off.

## Chat Integration

In Ollama settings, enable Local Library Research. Each Ollama prompt will search
the local database, select a small number of relevant passages, and insert them
as a temporary system context for that request.
