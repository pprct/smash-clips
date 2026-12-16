// Games and Players tabs in the sidebar, the "Now playing" bar and the games on the timeline.
// Anyone logged in can edit games (times, name, players, characters, winner) and the
// session's player list; every change saves by itself a moment later. The Games tab is
// read-only until "Edit games" unlocks the editing controls (filters, + Add game, the editor).
// Loaded before app.js; uses its helpers ($, el, fmt, api, main, session, ...) at run time.
"use strict";

const GAME_LEAD_IN = 2 + 10 / 60;  // "Clip game" starts this long before a game's start (= 1 s before the countdown's "3")
const GAME_TAIL = 9;     // ...and ends this long after "GAME!" (through the win-screen explosion)
const CLIP_LEAD = 5;     // a clip starting up to this long before a game's start belongs to it (games.py: CLIP_LEAD)
const MAX_PLAYERS = 4;

let gameMeta = { characters: [], roster: [] };  // all fighters + remembered player names
let editing = null;      // the game opened in the Games tab: { id, unlocked: {start, end} }
let gameFilter = "all";  // "all" | "needs" (no players yet) | "stats" (KOs/damage missing, Pro); edit mode only
// The open game stays listed while it's being filled in, even once it no longer matches the
// filter, but only if it matched when it was opened (or the filter was picked).
let filterKeepId = null;
let gamesEdit = false;   // "Edit games" on: the open game shows its editor, plus filters and + Add game
let nowGameId = null;    // the game on screen right now
let lastPaneScroll = 0;  // when the person last scrolled the Games list themselves

async function loadGameMeta() {
  try { gameMeta = await api("/api/meta"); } catch { return; }
  $("charList").replaceChildren(...gameMeta.characters.map((c) => el("option", { value: c })));
  renderPlayers();
}

const gameList = () => session?.games || [];
function withData(node, data) { Object.entries(data).forEach(([k, v]) => { node.dataset[k] = v; }); return node; }
const copy = (x) => JSON.parse(JSON.stringify(x));

function playerText(p) {
  const ch = p.character && p.random ? `🎲 ${p.character}` : p.character;  // 🎲: picked Random
  if (p.name && ch) return `${p.name} (${ch})`;
  return p.name || ch || "?";
}
// KOs, falls, self-destructs and damage dealt: read off the results screen by the uploader,
// fixable in edit mode. Pro-only while they're tried out.
const STAT_FIELDS = [["kos", "KOs", 99], ["falls", "Falls", 99], ["sds", "SDs", 99], ["damage", "Dmg %", 9999]];
const statPlayers = (g) => (g.players || []).filter((p) => p.name || p.character);
// A game with players where someone is missing KOs or damage.
const needsStats = (g) => statPlayers(g).length > 0 && statPlayers(g).some((p) => p.kos == null || p.damage == null);

function statsEditor(g, changed) {
  if (!isAdmin) return [];
  const ps = statPlayers(g);
  if (!ps.length) return [];
  const note = el("p", { className: "muted small stats-note" });
  const check = () => {  // every fall is someone's KO or a self-destruct
    const full = ps.every((p) => ["kos", "falls", "sds"].every((f) => Number.isInteger(p[f])));
    const sum = (f) => ps.reduce((s, p) => s + p[f], 0);
    note.textContent = full && sum("falls") !== sum("kos") + sum("sds")
      ? `Doesn't add up: ${sum("falls")} falls, but ${sum("kos")} KOs + ${sum("sds")} SDs.` : "";
  };
  const cell = (p, [field, label, max]) => {
    const input = el("input", { type: "number", min: "0", max: String(max), step: "1", inputMode: "numeric",
      value: p[field] ?? "", placeholder: "–", className: `stat-input${p[field] == null ? " missing" : ""}`,
      "aria-label": `${p.name || p.character} ${label}` });
    input.onchange = () => {
      const v = input.value.trim() === "" ? null : Math.round(Number(input.value));
      if (v != null && !(v >= 0 && v <= max)) { input.value = p[field] ?? ""; setSaveStatus(`${label} must be between 0 and ${max}.`, true); return; }
      if (v == null) delete p[field]; else p[field] = v;
      input.value = v ?? "";
      input.classList.toggle("missing", v == null);
      check();
      changed();
      refreshStatsChip();
    };
    return input;
  };
  check();
  return [el("div", { className: "edit-label", textContent: "KOs and damage" }),
    el("div", { className: "stats-grid" },
      el("span", {}), ...STAT_FIELDS.map(([, label]) => el("span", { className: "muted small stats-head", textContent: label })),
      ...ps.flatMap((p) => [el("span", { className: "stats-name", textContent: p.name || p.character }), ...STAT_FIELDS.map((f) => cell(p, f))])),
    note];
}
const teamNames = (g, team) => (g.players || []).filter((p) => p.team === team && (p.name || p.character)).map((p) => p.name || p.character).join(" & ");

