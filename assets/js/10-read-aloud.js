// READ ALOUD
//
// A section of its own beside the chat modes: a link, a document or pasted text
// goes in, and a voice on this Mac reads it. The server cuts the text into
// passages and speaks them one at a time (routes/read-aloud.js); this file
// shows the text, plays the passages one after another without a gap, marks the
// one being read, and remembers the place.

const RA_SPEEDS = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const RA_LANGUAGE_NAMES = {
  english: "English",
  spanish: "Spanish",
  french: "French",
  portuguese: "Portuguese",
  italian: "Italian",
  german: "German",
  russian: "Russian",
  chinese: "Chinese",
  japanese: "Japanese",
  korean: "Korean",
};

const ra = {
  open: false,
  info: null, // what the server says: status, settings, voices
  readings: [],
  reading: null,
  index: 0,
  playing: false,
  waiting: false,
  opening: 0, // counts openings, so a slow one cannot replace a later one
  follow: true,
  retries: 0,
  setupTimer: null,
  // Two players take turns: one sounds while the other loads what follows.
  players: [],
  active: 0,
};

const raEl = (id) => document.getElementById(id);

async function raRequest(path, options = {}) {
  const init = { ...options };
  if (init.json !== undefined) {
    init.method = init.method || "POST";
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(init.json);
    delete init.json;
  }
  const res = await fetch(apiUrl(`/api/read-aloud/${path}`), init);
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    // These messages are written for the person reading them.
    throw new Error(data?.error || `Dive answered with error ${res.status}.`);
  }
  return data;
}

