// Games: the Games tab in the sidebar, the "Now playing" bar and the games on the timeline.
// Anyone logged in can edit a game (times, name, players, characters, winner).
// Loaded before app.js; uses its helpers ($, el, fmt, api, main, session, ...) at run time.
"use strict";

const GAME_LEAD_IN = 2 + 10 / 60;  // "Clip game" starts this long before a game's start (= 1 s before the countdown's "3")
const GAME_TAIL = 9;     // ...and ends this long after "GAME!" (through the win-screen explosion)
const CLIP_LEAD = 5;     // a clip starting up to this long before a game's start belongs to it (games.py: CLIP_LEAD)
const MAX_PLAYERS = 4;

let gameMeta = { characters: [], roster: [] };  // all fighters + remembered player names
let editing = null;      // { id, isNew, draft, unlocked } while a game is being edited
let gameFilter = "all";  // "all" | "needs" (games with no players yet)
let nowGameId = null;    // the game on screen right now
let lastPaneScroll = 0;  // when the person last scrolled the Games list themselves

async function loadGameMeta() {
  try { gameMeta = await api("/api/meta"); } catch { return; }
  $("charList").replaceChildren(...gameMeta.characters.map((c) => el("option", { value: c })));
  $("rosterList").replaceChildren(...gameMeta.roster.map((r) => el("option", { value: r.name })));
}

const gameList = () => session?.games || [];
function withData(node, data) { Object.entries(data).forEach(([k, v]) => { node.dataset[k] = v; }); return node; }
const copy = (x) => JSON.parse(JSON.stringify(x));

function playerText(p) {
  if (p.name && p.character) return `${p.name} (${p.character})`;
  return p.name || p.character || "?";
}
const teamNames = (g, team) => (g.players || []).filter((p) => p.team === team).map((p) => p.name || p.character || "?").join(" & ");