// "Sam (Kirby) vs Mark (Pikachu)", "Sam & Ana vs Mark & Joe", with a trophy for the winner (plain-text places).
function matchupText(g) {
  // Rows not filled in yet (no name, no character) don't count.
  const ps = (g.players || []).map((p, i) => ({ p, i })).filter(({ p }) => p.name || p.character);
  if (!ps.length) return "";
  if (g.mode === "teams") {
    return ["red", "blue"].map((t) => (teamNames(g, t) || "?") + (g.winner?.team === t ? " 🏆" : "")).join(" vs ");
  }
  return ps.map(({ p, i }) => playerText(p) + (g.winner?.player === i ? " 🏆" : "")).join(g.mode === "ffa" ? " · " : " vs ");
}
// The same, with character icons in place of character names: "Sam [Kirby icon] 🏆 vs Mark [Pikachu icon]".
function charImg(p) {
  const img = el("img", { className: "char-ic", src: charIcon(p.character), alt: p.character,
    title: p.random ? `Picked Random, got ${p.character}` : p.character });
  img.onerror = () => img.replaceWith(el("span", { className: "muted", textContent: `(${p.character})` }));
  return img;
}
function playerNode(p, won = false) {
  const name = p.name || (p.character ? "" : "?");
  return el("span", { className: `mu-player${won ? " mu-won" : ""}`, title: won ? "Won" : "" },
    ...(name ? [el("span", { className: "mu-name", textContent: name })] : []), ...(p.character ? [charImg(p)] : []));
}
function matchup(g) {
  const ps = (g.players || []).map((p, i) => ({ p, i })).filter(({ p }) => p.name || p.character);
  if (!ps.length) return el("span", { className: "muted", textContent: "No players yet" });
  const sep = (t) => el("span", { className: "mu-sep", textContent: t });
  const brk = () => el("span", { className: "mu-break" });  // 4 players: two names per line
  const parts = [];
  if (g.mode === "teams") {
    ["red", "blue"].forEach((t, k) => {
      if (k && ps.length === 4) parts.push(brk());
      if (k) parts.push(sep("vs"));
      const team = ps.filter(({ p }) => p.team === t);
      if (!team.length) parts.push("?");
      team.forEach(({ p }, j) => { if (j) parts.push(sep("&")); parts.push(playerNode(p, g.winner?.team === t)); });
    });
  } else {
    ps.forEach(({ p, i }, k) => {
      if (k === 2 && ps.length === 4) parts.push(brk());
      else if (k) parts.push(sep(g.mode === "ffa" ? "·" : "vs"));
      parts.push(playerNode(p, g.winner?.player === i));
    });
  }
  return el("span", { className: "matchup" }, ...parts);
}
function winnerText(g) {
  if (g.winner?.team) return `${teamNames(g, g.winner.team) || "Team"} won`;
  if (g.winner?.player != null) return `${(g.players[g.winner.player] || {}).name || "?"} won`;
  return "";
}
function timesRange(g) {
  return `${g.start != null ? fmt(g.start, false) : "?"} – ${g.end != null ? fmt(g.end, false) : "?"}`;
}
function timesText(g) {  // the game's length; "?" until both ends are known
  return g.start != null && g.end != null ? fmt(g.end - g.start, false) : "length ?";
}

// ---------- which game is where ----------
// Each game's stretch of the video, in order: [lo, hi). A game without a start begins at the
// previous game's end; one without an end lasts until the next game. lead = how far before
// the start it counts; tail = how far after the end.
function gameWindows(lead = 0, tail = 0) {
  const list = [...gameList()].sort((a, b) => (a.start ?? a.end ?? 0) - (b.start ?? b.end ?? 0));
  const wins = [];
  let prevEnd = 0;
  list.forEach((g, i) => {
    wins.push({ g, number: i + 1, lo: Math.max(0, g.start != null ? g.start - lead : prevEnd),
                hi: g.end != null ? g.end + tail : null });
    if (g.end != null) prevEnd = g.end;
  });
  wins.forEach((w, i) => {
    const next = i + 1 < wins.length ? wins[i + 1].lo : Infinity;
    w.hi = w.hi == null ? next : Math.min(w.hi, Math.max(next, w.lo));
  });
  return wins;
}
// The session cut into back-to-back stretches for the player: each game from just before its
// countdown to after its win screen, and the stretches between games. Covers 0..len.
function viewSegments(len) {
  const segs = [];
  let at = 0;
  for (const w of gameWindows(GAME_LEAD_IN, GAME_TAIL)) {
    let lo = Math.max(at, w.lo);
    const hi = Math.min(len, w.hi);
    if (hi <= lo) continue;
    if (lo - at < 1) lo = at;  // no sliver of "between games"
    else segs.push({ kind: "between", lo: at, hi: lo });
    segs.push({ kind: "game", lo, hi, g: w.g, number: w.number });
    at = hi;
  }
  if (len - at >= 1 || !segs.length) segs.push({ kind: "between", lo: at, hi: Math.max(len, at) });
  else segs[segs.length - 1].hi = len;
  return segs;
}
// The game named under the player (‹ Game N ›) at time t: same segments as the timeline, so its
// lead-in and win screen count, and the Games tab's green number always matches the label.
function shownGame(t) {
  const seg = viewSegments(totalTime()).find((x) => x.lo <= t && t < x.hi);
  return seg && seg.kind === "game" ? seg : gameAtTime(t);
}
const gameNumber = (g) => gameWindows().find((w) => w.g.id === g.id)?.number ?? 0;
const gameName = (g) => g.name || `Game ${gameNumber(g)}`;

// The game a clip belongs to: the one it starts in (same rule as games.py: game_for).
function gameForClip(c) {
  let found = null;
  gameWindows(CLIP_LEAD).forEach((w) => { if (w.lo <= c.start && c.start < w.hi) found = w; });
  return found ? { game: found.g, number: found.number } : null;
}

// The game on screen at time t (from its start until just after its win screen).
function gameAtTime(t) {
  let found = null;
  gameWindows(0, GAME_TAIL).forEach((w) => { if (w.lo <= t && t < w.hi) found = w; });
  return found;
}

// ---------- the game on screen ----------
// A game the person picks (taps it, ‹ ›) is the game straight away: green number, label and
// timeline switch at once and stay put while the video catches up. Once the video is there
// (or after 8 s), everything simply follows what's playing again.
let picked = null;  // { id, t, at }
function pickGame(g, t) {
  picked = { id: g.id, t, at: Date.now() };
  main.currentTime = t;
  updateNowPlaying(true);
  refreshView(true);
}
function nowTime() {
  if (picked) {
    const t = main.currentTime;
    const w = shownGame(t);
    const arrived = w && w.g.id === picked.id && Math.abs(t - picked.t) < 3;
    const otherSeek = main.lastSeek !== picked.t;  // something else moved the video since
    if (!arrived && !otherSeek && Date.now() - picked.at < 8000) return picked.t;
    picked = null;
  }
  return main.currentTime;
}

