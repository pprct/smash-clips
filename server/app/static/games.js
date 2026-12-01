// Games panel: the games in a session, editable by anyone (times, name, players, winner).
// Loaded after app.js and uses its helpers ($, el, fmt, api, main, session, ...).
"use strict";

const GAME_LEAD_IN = 2 + 10 / 60;  // "Clip game" starts this long before a game's start (= 1 s before the countdown's "3")
const GAME_TAIL = 9;     // ...and ends this long after "GAME!" (through the win-screen explosion)
const MAX_PLAYERS = 4;

let gameMeta = { characters: [], roster: [] };  // all fighters + remembered player names
let editing = null;  // { id, isNew, draft } while a game is being edited

async function loadGameMeta() {
  try { gameMeta = await api("/api/meta"); } catch { return; }
  $("charList").replaceChildren(...gameMeta.characters.map((c) => el("option", { value: c })));
  $("rosterList").replaceChildren(...gameMeta.roster.map((r) => el("option", { value: r.name })));
}

const gameList = () => session?.games || [];
function withData(node, data) { Object.entries(data).forEach(([k, v]) => { node.dataset[k] = v; }); return node; }
const gameName = (g, i) => g.name || `Game ${i + 1}`;
const copy = (x) => JSON.parse(JSON.stringify(x));

function playerText(p) {
  if (p.name && p.character) return `${p.name} (${p.character})`;
  return p.name || p.character || "?";
}

function matchup(g) {
  const ps = g.players || [];
  if (!ps.length) return el("span", { className: "muted", textContent: "No players yet" });
  const trophy = " 🏆";
  if (g.mode === "teams") {
    const side = (team) => el("span", { className: `team team-${team}` },
      `${team === "red" ? "Red" : "Blue"}: ${ps.filter((p) => p.team === team).map(playerText).join(" & ")}`,
      g.winner?.team === team ? trophy : "");
    return el("span", {}, side("red"), " vs ", side("blue"));
  }
  const parts = ps.map((p, i) => playerText(p) + (g.winner?.player === i ? trophy : ""));
  return el("span", { textContent: parts.join(g.mode === "ffa" ? " · " : " vs ") });
}

function timesText(g) {
  const s = g.start != null ? fmt(g.start, false) : "?";
  const e = g.end != null ? fmt(g.end, false) : "?";
  return `${s} – ${e}`;
}

// ---------- list ----------
function renderGames() {
  const box = $("gamesPanel");
  const list = gameList();
  const rows = list.map((g, i) => (editing && editing.id === g.id ? editor(i) : gameCard(g, i)));
  if (editing && editing.isNew) rows.push(editor(-1));
  box.replaceChildren(
    el("div", { className: "row-between" },
      el("h3", { textContent: list.length ? `Games (${list.length})` : "Games" }),
      el("button", { textContent: "+ Add game", title: "Add a game starting at the current time", onclick: addGame,
                     disabled: !!editing })),
    ...(rows.length ? [el("ul", { className: "game-list" }, ...rows)]
      : [el("p", { className: "muted small", textContent:
          "No games yet. Games the uploader finds appear here; + Add game adds one at the current time." })]));
  renderTimelineMarkers();
}

function gameCard(g, i) {
  return el("li", { className: "game-card" },
    el("div", { className: "game-main" },
      el("strong", { textContent: gameName(g, i) }),
      el("span", { className: "muted small", textContent: ` ${timesText(g)}` }),
      el("div", { className: "small" }, matchup(g))),
    el("div", { className: "game-actions" },
      el("button", { textContent: "▶", title: "Go to the start", onclick: () => { main.currentTime = g.start ?? g.end ?? 0; } }),
      el("button", { textContent: "✂ Clip game", title: "Set In/Out to this whole game", onclick: () => clipGame(g, i) }),
      el("button", { textContent: "✎ Edit", disabled: !!editing, onclick: () => startEdit(g) })));
}