function raClock(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = String(total % 60).padStart(2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}`
    : `${minutes}:${rest}`;
}

function raLength(seconds) {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

function raHost(source) {
  try {
    return new URL(source).hostname.replace(/^www\./, "");
  } catch {
    return source;
  }
}

// ---- The section ---------------------------------------------------------------

function openReadAloud() {
  if (ra.open) return;
  ra.open = true;
  document.documentElement.setAttribute("data-section", "read-aloud");
  raEl("btnReadAloud")?.setAttribute("aria-pressed", "true");
  raRefresh();
  if (!ra.reading) raEl("raInput")?.focus();
}

function closeReadAloud() {
  if (!ra.open) return;
  ra.open = false;
  document.documentElement.removeAttribute("data-section");
  raEl("btnReadAloud")?.setAttribute("aria-pressed", "false");
}

async function raRefresh() {
  try {
    const [info, list] = await Promise.all([
      raRequest("status"),
      raRequest("readings"),
    ]);
    ra.info = info;
    ra.readings = list.readings;
  } catch (error) {
    raNotice(error.message, true);
    return;
  }
  raRenderSetup();
  raRenderReadings();
  raRenderVoices();
}

function raNotice(message, isError = false) {
  const box = raEl("raNotice");
  if (!box) return;
  box.textContent = message || "";
  box.hidden = !message;
  box.classList.toggle("error", isError);
}

function raRenderSetup() {
  const { status, voices } = ra.info;
  const box = raEl("raSetup");
  const usable = status.ready && voices.length > 0;
  box.hidden = usable;
  raEl("raStart").disabled = !usable;
  if (usable) return;
  // Asked for first: without a recording the installation is of no use.
  if (status.supported && !voices.length && !status.setup.running) {
    raEl("raSetupText").textContent =
      "Read Aloud speaks like a recording you give it, and there is none yet. Put a .wav of 5 to 15 seconds of one person speaking, and a .txt with the same name holding the words they say, in the folder models/voices of your home folder. Have one for each language you listen to, and use only recordings of people who agreed to it. Then open this page again.";
    raEl("raSetupBtn").hidden = true;
    return;
  }
  const { running, step, error } = status.setup;
  const missing = [
    status.engine ? "" : "a voice engine (about 500 MB)",
    status.model ? "" : "the voice itself, Qwen3-TTS (2.9 GB)",
  ]
    .filter(Boolean)
    .join(" and ");
  raEl("raSetupText").textContent = running
    ? `${step} You can leave this page.`
    : error
      ? `The installation stopped: ${error}`
      : `To read aloud, Dive needs to install ${missing}. This is done once, and after that everything stays on this Mac.`;
  raEl("raSetupBtn").hidden = running;
  raEl("raSetupBtn").textContent = error ? "TRY AGAIN" : "INSTALL";
  clearTimeout(ra.setupTimer);
  if (running) ra.setupTimer = setTimeout(raRefresh, 2000);
}

function raReadingRow(item) {
  const row = document.createElement("div");
  row.className = "ra-item";
  row.classList.toggle("active", item.id === ra.reading?.id);
  const main = document.createElement("button");
  main.type = "button";
  main.className = "ra-item-main";
  const title = document.createElement("span");
  title.className = "ra-item-title";
  title.textContent = item.title;
  const detail = document.createElement("span");
  detail.className = "ra-item-detail";
  const done = item.finished ? 1 : item.position / Math.max(1, item.segments);
  const left = item.finished
    ? "finished"
    : item.position > 0
      ? `${raLength(item.seconds * (1 - done))} left`
      : raLength(item.seconds);
  detail.textContent = [item.kind === "text" ? "" : raHost(item.source), left]
    .filter(Boolean)
    .join(" · ");
  main.append(title, detail);
  main.addEventListener("click", () => raOpenReading(item.id, { play: false }));
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "ra-item-delete";
  remove.textContent = "×";
  remove.title = "Delete this reading";
  remove.setAttribute("aria-label", `Delete ${item.title}`);
  remove.addEventListener("click", () => raDelete(item));
  row.append(main, remove);
  return row;
}

function raRenderReadings() {
  for (const id of ["raReadings", "sideReadingsList"]) {
    const list = raEl(id);
    if (!list) continue;
    list.replaceChildren(...ra.readings.map(raReadingRow));
    if (!ra.readings.length) {
      const empty = document.createElement("div");
      empty.className = "side-recent-empty";
      empty.textContent = "Nothing read yet";
      list.append(empty);
    }
  }
}

async function raDelete(item) {
  const sure = await appConfirm(`Delete "${item.title}"?`, "Read Aloud", {
    danger: true,
    confirmLabel: "Delete",
  });
  if (!sure) return;
  if (ra.reading?.id === item.id) raShowHome();
  try {
    await raRequest(`readings/${item.id}`, { method: "DELETE" });
  } catch (error) {
    raNotice(error.message, true);
  }
  raRefresh();
}

// ---- Something new to read -------------------------------------------------------

async function raAdd(request, label) {
  openReadAloud();
  raShowHome();
  const turn = (ra.opening += 1);
  raEl("raStart").disabled = true;
  raNotice(label);
  try {
    const { reading } = await request();
    if (turn !== ra.opening) return;
    raNotice("");
    raEl("raInput").value = "";
    raShowReading(reading);
    raPlay();
    raRefresh();
  } catch (error) {
    if (turn === ra.opening) raNotice(error.message, true);
  } finally {
    raEl("raStart").disabled = ra.info ? !ra.info.status.ready : false;
  }
}

function raStartInput() {
  const input = raEl("raInput").value.trim();
  if (!input) {
    raNotice("Paste a link or some text first.", true);
    raEl("raInput").focus();
    return;
  }
  const isLink = !/\s/.test(input) && /^(https?:\/\/|www\.)/i.test(input);
  raAdd(
    () => raRequest("readings", { json: { input } }),
    isLink ? `Opening ${raHost(input)}…` : "Preparing the text…",
  );
}

function raReadFile(file) {
  if (!file) return;
  raAdd(() => {
    const body = new FormData();
    body.append("file", file);
    return raRequest("readings", { method: "POST", body });
  }, `Opening ${file.name}…`);
}

// The READ button under an answer in the chat.
function readAloudText(text, title) {
  raAdd(
    () => raRequest("readings", { json: { input: text, title } }),
    "Preparing the text…",
  );
}

// What the read_aloud tool asks for. Every window hears of it: a new reading is
// for the one that is waiting for the answer, the rest for the one that plays.
async function readAloudFromTool({ action, id }) {
  if (action === "pause" || action === "stop") {
    if (ra.playing) raPause();
    return;
  }
  if (!isGenerationActive()) return;
  if (action === "resume") {
    raPlay();
    return;
  }
  openReadAloud();
  if (action === "read") await raOpenReading(id, { play: true });
}

async function raOpenReading(id, { play }) {
  if (ra.reading?.id === id) {
    raShowReading(ra.reading, ra.index);
    if (play) raPlay();
    return;
  }
  const turn = (ra.opening += 1);
  try {
    const { reading } = await raRequest(`readings/${id}`);
    if (turn !== ra.opening) return;
    raNotice("");
    raShowReading(reading);
    if (play) raPlay();
    raRefresh();
  } catch (error) {
    raNotice(error.message, true);
  }
}

// ---- The text being read -----------------------------------------------------------

function raShowHome() {
  raPause();
  ra.reading = null;
  raEl("raHome").hidden = false;
  raEl("raReader").hidden = true;
  raRenderReadings();
}

function raShowReading(reading, index) {
  const same = ra.reading === reading;
  if (!same) raPause();
  ra.reading = reading;
  ra.index = index ?? (reading.finished ? 0 : reading.position);
  ra.follow = true;
  ra.retries = 0;
  raEl("raHome").hidden = true;
  raEl("raReader").hidden = false;
  raEl("raTitle").textContent = reading.title;
  // A pasted text is named after its first words, which come right below.
  raEl("raTitle").hidden =
    reading.kind === "text" &&
    reading.blocks[0].text.startsWith(reading.title.replace(/…$/, ""));
  const source = raEl("raSource");
  const isLink = /^https?:/.test(reading.source);
  source.hidden = !reading.source;
  source.textContent = isLink ? raHost(reading.source) : reading.source;
  if (isLink) source.href = reading.source;
  else source.removeAttribute("href");
  if (!same) {
    raRenderText();
    raRenderContents();
  }
  raRenderVoices();
  raMark();
  raUpdatePlayer();
}

function raRenderText() {
  const { blocks, segments, title } = ra.reading;
  const body = document.createDocumentFragment();
  let at = 0;
  blocks.forEach((block, index) => {
    const el = document.createElement(block.type === "heading" ? "h3" : "p");
    for (; at < segments.length && segments[at].block === index; at += 1) {
      const passage = document.createElement("span");
      passage.className = "ra-passage";
      passage.dataset.index = at;
      passage.textContent = segments[at].text;
      el.append(passage, " ");
    }
    // The title already stands above the text; it is still read out.
    if (index === 0 && block.text === title && blocks.length > 1) {
      el.className = "ra-same-title";
    }
    body.append(el);
  });
  raEl("raText").replaceChildren(body);
}

function raRenderContents() {
  const select = raEl("raContents");
  const { blocks, segments } = ra.reading;
  const headings = [];
  segments.forEach((segment, index) => {
    if (segments[index - 1]?.block === segment.block) return;
    if (blocks[segment.block].type === "heading") {
      headings.push({ index, text: blocks[segment.block].text });
    }
  });
  const useful = headings.length > 2;
  select.classList.toggle("mode-hidden", !useful);
  select.replaceChildren(
    new Option("Contents", ""),
    ...headings.map(({ index, text }) => new Option(text.slice(0, 70), index)),
  );
  refreshCustomSelectUi(select);
}

function raMark() {
  const box = raEl("raText");
  box.querySelector(".ra-passage.now")?.classList.remove("now");
  const now = box.querySelector(`.ra-passage[data-index="${ra.index}"]`);
  if (!now) return;
  now.classList.add("now");
  if (ra.follow) raScrollToNow();
}

function raScrollToNow() {
  const now = raEl("raText").querySelector(".ra-passage.now");
  if (!now) return;
  const page = raEl("raPage");
  const place = now.getBoundingClientRect();
  const frame = page.getBoundingClientRect();
  const top = place.top - frame.top;
  // Only when the passage leaves the comfortable part of the page.
  if (top > frame.height * 0.12 && top + place.height < frame.height * 0.7) {
    return;
  }
  // A long way is jumped, not scrolled through.
  const near = Math.abs(top) < frame.height * 2;
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  page.scrollTo({
    top: page.scrollTop + top - frame.height * 0.28,
    behavior: near && !still ? "smooth" : "auto",
  });
}

// ---- Playing -----------------------------------------------------------------------

function raCreatePlayers() {
  if (ra.players.length) return;
  for (let i = 0; i < 2; i += 1) {
    const audio = new Audio();
    audio.preload = "auto";
    audio.addEventListener("ended", () => i === ra.active && raNext());
    audio.addEventListener("error", () => i === ra.active && raFailed());
    audio.addEventListener("playing", () => {
      if (i !== ra.active) return;
      ra.retries = 0;
      raWaiting(false);
      raPreload();
    });
    audio.addEventListener("waiting", () => i === ra.active && raWaiting(true));
    audio.addEventListener(
      "timeupdate",
      () => i === ra.active && raUpdateTimes(),
    );
    ra.players.push(audio);
  }
}

const raSpeed = () => ra.info?.settings.speed || 1;

function raSoundUrl(index, ahead) {
  const { id, voice } = ra.reading;
  const query = new URLSearchParams({ voice });
  if (ahead) query.set("ahead", "1");
  return apiUrl(`/api/read-aloud/readings/${id}/sound/${index}?${query}`);
}

function raLoad(player, index, ahead) {
  const { id, voice } = ra.reading;
  player.dataset.key = `${id}/${voice}/${index}`;
  player.src = raSoundUrl(index, ahead);
  player.playbackRate = raSpeed();
  player.defaultPlaybackRate = raSpeed();
}

const raHolds = (player, index) =>
  player.dataset.key === `${ra.reading.id}/${ra.reading.voice}/${index}` &&
  !player.error;

function raPreload() {
  const next = ra.index + 1;
  if (!ra.reading || next >= ra.reading.segments.length) return;
  const other = ra.players[1 - ra.active];
  if (!raHolds(other, next)) raLoad(other, next, true);
}

async function raPlay() {
  if (!ra.reading) return;
  raCreatePlayers();
  ra.playing = true;
  const current = ra.players[ra.active];
  const other = ra.players[1 - ra.active];
  let player = current;
  if (!raHolds(current, ra.index) || current.ended) {
    if (raHolds(other, ra.index)) {
      ra.active = 1 - ra.active;
      player = other;
      current.pause();
      // Told so it stays ahead of the new place.
      raTellPlace();
    } else {
      raLoad(current, ra.index, false);
    }
  }
  player.playbackRate = raSpeed();
  raWaiting(player.readyState < 3);
  raUpdatePlayer();
  try {
    await player.play();
  } catch (error) {
    if (error.name === "NotAllowedError") {
      ra.playing = false;
      raUpdatePlayer();
    }
    // An interrupted start or a failed load is handled where it happened.
  }
}

function raPause() {
  ra.playing = false;
  for (const player of ra.players) player.pause();
  raWaiting(false);
  raUpdatePlayer();
  if (ra.reading) raTellPlace();
}

function raToggle() {
  if (ra.playing) raPause();
  else raPlay();
}

function raGoTo(index, { play = ra.playing } = {}) {
  if (!ra.reading) return;
  const last = ra.reading.segments.length - 1;
  ra.index = Math.min(Math.max(0, index), last);
  for (const player of ra.players) player.pause();
  const holder = ra.players.find((player) => raHolds(player, ra.index));
  if (holder && holder.seekable.length) holder.currentTime = 0;
  raMark();
  raUpdatePlayer();
  if (play) raPlay();
  raTellPlace();
}

function raNext() {
  if (!ra.reading) return;
  const { segments } = ra.reading;
  // Now its real length is known.
  const heard = ra.players[ra.active].currentTime;
  if (heard > 0) segments[ra.index].seconds = heard;
  if (ra.index + 1 >= segments.length) {
    ra.playing = false;
    ra.index = 0;
    raTellPlace(true);
    raMark();
    raUpdatePlayer();
    return;
  }
  ra.index += 1;
  raMark();
  raPlay();
}

// Back goes to the start of the passage first, like any player.
function raBack() {
  const player = ra.players[ra.active];
  const intoIt = player && raHolds(player, ra.index) && player.currentTime > 2;
  raGoTo(intoIt ? ra.index : ra.index - 1);
}

async function raFailed() {
  if (!ra.reading) return;
  const player = ra.players[ra.active];
  delete player.dataset.key;
  if (!ra.playing) return;
  if (ra.retries < 2) {
    ra.retries += 1;
    raWaiting(true);
    setTimeout(() => ra.playing && raPlay(), 600);
    return;
  }
  ra.playing = false;
  raWaiting(false);
  raUpdatePlayer();
  let reason = "The voice stopped. Press play to try again.";
  try {
    const res = await fetch(raSoundUrl(ra.index, false));
    if (!res.ok) reason = (await res.json()).error || reason;
    else res.body?.cancel();
  } catch {
    reason = "Dive's server is not answering.";
  }
  raEl("raStatus").textContent = reason;
}

// The place is sent a moment later, so that skipping through a text sends only
// the last one. What is sent belongs to the moment it was asked for: by then
// another text may be playing.
let raPlacePending = null;
function raTellPlace(finished = false) {
  const { reading, index, playing: listening } = ra;
  if (!reading) return;
  reading.position = index;
  reading.finished = finished;
  const item = ra.readings.find(({ id }) => id === reading.id);
  if (item) Object.assign(item, { position: index, finished });
  raRenderReadings();
  if (raPlacePending && raPlacePending.id !== reading.id) raSendPlace();
  clearTimeout(raPlacePending?.timer);
  raPlacePending = {
    id: reading.id,
    place: { position: index, finished, listening },
    timer: setTimeout(raSendPlace, 300),
  };
}

function raSendPlace() {
  if (!raPlacePending) return;
  const { id, place, timer } = raPlacePending;
  clearTimeout(timer);
  raPlacePending = null;
  raRequest(`readings/${id}`, { json: place }).catch(() => {});
}

async function raChooseVoice(voice) {
  if (!ra.reading || voice === ra.reading.voice) return;
  const { playing, index } = ra;
  raPause();
  clearTimeout(raPlacePending?.timer);
  raPlacePending = null;
  try {
    const { reading } = await raRequest(`readings/${ra.reading.id}`, {
      json: { voice, position: index },
    });
    Object.assign(ra.reading, { voice, segments: reading.segments });
    // The next text in this language begins with the voice chosen last.
    ra.info = await raRequest("settings", {
      json: {
        voices: { ...ra.info.settings.voices, [reading.language]: voice },
      },
    });
  } catch (error) {
    raEl("raStatus").textContent = error.message;
  }
  raUpdatePlayer();
  if (playing) raPlay();
}

function raChooseSpeed(speed) {
  if (!ra.info) return;
  ra.info.settings.speed = speed;
  for (const player of ra.players) {
    player.playbackRate = speed;
    player.defaultPlaybackRate = speed;
  }
  raUpdateTimes();
  raRequest("settings", { json: { speed } }).catch(() => {});
}

// ---- The player bar ------------------------------------------------------------------

function raWaiting(waiting) {
  ra.waiting = waiting && ra.playing;
  const status = raEl("raStatus");
  if (status) status.textContent = ra.waiting ? "Preparing the voice…" : "";
  raEl("raPlay")?.classList.toggle("waiting", ra.waiting);
}

function raElapsed() {
  const { segments } = ra.reading;
  let before = 0;
  for (let i = 0; i < ra.index; i += 1) before += segments[i].seconds;
  const player = ra.players[ra.active];
  const within =
    player && raHolds(player, ra.index) && !player.ended
      ? player.currentTime
      : 0;
  return before + Math.min(within, segments[ra.index].seconds);
}

function raUpdateTimes() {
  if (!ra.reading) return;
  const total = ra.reading.segments.reduce((sum, s) => sum + s.seconds, 0);
  const elapsed = raElapsed();
  raEl("raElapsed").textContent = raClock(elapsed / raSpeed());
  raEl("raLeft").textContent = `-${raClock((total - elapsed) / raSpeed())}`;
  const bar = raEl("raSeek");
  if (!bar.matches(":active")) {
    bar.value = total ? Math.round((elapsed / total) * 1000) : 0;
  }
  bar.style.setProperty("--ra-done", `${bar.value / 10}%`);
}

function raUpdatePlayer() {
  const button = raEl("raPlay");
  if (!button) return;
  button.setAttribute("aria-label", ra.playing ? "Pause" : "Play");
  button.title = ra.playing ? "Pause (space)" : "Play (space)";
  button.classList.toggle("playing", ra.playing);
  raEl("btnReadAloud")?.classList.toggle("sounding", ra.playing);
  if (!ra.reading) return;
  raUpdateTimes();
  if (
    "mediaSession" in navigator &&
    typeof window.MediaMetadata === "function"
  ) {
    navigator.mediaSession.metadata = new window.MediaMetadata({
      title: ra.reading.title,
      artist: raHost(ra.reading.source || "Dive"),
    });
    navigator.mediaSession.playbackState = ra.playing ? "playing" : "paused";
  }
}

function raSeekTo(fraction) {
  const { segments } = ra.reading;
  const total = segments.reduce((sum, s) => sum + s.seconds, 0);
  let left = fraction * total;
  let index = 0;
  while (index < segments.length - 1 && left > segments[index].seconds) {
    left -= segments[index].seconds;
    index += 1;
  }
  ra.follow = true;
  raGoTo(index);
}

function raRenderVoices() {
  const select = raEl("raVoice");
  if (!ra.info || !ra.reading) return;
  const { language, voice } = ra.reading;
  // Those that speak the language natively first.
  const voices = [...ra.info.voices].sort(
    (a, b) => (b.language === language) - (a.language === language),
  );
  select.replaceChildren(
    ...voices.map(
      ({ id, language: own }) =>
        new Option(
          own === language ? id : `${id} · ${RA_LANGUAGE_NAMES[own]}`,
          id,
          false,
          id === voice,
        ),
    ),
  );
  refreshCustomSelectUi(select);
  const speed = raEl("raSpeed");
  speed.replaceChildren(
    ...RA_SPEEDS.map(
      (value) => new Option(`${value}×`, value, false, value === raSpeed()),
    ),
  );
  refreshCustomSelectUi(speed);
}

// ---- Wiring ----------------------------------------------------------------------------

function raOnKey(event) {
  if (!ra.open || !ra.reading || event.metaKey || event.ctrlKey) return;
  if (event.target.closest?.("input:not([type=range]), textarea, select")) {
    return;
  }
  if (settingsOpen || raEl("appDialogModal")?.classList.contains("open"))
    return;
  if (event.key === " ") {
    event.preventDefault();
    raToggle();
  } else if (event.key === "ArrowLeft") {
    event.preventDefault();
    raBack();
  } else if (event.key === "ArrowRight") {
    event.preventDefault();
    raGoTo(ra.index + 1);
  }
}

function initReadAloud() {
  if (!raEl("readAloud")) return;
  const on = (id, event, handler) => raEl(id)?.addEventListener(event, handler);
  on("btnReadAloud", "click", openReadAloud);
  // Any mode button leads back to the chat; the reading goes on.
  for (const { btnId } of MODE_DEFS) on(btnId, "click", closeReadAloud);
  on("raStart", "click", raStartInput);
  on("raSetupBtn", "click", async () => {
    try {
      await raRequest("setup", { method: "POST" });
    } catch (error) {
      raNotice(error.message, true);
    }
    raRefresh();
  });
  on("raChoose", "click", () => raEl("raFile").click());
  on("raFile", "change", (event) => {
    raReadFile(event.target.files[0]);
    event.target.value = "";
  });
  on("raInput", "keydown", (event) => {
    const input = event.target.value.trim();
    // Enter alone is enough for a link; in a text it begins a new line.
    const isLink = input && !/\s/.test(input);
    if (event.key === "Enter" && (isLink || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      raStartInput();
    }
  });
  for (const id of ["raNew", "sideReadingsNew"]) {
    on(id, "click", () => {
      raShowHome();
      raEl("raInput").focus();
    });
  }
  on("raPlay", "click", () => {
    ra.follow = true;
    raToggle();
  });
  on("raBack", "click", raBack);
  on("raForward", "click", () => raGoTo(ra.index + 1));
  on("raSeek", "change", (event) => raSeekTo(event.target.value / 1000));
  on("raSeek", "input", (event) =>
    event.target.style.setProperty("--ra-done", `${event.target.value / 10}%`),
  );
  on("raVoice", "change", (event) => raChooseVoice(event.target.value));
  on("raSpeed", "change", (event) => raChooseSpeed(Number(event.target.value)));
  on("raContents", "change", (event) => {
    if (event.target.value === "") return;
    ra.follow = true;
    raGoTo(Number(event.target.value));
    event.target.value = "";
    refreshCustomSelectUi(event.target);
  });
  on("raText", "click", (event) => {
    const passage = event.target.closest(".ra-passage");
    // Selecting words to copy is not a wish to jump there.
    if (!passage || String(getSelection())) return;
    ra.follow = true;
    raGoTo(Number(passage.dataset.index), { play: true });
  });
  // Scrolling away to look at something stops the page from being pulled back.
  for (const event of ["wheel", "touchmove"]) {
    raEl("raPage").addEventListener(event, () => (ra.follow = false), {
      passive: true,
    });
  }
  document.addEventListener("keydown", raOnKey);
  if ("mediaSession" in navigator) {
    const actions = {
      play: raPlay,
      pause: raPause,
      previoustrack: raBack,
      nexttrack: () => raGoTo(ra.index + 1),
    };
    for (const [action, handler] of Object.entries(actions)) {
      navigator.mediaSession.setActionHandler(action, handler);
    }
  }
  raUpdatePlayer();
  // Only a Mac with Apple silicon has the voice; elsewhere there is no button.
  raRequest("status")
    .then((info) => {
      ra.info = info;
      if (info.status.supported) {
        document.documentElement.setAttribute("data-read-aloud", "on");
      }
    })
    .catch(() => {});
}

document.addEventListener("DOMContentLoaded", initReadAloud);