function updateNowPlaying(force = false) {
  const hasGames = !!session && gameList().length > 0;
  $("npPrev").hidden = $("npNext").hidden = !hasGames;
  $("shareWrap").hidden = !session || clipMode;
  if (!hasGames) { $("npMatch").replaceChildren(); nowGameId = null; return; }
  const w = shownGame(nowTime());
  const id = w ? w.g.id : null;
  if (id === nowGameId && !force) return;
  nowGameId = id;
  $("npMatch").replaceChildren(...(w ? [matchup(w.g)] : []));
  document.querySelectorAll(".game-row").forEach((r) => r.classList.toggle("now", r.dataset.id === id));
  // Keep the Games list on the game on screen, unless the person is scrolling it themselves.
  const pane = $("gamesPane");
  const row = document.querySelector(`.game-row[data-id="${id}"]`);
  if (row && !pane.hidden && !editing && Date.now() - lastPaneScroll > 3000 && pane.scrollHeight > pane.clientHeight) {
    row.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
}

function jumpGame(dir) {
  const wins = gameWindows();
  const t = nowTime();
  const startOf = (w) => w.g.start ?? w.lo;
  let target;
  if (dir > 0) target = wins.find((w) => startOf(w) > t + 0.5);
  else {
    const cur = gameAtTime(t);
    if (cur && t - startOf(cur) > 3) target = cur;  // a few seconds in: back to this game's start first
    else {
      const from = cur ? startOf(cur) : t;            // otherwise the game before this one
      target = wins.filter((w) => startOf(w) < from - 0.5).pop();
    }
  }
  if (target) pickGame(target.g, startOf(target));
}

// ---------- saving: every change saves by itself, a moment later ----------
let saveTimer = null, saving = false, saveAgain = false;
let editGen = 0;  // goes up with every change, so a finished save knows if newer changes exist
let saveStatus = { text: "", isError: false };

function setSaveStatus(text, isError = false) {
  saveStatus = { text, isError };
  document.querySelectorAll(".save-status").forEach(paintStatus);
}
function paintStatus(node) {
  node.textContent = saveStatus.text;
  node.classList.toggle("error", saveStatus.isError);
  return node;
}

function scheduleSave(delay = 700) {
  editGen++;
  clearTimeout(saveTimer);
  setSaveStatus("Saving…");
  saveTimer = setTimeout(saveNow, delay);
}

// Problems that would make the server refuse the save: hold it and say what to fix.
function blockingProblem() {
  for (const g of gameList()) {
    if (g.start == null && g.end == null) return `${gameName(g)}: set a start or an end.`;
    const names = g.players.map((p) => (p.name || "").toLowerCase()).filter(Boolean);
    if (new Set(names).size < names.length) return `${gameName(g)}: the same player is in the game twice.`;
    const named = g.players.filter((p) => p.name || p.character);
    if (modeFor(g) === "teams" && named.length && new Set(named.map((p) => p.team)).size < 2) {
      return `${gameName(g)}: teams need players on both sides.`;
    }
  }
  return null;
}

async function saveNow() {
  if (saving) { saveAgain = true; return; }
  const problem = blockingProblem();
  if (problem) { setSaveStatus(`Not saved: ${problem}`, true); return; }
  saving = true;
  const gen = editGen;
  setSaveStatus("Saving…");
  try {
    const games = gameList().map((g) => { const c = copy(g); c.mode = modeFor(g); delete c.fourMode; return c; });
    const r = await api(`/api/sessions/${session.id}/games`, { method: "PUT",
      body: JSON.stringify({ version: session.games_version, games, players: session.players || [] }) });
    session.games_version = r.games_version;
    // The server may add names (anyone in a game is a session player). Take its list only if
    // nothing changed here while saving; otherwise the next save carries the newer local list.
    if (gen === editGen) session.players = r.players;
    setSaveStatus(gen === editGen ? "All changes saved" : "Saving…");
    renderClips();                // clips show their game's players/characters
    refreshPlayerLists();
    loadGameMeta();               // new names become suggestions everywhere
  } catch (e) {
    if (e.status === 409 && e.data) {  // someone else saved first: show theirs
      session.games = e.data.games;
      session.games_version = e.data.games_version;
      session.players = e.data.players || [];
      if (editing && !gameList().some((g) => g.id === editing.id)) editing = null;
      renderGames();
      renderPlayers();
      renderClips();
      setSaveStatus("Someone else changed this session just now; showing their version. Your last change wasn't saved.", true);
    } else {
      setSaveStatus(`Not saved: ${e.message}`, true);
    }
  } finally {
    saving = false;
    if (saveAgain) { saveAgain = false; saveNow(); }
  }
}

const newGameId = () => "g" + Math.random().toString(16).slice(2, 10);
const sessionPlayers = () => session?.players || [];
const findPlayer = (name) => sessionPlayers().find((n) => n.toLowerCase() === name.trim().toLowerCase());
// Same on-screen name? Ignores case, spaces and symbols, and the letters OCR mixes up with
// digits (O/0, l/I/1), like the uploader does.
const looseName = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]/g, "").replace(/o/g, "0").replace(/[li]/g, "1");
// Someone said who an on-screen name is: name every other "Who's this?" row in this session
// with the same on-screen name (unless that person is already in that game). Returns how many.
function nameSameRead(read, name) {
  const k = looseName(read);
  let n = 0;
  if (!k) return n;
  for (const g of gameList()) {
    if (g.players.some((o) => (o.name || "").toLowerCase() === name.toLowerCase())) continue;
    const p = g.players.find((o) => !o.name && o.read && looseName(o.read) === k);
    if (p) { p.name = name; n++; refreshGameHeader(g); }
  }
  return n;
}
const findChar = (name) => gameMeta.characters.find((c) => c.toLowerCase() === name.trim().toLowerCase());

function refreshPlayerLists() {
  $("sessionPlayerList").replaceChildren(...sessionPlayers().map((n) => el("option", { value: n })));
  $("playerCount").textContent = sessionPlayers().length || "";
}

// ---------- Games tab ----------
function clipCounts() {
  const counts = {};
  (session?.clips || []).forEach((c) => { const f = gameForClip(c); if (f) counts[f.game.id] = (counts[f.game.id] || 0) + 1; });
  return counts;
}

function filterMatches(g) {
  if (gameFilter === "stats") return needsStats(g);
  if (gameFilter === "needs") return !g.players.some((p) => p.name || p.character);
  return true;
}
const statsChipText = (n) => `KOs/damage needed${n ? ` (${n})` : ""}`;
// After typing in a number: update the filter's count without redrawing the editor.
function refreshStatsChip() {
  const c = document.querySelector('.games-edit-bar [data-filter="stats"]');
  if (c) c.textContent = statsChipText(gameWindows().filter((w) => needsStats(w.g)).length);
}
const keepIfMatching = (g) => { filterKeepId = g && filterMatches(g) ? g.id : null; };

