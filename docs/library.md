# The library

Dive can index your own documents and use them to ground answers. Everything
stays on your machine: the index is a local SQLite database, and the embedding
backend is whichever local or cloud model you have configured.

Implemented in [`library/`](../library) — `store.js` (database and index),
`retrieval.js` (the search), `words.js` (how words are compared), `passages.js`
(how text is cut), `indexer.js` (the crawl), `epub.js` (EPUB extraction),
`search.js` (CLI).

## What gets indexed

You configure source folders, each with a type and an extension filter. EPUB and
plain text are the primary formats; HTML is handled inside EPUB containers.

Configuration lives in `library-config.json`. Indexing state and per-file errors
are recorded separately so a failed file is visible rather than silently absent:

- `library-index-job.json` — progress of the current or last run
- `library-index-errors.jsonl` — one line per file that failed

## Storage

A SQLite database with the official `sqlite-vec` extension, shipped per platform
(`vec0.dylib`, `vec0.so`, `vec0.dll`). Vectors live alongside the text, so there
is no external vector service and nothing to run.

Documents are split into passages of whole paragraphs. A passage is never longer
than the embedding model reads (`documentMaxChars`, 1,200 characters for most
models): anything beyond that would be in no vector. A paragraph that is longer
is cut between sentences. Nothing is lost or repeated, except that index and
bibliography pages are left out. Embedding failures are retried three times with
backoff (`EMBEDDING_RETRY_ATTEMPTS`), and a text the model finds too long is
shortened instead of skipped.

Every passage carries the name of its chapter, which is shown with the source
and can be searched for. An EPUB's own table of contents gives the names, and a
heading inside a chapter names what follows it. In a book without a usable table
of contents, and in notes, the headings and numbered titles ("Chapter 3") are
all there is. A line in capitals names nothing, because it is more often a
dedication or a sign on a wall than a title, and neither does a name that would
cover four fifths of a book. The rules are in `chapters.js`.

Next to the vectors there is a word index, `library_words`. It holds the words
of every passage without accents or endings, so that "religión" also finds
"religiones". Dive fills it by itself: when the app starts, or when the setting
is switched on, the passages it lacks are added in the background. Earlier
versions kept the whole text a second time for this and advised leaving it off,
so settings saved by one of them have it switched on once. Switched off again,
it stays off.

Dive brings its own SQLite on Apple Silicon and uses the installed one
elsewhere. With one older than 3.43 the index also has to keep the words it is
given, and the database grows to two or three times its size, not by a tenth.

A library indexed by an earlier version keeps its passages and does not have to
be indexed again. New and changed books get the new ones, and so does a book
whose passages are too long for the embedding model, as long as it has no
vectors yet. The names of the chapters are not part of the vectors, so Dive
corrects those of the books it already has in the background: once, in about a
quarter of a second for each book. A book whose file is not there keeps its
names until a later start.

Chunking parameters are configurable, and old saved configs carrying superseded
defaults are migrated rather than honoured — see `normalizeChatIntegration` in
`store.js`.

## How a question is searched

The question and the books may be in different languages. `retrieval.js` takes
these steps:

1. **Languages.** The model that will answer puts the question into the main
   languages of the library: those with at least 3% of the passages, three at
   most. A follow-up such as "and of religion?" or "what else does this book
   say?" is first written out in full. A version that comes back in the wrong
   language is asked for again. The words the reader typed are always searched
   for, whatever the model makes of them; only a mistyped word that is in no
   passage gives way to the model's spelling. A question that mixes languages
   ("what does it mean que Dios ha muerto?") is searched for as the model puts
   it into each of them. If the model fails or takes more than a minute, the
   question is searched as it is. In Pi mode a second, short-lived Pi does
   this, so that it does not become part of the conversation.
2. **Names.** Authors and titles that the question mentions are recognised, also
   when they are misspelt. An ordinary word is not taken for a surname: "the
   death of the author" is not about "Various Authors". A name typed without its
   capital is still recognised when it stays the same in the other language:
   "que dice eco de la novela" is "what does Eco say about the novel".