// The game a clip belongs to: the one it starts in (same rule as games.py: game_for).
const CLIP_LEAD = 5;
function gameForClip(c) {
  const list = [...gameList()].sort((a, b) => (a.start ?? a.end ?? 0) - (b.start ?? b.end ?? 0));
  const wins = [];
  let prevEnd = 0;
  list.forEach((g) => {
    wins.push({ g, lo: Math.max(0, g.start != null ? g.start - CLIP_LEAD : prevEnd), hi: g.end });
    if (g.end != null) prevEnd = g.end;
  });
  wins.forEach((w, i) => { if (w.hi == null) w.hi = i + 1 < wins.length ? wins[i + 1].lo : Infinity; });
  let found = null;
  wins.forEach((w) => { if (w.lo <= c.start && c.start < w.hi) found = w; });
  return found ? { game: found.g, number: list.indexOf(found.g) + 1 } : null;
}

function clipGame(g, i) {
  const prevEnd = gameList().slice(0, i).reverse().find((x) => x.end != null)?.end;
  // No start known: begin just after the previous game (or at the very start of the video).
  const start = g.start != null ? g.start - GAME_LEAD_IN : prevEnd != null ? prevEnd + GAME_TAIL : 0;
  inPoint = Math.max(0, start);
  outPoint = g.end != null ? Math.min(totalTime(), g.end + GAME_TAIL) : totalTime();
  if (!$("clipTitle").value.trim()) $("clipTitle").value = gameName(g, i);
  main.pause();
  main.currentTime = inPoint;
  updateInOut();
}