function renderGames() {
  const box = $("gamesPanel");
  const wins = gameWindows();
  const needs = wins.filter((w) => !w.g.players.some((p) => p.name || p.character)).length;
  const statsNeeded = wins.filter((w) => needsStats(w.g)).length;
  const counts = clipCounts();
  $("gameCount").textContent = wins.length || "";
  refreshPlayerLists();

  const rows = wins
    .filter((w) => !gamesEdit || filterMatches(w.g) || (editing && editing.id === w.g.id && filterKeepId === w.g.id))
    .map((w) => gameRow(w, counts[w.g.id] || 0));
  const chip = (key, label) => el("button", { className: `chip${gameFilter === key ? " on" : ""}`, textContent: label,
    onclick: () => { gameFilter = key; keepIfMatching(openGameObj()); renderGames(); } });
  const editBtn = el("button", { className: `edit-games${gamesEdit ? " on" : ""}`, "aria-pressed": String(gamesEdit),
    textContent: gamesEdit ? "Done editing" : "Edit games",
    title: gamesEdit ? "Lock the games again" : "Fix players, characters, winners, names and times; add, reset or delete games",
    onclick: () => setGamesEdit(!gamesEdit) });
  box.replaceChildren(
    el("div", { className: "games-top" }, editBtn,
      ...(!gamesEdit && needs ? [el("span", { className: "muted small", textContent: `${needs} need${needs > 1 ? "" : "s"} players` })] : [])),
    ...(gamesEdit ? [el("div", { className: "chips games-edit-bar" },
      chip("all", "All"),
      chip("needs", `Needs players${needs ? ` (${needs})` : ""}`),
      ...(isAdmin ? [withData(chip("stats", statsChipText(statsNeeded)), { filter: "stats" })] : []),
      el("span", { className: "np-spacer" }),
      el("button", { className: "small-btn", textContent: "+ Add game", title: "Add a game starting at the current time", onclick: addGame })),
    paintStatus(el("p", { className: "save-status muted small" }))] : []),
    ...(rows.length ? [el("ul", { className: "game-list" }, ...rows)]
      : [el("p", { className: "muted small", textContent: wins.length ? (gameFilter === "stats" ? "Every game has KOs and damage." : "Every game has players.") :
          "No games yet. Games the uploader finds appear here; + Add game adds one at the current time." })]));
  renderTimelineMarkers();
  updateNowPlaying(true);
}

function rowHeaderText(g) {
  return el("span", { className: "game-text" },
    g.name ? el("strong", { className: "game-name", textContent: g.name }) : "",
    matchup(g),
    el("span", { className: "muted small", textContent: timesText(g) }));  // the winner is the gold name above
}

// Update a game's header (and the Now playing bar) as its details are typed, without redrawing
// the editor (which would lose the cursor).
function refreshGameHeader(g) {
  const text = document.querySelector(`.game-row[data-id="${g.id}"] .game-text`);
  if (text) text.replaceWith(rowHeaderText(g));
  if (nowGameId === g.id) updateNowPlaying(true);
}

function gameRow(w, clipCount) {
  const g = w.g;
  const isOpen = editing && editing.id === g.id;
  // Tapping a game takes the video to its start and opens it; tapping the open game closes it.
  const head = el("button", { className: "row-open", "aria-expanded": String(!!isOpen),
    title: isOpen ? "Close" : "Go to this game's start and show its details",
    onclick: () => (isOpen ? closeGame() : openGame(g)) },
    el("span", { className: "game-num", textContent: w.number }), rowHeaderText(g));
  const clipsBtn = clipCount ? el("button", { className: "link small", textContent: `${clipCount} clip${clipCount > 1 ? "s" : ""}`,
    title: "Show this game's clips", onclick: () => showClipsOf(g) }) : null;
  const done = analysisFor("game", g.id);
  // The button shows only on the game that's open or playing (CSS: .game-row .an-open);
  // a game with a notebook always shows the Analyzed badge.
  const badge = done ? el("span", { className: "badge-analyzed game-badge", textContent: `${done.private ? "🔒 " : ""}Analyzed${done.entries ? ` · ${done.entries}` : ""}`,
    title: `${done.title}: ${done.entries} entr${done.entries === 1 ? "y" : "ies"}${done.private ? " (private)" : ""}` }) : null;
  const analyzeBtn = el("button", { className: "link small an-open",
    textContent: done ? "Open analysis" : "Analyze",
    title: done ? `Open "${done.title}"` : "Go through this game, snap and annotate moments, take notes", onclick: () => analyzeTarget({ game: g.id, gameObj: g }) });
  return withData(el("li", { className: `game-row${g.id === nowGameId ? " now" : ""}${isOpen ? " open" : ""}` },
    el("div", { className: "game-head" }, head, ...(badge ? [badge] : []), ...(clipsBtn ? [clipsBtn] : []), analyzeBtn),
    ...(isOpen ? [gamesEdit ? editor(g) : details(g)] : [])), { id: g.id });
}

function openGame(g, seek = true) {
  if (seek) pickGame(g, g.start ?? gameWindows().find((w) => w.g.id === g.id)?.lo ?? 0);
  if (!editing || editing.id !== g.id) {
    if (g.fourMode == null) g.fourMode = g.players.length === MAX_PLAYERS && g.mode === "ffa" ? "ffa" : "teams";
    // Times are locked until someone taps Edit next to them (detection is usually right);
    // in edit mode a time that isn't set yet starts unlocked, since it needs setting.
    editing = { id: g.id, unlocked: { start: gamesEdit && g.start == null, end: gamesEdit && g.end == null } };
    keepIfMatching(g);
    renderGames();
  }
}

function setGamesEdit(on) {
  gamesEdit = on;
  if (!on) gameFilter = "all";
  const g = openGameObj();
  if (g) editing.unlocked = { start: on && g.start == null, end: on && g.end == null };
  renderGames();
  refreshView(true);  // Whole session (edit mode only) and any drag flags on the timeline
}

function closeGame() {
  editing = null;
  renderGames();
}