// "Sam (Kirby) vs Mark (Pikachu)", "Sam & Ana vs Mark & Joe", with a trophy for the winner.
function matchupText(g) {
  const ps = g.players || [];
  if (!ps.length) return "";
  if (g.mode === "teams") {
    return ["red", "blue"].map((t) => teamNames(g, t) + (g.winner?.team === t ? " 🏆" : "")).join(" vs ");
  }
  return ps.map((p, i) => playerText(p) + (g.winner?.player === i ? " 🏆" : "")).join(g.mode === "ffa" ? " · " : " vs ");
}
function matchup(g) {
  const text = matchupText(g);
  return text ? el("span", { textContent: text }) : el("span", { className: "muted", textContent: "No players yet" });
}
function winnerText(g) {
  if (g.winner?.team) return `${teamNames(g, g.winner.team) || "Team"} won`;
  if (g.winner?.player != null) return `${(g.players[g.winner.player] || {}).name || "?"} won`;
  return "";
}
function timesText(g) {
  return `${g.start != null ? fmt(g.start, false) : "?"} – ${g.end != null ? fmt(g.end, false) : "?"}`;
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

// ---------- "Now playing" bar ----------
function updateNowPlaying(force = false) {
  const bar = $("nowPlaying");
  if (!session || !gameList().length) { bar.hidden = true; nowGameId = null; return; }
  bar.hidden = false;
  const w = gameAtTime(main.currentTime);
  const id = w ? w.g.id : null;
  if (w) $("npIn").textContent = `· ${fmt(Math.max(0, main.currentTime - (w.g.start ?? w.lo)), false)} in`;
  if (id === nowGameId && !force) return;
  nowGameId = id;
  if (w) {
    $("npGame").textContent = gameName(w.g);
    $("npMatch").textContent = matchupText(w.g);
  } else {
    $("npGame").textContent = "Between games";
    $("npMatch").textContent = "";
    $("npIn").textContent = "";
  }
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
  const t = main.currentTime;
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
  if (target) main.currentTime = startOf(target);
}

// ---------- Games tab ----------
function clipCounts() {
  const counts = {};
  (session?.clips || []).forEach((c) => { const f = gameForClip(c); if (f) counts[f.game.id] = (counts[f.game.id] || 0) + 1; });
  return counts;
}

function renderGames() {
  const box = $("gamesPanel");
  const wins = gameWindows();
  const needs = wins.filter((w) => !w.g.players.length).length;
  const counts = clipCounts();
  $("gameCount").textContent = wins.length || "";

  const rows = wins
    .filter((w) => gameFilter === "all" || !w.g.players.length || (editing && editing.id === w.g.id))
    .map((w) => (editing && editing.id === w.g.id ? editor(w.g) : gameRow(w, counts[w.g.id] || 0)));
  if (editing && editing.isNew) rows.unshift(editor(null));

  const chip = (key, label) => el("button", { className: `chip${gameFilter === key ? " on" : ""}`, textContent: label,
    onclick: () => { gameFilter = key; renderGames(); } });
  box.replaceChildren(
    el("div", { className: "chips" },
      chip("all", "All"),
      chip("needs", `Needs players${needs ? ` (${needs})` : ""}`),
      el("span", { className: "np-spacer" }),
      el("button", { className: "small-btn", textContent: "+ Add game", title: "Add a game starting at the current time",
                     onclick: addGame, disabled: !!editing })),
    ...(rows.length ? [el("ul", { className: "game-list" }, ...rows)]
      : [el("p", { className: "muted small", textContent: wins.length ? "Every game has players." :
          "No games yet. Games the uploader finds appear here; + Add game adds one at the current time." })]));
  renderTimelineMarkers();
  updateNowPlaying(true);
}

function gameRow(w, clipCount) {
  const g = w.g;
  const meta = [timesText(g), winnerText(g)].filter(Boolean).join(" · ");
  const open = el("button", { className: "row-open", title: "Edit this game", onclick: () => startEdit(g) },
    el("span", { className: "game-num", textContent: w.number }),
    el("span", { className: "game-text" },
      g.name ? el("strong", { className: "game-name", textContent: g.name }) : "",
      matchup(g),
      el("span", { className: "muted small", textContent: meta })));
  const clipsBtn = clipCount ? el("button", { className: "link small", textContent: `${clipCount} clip${clipCount > 1 ? "s" : ""}`,
    title: "Show this game's clips", onclick: () => showClipsOf(g) }) : null;
  const go = el("button", { className: "go-btn", title: "Go to the start", "aria-label": "Go to the start",
    onclick: () => { main.currentTime = g.start ?? w.lo; } }, "▶");
  return withData(el("li", { className: `game-row${g.id === nowGameId ? " now" : ""}` }, open, ...(clipsBtn ? [clipsBtn] : []), go), { id: g.id });
}

function clipGame(g) {
  const w = gameWindows().find((x) => x.g.id === g.id);
  // No start known: begin just after the previous game's win screen (or at the very start).
  const start = g.start != null ? g.start - GAME_LEAD_IN : w ? w.lo + (w.lo > 0 ? GAME_TAIL : 0) : 0;
  inPoint = Math.max(0, start);
  outPoint = g.end != null ? Math.min(totalTime(), g.end + GAME_TAIL) : totalTime();
  if (!$("clipTitle").value.trim()) $("clipTitle").value = gameName(g);
  main.pause();
  main.currentTime = inPoint;
  updateInOut();
}

// ---------- editing ----------
function startEdit(g) {
  if (editing) return;
  const draft = copy(g);
  // fourMode = the choice made with 4 players (Teams is the default); 3 players is always FFA.
  draft.fourMode = g.players.length === MAX_PLAYERS && g.mode === "ffa" ? "ffa" : "teams";
  // Times are locked until someone taps Edit next to them (detection is usually right);
  // a time that isn't set yet starts unlocked, since it needs setting.
  editing = { id: g.id, isNew: false, draft, unlocked: { start: g.start == null, end: g.end == null } };
  renderGames();
}

function addGame() {
  const t = Math.round(main.currentTime * 100) / 100;
  editing = { id: null, isNew: true, unlocked: { start: true, end: true },
              draft: { id: null, name: "", start: t, end: null, mode: "1v1", fourMode: "teams", players: [], winner: null } };
  showTab("games");
  renderGames();
}

function cancelEdit() {
  editing = null;
  renderGames();
}

// Called by the timeline when an S/E flag of the game being edited is dragged.
function setDraftTime(which, t) {
  if (!editing) return;
  const d = editing.draft;
  if (which === "start") d.start = d.end != null ? Math.min(t, d.end - 1) : t;
  else d.end = d.start != null ? Math.max(t, d.start + 1) : t;
  d[which] = Math.round(Math.max(0, Math.min(totalTime(), d[which])) * 100) / 100;
  updateEditorTimes();
}

function updateEditorTimes() {
  const d = editing?.draft;
  if (!d) return;
  const s = document.querySelector("[data-time=start]"), e = document.querySelector("[data-time=end]");
  if (s) s.textContent = d.start != null ? fmt(d.start) : "not set";
  if (e) e.textContent = d.end != null ? fmt(d.end) : "not set";
  renderTimelineMarkers();
}

function modeFor(d) {
  const n = d.players.length;
  return n <= 2 ? "1v1" : n === 3 ? "ffa" : (d.fourMode === "ffa" ? "ffa" : "teams");
}

function editor(g) {
  const d = editing.draft;
  d.mode = modeFor(d);
  if (d.mode === "teams") d.players.forEach((p, k) => { if (p.team !== "red" && p.team !== "blue") p.team = k < 2 ? "red" : "blue"; });
  const label = g ? gameName(g) : "New game";
  const err = el("p", { className: "error", hidden: true });

  const unlocked = editing.unlocked;
  const timeRow = (which) => {
    const open = unlocked[which] || d[which] == null;
    return el("div", { className: "edit-row" },
      el("span", { className: "edit-label", textContent: which === "start" ? "Start" : "End" }),
      withData(el("span", { className: "time-val", textContent: d[which] != null ? fmt(d[which]) : "not set" }), { time: which }),
      el("button", { className: "small-btn", textContent: "Go", disabled: d[which] == null, onclick: () => { if (d[which] != null) main.currentTime = d[which]; } }),
      ...(d[which] != null ? [el("button", { className: "small-btn", textContent: unlocked[which] ? "Done" : "Edit",
        title: unlocked[which] ? "Lock this time again" : "Change this time",
        onclick: () => { unlocked[which] = !unlocked[which]; renderGames(); } })] : []),
      ...(open ? [el("button", { className: "small-btn", textContent: "Set to playhead", onclick: () => setDraftTime(which, main.currentTime) })] : []),
      ...(open && which === "end" && d.end != null ? [el("button", { className: "link small", textContent: "clear",
        onclick: () => { d.end = null; renderGames(); } })] : []));
  };

  const players = d.players.map((p, k) => {
    const name = el("input", { type: "text", value: p.name || "", placeholder: `Player ${k + 1}`, maxLength: 40 });
    name.setAttribute("list", "rosterList");
    name.setAttribute("aria-label", `Player ${k + 1} name`);
    const ch = el("input", { type: "text", value: p.character || "", placeholder: "Character", maxLength: 40 });
    ch.setAttribute("list", "charList");
    ch.setAttribute("aria-label", `Player ${k + 1} character`);
    name.oninput = () => { p.name = name.value; refreshWinnerLabels(); };
    name.onchange = () => {  // fill in the character this player used last time
      const known = gameMeta.roster.find((r) => r.name.toLowerCase() === name.value.trim().toLowerCase());
      if (known && known.last_character && !p.character) {
        p.character = known.last_character;
        ch.value = p.character;
        // If they're already in the character box, select it so typing replaces it.
        setTimeout(() => { if (document.activeElement === ch) ch.select(); }, 0);
      }
    };
    ch.oninput = () => { p.character = ch.value; };
    const teams = d.mode === "teams";
    const win = el("button", { className: `win-btn${d.winner?.player === k ? " on" : ""}`, textContent: "🏆",
      title: "Winner", hidden: teams, "aria-label": `Player ${k + 1} won`,
      onclick: () => { d.winner = d.winner?.player === k ? null : { player: k }; renderGames(); } });
    // Teams: a coloured dot shows the side; tap it to switch sides.
    const team = el("button", { className: `team-dot team-${p.team}`, hidden: !teams, title: "Tap to switch team",
      "aria-label": `Player ${k + 1}: ${p.team === "red" ? "red" : "blue"} team, tap to switch`,
      onclick: () => { p.team = p.team === "red" ? "blue" : "red"; if (d.winner?.team) d.winner = null; renderGames(); } });
    const remove = el("button", { className: "link", textContent: "✕", title: "Remove player", "aria-label": `Remove player ${k + 1}`,
      onclick: () => { d.players.splice(k, 1); if (d.winner?.player != null) d.winner = null; renderGames(); } });
    return el("div", { className: `player-row${teams ? ` team-edge team-${p.team}` : ""}` }, win, team, name, ch, remove);
  });

  const modeToggle = d.players.length === MAX_PLAYERS ? el("div", { className: "edit-row" },
    el("span", { className: "edit-label", textContent: "Mode" }),
    el("span", { className: "segmented" },
      el("button", { textContent: "Teams", className: d.mode === "teams" ? "on" : "",
                     onclick: () => { d.fourMode = "teams"; d.winner = null; renderGames(); } }),
      el("button", { textContent: "Free-for-all", className: d.mode === "ffa" ? "on" : "",
                     onclick: () => { d.fourMode = "ffa"; d.winner = null; renderGames(); } }))) : null;

  const sideName = (t) => d.players.filter((p) => p.team === t).map((p) => p.name || p.character).filter(Boolean).join(" & ")
    || (t === "red" ? "Red team" : "Blue team");
  const winnerBtns = ["red", "blue"].map((t) => withData(el("button", { className: d.winner?.team === t ? "on" : "",
    textContent: `${sideName(t)} won`, onclick: () => { d.winner = d.winner?.team === t ? null : { team: t }; renderGames(); } }), { side: t }));
  // Keep "Sam & Ana won" in step with the names as they're typed.
  function refreshWinnerLabels() { winnerBtns.forEach((b) => { b.textContent = `${sideName(b.dataset.side)} won`; }); }
  const teamWinner = d.mode === "teams" ? el("div", { className: "edit-row" },
    el("span", { className: "edit-label", textContent: "Winner" }),
    el("span", { className: "segmented" }, ...winnerBtns)) : null;

  const nameInput = el("input", { type: "text", value: d.name || "", placeholder: g ? label : "Game name (optional)", maxLength: 60 });
  nameInput.setAttribute("aria-label", "Game name");
  nameInput.oninput = () => { d.name = nameInput.value; };

  return el("li", { className: "game-card editing" },
    el("div", { className: "edit-row" }, el("span", { className: "edit-label", textContent: "Name" }), nameInput),
    timeRow("start"), timeRow("end"),
    ...(unlocked.start || unlocked.end ? [el("p", { className: "muted small",
      textContent: "Tip: you can also drag the unlocked S / E flag on the timeline." })] : []),
    el("div", { className: "edit-label", textContent: d.mode === "ffa" && d.players.length > 2 ? "Players (free-for-all)" : "Players" }),
    ...players,
    el("button", { className: "small-btn", textContent: "+ Add player", disabled: d.players.length >= MAX_PLAYERS,
                   onclick: () => { d.players.push({ name: "", character: "" }); renderGames(); } }),
    ...(modeToggle ? [modeToggle] : []),
    ...(teamWinner ? [teamWinner] : []),
    err,
    el("div", { className: "edit-buttons" },
      el("button", { className: "primary", textContent: "Save", onclick: () => saveEdit(err) }),
      el("button", { textContent: "Cancel", onclick: cancelEdit }),
      el("span", { className: "np-spacer" }),
      ...(g ? [el("button", { className: "small-btn", textContent: "✂ Clip game", title: "Set In/Out to this whole game", onclick: () => clipGame(g) }),
               el("button", { className: "danger small-btn", textContent: "Delete", onclick: () => deleteGame(err) })] : [])));
}

function problems(d) {
  if (d.start == null && d.end == null) return "Set a start or an end time.";
  if (d.start != null && d.end != null && d.end <= d.start) return "The end must be after the start.";
  for (const p of d.players) {
    const c = (p.character || "").trim();
    if (c && !gameMeta.characters.some((x) => x.toLowerCase() === c.toLowerCase())) return `Unknown character: "${c}". Pick one from the list.`;
  }
  if (d.mode === "teams" && new Set(d.players.filter((p) => p.name || p.character).map((p) => p.team)).size < 2) return "Teams need players on both sides.";
  return null;
}

async function saveEdit(err) {
  const d = editing.draft;
  const msg = problems(d);
  if (msg) { err.textContent = msg; err.hidden = false; return; }
  const list = gameList().map(copy);
  if (editing.isNew) list.push(d);
  else list[list.findIndex((g) => g.id === editing.id)] = d;
  await saveGames(list, err);
}

async function deleteGame(err) {
  if (!confirm("Delete this game? (Its clips stay.)")) return;
  await saveGames(gameList().filter((g) => g.id !== editing.id).map(copy), err);
}

async function saveGames(list, err) {
  try {
    const r = await api(`/api/sessions/${session.id}/games`, { method: "PUT",
      body: JSON.stringify({ version: session.games_version, games: list }) });
    session.games = r.games;
    session.games_version = r.games_version;
    editing = null;
    renderGames();
    renderClips(); // clips show their game's players/characters, so refresh them too
    loadGameMeta(); // new player names become suggestions
  } catch (e) {
    if (e.status === 409 && e.data) {  // someone else saved first: show theirs, keep nothing stale
      session.games = e.data.games;
      session.games_version = e.data.games_version;
      editing = null;
      renderGames();
      renderClips();
      showError("Someone else just changed these games, so your edit wasn't saved. Their version is shown; edit again if needed.");
      return;
    }
    err.textContent = e.message;
    err.hidden = false;
  }
}

// ---------- the timeline: games as bands, clips as dots ----------
function gameTimelineElements() {
  const out = [];
  gameWindows().forEach((w) => {
    const g = w.g;
    if (editing && editing.id === g.id) return;
    const title = `${gameName(g)}${matchupText(g) ? ` · ${matchupText(g)}` : ""}`;
    if (g.start != null && g.end != null) {
      out.push(el("div", { className: "tl-band", title, style: `left:${pct(g.start)}%;width:${pct(g.end) - pct(g.start)}%` }));
    } else {
      if (g.start != null) out.push(el("div", { className: "tl-marker kind-game_start", title, style: `left:${pct(g.start)}%` }));
      if (g.end != null) out.push(el("div", { className: "tl-marker kind-game_end", title, style: `left:${pct(g.end)}%` }));
    }
  });
  (session?.clips || []).forEach((c) => out.push(el("div", { className: "tl-clip", title: c.title, style: `left:${pct(c.start)}%` })));
  if (editing) {  // the game being edited: draggable flags for unlocked times, plain ticks otherwise
    const d = editing.draft;
    for (const which of ["start", "end"]) {
      if (d[which] == null) continue;
      if (!editing.unlocked[which]) {
        out.push(el("div", { className: `tl-marker kind-game_${which}`, title: `${which === "start" ? "Start" : "End"} (${fmt(d[which], false)})`,
                             style: `left:${pct(d[which])}%` }));
        continue;
      }
      out.push(withData(el("div", { className: `tl-ghandle g-${which}`, title: `Game ${which}: drag to adjust`,
                           style: `left:${pct(d[which])}%` }, el("span", { textContent: which === "start" ? "S" : "E" })), { which }));
    }
  }
  return out;
}