// ---------- editing ----------
function startEdit(g) {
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

function editor(i) {
  const d = editing.draft;
  d.mode = modeFor(d);
  if (d.mode === "teams") d.players.forEach((p, k) => { if (p.team !== "red" && p.team !== "blue") p.team = k < 2 ? "red" : "blue"; });
  const label = i >= 0 ? gameName(gameList()[i], i) : "New game";
  const err = el("p", { className: "error", hidden: true });

  const unlocked = editing.unlocked;
  const timeRow = (which) => {
    const open = unlocked[which] || d[which] == null;
    return el("div", { className: "edit-row" },
      el("span", { className: "edit-label", textContent: which === "start" ? "Start" : "End" }),
      withData(el("span", { className: "time-val", textContent: d[which] != null ? fmt(d[which]) : "not set" }), { time: which }),
      el("button", { textContent: "Go", disabled: d[which] == null, onclick: () => { if (d[which] != null) main.currentTime = d[which]; } }),
      ...(d[which] != null ? [el("button", { textContent: unlocked[which] ? "Done" : "Edit",
        title: unlocked[which] ? "Lock this time again" : "Change this time",
        onclick: () => { unlocked[which] = !unlocked[which]; renderGames(); } })] : []),
      ...(open ? [el("button", { textContent: "Set to playhead", onclick: () => setDraftTime(which, main.currentTime) })] : []),
      ...(open && which === "end" && d.end != null ? [el("button", { className: "link small", textContent: "clear",
        onclick: () => { d.end = null; renderGames(); } })] : []));
  };

  const players = d.players.map((p, k) => {
    const name = el("input", { type: "text", value: p.name || "", placeholder: `Player ${k + 1}`, maxLength: 40 });
    name.setAttribute("list", "rosterList");
    const ch = el("input", { type: "text", value: p.character || "", placeholder: "Character", maxLength: 40 });
    ch.setAttribute("list", "charList");
    name.oninput = () => { p.name = name.value; };
    name.onchange = () => {  // fill in the character this player used last time
      const known = gameMeta.roster.find((r) => r.name.toLowerCase() === name.value.trim().toLowerCase());
      if (known && known.last_character && !p.character) { p.character = known.last_character; ch.value = p.character; }
    };
    ch.oninput = () => { p.character = ch.value; };
    const win = el("button", { className: `win-btn${d.winner?.player === k ? " on" : ""}`, textContent: "🏆",
      title: "Winner", hidden: d.mode === "teams",
      onclick: () => { d.winner = d.winner?.player === k ? null : { player: k }; renderGames(); } });
    const team = el("select", { hidden: d.mode !== "teams", onchange: () => { p.team = team.value; } },
      el("option", { value: "red", textContent: "Red", selected: p.team === "red" }),
      el("option", { value: "blue", textContent: "Blue", selected: p.team === "blue" }));
    team.className = `team-select team-${p.team}`;
    team.addEventListener("change", () => { team.className = `team-select team-${team.value}`; });
    const remove = el("button", { className: "link", textContent: "✕", title: "Remove player",
      onclick: () => { d.players.splice(k, 1); if (d.winner?.player != null) d.winner = null; renderGames(); } });
    return el("div", { className: "player-row" }, win, name, ch, team, remove);
  });

  const modeToggle = d.players.length === MAX_PLAYERS ? el("div", { className: "edit-row" },
    el("span", { className: "edit-label", textContent: "Mode" }),
    el("span", { className: "segmented" },
      el("button", { textContent: "Teams", className: d.mode === "teams" ? "on" : "",
                     onclick: () => { d.fourMode = "teams"; d.winner = null; renderGames(); } }),
      el("button", { textContent: "Free-for-all", className: d.mode === "ffa" ? "on" : "",
                     onclick: () => { d.fourMode = "ffa"; d.winner = null; renderGames(); } }))) : null;

  const teamWinner = d.mode === "teams" ? el("div", { className: "edit-row" },
    el("span", { className: "edit-label", textContent: "Winner" }),
    el("span", { className: "segmented" },
      ...["red", "blue"].map((t) => el("button", { className: `${d.winner?.team === t ? "on " : ""}team-${t}`,
        textContent: `${t === "red" ? "Red" : "Blue"} won`, onclick: () => { d.winner = d.winner?.team === t ? null : { team: t }; renderGames(); } })))) : null;

  const nameInput = el("input", { type: "text", value: d.name || "", placeholder: label === "New game" ? "Game name (optional)" : label, maxLength: 60 });
  nameInput.oninput = () => { d.name = nameInput.value; };

  return el("li", { className: "game-card editing" },
    el("div", { className: "edit-row" }, el("span", { className: "edit-label", textContent: "Name" }), nameInput),
    timeRow("start"), timeRow("end"),
    ...(unlocked.start || unlocked.end ? [el("p", { className: "muted small",
      textContent: "Tip: you can also drag the unlocked S / E flag on the timeline." })] : []),
    el("div", { className: "edit-label", textContent: d.mode === "ffa" && d.players.length > 2 ? "Players (free-for-all)" : "Players" }),
    ...players,
    el("button", { textContent: "+ Add player", disabled: d.players.length >= MAX_PLAYERS,
                   onclick: () => { d.players.push({ name: "", character: "" }); renderGames(); } }),
    ...(modeToggle ? [modeToggle] : []),
    ...(teamWinner ? [teamWinner] : []),
    err,
    el("div", { className: "edit-buttons" },
      el("button", { className: "primary", textContent: "Save", onclick: () => saveEdit(err) }),
      el("button", { textContent: "Cancel", onclick: cancelEdit }),
      ...(editing.isNew ? [] : [el("button", { className: "danger", textContent: "Delete game", onclick: () => deleteGame(err) })])));
}

function problems(d) {
  if (d.start == null && d.end == null) return "Set a start or an end time.";
  if (d.start != null && d.end != null && d.end <= d.start) return "The end must be after the start.";
  for (const p of d.players) {
    const c = (p.character || "").trim();
    if (c && !gameMeta.characters.some((x) => x.toLowerCase() === c.toLowerCase())) return `Unknown character: "${c}". Pick one from the list.`;
  }
  if (d.mode === "teams" && new Set(d.players.filter((p) => p.name || p.character).map((p) => p.team)).size < 2) return "Teams need players on both Red and Blue.";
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

// ---------- timeline ticks / flags for games ----------
function gameTimelineElements() {
  const out = [];
  gameList().forEach((g) => {
    if (editing && editing.id === g.id) return;
    if (g.start != null) out.push(el("div", { className: "tl-marker kind-game_start", title: `Start (${fmt(g.start, false)})`, style: `left:${pct(g.start)}%` }));
    if (g.end != null) out.push(el("div", { className: "tl-marker kind-game_end", title: `End (${fmt(g.end, false)})`, style: `left:${pct(g.end)}%` }));
  });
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