function addGame() {
  const g = { id: newGameId(), name: "", start: Math.round(main.currentTime * 100) / 100, end: null,
              mode: "1v1", fourMode: "teams", players: [], winner: null };
  session.games = [...gameList(), g];
  gamesEdit = true;
  editing = { id: g.id, unlocked: { start: true, end: true } };
  showTab("games");
  renderGames();
  scheduleSave(0);
}

// A clip that covers this whole game (start to end), e.g. one made with Clip game.
function wholeGameClip(g) {
  if (g.end == null) return null;
  const start = g.start ?? gameWindows().find((w) => w.g.id === g.id)?.lo ?? 0;
  return (session?.clips || []).find((c) => c.start <= start + 1 && c.end >= g.end - 1) || null;
}

// The name a clip gets if its title box is left empty (same rule as games.py: default_clip_title).
function defaultClipTitle(start) {
  const found = start != null ? gameForClip({ start }) : null;
  const name = session?.title || session?.id || "Clip";
  return found ? `${name} - ${gameName(found.game)}` : name;
}

function clipGame(g) {
  const w = gameWindows().find((x) => x.g.id === g.id);
  // No start known: begin just after the previous game's win screen (or at the very start).
  const start = g.start != null ? g.start - GAME_LEAD_IN : w ? w.lo + (w.lo > 0 ? GAME_TAIL : 0) : 0;
  enterClipMode();
  inPoint = Math.max(0, start);
  outPoint = g.end != null ? Math.min(totalTime(), g.end + GAME_TAIL) : totalTime();
  main.pause();
  main.currentTime = inPoint;
  updateInOut();
}

const openGameObj = () => (editing ? gameList().find((g) => g.id === editing.id) : null);

// Called by the timeline while an unlocked S/E flag of the open game is dragged.
function setDraftTime(which, t) {
  const g = openGameObj();
  if (!g) return;
  if (which === "start") g.start = g.end != null ? Math.min(t, g.end - 1) : t;
  else g.end = g.start != null ? Math.max(t, g.start + 1) : t;
  g[which] = Math.round(Math.max(0, Math.min(totalTime(), g[which])) * 100) / 100;
  const v = document.querySelector(`[data-time=${which}]`);
  if (v) v.textContent = fmt(g[which]);
  refreshGameHeader(g);
  renderTimelineMarkers();
}
function gameDragEnded() { if (openGameObj()) scheduleSave(); }  // app.js calls this when a drag ends

function modeFor(g) {
  const n = g.players.length;
  return n <= 2 ? "1v1" : n === 3 ? "ffa" : (g.fourMode === "ffa" || (g.fourMode == null && g.mode === "ffa") ? "ffa" : "teams");
}

// Copies this game's link (share sheet on phones).
function shareGameButton(g) {
  const btn = el("button", { className: "icon-btn game-share", type: "button", title: "Copy this game's link", "aria-label": "Share this game",
    onclick: () => { const w = gameWindows().find((x) => x.g.id === g.id); if (w) shareGame(w); } });
  btn.innerHTML = SHARE_ICON;
  return btn;
}

function clipGameButton(g) {
  const done = wholeGameClip(g);
  return done
    ? el("button", { className: "text-link clipped", textContent: "✓ Game already clipped", title: `Show "${done.title}"`,
                     onclick: () => { clipGameId = g.id; clipView = "newest"; showTab("clips"); renderClips(done.id); } })
    : el("button", { className: "text-link clip-game-btn", textContent: "✂ Clip game", title: "Set In/Out to this whole game", onclick: () => clipGame(g) });
}

// The open game while the Games tab is locked: who played what, who won, and Clip game.
function details(g) {
  const teams = modeFor(g) === "teams";
  const named = g.players.map((p, k) => ({ p, k })).filter(({ p }) => p.name || p.character || p.read);
  const line = ({ p, k }) => {
    const won = teams ? g.winner?.team === p.team : g.winner?.player === k;
    return el("div", { className: "detail-player" },
      teams ? el("span", { className: `team-dot team-${p.team}`, "aria-label": `${p.team} team` }) : "",
      el("span", { className: `detail-name${won ? " mu-won-name" : ""}`, title: won ? "Won" : "", textContent: p.name || (p.read ? `Who's this? ("${p.read}")` : "?") }),
      el("span", { className: "muted", textContent: p.character ? `${p.random ? "🎲 " : ""}${p.character}` : (p.char_read ? "Which Mii?" : ""),
                   title: p.random ? `Picked Random, got ${p.character}` : "" }),
      "");
  };
  const unsure = g.players.some((p) => (!p.name && p.read) || (!p.character && p.char_read));
  // Pro, once any player has numbers: a mini scoreboard (KOs, Falls, SDs, damage) in place of the plain rows.
  const board = isAdmin && named.length && named.some(({ p }) => p.kos != null || p.damage != null);
  const num = (v, suffix = "") => el("span", { className: `num${v === 0 ? " zero" : ""}`, textContent: v == null ? "–" : `${v}${suffix}` });
  const scoreboard = () => el("div", { className: "scoreboard" },
    el("span", {}), ...["KOs", "Falls", "SDs", "Dmg"].map((h) => el("span", { className: "muted small num", textContent: h })),
    ...named.flatMap((x) => [line(x), num(x.p.kos), num(x.p.falls), num(x.p.sds), num(x.p.damage, "%")]));
  return el("div", { className: "game-details" },
    ...(board ? [scoreboard()] : named.length ? named.map(line) : [el("p", { className: "muted small", textContent: "No players yet." })]),
    el("div", { className: "detail-foot" },
      el("span", { className: "muted small", textContent: `${modeFor(g) === "ffa" ? "Free-for-all · " : teams ? "Teams · " : ""}${timesRange(g)}` }),
      el("span", { className: "np-spacer" }),
      ...(unsure || !named.length ? [el("button", { className: "link small fill-in-btn", textContent: "Fill in…", onclick: () => setGamesEdit(true) })] : []),
      shareGameButton(g),
      clipGameButton(g)));
}