3. **Search.** The library is searched by meaning and by words, in each of those
   languages. Books by or about somebody the question names, and books it names,
   are searched once more, for the subject alone: in a book by Jung, "Jung" says
   nothing about fascism.
4. **Evidence.** Every candidate is scored on the same signals: where it came in
   those lists, how close it is in meaning, how many of the question's words it
   has (rare ones count for more), whether it says the subject as the question
   does ("will to power" is more than "will" and "power"), whether its book is
   by or about the person, and whether it reads like a list of names instead of
   prose.
5. **Second reading.** The best 40 are read again in short stretches. The stored
   vector of a long passage only covers its beginning and its end.
6. **Selection.** Repeated text is dropped, and a book that already has passages
   gives way to another one that is almost as good.

What the question puts between quotation marks is also looked for word for word,
in each language as its version of the question has it: "God is dead" and «Dios
ha muerto». The passages that say it come first when the question asks for little
else ("who said ...?"); in a longer question they are only a part of it. A title
between quotation marks is the book, not a quotation.

A question about a whole book ("what is _The Road_ about?") is answered from
that book first, and from other books that speak of it by its title and author.
Its short title is enough: "Marilyn" finds "Marilyn: A Biography". A title that
is also an everyday word has to be written as a title: "what is Nausea about?"
is about the novel, "what is nausea?" may not be. An author named with one of
their books only says which book is meant: "summarise _The Road_ by McCarthy" does
not bring in his other novels.

A message of more than 600 characters is taken to hold a text that was pasted or
attached. The model is shown both ends of it and says what the reader asks and
what the text is about, and that is searched for. Passages that are in the text
word for word come first, so "who wrote this?" is answered when the book is in
the library.

Nothing in it knows about particular words, authors or books. How much each
signal counts was set on several hundred questions in English and Spanish and
checked on others.

While the embedding server does not answer, the same steps are done by words
only. A library without semantic vectors is searched in a simpler way, and that
is what the search sliders in the settings are for.

## Using it in chat

Two ways, and they are treated differently on failure.

**Ambient context.** Turn library search on for a mode. Relevant passages are
retrieved and added to the prompt automatically. This is best-effort: if
retrieval fails, the turn still runs and the response reports `libraryError`.

**`/db`.** Forces database-only retrieval. Because you asked for it by name, a
failure is a failure — `/api/pi` returns **502** rather than answering from the
model's own knowledge. An ungrounded answer that looks grounded is worse than an
error.

Retrieved passages are shown as source pills on the answer and survive a reload.

The answer is in the language of the question. A name or a title in another
language does not decide it: "resúmeme _The Road_" is answered in Spanish.

## Settings

Per mode, so Cloud can search your library while llama.cpp does not. Configured
through `/api/library/settings`; search behaviour and limits through
`/api/library/config`.

Passage count and context size are clamped server-side — a client cannot ask for
an unbounded amount of context.

## Indexing workflow

| Step                                 | Endpoint                           |
| ------------------------------------ | ---------------------------------- |
| Check the setup before committing    | `POST /api/library/preflight`      |
| Estimate size and time               | `POST /api/library/estimate`       |
| Verify the embedding backend answers | `GET /api/library/embedding-check` |
| Start                                | `POST /api/library/index`          |
| Watch progress                       | `GET /api/library/status`          |
| Inspect failures                     | `GET /api/library/index/errors`    |
| Cancel                               | `POST /api/library/index/cancel`   |

Indexing is resumable. Cancelling does not discard what has already been
embedded.

## Command line

```bash
npm run library:index     # index configured sources
npm run library:status    # show progress
npm run library:watch     # watch for changes and reindex
npm run library:search    # query from the terminal
```

Useful for indexing a large collection without keeping the window open.

## Privacy

The index never leaves your machine. The one thing that does leave is whatever
your **embedding backend** sees — if you have configured a cloud embedding model,
the chunks being embedded are sent to that provider. Use a local embedding model
if that matters to you.