function editor(g) {
  g.mode = modeFor(g);
  if (g.mode === "teams") g.players.forEach((p, k) => { if (p.team !== "red" && p.team !== "blue") p.team = k < 2 ? "red" : "blue"; });
  const changed = (redraw = false) => {
    const before = g.mode;
    g.mode = modeFor(g);
    if (g.mode !== before) g.winner = null;  // 1v1 -> teams etc.: the old winner no longer applies
    refreshGameHeader(g);
    scheduleSave();
    if (redraw) renderGames();
  };

  const unlocked = editing.unlocked;
  const timeRow = (which) => {
    const open = unlocked[which] || g[which] == null;
    return el("div", { className: "edit-row" },
      el("span", { className: "edit-label", textContent: which === "start" ? "Start" : "End" }),
      withData(el("span", { className: "time-val", textContent: g[which] != null ? fmt(g[which]) : "not set" }), { time: which }),
      el("button", { className: "small-btn", textContent: "Go", disabled: g[which] == null, onclick: () => { if (g[which] != null) main.currentTime = g[which]; } }),
      ...(g[which] != null ? [el("button", { className: "small-btn", textContent: unlocked[which] ? "Done" : "Edit",
        title: unlocked[which] ? "Lock this time again" : "Change this time",
        onclick: () => { unlocked[which] = !unlocked[which]; renderGames(); } })] : []),
      ...(open ? [el("button", { className: "small-btn", textContent: "Set to playhead",
        onclick: () => { setDraftTime(which, main.currentTime); changed(true); } })] : []),
      ...(open && which === "end" && g.end != null && g.start != null ? [el("button", { className: "link small", textContent: "clear",
        onclick: () => { g.end = null; changed(true); } })] : []));
  };

  const sideName = (t) => g.players.filter((p) => p.team === t).map((p) => p.name || p.character).filter(Boolean).join(" & ")
    || (t === "red" ? "Red team" : "Blue team");
  const winnerBtns = ["red", "blue"].map((t) => withData(el("button", { className: g.winner?.team === t ? "on" : "",
    textContent: `${sideName(t)} won`, onclick: () => { g.winner = g.winner?.team === t ? null : { team: t }; changed(true); } }), { side: t }));
  const refreshWinnerLabels = () => winnerBtns.forEach((b) => { b.textContent = `${sideName(b.dataset.side)} won`; });

  const players = g.players.map((p, k) => {
    // The uploader read a name on screen it couldn't match to anyone: ask who it is.
    const unknown = !p.name && p.read;
    const name = el("input", { type: "text", value: p.name || "", maxLength: 40, "aria-label": `Player ${k + 1} name`,
      placeholder: unknown ? "Who's this?" : "Pick a player", className: unknown ? "who" : "" });
    name.setAttribute("list", "sessionPlayerList");
    // The fighter's name on screen wasn't a fighter (a Mii's own name) and its picture
    // didn't settle which Mii it is: ask.
    const unknownChar = !p.character && p.char_read;
    const ch = el("input", { type: "text", value: p.character || "", maxLength: 40, "aria-label": `Player ${k + 1} character`,
      placeholder: unknownChar ? "Which Mii?" : "Character", className: unknownChar ? "who" : "" });
    ch.setAttribute("list", "charList");
    // Only this session's players: anything else is put back, with a note.
    // A "Who's this?" row also takes someone new (they're added to the session's players).
    // After naming this row: the same name in this session's other games too.
    const nameNowEverywhere = (who) => {
      const n = nameSameRead(p.read, who);
      if (!n) return false;
      changed(true);
      setSaveStatus(`Also filled in ${who} in ${n} other game${n > 1 ? "s" : ""}.`);
      return true;
    };
    const setName = (known) => {
      if (known && g.players.some((o) => o !== p && (o.name || "").toLowerCase() === known.toLowerCase())) {
        name.value = p.name || "";
        setSaveStatus(`${known} is already in this game.`, true);
        return false;
      }
      if (known && !findPlayer(known)) { session.players = [...sessionPlayers(), known]; refreshPlayerLists(); }
      return true;
    };
    name.onchange = () => {
      const typed = name.value.trim();
      let known = typed ? findPlayer(typed) : "";
      if (typed && !known && p.read) {
        known = gameMeta.roster.find((r) => r.name.toLowerCase() === typed.toLowerCase())?.name || typed;
        if (!setName(known)) return;
      }
      if (typed && !known) {
        name.value = p.name || "";
        setSaveStatus(`"${typed}" isn't one of this session's players. Add them on the Players tab first.`, true);
        return;
      }
      if (known && g.players.some((o) => o !== p && (o.name || "").toLowerCase() === known.toLowerCase())) {
        name.value = p.name || "";
        setSaveStatus(`${known} is already in this game.`, true);
        return;
      }
      p.name = known;
      name.value = known;
      if (known && unknown) name.parentElement.nextElementSibling?.remove();  // the "On screen" hint
      const last = gameMeta.roster.find((r) => r.name.toLowerCase() === known.toLowerCase())?.last_character;
      if (known && last && !p.character) {  // fill in the character they used last time
        p.character = last;
        ch.value = last;
        setTimeout(() => { if (document.activeElement === ch) ch.select(); }, 0);  // typing replaces it
      }
      refreshWinnerLabels();
      if (!(known && unknown && nameNowEverywhere(known))) changed();
    };
    // Only real fighters (type to search the list).
    ch.onchange = () => {
      const typed = ch.value.trim();
      const known = typed ? findChar(typed) : "";
      if (typed && !known) {
        ch.value = p.character || "";
        setSaveStatus(`"${typed}" isn't a Smash Ultimate fighter. Pick one from the list.`, true);
        return;
      }
      p.character = known;
      ch.value = known;
      refreshWinnerLabels();
      if (known && unknownChar) { charHint?.remove(); ch.classList.remove("who"); }
      changed();
    };
    const teams = g.mode === "teams";
    const win = el("button", { className: `win-btn${g.winner?.player === k ? " on" : ""}`, textContent: "🏆",
      title: "Winner", hidden: teams, "aria-label": `Player ${k + 1} won`,
      onclick: () => { g.winner = g.winner?.player === k ? null : { player: k }; changed(true); } });
    // Teams: a coloured dot shows the side; tap it to switch sides.
    const team = el("button", { className: `team-dot team-${p.team}`, hidden: !teams, title: "Tap to switch team",
      "aria-label": `Player ${k + 1}: ${p.team === "red" ? "red" : "blue"} team, tap to switch`,
      onclick: () => { p.team = p.team === "red" ? "blue" : "red"; if (g.winner?.team) g.winner = null; changed(true); } });
    // Picked Random: the character is what Random gave them (the uploader reads this off the
    // character select screen; tap to fix).
    const rand = el("button", { className: `win-btn rand-btn${p.random ? " on" : ""}`, textContent: "🎲",
      title: p.random ? "Picked Random (tap if they didn't)" : "Tap if they picked Random",
      "aria-label": `Player ${k + 1} picked Random`, "aria-pressed": p.random ? "true" : "false",
      onclick: () => { if (p.random) delete p.random; else p.random = true; changed(true); } });
    const remove = el("button", { className: "link", textContent: "✕", title: "Remove player", "aria-label": `Remove player ${k + 1}`,
      onclick: () => { g.players.splice(k, 1); g.winner = null; changed(true); } });
    const row = el("div", { className: `player-row${teams ? ` team-edge team-${p.team}` : ""}` }, win, team, name, ch, rand, remove);
    const charHint = unknownChar ? el("p", { className: "muted small who-hint",
      textContent: `Fighter on screen: "${p.char_read}". A Mii shows its own name there; pick which Mii fighter it is.` }) : null;
    if (!unknown) return charHint ? el("div", {}, row, charHint) : row;
    const asRead = gameMeta.roster.find((r) => r.name.toLowerCase() === p.read.toLowerCase())?.name || p.read;
    return el("div", {}, row, el("p", { className: "muted small who-hint" },
      `On screen: "${p.read}". Pick who it is (they'll be recognised next time), or `,
      el("button", { className: "link small", textContent: `add "${asRead}"`,
        onclick: () => { if (setName(asRead)) { p.name = asRead; if (!nameNowEverywhere(asRead)) changed(true); } } })),
      ...(charHint ? [charHint] : []));
  });

  const modeToggle = g.players.length === MAX_PLAYERS ? el("div", { className: "edit-row" },
    el("span", { className: "edit-label", textContent: "Mode" }),
    el("span", { className: "segmented" },
      el("button", { textContent: "Teams", className: g.mode === "teams" ? "on" : "",
                     onclick: () => { g.fourMode = "teams"; g.winner = null; changed(true); } }),
      el("button", { textContent: "Free-for-all", className: g.mode === "ffa" ? "on" : "",
                     onclick: () => { g.fourMode = "ffa"; g.winner = null; changed(true); } }))) : null;
  const teamWinner = g.mode === "teams" ? el("div", { className: "edit-row" },
    el("span", { className: "edit-label", textContent: "Winner" }), el("span", { className: "segmented" }, ...winnerBtns)) : null;

  const nameInput = el("input", { type: "text", value: g.name || "", placeholder: `Game ${gameNumber(g)}`, maxLength: 60, "aria-label": "Game name" });
  nameInput.oninput = () => { g.name = nameInput.value; refreshGameHeader(g); scheduleSave(1200); };

  const noPlayers = !sessionPlayers().length;
  return el("div", { className: "game-editor" },
    el("div", { className: "edit-row" }, el("span", { className: "edit-label", textContent: "Name" }), nameInput),
    // Start/End: only needed when detection got one wrong, so tucked away (open while adjusting).
    el("details", { className: "adjust-times",
      open: !!(editing.timesOpen || unlocked.start || unlocked.end || g.start == null || g.end == null),
      ontoggle: (e) => { editing.timesOpen = e.target.open; } },
      el("summary", { className: "link small", textContent: `Adjust start/end (${timesRange(g)})` }),
      timeRow("start"), timeRow("end"),
      ...(unlocked.start || unlocked.end ? [el("p", { className: "muted small",
        textContent: "Tip: you can also drag the unlocked S / E flag on the timeline." })] : [])),
    el("div", { className: "edit-label", textContent: g.mode === "ffa" && g.players.length > 2 ? "Players (free-for-all)" : "Players" }),
    // Where the names come from: this session's Players tab.
    el("p", { className: "muted small players-source" },
      ...(noPlayers ? ["Names come from the Players tab, which is empty. Add this session's players there first: "]
        : [`From the Players tab: ${sessionPlayers().join(", ")} · `]),
      el("button", { className: "link small", textContent: noPlayers ? "Players tab" : "Edit list", onclick: () => showTab("players") })),
    ...players,
    // An empty game gets two rows at once (most games are 1v1); ✕ one if only one is tagged.
    el("button", { className: "small-btn", textContent: "+ Add player", disabled: g.players.length >= MAX_PLAYERS,
      onclick: () => {
        g.players.push({ name: "", character: "" });
        if (g.players.length === 1) g.players.push({ name: "", character: "" });
        changed(true);
      } }),
    ...(modeToggle ? [modeToggle] : []),
    ...(teamWinner ? [teamWinner] : []),
    ...statsEditor(g, changed),
    el("div", { className: "edit-buttons" },
      clipGameButton(g),
      el("span", { className: "np-spacer" }),
      el("button", { className: "small-btn", textContent: "Reset",
        title: "Remove its name, players, characters and winner, and put its times back to what was detected",
        onclick: () => resetGame(g) }),
      el("button", { className: "danger small-btn", textContent: "Delete", onclick: () => deleteGame(g) })));
}

function resetGame(g) {
  const times = g.detected ? " and put its start/end back to the detected times" : "";
  if (!confirm(`Reset ${gameName(g)}? This removes its name, players, characters and winner${times}.`)) return;
  g.name = "";
  g.players = [];
  g.winner = null;
  g.mode = "1v1";
  g.fourMode = "teams";
  if (g.detected) { g.start = g.detected.start; g.end = g.detected.end; }
  editing.unlocked = { start: g.start == null, end: g.end == null };
  renderGames();
  scheduleSave(0);
}

function deleteGame(g) {
  if (!confirm(`Delete ${gameName(g)}? (Its clips stay.)`)) return;
  session.games = gameList().filter((x) => x.id !== g.id);
  editing = null;
  renderGames();
  scheduleSave(0);
}

// ---------- Players tab: who played in this session ----------
function renderPlayers() {
  const box = $("playersPanel");
  if (!box || !session) return;
  refreshPlayerLists();
  const used = new Map();  // name -> games and characters they're in (a Map: any name is safe as a key)
  gameList().forEach((g) => g.players.forEach((p) => {
    if (!p.name) return;
    if (!used.has(p.name)) used.set(p.name, { games: 0, chars: new Set() });
    const u = used.get(p.name);
    u.games++;
    if (p.character) u.chars.add(p.character);
  }));
  // Redrawing must not interrupt someone typing the next name.
  const old = box.querySelector(".add-player input");
  const keep = old ? { value: old.value, focused: document.activeElement === old } : null;
  const input = el("input", { type: "text", placeholder: "Add a player…", maxLength: 40, "aria-label": "Player name" });
  input.setAttribute("list", "rosterAllList");
  const add = () => {
    const name = input.value.trim();
    if (!name) return;
    if (findPlayer(name)) { setSaveStatus(`${findPlayer(name)} is already in this session.`, true); input.select(); return; }
    // Match the spelling of someone who's played before ("sam" -> "Sam").
    const known = gameMeta.roster.find((r) => r.name.toLowerCase() === name.toLowerCase())?.name;
    session.players = [...sessionPlayers(), known || name];
    input.value = "";  // ready for the next name
    renderPlayers();
    $("playersPanel").querySelector("input").focus();
    scheduleSave(0);
  };
  input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); add(); } };
  // Suggestions: everyone who's ever played, minus who's already here.
  const others = gameMeta.roster.map((r) => r.name).filter((n) => !findPlayer(n));
  box.replaceChildren(
    el("div", { className: "add-player" }, input, el("button", { className: "primary", textContent: "Add", onclick: add })),
    el("datalist", { id: "rosterAllList" }, ...others.map((n) => el("option", { value: n }))),
    paintStatus(el("p", { className: "save-status muted small" })),
    ...(sessionPlayers().length ? [el("ul", { className: "player-list" }, ...sessionPlayers().map((n) => {
      const u = used.get(n);
      return el("li", { className: "player-item" },
        el("span", { className: "player-main" },
          el("strong", { textContent: n }),
          el("span", { className: "muted small", textContent: u ? `${u.games} game${u.games > 1 ? "s" : ""}${u.chars.size ? ` · ${[...u.chars].join(", ")}` : ""}` : "Not in any game yet" })),
        otherToggle(n),
        el("button", { className: "link", textContent: "✕", "aria-label": `Remove ${n}`,
          title: u ? `${n} is in ${u.games} game${u.games > 1 ? "s" : ""}: remove them from those first` : `Remove ${n}`,
          disabled: !!u,
          onclick: () => { session.players = sessionPlayers().filter((x) => x !== n); renderPlayers(); scheduleSave(0); } }));
    }))] : [el("p", { className: "muted small", textContent:
      "No players yet. Add everyone who played in this session (pick from people who've played before, or type a new name); then choose them in each game." })]));
  if (keep) { input.value = keep.value; if (keep.focused) input.focus(); }
}

// "Other": someone who doesn't play with us often. Stats counts all of them together as
// "Other players". It belongs to the person (the shared roster), not just this session.
function otherToggle(name) {
  const entry = () => gameMeta.roster.find((r) => r.name.toLowerCase() === name.toLowerCase());
  const box = el("input", { type: "checkbox", checked: !!entry()?.other });
  box.onchange = async () => {
    const want = box.checked;
    try {
      await api(`/api/roster/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify({ other: want }) });
      const e = entry();
      if (e) e.other = want; else gameMeta.roster.push({ name, last_character: "", other: want });
      setSaveStatus(want ? `${name} counts as "Other players" in Stats.` : `${name} has their own stats again.`);
    } catch (err) {
      box.checked = !want;
      setSaveStatus(`Couldn't save that: ${err.message}`, true);
    }
  };
  return el("label", { className: "other-toggle muted small",
    title: "Someone who doesn't play with us often: Stats counts them together as \"Other players\"" }, box, " Other");
}

// ---------- the timeline: games as bands, clips as dots ----------
function gameTimelineElements() {
  const out = [];
  // One game on the timeline: it IS the game, so its band and start/end marks add nothing.
  // They show in Whole session (and as draggable flags while a time is being adjusted).
  if (view.kind !== "session") return [...clipDots(), ...editFlags()];
  gameWindows().forEach((w) => {
    const g = w.g;
    if (editing && editing.id === g.id && (editing.unlocked.start || editing.unlocked.end)) return;  // drawn as flags below
    const title = `${gameName(g)}${matchupText(g) ? ` · ${matchupText(g)}` : ""}`;
    if (g.start != null && g.end != null) {
      if (g.end > view.lo && g.start < view.hi) {
        out.push(el("div", { className: "tl-band", title, style: `left:${pct(g.start)}%;width:${pct(g.end) - pct(g.start)}%` }));
      }
    } else {
      if (inView(g.start)) out.push(el("div", { className: "tl-marker kind-game_start", title, style: `left:${pct(g.start)}%` }));
      if (inView(g.end)) out.push(el("div", { className: "tl-marker kind-game_end", title, style: `left:${pct(g.end)}%` }));
    }
  });
  return [...out, ...clipDots(), ...editFlags()];
}
function clipDots() {
  return (session?.clips || []).filter((c) => inView(c.start))
    .map((c) => el("div", { className: "tl-clip", title: c.title, style: `left:${pct(c.start)}%` }));
}
function editFlags() {
  const out = [];
  const g = openGameObj();
  if (g && (editing.unlocked.start || editing.unlocked.end)) {  // the open game: draggable flags for unlocked times
    for (const which of ["start", "end"]) {
      if (g[which] == null) continue;
      if (!editing.unlocked[which]) {
        out.push(el("div", { className: `tl-marker kind-game_${which}`, title: `${which === "start" ? "Start" : "End"} (${fmt(g[which], false)})`,
                             style: `left:${pct(g[which])}%` }));
        continue;
      }
      out.push(withData(el("div", { className: `tl-ghandle g-${which}`, title: `Game ${which}: drag to adjust`,
                           style: `left:${pct(g[which])}%` }, el("span", { textContent: which === "start" ? "S" : "E" })), { which }));
    }
  }
  return out;
}
