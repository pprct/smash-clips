// Stats and Find tabs: every game and clip from every session (/api/library). Plain JS.
// All the counting happens here in the browser; the server just hands over the list.
// Filters live in the address (#/stats?p=Sam&vs=Shelly&vc=Pikachu&range=30d), so a view
// can be bookmarked or pasted to a friend.
"use strict";

let library = null;
let libraryAt = 0;

async function loadLibrary(force = false) {
  if (!force && library && Date.now() - libraryAt < 60000) return library;
  library = await api(`/api/library${force ? "?refresh=1" : ""}`);
  libraryAt = Date.now();
  library.gameByKey = new Map(library.games.map((g) => [`${g.session_id}/${g.id}`, g]));
  library.games.sort((a, b) => (b.played_at || "").localeCompare(a.played_at || ""));
  // Find shows everyone by name. Stats counts people marked "Other" (Players tab) together,
  // as one "Other players".
  library.allGames = library.games;
  const others = new Set((library.other_players || []).map(norm));
  if (others.size) {
    library.games = library.allGames.map((g) => ({ ...g, players: (g.players || []).map((p) =>
      others.has(norm(p.name)) ? { ...p, name: OTHER_PLAYERS } : p) }));
  }
  // Stats can count every Random pick as one "Random" character (the 🎲 toggle) instead of
  // what Random gave them.
  library.statsGames = library.games;
  library.hasRandom = library.games.some((g) => (g.players || []).some((p) => p.random && p.character));
  library.randomGames = !library.hasRandom ? library.games : library.games.map((g) => ({ ...g,
    players: (g.players || []).map((p) => (p.random && p.character ? { ...p, character: RANDOM, got: p.character } : p)) }));
  library.clips.sort((a, b) => (b.played_at || b.created_at || "").localeCompare(a.played_at || a.created_at || ""));
  return library;
}
const libClipGame = (c) => (c.game_id ? library.gameByKey.get(`${c.session_id}/${c.game_id}`) : null);

// ---------- shared bits ----------
const norm = (s) => String(s || "").trim().toLowerCase();
const OTHER_PLAYERS = "Other players";
const RANDOM = "Random";  // Stats' stand-in character for every Random pick (rnd=1)
const filled = (g) => (g.players || []).filter((p) => p.name || p.character);
const libPct = (x) => `${Math.round(x * 100)}%`;
const dateText = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "");
const sessionLink = (sid, t) => `#/s/${sid}?t=${Math.max(0, Math.round((t || 0) * 100) / 100)}`;

function readParams(defaults) {
  const q = new URLSearchParams(location.hash.split("?")[1] || "");
  const f = { ...defaults };
  for (const k of Object.keys(defaults)) if (q.has(k)) f[k] = q.get(k);
  return f;
}
// push: a new step in the browser's history, so Back (the browser's or Stats' own) returns to
// the filters before it. Otherwise the current step is just updated (e.g. typing in Find).
function writeParams(page, f, defaults, push = false) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v && v !== defaults[k]) q.set(k, v);
  const hash = `#/${page}${q.toString() ? `?${q}` : ""}`;
  if (location.hash === hash) return;
  // no hashchange either way: we re-render ourselves
  if (push) history.pushState({ statsDepth: (history.state?.statsDepth || 0) + 1 }, "", hash);
  else history.replaceState(history.state, "", hash);
}

// Every player name in the library (most games first). Names match ignoring case.
function knownPlayers(games = library.games) {
  const count = new Map();
  for (const g of games) for (const p of g.players || []) {
    if (!p.name) continue;
    const e = count.get(norm(p.name)) || { name: p.name, n: 0 };
    e.n++; count.set(norm(p.name), e);
  }
  return [...count.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).map((e) => e.name);
}
function knownCharacters() {
  const seen = new Set(library.games.flatMap((g) => (g.players || []).map((p) => p.character).filter(Boolean)));
  return library.characters.filter((c) => seen.has(c));
}

// ---------- dates ----------
const RANGES = [["all", "All time"], ["7d", "Past week"], ["30d", "Past month"], ["90d", "Past 3 months"], ["365d", "Past year"], ["custom", "Dates…"]];

function dateBounds(f) {
  if (f.range === "custom") {
    return { from: f.from ? new Date(`${f.from}T00:00:00`) : null, to: f.to ? new Date(`${f.to}T23:59:59`) : null };
  }
  const days = parseInt(f.range, 10);
  return { from: days ? new Date(Date.now() - days * 86400000) : null, to: null };
}
function inDates(iso, bounds) {
  if (!bounds.from && !bounds.to) return true;
  if (!iso) return false;
  const d = new Date(iso);
  return (!bounds.from || d >= bounds.from) && (!bounds.to || d <= bounds.to);
}

function libLoading(pane) {
  if (!library) pane.replaceChildren(el("p", { className: "muted", textContent: "Loading every game and clip…" }));
}
function libError(pane, err) {
  pane.replaceChildren(el("p", { className: "error", textContent: `Couldn't load games and clips: ${err.message}` }));
}
function refreshButton(rerender) {
  const b = el("button", { textContent: "Refresh", title: "Fetch the latest games and clips" });
  b.onclick = async () => { b.disabled = true; try { await loadLibrary(true); } finally { rerender(); } };
  return b;
}

// =====================================================================
// Stats
// =====================================================================
// p = player, mc = their character ("playing as"), vs = opponent, vc = opponent's character
// view: "fun" (totals, everyone) or "sweat" (win rates). mode "" = that view's default.
// Sweat controls: show = rate|wins, sort = rate|wins|games, min = fewest games a row needs.
// Fun control: count = games|kos. rnd = "1": every Random pick counts as one "Random" character.
// p / mc / vs / vc are checkbox lists: "a,b" keeps only those, and xp / xmc / xvs / xvc ("a,b")
// leave those out. Neither set = everyone / every character.
const STATS_DEFAULTS = { view: "fun", p: "", xp: "", mc: "", xmc: "", vs: "", xvs: "", vc: "", xvc: "", mode: "", xmode: "",
  range: "all", from: "", to: "", show: "rate", sort: "rate", min: "0", count: "games", rs: "pct", rnd: "" };
// Mode is a checkbox list too (mode / xmode). "" with no xmode = the view's default (Sweat: 1v1,
// Fun: every mode); "all" = every mode, written when Sweat's default is cleared.
const MODE_NAMES = { "1v1": "1v1", ffa: "FFA", teams: "Teams" };
const VIEW_KEY = "smashclips.statsView";
let statsShowAllGames = false;

function readStatsParams() {
  const f = readParams(STATS_DEFAULTS);
  if (!new URLSearchParams(location.hash.split("?")[1] || "").has("view")) {
    try { f.view = localStorage.getItem(VIEW_KEY) === "sweat" ? "sweat" : "fun"; } catch { /* default */ }
  }
  return f;
}
// The filters actually applied (each view has its own default mode).
const effective = (f) => withPicks({ ...f, min: parseInt(f.min, 10) || 0,
  mode: f.mode === "all" ? "" : f.mode || (f.view === "sweat" && !f.xmode ? "1v1" : "") });

// ---------- checkbox filters ----------
const splitList = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);
// One checkbox filter. has(v): is v ticked. single: the one name when it's "only" one thing.
function pickOf(f, key) {
  const only = splitList(f[key]), except = splitList(f[`x${key}`]);
  const on = new Set(only.map(norm)), off = new Set(except.map(norm));
  return { key, only, except, all: !only.length && !except.length,
    has: (v) => (on.size ? on.has(norm(v)) : !off.has(norm(v))), single: only.length === 1 ? only[0] : "" };
}
const withPicks = (f) => ({ ...f, P: pickOf(f, "p"), MC: pickOf(f, "mc"), VS: pickOf(f, "vs"), VC: pickOf(f, "vc"), MO: pickOf(f, "mode") });
const modeOk = (q, g) => q.MO.all || q.MO.has(g.mode || "");
const onlyThis = (key, v) => ({ [key]: v, [`x${key}`]: "" });  // tapping a bar: just that one
// Touch screens: player names don't open the single-player view (too easy to hit by accident); use the filter.
const touch = window.matchMedia("(hover: none)");
const openPlayer = (change, name) => (touch.matches ? null : () => change(onlyThis("p", name)));

// One game seen from one player's side, or null if they weren't in it.
function perspective(g, name) {
  const ps = g.players || [];
  const i = ps.findIndex((p) => p.name && norm(p.name) === norm(name));
  if (i < 0) return null;
  const me = ps[i];
  const opps = ps.filter((p, j) => j !== i && (p.name || p.character) && (g.mode !== "teams" || p.team !== me.team));
  let result = null;  // "W", "L", or null when nobody set the winner
  if (g.winner) result = (g.mode === "teams" ? g.winner.team === me.team : g.winner.player === i) ? "W" : "L";
  const kos = Number.isInteger(me.kos) && opps.length && opps.every((p) => Number.isInteger(p.kos));
  const dmg = Number.isFinite(me.damage) && opps.length && opps.every((p) => Number.isFinite(p.damage));
  return { g, me, opps, result, kosFor: kos ? me.kos : null, kosAgainst: kos ? opps.reduce((s, p) => s + p.kos, 0) : null,
    dmgFor: dmg ? me.damage : null, dmgAgainst: dmg ? opps.reduce((s, p) => s + p.damage, 0) : null };
}

// Against: ticking only some players keeps games with any of them; unticking someone drops
// every game they were an opponent in. Their character works the same way, on the opponents
// "Against" keeps (or all of them). skip: filters to ignore (for counting another filter's options).
const againstOk = (pick, values) => pick.all || (pick.only.length ? values.some((v) => pick.has(v)) : values.every((v) => pick.has(v)));
const targets = (x, f) => (f.VS.only.length ? x.opps.filter((p) => f.VS.has(p.name)) : x.opps);
function statsMatches(x, f, bounds, skip = "") {
  if (!f.P) f = withPicks(f);
  if (!skip.includes("mode") && !modeOk(f, x.g)) return false;
  if (!inDates(x.g.played_at, bounds)) return false;
  if (!skip.includes("mc") && !f.MC.all && !f.MC.has(x.me.character || "")) return false;
  if (!skip.includes("vs") && !againstOk(f.VS, x.opps.map((p) => p.name || ""))) return false;
  if (!skip.includes("vc") && !againstOk(f.VC, targets(x, f).map((p) => p.character || ""))) return false;
  return true;
}

function perspectives(name, f, bounds) {
  return library.games.map((g) => perspective(g, name)).filter((x) => x && statsMatches(x, f, bounds));
}

function tally(xs) {
  const t = { games: xs.length, w: 0, l: 0, kosFor: 0, kosAgainst: 0, kosGames: 0, dmgFor: 0, dmgAgainst: 0, dmgGames: 0 };
  for (const x of xs) {
    if (x.result === "W") t.w++;
    else if (x.result === "L") t.l++;
    if (x.kosFor != null) { t.kosFor += x.kosFor; t.kosAgainst += x.kosAgainst; t.kosGames++; }
    if (x.dmgFor != null) { t.dmgFor += x.dmgFor; t.dmgAgainst += x.dmgAgainst; t.dmgGames++; }
  }
  t.decided = t.w + t.l;
  t.rate = t.decided ? t.w / t.decided : null;
  return t;
}

async function showStats() {
  const pane = $("statsPane");
  libLoading(pane);
  try { await loadLibrary(); } catch (err) { libError(pane, err); return; }
  renderStats();
}

let statsGroup = null;  // changes inside one open checkbox list make one Back step

function renderStats() {
  const f = readStatsParams();
  // Every count below reads library.games: with the 🎲 toggle on, Random picks show as "Random".
  library.games = f.rnd && library.hasRandom ? library.randomGames : library.statsGames;
  try { renderStatsWith(f); } finally { library.games = library.statsGames; }
}

function renderStatsWith(f) {
  const pane = $("statsPane");
  if (!library.admin) f.view = "fun";  // Sweat mode is admin-only (the server leaves out winners otherwise)
  // group: the checkbox list a change came from. The first change in it is a new Back step,
  // the rest update that step, until the list is closed.
  const change = (patch, group = null) => {
    if ("view" in patch && patch.view !== f.view) {
      patch = { ...patch, mode: "" };  // each view starts on its own default mode
      try { localStorage.setItem(VIEW_KEY, patch.view); } catch { /* not remembered */ }
    }
    Object.assign(f, patch);
    if ("p" in patch) statsShowAllGames = false;
    const push = !group || group !== statsGroup;
    statsGroup = group;
    const write = { ...f };
    if (write.view === "fun") delete write.view;  // the default; omitted unless sweat
    writeParams("stats", { view: f.view === "sweat" ? "sweat" : "", ...write }, { ...STATS_DEFAULTS, view: "" }, push);
    renderStats();
  };
  const q = effective(f);
  const fun = f.view !== "sweat";
  const bounds = dateBounds(q);
  const facets = fun ? funFacets(q, bounds) : sweatFacets(q, bounds);

  const filters = el("div", { className: "lib-filters card" },
    el("div", { className: "lib-selects" },
      multiPick("Player", q.P, facets.players, change, "Everyone"),
      multiPick(fun ? "Character" : "Playing as", q.MC, facets.chars, change, "Any character"),
      ...(fun ? [] : [
        multiPick("Against", q.VS, facets.vs, change, "Anyone"),
        multiPick(q.VS.single ? `${q.VS.single} playing` : "Their character", q.VC, facets.vc, change, "Any character")]),
      multiPick("Mode", q.MO, facets.modes, change, "All modes", (v) => MODE_NAMES[v] || v),
      rangePick(f, change, facets.dated),
      ...(library.hasRandom ? [el("button", { className: `rnd-toggle${f.rnd ? " on" : ""}`, "aria-pressed": String(!!f.rnd),
        textContent: "🎲 Combine Random",
        title: f.rnd ? "Random picks count as one \"Random\" character. Tap to count what Random gave them instead."
          : "Random picks count as what Random gave them. Tap to count them all as one \"Random\" character.",
        onclick: () => change({ rnd: f.rnd ? "" : "1", mc: "", xmc: "", vc: "", xvc: "" }) })] : [])));

  const filtered = ["p", "xp", "mc", "xmc", "vs", "xvs", "vc", "xvc", "mode", "xmode", "from", "to"].some((k) => f[k]) || f.range !== "all";
  const head = el("div", { className: "row-between" },
    el("span", { className: "stats-title" },
      ...(history.state?.statsDepth > 0 ? [el("button", { className: "back-btn", textContent: "← Back",
        title: "Undo the last filter change", onclick: () => history.back() })] : []),
      el("h2", { textContent: q.P.single ? `${q.P.single}'s stats` : "Stats" })),
    el("span", { className: "stats-actions" },
      ...(filtered ? [el("button", { textContent: "Reset", title: "Clear every filter",
        onclick: () => change(Object.fromEntries(["p", "xp", "mc", "xmc", "vs", "xvs", "vc", "xvc", "mode", "xmode", "from", "to"]
          .map((k) => [k, ""]).concat([["range", "all"]]))) })] : []),
      refreshButton(renderStats)));
  const foot = !library.admin ? null : el("div", { className: "mode-foot" },
    el("div", { className: "seg", role: "group", "aria-label": "Stats view" },
      el("button", { className: fun ? "on" : "", textContent: "🎉 Fun mode", "aria-pressed": String(fun), onclick: () => change({ view: "fun" }) }),
      el("button", { className: fun ? "" : "on", textContent: "💪 Sweat mode", "aria-pressed": String(!fun), onclick: () => change({ view: "sweat" }) })),
    ...(fun ? [] : [el("p", { className: "sweat-note", textContent: "Sweat mode is only visible to you (admin login)." })]));

  if (!library.games.some((g) => filled(g).length)) {
    pane.replaceChildren(head, el("p", { className: "muted",
      textContent: "No games with players yet. Open a session and fill in its Games tab: players, characters and who won." }));
    return;
  }
  const body = fun ? [...funStats(q, bounds, change), funMostActive()]
    : [charChart(q, bounds, change), sweatControls(q, change), ...(q.P.single ? playerStats(q, bounds, change) : leaderboard(q, bounds, change, knownPlayers()))];
  pane.replaceChildren(head, filters, ...body, ...(foot ? [foot] : []));
  if (pickFocus) {  // keep the keyboard where it was in an open checkbox list
    const box = pane.querySelector(`[data-pick="${CSS.escape(pickFocus)}"]`);
    if (box) box.focus();
  }
}

// ---------- what each filter can still offer ----------
// Each filter lists only what still has games once every *other* filter is applied, with
// how many games. (Ticked things always stay listed so they can be unticked.)
const gameKey = (g) => `${g.session_id}/${g.id}`;
function counter() {
  const m = new Map();
  return {
    add(v, g) { if (!v) return; const k = norm(v); if (!m.has(k)) m.set(k, { v, games: new Set() }); m.get(k).games.add(gameKey(g)); },
    list() { return [...m.values()].map((e) => ({ v: e.v, n: e.games.size })).sort((a, b) => b.n - a.n || a.v.localeCompare(b.v)); },
  };
}
const NO_DATES = { from: null, to: null };

// Sweat: every game from every player's side.
function sweatFacets(q, bounds) {
  const xs = [];
  for (const name of knownPlayers()) for (const g of library.games) {
    const x = perspective(g, name);
    if (x) xs.push(x);
  }
  const players = counter(), chars = counter(), vs = counter(), vc = counter(), modes = counter();
  const dated = new Map();  // game -> played_at, for games that match everything but the dates
  for (const x of xs) {
    if (!q.P.has(x.me.name)) { if (statsMatches(x, q, bounds)) players.add(x.me.name, x.g); continue; }
    if (statsMatches(x, q, NO_DATES)) dated.set(gameKey(x.g), x.g.played_at);
    if (!inDates(x.g.played_at, bounds)) continue;
    if (statsMatches(x, q, bounds)) players.add(x.me.name, x.g);
    if (statsMatches(x, q, bounds, "mc")) chars.add(x.me.character, x.g);
    if (statsMatches(x, q, bounds, "vs vc")) for (const o of x.opps) if (q.VC.all || q.VC.has(o.character || "")) vs.add(o.name, x.g);
    if (statsMatches(x, q, bounds, "vc")) for (const o of targets(x, q)) vc.add(o.character, x.g);
    if (statsMatches(x, q, bounds, "mode")) modes.add(x.g.mode, x.g);
  }
  return { players: players.list(), chars: chars.list(), vs: vs.list(), vc: vc.list(), modes: modes.list(), dated };
}

// Fun: every (game, player) in the date range.
function funFacets(q, bounds) {
  const players = counter(), chars = counter(), modes = counter();
  const dated = new Map();
  for (const g of library.games) {
    const dOk = inDates(g.played_at, bounds), mOk = modeOk(q, g);
    for (const p of g.players || []) {
      if (!p.name && !p.character) continue;
      const pOk = q.P.all || q.P.has(p.name || ""), cOk = q.MC.all || q.MC.has(p.character || "");
      if (mOk && pOk && cOk) dated.set(gameKey(g), g.played_at);
      if (!dOk) continue;
      if (mOk && cOk) players.add(p.name, g);
      if (mOk && pOk) chars.add(p.character, g);
      if (pOk && cOk) modes.add(g.mode, g);
    }
  }
  return { players: players.list(), chars: chars.list(), modes: modes.list(), dated };
}

// ---------- a checkbox list ----------
// Starts with everything ticked. Untick to leave things out (stored as x<key>; "Unselect all"
// leaves out every listed option), or "only" to keep just one (stored as <key>; ticking more adds to it).
let openPick = null;   // which list is open (kept open while its boxes re-render the page)
let pickFocus = null;  // the box that had the keyboard
function multiPick(label, pick, options, change, anyText, fmt = (v) => v) {
  const rows = [...options];
  const listed = new Set(rows.map((o) => norm(o.v)));
  for (const v of [...pick.only, ...pick.except]) if (!listed.has(norm(v))) rows.push({ v, n: 0 });
  const set = (only, except) => {
    // Player: one person left ticked, however you got there, is that person's own stats page.
    if (pick.key === "p" && !only.length && except.length) {
      const off = new Set(except.map(norm));
      const left = rows.filter((o) => !off.has(norm(o.v)));
      if (left.length === 1) [only, except] = [[left[0].v], []];
    }
    // Mode: "all" so Sweat's 1v1 default doesn't come back.
    if (pick.key === "mode" && !only.length && !except.length) only = ["all"];
    change({ [pick.key]: only.join(","), [`x${pick.key}`]: except.join(",") }, pick.key);
  };
  const without = (list, v) => list.filter((x) => norm(x) !== norm(v));
  const toggle = (v, on) => {
    if (pick.only.length) set(on ? [...pick.only, v] : without(pick.only, v), []);
    else set([], on ? without(pick.except, v) : [...pick.except, v]);
  };
  const ticked = rows.filter((o) => pick.has(o.v)).map((o) => o.v);
  const names = (vs) => vs.map(fmt).join(", ");
  const summary = pick.all ? anyText : pick.only.length ? names(pick.only)
    : !ticked.length ? "None" : ticked.length <= pick.except.length ? names(ticked) : `All but ${names(pick.except)}`;
  const menu = el("div", { className: "mp-menu" },
    el("div", { className: "mp-top" },
      el("button", { className: "link small", textContent: "Select all", disabled: pick.all, onclick: () => set([], []) }),
      el("button", { className: "link small", textContent: "Unselect all", disabled: !rows.length || rows.every((o) => !pick.has(o.v)),
        onclick: () => set([], rows.map((o) => o.v)) })),
    ...(rows.length ? [] : [el("p", { className: "muted small", textContent: "Nothing left with the other filters." })]),
    ...rows.map((o) => {
      const id = `${pick.key}|${norm(o.v)}`;
      const box = el("input", { type: "checkbox", checked: pick.has(o.v) });
      box.dataset.pick = id;
      box.onchange = () => { pickFocus = id; toggle(o.v, box.checked); };
      return el("div", { className: `mp-row${o.n ? "" : " empty"}` },
        el("label", {}, box, el("span", { className: "mp-name", textContent: fmt(o.v) }),
          el("span", { className: "muted small mp-n", textContent: String(o.n) })),
        el("button", { className: "link small mp-only", textContent: "only", title: `Only ${fmt(o.v)}`,
          onclick: () => { pickFocus = null; set([o.v], []); } }));
    }),
    ...(rows.length ? [el("p", { className: "muted small mp-note", textContent: "Counts update to reflect all filters" })] : []));
  return dropdown(pick.key, label, summary, !pick.all, menu);
}

// The dropdown shell every stats filter shares: a labelled box showing the current choice, and a
// menu that stays open while its changes re-draw the page (key: which one; set: not the default).
function dropdown(key, label, summary, set, menu) {
  const d = el("details", { className: "mp" },
    el("summary", { className: "lib-field" },
      el("span", { textContent: label }),
      el("span", { className: `mp-value${set ? " set" : ""}`, textContent: summary })),
    menu);
  d.open = openPick === key;
  d.addEventListener("toggle", () => {
    if (d.open) {
      openPick = key; document.querySelectorAll("details.mp[open]").forEach((o) => o !== d && (o.open = false));
      menu.classList.toggle("flip", d.getBoundingClientRect().left + menu.offsetWidth > document.documentElement.clientWidth - 8);
    }
    else if (openPick === key && d.isConnected) { openPick = null; pickFocus = null; statsGroup = null; }
  });
  return d;
}

// Time: one choice, so radio rows in the same dropdown. "Dates…" shows From/To inside it.
// dated: game -> played_at for games matching every other filter, to count each range.
function rangePick(f, change, dated) {
  const count = (b) => [...dated.values()].filter((iso) => inDates(iso, b)).length;
  const fmtDay = (s) => {
    if (!s) return "";
    const d = new Date(`${s}T00:00:00`);
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
  };
  const rows = RANGES.map(([key, label]) => {
    const id = `range|${key}`, n = count(dateBounds({ ...f, range: key }));
    const radio = el("input", { type: "radio", name: "stats-range", checked: f.range === key });
    radio.dataset.pick = id;
    radio.onchange = () => { pickFocus = id; change({ range: key }, "range"); };
    return el("div", { className: `mp-row${n ? "" : " empty"}` },
      el("label", {}, radio, el("span", { className: "mp-name", textContent: label }),
        el("span", { className: "muted small mp-n", textContent: String(n) })));
  });
  const input = (key, label) => {
    const box = el("input", { type: "date", value: f[key] || "", onchange: (e) => { pickFocus = `range|${key}`; change({ [key]: e.target.value }, "range"); } });
    box.dataset.pick = `range|${key}`;
    return el("label", { className: "lib-field" }, el("span", { textContent: label }), box);
  };
  const custom = f.range === "custom";
  const summary = !custom ? RANGES.find(([k]) => k === f.range)?.[1] || "All time"
    : f.from || f.to ? `${fmtDay(f.from) || "Start"} – ${fmtDay(f.to) || "today"}` : "Dates…";
  const menu = el("div", { className: "mp-menu" }, ...rows,
    ...(custom ? [el("div", { className: "lib-dates mp-dates" }, input("from", "From"), input("to", "To"))] : []),
    el("p", { className: "muted small mp-note", textContent: "Counts update to reflect all filters" }));
  return dropdown("range", "Time", summary, f.range !== "all", menu);
}
// A click outside an open list (or Esc) closes it.
document.addEventListener("click", (e) => {
  if (!e.target.isConnected) return;  // the list re-drew under the click
  document.querySelectorAll("details.mp[open]").forEach((d) => { if (!d.contains(e.target)) d.open = false; });
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const d = document.querySelector("details.mp[open]");
  if (d) { d.open = false; d.querySelector("summary").focus(); }
});

function seg(label, value, options, onpick, suffix) {
  return el("span", { className: "seg-wrap" },
    ...(label ? [el("span", { className: "seg-label", textContent: label })] : []),
    el("span", { className: "seg", role: "group", "aria-label": label },
      ...options.map(([key, text]) => el("button", { className: value === key ? "on" : "", textContent: text,
        "aria-pressed": String(value === key), onclick: () => onpick(key) }))),
    ...(suffix ? [el("span", { className: "seg-label", textContent: suffix })] : []));
}

// ---------- Characters: how often vs how well ----------
// One icon per character the picked players used: across = games played (square-root scale, so
// a 40-game main doesn't squash everyone else), up = win rate or wins (the Show control).
// Every filter applies except the player's own character. Dashed lines: the median games, and
// 50% (or the median wins). Hover for the numbers; tap to filter by that character.
function charChart(q, bounds, change) {
  const section = el("section", { className: "card lib-section" });
  const byChar = new Map();
  for (const name of knownPlayers()) {
    if (!q.P.has(name)) continue;
    for (const g of library.games) {
      const x = perspective(g, name);
      if (!x || !x.me.character || !statsMatches(x, q, bounds, "mc")) continue;
      if (!byChar.has(x.me.character)) byChar.set(x.me.character, { list: [], who: new Map() });
      const c = byChar.get(x.me.character);
      c.list.push(x);
      if (!c.who.has(x.me.name)) c.who.set(x.me.name, []);
      c.who.get(x.me.name).push(x);
    }
  }
  const pts = [...byChar].map(([char, c]) => ({ char, t: tally(c.list), who: c.who }))
    .filter((p) => p.t.decided && p.t.games >= q.min);
  const wins = q.show === "wins";
  section.append(el("div", { className: "row-between wrap" },
    el("h3", { textContent: wins ? "Wins vs games played, by character" : "Win rate vs games played, by character" }),
    seg("Up is", q.show, [["rate", "Win rate"], ["wins", "Wins"]], (v) => change({ show: v, sort: v }))));
  if (pts.length < 2) {
    section.append(el("p", { className: "muted small", textContent: "Not enough characters with a winner set for these filters." }));
    return section;
  }
  const maxG = Math.max(4, ...pts.map((p) => p.t.games));
  const maxW = Math.max(2, ...pts.map((p) => p.t.w));
  const sx = (g) => Math.sqrt(g) / Math.sqrt(maxG);
  const sy = (p) => (wins ? p.t.w / maxW : p.t.rate);
  const median = (a) => { const v = [...a].sort((x, y) => x - y), m = v.length >> 1; return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
  const X = (v) => `${4 + v * 92}%`, Y = (v) => `${6 + (1 - v) * 88}%`;

  const plot = el("div", { className: "cc-plot" });
  const vline = el("span", { className: "cc-split v" }); vline.style.left = X(sx(median(pts.map((p) => p.t.games))));
  const hline = el("span", { className: "cc-split h" }); hline.style.top = Y(wins ? median(pts.map((p) => p.t.w)) / maxW : 0.5);
  plot.append(vline, hline);
  const tip = el("div", { className: "tr-tip cc-tip", hidden: true });
  const show = (p, dot) => {
    const t = p.t;
    const lines = [el("strong", { textContent: p.char }),
      el("span", { textContent: `${plural(t.games, "game")} · ${libPct(t.rate)} won (${t.w}–${t.l})` })];
    if (p.who.size > 1) {
      for (const [name, xs] of [...p.who].sort((a, b) => b[1].length - a[1].length).slice(0, 4)) {
        const u = tally(xs);
        lines.push(el("span", { className: "muted small", textContent: `${name}: ${plural(u.games, "game")}${u.decided ? `, ${libPct(u.rate)}` : ""}` }));
      }
    }
    tip.replaceChildren(...lines);
    tip.hidden = false;
    tipFor = p;
    const r = plot.getBoundingClientRect(), d = dot.getBoundingClientRect();
    const left = Math.min(Math.max(d.left - r.left + d.width / 2 - tip.offsetWidth / 2, 0), r.width - tip.offsetWidth);
    const above = d.top - r.top - tip.offsetHeight - 8;
    tip.style.left = `${left}px`;
    tip.style.top = `${above >= 0 ? above : d.bottom - r.top + 8}px`;
  };
  let touched = false, tipFor = null;
  const seen = new Map();
  for (const p of [...pts].sort((a, b) => a.t.games - b.t.games)) {
    const key = `${Math.round(sx(p.t.games) * 40)}:${Math.round(sy(p) * 25)}`;
    const n = seen.get(key) || 0; seen.set(key, n + 1);
    const dx = n ? (n % 2 ? 1 : -1) * Math.ceil(n / 2) : 0;  // icons on the same spot fan out sideways
    const dot = el("button", { className: `cc-dot${p.t.decided < 5 ? " thin" : ""}`,
      "aria-label": `${p.char}: ${plural(p.t.games, "game")}, ${libPct(p.t.rate)} won`,
      onclick: () => {
        if (touched && tipFor !== p) { show(p, dot); return; }  // on a phone: first tap shows the numbers
        change(onlyThis("mc", p.char));
      } },
      el("img", { src: charIcon(p.char), alt: "", width: 28, height: 28 }));
    dot.style.left = `calc(${X(sx(p.t.games))} + ${dx} * var(--cc-step))`;
    dot.addEventListener("pointerdown", (e) => { touched = e.pointerType !== "mouse"; });
    dot.style.top = Y(sy(p));
    dot.addEventListener("pointerenter", () => show(p, dot));
    dot.addEventListener("focus", () => show(p, dot));
    dot.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") { tip.hidden = true; tipFor = null; } });
    dot.addEventListener("blur", () => { tip.hidden = true; tipFor = null; });
    plot.append(dot);
  }
  plot.append(tip);
  const yAxis = el("div", { className: "cc-y" }, ...(wins ? [[0, "0"], [0.5, String(Math.round(maxW / 2))], [1, String(maxW)]]
    : [[0, "0%"], [0.5, "50%"], [1, "100%"]]).map(([v, label]) => { const t = el("span", { textContent: label }); t.style.top = Y(v); return t; }));
  const xAxis = el("div", { className: "cc-x" }, ...[1, 5, 10, 20, 50, 100, 200, 500].filter((g) => g <= maxG)
    .map((g) => { const t = el("span", { textContent: String(g) }); t.style.left = X(sx(g)); return t; }));
  section.append(el("div", { className: "cc-wrap" }, yAxis, plot, el("span"), xAxis),
    el("p", { className: "muted small", textContent: "Games played → · Faded icons have fewer than 5 games with a winner. Hover (or tap) an icon for its numbers; click it (or tap again) to see only that character." }));
  return section;
}

// Show / Sort by / At least N games: one row for every chart below it.
function sweatControls(q, change) {
  return el("div", { className: "card ctl-row" },
    seg("Show", q.show, [["rate", "Win rate"], ["wins", "Wins"]], (v) => change({ show: v, sort: v })),
    seg("Sort by", q.sort, [["rate", "Win rate"], ["wins", "Wins"], ["games", "Games"]], (v) => change({ sort: v })),
    seg("At least", String(q.min), [["0", "Any"], ["10", "10"], ["25", "25"], ["50", "50"], ["100", "100"]], (v) => change({ min: v }), "games"));
}

// No player picked: everyone, ranked.
function leaderboard(f, bounds, change, players) {
  const rows = players.filter((name) => f.P.has(name)).map((name) => {
    const xs = perspectives(name, f, bounds);
    const chars = new Map();
    xs.forEach((x) => x.me.character && chars.set(x.me.character, (chars.get(x.me.character) || 0) + 1));
    const top = [...chars].sort((a, b) => b[1] - a[1])[0];
    return { name, t: tally(xs), main: top ? top[0] : "" };
  }).filter((r) => r.t.games);
  if (!rows.length) return [noGames()];
  return [el("section", { className: "card lib-section" },
    el("h3", { textContent: "Players" }),
    ...(touch.matches ? [] : [el("p", { className: "muted small", textContent: "Pick one to see their characters, matchups and trend." })]),
    winRateBars(rows.map((r) => ({ label: r.name, sub: r.main ? `mostly ${r.main}` : "", t: r.t, onclick: openPlayer(change, r.name) })), f, "things"))];
}

function noGames() {
  return el("p", { className: "muted lib-empty", textContent: "No games match these filters." });
}

function playerStats(f, bounds, change) {
  const xs = perspectives(f.P.single, f, bounds);
  if (!xs.length) return [noGames()];
  const t = tally(xs);
  const out = [];

  // Headline numbers
  const tile = (label, value, note) => el("div", { className: "stat-tile" },
    el("span", { className: "stat-label", textContent: label }),
    el("strong", { className: "stat-value", textContent: value }),
    ...(note ? [el("span", { className: "muted small", textContent: note })] : []));
  const noWinner = t.games - t.decided;
  out.push(el("div", { className: "stat-tiles" },
    tile("Games", String(t.games), noWinner ? `${noWinner} with no winner set` : ""),
    tile("Record", `${t.w}–${t.l}`, ""),
    tile("Win rate", t.rate == null ? "–" : libPct(t.rate), t.decided && t.decided < 5 ? "small sample" : ""),
    t.kosGames
      ? tile("KOs for / against", `${t.kosFor} / ${t.kosAgainst}`,
        `${(t.kosFor / t.kosGames).toFixed(1)} / ${(t.kosAgainst / t.kosGames).toFixed(1)} per game` +
        (t.kosGames < t.games ? ` (${t.kosGames} games tracked)` : ""))
      : tile("KOs for / against", "–", "Not tracked yet"),
    t.dmgGames
      ? tile("Damage per game", `${Math.round(t.dmgFor / t.dmgGames)}% / ${Math.round(t.dmgAgainst / t.dmgGames)}%`,
        "dealt / taken" + (t.dmgGames < t.games ? ` (${t.dmgGames} games tracked)` : ""))
      : tile("Damage per game", "–", "Not tracked yet")));

  // Breakdowns: whichever filters aren't pinned down yet
  const groups = [];
  if (!f.MC.single) groups.push(["Playing as", "Which of your characters does best here", (x) => [x.me.character || "No character set"], "mc"]);
  if (!f.VS.single) groups.push(["Against each player", "", (x) => x.opps.map((p) => p.name).filter((n) => n && f.VS.has(n)), "vs"]);
  if (!f.VC.single) groups.push([f.VS.single ? `Against ${f.VS.single}'s characters` : "Against each character", "",
    (x) => targets(x, f).map((p) => p.character).filter((c) => c && f.VC.has(c)), "vc"]);
  for (const [title, note, keys, param] of groups) {
    const buckets = new Map();
    for (const x of xs) for (const k of new Set(keys(x))) {
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(x);
    }
    if (buckets.size === 0 || (buckets.size === 1 && param !== "mc")) continue;
    const rows = [...buckets].map(([k, list]) => ({ label: k, t: tally(list),
      onclick: k === "No character set" ? null : () => change(onlyThis(param, k)) }));
    markBest(rows.filter((r) => r.t.games >= f.min), param === "mc");
    out.push(el("section", { className: "card lib-section" },
      el("h3", { textContent: title }),
      ...(note ? [el("p", { className: "muted small", textContent: `${note}. Tap one to filter by it.` })] : []),
      winRateBars(rows, f, param === "vs" ? "players" : "characters")));
  }

  out.push(trendSection(xs, bounds));
  out.push(gamesSection(xs, f));
  return out;
}

// Flags the best row (or worst, for opponents) among rows with enough decided games.
function markBest(rows, mine) {
  const MIN = 3;
  const eligible = rows.filter((r) => r.t.decided >= MIN);
  if (eligible.length < 2) return;
  const best = eligible.reduce((a, b) => (b.t.rate > a.t.rate ? b : a));
  best.tag = mine ? "Best" : "Best matchup";
  const worst = eligible.reduce((a, b) => (b.t.rate < a.t.rate ? b : a));
  if (worst !== best && !mine) worst.tag = "Toughest";
}

// Horizontal bars, one per row: win rate (0-100% with a 50% line; small samples faded) or
// total wins (scaled to the most wins). Rows with fewer than opts.min games fold away.
function winRateBars(rows, opts = {}, noun = "rows", limit = 8) {
  const show = opts.show || "rate", sort = opts.sort || "rate", min = opts.min || 0;
  const by = {
    rate: (a, b) => (b.t.rate ?? -1) - (a.t.rate ?? -1) || b.t.decided - a.t.decided,
    wins: (a, b) => b.t.w - a.t.w || (b.t.rate ?? -1) - (a.t.rate ?? -1),
    games: (a, b) => b.t.games - a.t.games || (b.t.rate ?? -1) - (a.t.rate ?? -1),
  }[sort];
  const sorted = [...rows].sort((a, b) => by(a, b) || a.label.localeCompare(b.label));
  const big = sorted.filter((r) => r.t.games >= min);
  const small = sorted.filter((r) => r.t.games < min);
  const maxWins = Math.max(1, ...sorted.map((r) => r.t.w));
  const wrap = el("div", { className: "wr-list" });
  const draw = (all, withSmall) => {
    const pool = withSmall ? [...big, ...small] : big;
    const shown = all ? pool : pool.slice(0, limit);
    wrap.replaceChildren(...shown.map((r) => {
      const t = r.t;
      const label = el("span", { className: "wr-label" }, el("span", { textContent: r.label }),
        ...(r.tag ? [el("span", { className: "wr-tag", textContent: r.tag })] : []),
        ...(r.sub ? [el("span", { className: "muted small wr-sub", textContent: r.sub })] : []));
      let track, value;
      if (show === "wins") {
        const fill = el("span", { className: "wr-fill" });
        fill.style.width = t.w ? `${Math.max((t.w / maxWins) * 100, 1.5)}%` : "0";
        track = el("span", { className: "wr-track", "aria-hidden": "true" }, fill);
        value = el("span", { className: "wr-val" }, el("strong", { textContent: `${t.w} W` }),
          el("span", { className: "muted small", textContent: t.rate == null ? "" : ` ${libPct(t.rate)}` }));
      } else {
        const fill = el("span", { className: `wr-fill${t.decided < 3 ? " thin" : ""}` });
        fill.style.width = t.rate == null ? "0" : `${Math.max(t.rate * 100, 1.5)}%`;
        track = el("span", { className: "wr-track", "aria-hidden": "true" }, fill, el("span", { className: "wr-mid" }));
        value = el("span", { className: "wr-val" },
          el("strong", { textContent: t.rate == null ? "–" : libPct(t.rate) }),
          el("span", { className: "muted small", textContent: t.decided ? ` ${t.w}–${t.l}` : ` ${t.games} game${t.games > 1 ? "s" : ""}` }));
      }
      const tip = `${r.label}: ${t.games} game${t.games > 1 ? "s" : ""}, ${t.w} won, ${t.l} lost` +
        (t.games > t.decided ? `, ${t.games - t.decided} with no winner set` : "");
      return r.onclick
        ? el("button", { className: `wr-row${t.games < min ? " below-min" : ""}`, title: tip, onclick: r.onclick }, label, track, value)
        : el("div", { className: `wr-row${t.games < min ? " below-min" : ""}`, title: tip }, label, track, value);
    }));
    if (!pool.length) wrap.append(el("p", { className: "muted small", textContent: `None with ${min}+ games.` }));
    if (pool.length > limit) {
      wrap.append(el("button", { className: "link small wr-more", textContent: all ? "Show fewer" : `Show all ${pool.length}`,
        onclick: () => draw(!all, withSmall) }));
    }
    if (small.length) {
      wrap.append(el("p", { className: "hidden-note" },
        withSmall ? `Including ${small.length} with fewer than ${min} games · ` : `+ ${small.length} ${noun} with fewer than ${min} games · `,
        el("button", { className: "link small inline", textContent: withSmall ? "hide them" : "show them",
          onclick: () => draw(all, !withSmall) })));
    }
  };
  draw(false, false);
  return wrap;
}

// ---------- trend over time ----------
// Items ({d: Date, ...}) grouped by week (ranges up to ~4 months) or month, from the first item
// (or the range's start) to today (or the range's end). Empty weeks/months are kept.
function timeBuckets(items, bounds) {
  const first = new Date(Math.min(...items.map((x) => x.d)));
  const last = bounds.to && bounds.to < new Date() ? bounds.to : new Date(Math.max(...items.map((x) => x.d), Date.now()));
  const start = bounds.from && bounds.from > first ? bounds.from : first;
  const weekly = (last - start) / 86400000 <= 120;
  const keyOf = (d) => {
    if (!weekly) return new Date(d.getFullYear(), d.getMonth(), 1);
    const m = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    m.setDate(m.getDate() - ((m.getDay() + 6) % 7));  // the Monday
    return m;
  };
  const step = (d) => (weekly ? new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7) : new Date(d.getFullYear(), d.getMonth() + 1, 1));
  const buckets = [];
  for (let d = keyOf(start); d <= last; d = step(d)) buckets.push({ d, items: [] });
  const index = new Map(buckets.map((b, i) => [b.d.getTime(), i]));
  for (const x of items) {
    const i = index.get(keyOf(x.d).getTime());
    if (i != null) buckets[i].items.push(x);
  }
  const label = (d) => (weekly ? d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
    : d.toLocaleDateString(undefined, { month: "short", year: "2-digit" }));
  return { buckets, weekly, label };
}

function trendSection(xs, bounds) {
  const section = el("section", { className: "card lib-section" }, el("h3", { textContent: "Win rate over time" }));
  const dated = xs.filter((x) => x.g.played_at && x.result).map((x) => ({ d: new Date(x.g.played_at), w: x.result === "W" }));
  if (dated.length < 2) {
    section.append(el("p", { className: "muted small", textContent: "Not enough games with a winner yet." }));
    return section;
  }
  const { buckets, weekly, label } = timeBuckets(dated, bounds);
  for (const b of buckets) { b.n = b.items.length; b.w = b.items.filter((x) => x.w).length; }
  if (buckets.filter((b) => b.n).length < 2) {
    section.append(el("p", { className: "muted small",
      textContent: `All these games are in one ${weekly ? "week" : "month"}, so there's no trend to show yet.` }));
    return section;
  }
  section.append(el("p", { className: "muted small", textContent: `Each point is one ${weekly ? "week" : "month"}. Gaps are ${weekly ? "weeks" : "months"} with no games.` }));
  const box = el("div", { className: "trend" });
  section.append(box);
  const draw = () => drawTrend(box, buckets, label, weekly);
  requestAnimationFrame(draw);
  trendRedraw = () => { if (box.isConnected) draw(); };
  return section;
}
let trendRedraw = null;
let trendTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(trendTimer);
  trendTimer = setTimeout(() => trendRedraw && trendRedraw(), 150);
});

function drawTrend(box, buckets, label, weekly) {
  const NS = "http://www.w3.org/2000/svg";
  const svgEl = (tag, attrs) => { const n = document.createElementNS(NS, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); return n; };
  const W = Math.max(box.clientWidth, 260), H = 200;
  const m = { l: 40, r: 12, t: 12, b: 28 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const x = (i) => m.l + (buckets.length === 1 ? iw / 2 : (i / (buckets.length - 1)) * iw);
  const y = (v) => m.t + (1 - v) * ih;
  const svg = svgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img",
    "aria-label": `Win rate per ${weekly ? "week" : "month"}` });

  for (const v of [0, 0.5, 1]) {
    svg.append(svgEl("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: v === 0.5 ? "tr-mid" : "tr-grid" }));
    const t = svgEl("text", { x: m.l - 6, y: y(v) + 4, class: "tr-axis", "text-anchor": "end" });
    t.textContent = `${v * 100}%`;
    svg.append(t);
  }
  const ticks = Math.min(buckets.length, Math.max(2, Math.floor(iw / 70)));
  const tickIdx = [...new Set(Array.from({ length: ticks }, (_, k) => Math.round((k / Math.max(ticks - 1, 1)) * (buckets.length - 1))))];
  for (const i of tickIdx) {
    const t = svgEl("text", { x: x(i), y: H - 8, class: "tr-axis",
      "text-anchor": i === 0 ? "start" : i === buckets.length - 1 ? "end" : "middle" });
    t.textContent = label(buckets[i].d);
    svg.append(t);
  }
  // Line through weeks/months that had games; a gap where one had none.
  let d = "";
  buckets.forEach((b, i) => {
    if (!b.n) return;
    const prev = buckets[i - 1];
    d += `${prev && prev.n ? "L" : "M"}${x(i).toFixed(1)},${y(b.w / b.n).toFixed(1)}`;
  });
  svg.append(svgEl("path", { d, class: "tr-line" }));
  buckets.forEach((b, i) => {
    if (b.n) svg.append(svgEl("circle", { cx: x(i), cy: y(b.w / b.n), r: 4, class: "tr-dot" }));
  });
  const cross = svgEl("line", { y1: m.t, y2: m.t + ih, class: "tr-cross", visibility: "hidden" });
  svg.append(cross);

  const tip = el("div", { className: "tr-tip", hidden: true });
  const move = (e) => {
    const r = svg.getBoundingClientRect();
    const px = e.clientX - r.left;
    const i = Math.max(0, Math.min(buckets.length - 1, Math.round(((px - m.l) / iw) * (buckets.length - 1))));
    const b = buckets[i];
    cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
    tip.replaceChildren(el("strong", { textContent: weekly ? `Week of ${label(b.d)}` : b.d.toLocaleDateString(undefined, { month: "long", year: "numeric" }) }),
      el("span", { textContent: b.n ? `${libPct(b.w / b.n)} · ${b.w}–${b.n - b.w}` : "No games" }));
    tip.hidden = false;
    const left = Math.min(Math.max(x(i) - tip.offsetWidth / 2, 0), W - tip.offsetWidth);
    tip.style.left = `${left}px`;
  };
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerdown", move);
  svg.addEventListener("pointerleave", () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); });
  box.replaceChildren(svg, tip);
}

// =====================================================================
// Fun mode: totals, starting with everyone
// =====================================================================
// Players keep one colour everywhere (by most games overall, so filters don't repaint
// anyone). Seven colours, checked for colour-blind separation on this background; anyone
// past the seventh is grey "Others".
const PLAYER_COLORS = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef"];
const OTHERS_COLOR = "#6b7385";
let colorOrder = null;
function playerColor(name) {
  if (!colorOrder || colorOrder.lib !== library) colorOrder = { lib: library, names: knownPlayers().map(norm) };
  const i = colorOrder.names.indexOf(norm(name));
  return i >= 0 && i < PLAYER_COLORS.length ? PLAYER_COLORS[i] : OTHERS_COLOR;
}
const colorKey = (name) => (playerColor(name) === OTHERS_COLOR ? "Others" : name);

// One row per (game, player) that the filters keep.
function funEntries(q, bounds) {
  const out = [];
  for (const g of library.games) {
    if (!modeOk(q, g)) continue;
    if (!inDates(g.played_at, bounds)) continue;
    for (const p of g.players || []) {
      if (!p.name && !p.character) continue;
      if (!q.P.all && !q.P.has(p.name || "")) continue;
      if (!q.MC.all && !q.MC.has(p.character || "")) continue;
      const x = p.name ? perspective(g, p.name) : null;
      out.push({ g, p, x, won: x?.result === "W", decided: !!x?.result, kos: Number.isInteger(p.kos) ? p.kos : null,
        damage: Number.isFinite(p.damage) ? p.damage : null });
    }
  }
  return out;
}
// Fun mode stays friendly: games and KOs, no wins or win rates.
const COUNTS = [["games", "Games"], ["kos", "KOs"]];
// Fun mode's Players bars are split by game mode: three steps of the chart blue, so they
// don't look like the player colours on the Characters card.
const MODE_PARTS = [["1v1", "1v1", "#9cc2ff"], ["ffa", "FFA", "#5b9bff"], ["teams", "Teams", "#2f5aa0"]];
const countOf = (list, what) => (what === "kos" ? list.reduce((s, e) => s + (e.kos || 0), 0) : list.length);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function funStats(q, bounds, change) {
  const entries = funEntries(q, bounds);
  if (!entries.length) return [noGames()];
  const games = new Set(entries.map((e) => e.g));
  const nights = new Set([...games].map((g) => g.session_id));
  const gameKeys = new Set([...games].map((g) => `${g.session_id}/${g.id}`));
  const clips = library.clips.filter((c) => gameKeys.has(`${c.session_id}/${c.game_id}`));
  const kosTracked = entries.filter((e) => e.kos != null);
  const dmgTracked = entries.filter((e) => e.damage != null);
  const dmgTotal = dmgTracked.reduce((s, e) => s + e.damage, 0);
  const chars = new Set(entries.map((e) => e.p.character).filter(Boolean));
  const tile = (label, value, note) => el("div", { className: "stat-tile" },
    el("span", { className: "stat-label", textContent: label }),
    el("strong", { className: "stat-value", textContent: value }),
    ...(note ? [el("span", { className: "muted small", textContent: note })] : []));
  const tiles = el("div", { className: "stat-tiles" },
    tile("Games played", String(games.size), `over ${plural(nights.size, "night")}`),
    kosTracked.length
      ? tile("KOs", String(countOf(kosTracked, "kos")), `${(countOf(kosTracked, "kos") / new Set(kosTracked.map((e) => e.g)).size).toFixed(1)} per game`)
      : tile("KOs", "–", "Not tracked yet"),
    dmgTracked.length
      ? tile("Damage dealt", `${Math.round(dmgTotal).toLocaleString()}%`, `${Math.round(dmgTotal / dmgTracked.length)}% per player per game`)
      : tile("Damage dealt", "–", "Not tracked yet"),
    tile("Characters played", String(chars.size), `of ${library.characters.length}`),
    tile("Clips", String(clips.length), clips.length ? `from ${plural(new Set(clips.map((c) => c.game_id)).size, "game")}` : ""));

  if (!COUNTS.some(([k]) => k === q.count)) q = { ...q, count: "games" };  // old links: count=wins
  const countSeg = () => seg("", q.count, COUNTS, (v) => change({ count: v }));
  return [...funQuads(q, entries, change), funTeams(games), tiles, funPlayers(q, entries, change, countSeg),
    funCharacters(q, entries, change, countSeg), funActivity(games, bounds)];
}

// Players: games, split by mode (or KOs). With a player picked: the people they played with.
function funPlayers(q, entries, change, countSeg) {
  const groups = new Map();
  const add = (name, e) => {
    const k = norm(name);
    if (!groups.has(k)) groups.set(k, { name, list: [], games: new Map(), chars: new Map() });
    const grp = groups.get(k);
    grp.list.push(e);  // every entry, for KOs
    grp.games.set(`${e.g.session_id}/${e.g.id}`, e.g);  // each game once ("Other players" can be two people in one game)
    return grp;
  };
  for (const e of entries) {
    if (q.P.single) {  // e is the picked player's game: count it once per other player in it
      for (const o of e.g.players || []) if (o.name && norm(o.name) !== norm(q.P.single)) add(o.name, e);
    } else if (e.p.name) {
      const g = add(e.p.name, e);
      if (e.p.character) g.chars.set(e.p.character, (g.chars.get(e.p.character) || 0) + 1);
    }
  }
  const what = q.count;
  const rows = [...groups.values()].map((g) => {
    const top = [...g.chars].sort((a, b) => b[1] - a[1])[0];
    const games = [...g.games.values()];
    const byMode = Object.fromEntries(MODE_PARTS.map(([m]) => [m, games.filter((x) => x.mode === m).length]));
    return { label: g.name, sub: top ? `mostly ${top[0]}` : "", games: games.length, byMode,
      kos: countOf(g.list, "kos"), onclick: q.P.single ? null : openPlayer(change, g.name) };
  }).sort((a, b) => b[what] - a[what] || b.games - a.games || a.label.localeCompare(b.label));
  const section = el("section", { className: "card lib-section" },
    el("div", { className: "row-between wrap" }, el("h3", { textContent: q.P.single ? `Who ${q.P.single} played with` : "Players" }), countSeg()));
  if (what === "kos" && !rows.some((r) => r.kos)) {
    section.append(el("p", { className: "muted small", textContent: "KOs aren't tracked yet." }));
    return section;
  }
  const modesShown = MODE_PARTS.filter(([m]) => rows.some((r) => r.byMode[m]));
  if (what === "games" && modesShown.length > 1) section.append(legend(modesShown.map(([, label, color]) => [label, color])));
  const max = Math.max(1, ...rows.map((r) => r[what]));
  section.append(barList(rows, (r) => {
    if (what === "games") {
      return { segs: MODE_PARTS.map(([m, label, color]) => [r.byMode[m], color, `${label}: ${r.byMode[m]}`]),
        value: String(r.games), unit: " games" };
    }
    return { segs: [[r.kos, "var(--viz)", ""]], value: String(r.kos), unit: " KOs" };
  }, max, q.P.single || touch.matches ? "" : "Tap a player to see only their games."));
  return section;
}

// Characters, each bar stacked by who played them.
function funCharacters(q, entries, change, countSeg) {
  const what = q.count;
  const byChar = new Map();
  for (const e of entries) {
    if (!e.p.character) continue;
    if (!byChar.has(e.p.character)) byChar.set(e.p.character, []);
    byChar.get(e.p.character).push(e);
  }
  const rows = [...byChar].map(([char, list]) => {
    const byPlayer = new Map();
    for (const e of list) {
      const k = e.p.name ? colorKey(e.p.name) : "Others";
      if (!byPlayer.has(k)) byPlayer.set(k, []);
      byPlayer.get(k).push(e);
    }
    const parts = [...byPlayer].map(([name, l]) => ({ name, n: countOf(l, what) })).filter((x) => x.n)
      .sort((a, b) => (a.name === "Others") - (b.name === "Others") || b.n - a.n);
    return { label: char, total: countOf(list, what), parts,
      sub: q.P.single ? "" : parts.filter((x) => x.name !== "Others").map((x) => x.name).join(", "), onclick: () => change(onlyThis("mc", char)) };
  }).filter((r) => r.total).sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));

  const section = el("section", { className: "card lib-section" },
    el("div", { className: "row-between wrap" }, el("h3", { textContent: "Characters" }), countSeg()));
  if (!rows.length) {
    section.append(el("p", { className: "muted small", textContent: what === "kos" ? "KOs aren't tracked yet." : "No characters set in these games." }));
    return section;
  }
  const names = [...new Set(rows.flatMap((r) => r.parts.map((x) => x.name)))];
  names.sort((a, b) => (a === "Others") - (b === "Others") || PLAYER_COLORS.indexOf(playerColor(a)) - PLAYER_COLORS.indexOf(playerColor(b)));
  if (names.length > 1) section.append(legend(names.map((n) => [n, n === "Others" ? OTHERS_COLOR : playerColor(n)])));
  const unit = { games: " games", kos: " KOs" }[what];
  const max = Math.max(1, ...rows.map((r) => r.total));
  section.append(barList(rows, (r) => ({
    segs: r.parts.map((x) => [x.n, x.name === "Others" ? OTHERS_COLOR : playerColor(x.name), `${x.name}: ${x.n}${unit}`]),
    value: String(r.total), unit,
  }), max, "Tap a character to see only their games."));
  return section;
}

// ---------- Most active: site activity (clips, game edits, analyses), never results ----------
// Ignores the filters above it. Counts come from the server's `activity`: every account, with
// the times of each clip it made, each game-editing stretch, and each analysis it started.
let maWindow = "30";  // "30" (days) | "all"
function funMostActive() {
  const section = el("section", { className: "card lib-section ma-card" });
  const draw = () => {
    const since = maWindow === "all" ? "" : new Date(Date.now() - 30 * 86400e3).toISOString();
    const n = (list) => list.filter((t) => t >= since).length;
    const rows = (library.activity || []).map((a) => ({ ...a, c: n(a.clips), e: n(a.edits), an: n(a.analyses) }))
      .map((r) => ({ ...r, total: r.c + r.e + r.an }))
      .sort((a, b) => b.total - a.total || b.c - a.c || a.name.localeCompare(b.name));
    const max = Math.max(1, ...rows.map((r) => r.total));
    const me = norm(myLogin.user?.player || "");
    const head = el("div", { className: "row-between wrap" }, el("h3", { textContent: "Most active" }),
      seg("", maWindow, [["30", "30 days"], ["all", "All time"]], (v) => { maWindow = v; draw(); }));
    const num = (v) => el("span", { className: `ma-n${v ? "" : " zero"}`, textContent: String(v) });
    const list = el("div", { className: "ma-list" },
      el("span", {}), el("span", {}), el("span", { className: "ma-hbar" }),
      el("span", { className: "ma-h", textContent: "Clips" }), el("span", { className: "ma-h", textContent: "Edits" }),
      el("span", { className: "ma-h", textContent: "Analyses" }),
      ...rows.flatMap((r, i) => {
        const bar = el("i");
        bar.style.width = `${(r.total / max) * 100}%`;
        return [
          el("span", { className: "ma-rank", textContent: r.total ? String(i + 1) : "" }),
          el("span", { className: `ma-name${me && norm(r.name) === me ? " ma-me" : ""}` },
            r.avatar ? el("img", { className: "ma-avatar", src: r.avatar, alt: "", loading: "lazy" }) : el("i", { className: "ma-avatar" }),
            el("span", { textContent: r.name })),
          el("span", { className: "ma-bar", title: `${r.name}: ${r.c} clips, ${r.e} game edits, ${r.an} analyses` }, bar),
          num(r.c), num(r.e), num(r.an)];
      }));
    section.replaceChildren(head, list);
  };
  draw();
  return section;
}

// ---------- Fun mode top charts: each player's top 3 characters, and how shared each character is ----------
// Only named players with QUAD_MIN+ games count; "Other players" is several people pooled together.
const QUAD_MIN = 5;
function funQuads(q, entries, change) {
  const people = new Map();
  for (const e of entries) {
    if (!e.p.name || !e.p.character || e.p.name === OTHER_PLAYERS) continue;
    const k = norm(e.p.name);
    if (!people.has(k)) people.set(k, { name: e.p.name, games: 0, chars: new Map() });
    const p = people.get(k);
    p.games++;
    p.chars.set(e.p.character, (p.chars.get(e.p.character) || 0) + 1);
  }
  const ps = [...people.values()].filter((p) => p.games >= QUAD_MIN);
  if (ps.length < 2) return [];  // one person (or nobody): nothing to compare
  return [rosterChart(ps, q, change), sharedChart(ps, entries, change)];
}

// ---------- Most common teams: two characters on the same side of a Teams game ----------
function funTeams(games) {
  const pairs = new Map();
  for (const g of games) {
    if (g.mode !== "teams") continue;
    const sides = new Map();
    for (const p of g.players || []) {
      if (!p.character || !p.team) continue;
      if (!sides.has(p.team)) sides.set(p.team, []);
      sides.get(p.team).push(p);
    }
    for (const side of sides.values()) {
      if (side.length !== 2) continue;
      side.sort((a, b) => a.character.localeCompare(b.character));
      const k = side.map((p) => p.character).join("|");
      if (!pairs.has(k)) pairs.set(k, { chars: side.map((p) => p.character), n: 0, who: new Map() });
      const r = pairs.get(k);
      r.n++;
      const duo = side.map((p) => p.name || "?").sort((a, b) => a.localeCompare(b)).join(" & ");
      r.who.set(duo, (r.who.get(duo) || 0) + 1);
    }
  }
  const rows = [...pairs.values()].sort((a, b) => b.n - a.n || a.chars.join().localeCompare(b.chars.join()));
  if (!rows.length) return el("span");
  const max = rows[0].n;
  const list = el("div", { className: "tm-list" });
  const draw = (all) => {
    list.replaceChildren(...(all ? rows : rows.slice(0, 8)).map((r) => {
      const who = [...r.who].sort((a, b) => b[1] - a[1]);
      const fill = el("span", { className: "tm-fill" });
      fill.style.width = `${(r.n / max) * 100}%`;
      return el("div", { className: "tm-row", title: `${r.chars.join(" + ")}: ${plural(r.n, "game")}\n${who.map(([d, n]) => `${d}: ${n}`).join("\n")}` },
        el("span", { className: "tm-icons" }, ...r.chars.map((c) => el("img", { src: charIcon(c), alt: c, width: 30, height: 30 }))),
        el("span", { className: "tm-name" }, el("span", { textContent: r.chars.join(" + ") }),
          el("span", { className: "muted small", textContent: who.slice(0, 2).map(([d]) => d).join(", ") + (who.length > 2 ? ` +${who.length - 2}` : "") })),
        el("span", { className: "tm-track" }, fill),
        el("strong", { className: "tm-n", textContent: String(r.n) }));
    }));
    if (rows.length > 8) list.append(el("button", { className: "link small wr-more", textContent: all ? "Show fewer" : `Show all ${rows.length}`, onclick: () => draw(!all) }));
  };
  draw(false);
  return el("section", { className: "card lib-section" }, el("h3", { textContent: "Most Common Teams" }), list);
}

// Top 3 characters vs the rest of the roster: one stacked bar per player. rs = pct (default: every
// bar full width, so habits compare) or games (bar length = games played, so players compare).
const TOP_SHADES = [1, 0.7, 0.45];
let restTip = null;  // made on first use: el() comes from app.js, which loads after this file
function showRest(seg, p, rest) {
  const n = rest.reduce((s, [, k]) => s + k, 0);
  restTip.replaceChildren(el("strong", { textContent: `${p.name}: the other ${plural(rest.length, "character")}` }),
    el("span", { className: "muted small", textContent: `${plural(n, "game")} · ${Math.round((100 * n) / p.games)}% of theirs` }),
    el("div", { className: "rt-tip-list" }, ...rest.map(([c, k]) => el("span", { className: "rt-tip-row" },
      el("img", { src: charIcon(c), alt: "", width: 20, height: 20 }), el("span", { textContent: c }),
      el("strong", { textContent: String(k) })))));
  restTip.hidden = false;
  const card = seg.closest(".rt-card"), r = card.getBoundingClientRect(), d = seg.getBoundingClientRect();
  restTip.style.left = `${Math.max(8, Math.min(d.left - r.left + d.width / 2 - restTip.offsetWidth / 2, r.width - restTip.offsetWidth - 8))}px`;
  const below = d.bottom - r.top + 6;
  restTip.style.top = `${below + restTip.offsetHeight > r.height + 200 ? d.top - r.top - restTip.offsetHeight - 6 : below}px`;
}
function rosterChart(ps, q, change) {
  const pct = q.rs === "pct";
  const rows = [...ps].sort((a, b) => b.games - a.games);
  const max = Math.max(...rows.map((p) => p.games));
  const list = el("div", { className: "rt-list" }, ...rows.map((p) => {
    const ranked = [...p.chars].sort((a, b) => b[1] - a[1]);
    const top = ranked.slice(0, 3), rest = ranked.slice(3);
    const restN = rest.reduce((s, [, n]) => s + n, 0);
    const color = playerColor(p.name);
    const segs = [...top.map(([c, n], i) => ({ c, n, bg: color, op: TOP_SHADES[i] })),
      ...(restN ? [{ c: "", n: restN, bg: "#3a4150", op: 1, rest: rest.length }] : [])];
    const share = (n) => `${Math.round((100 * n) / p.games)}%`;
    const bar = el("span", { className: "rt-bar" }, ...segs.map((sg) => {
      const w = (sg.n / (pct ? p.games : max)) * 100;
      const tip = sg.c ? `${sg.c}: ${plural(sg.n, "game")} (${share(sg.n)})` : `Other ${plural(sg.rest, "character")}: ${plural(sg.n, "game")} (${share(sg.n)})`;
      const seg = el("span", { className: "rt-seg", title: tip });
      seg.style.width = `${w}%`;
      const fill = el("span", { className: "rt-fill" }); fill.style.background = sg.bg; fill.style.opacity = sg.op;
      seg.append(fill);
      const label = pct ? share(sg.n) : String(sg.n);
      if (sg.c) seg.append(el("img", { src: charIcon(sg.c), alt: sg.c, width: 22, height: 22 }));
      else {
        seg.append(el("span", { className: "rt-rest", textContent: `+${sg.rest}` }));
        seg.removeAttribute("title");
        seg.classList.add("rt-more");
        seg.tabIndex = 0;
        // Hover (or tap) the "+N" slice: every other character they've played, with counts.
        seg.addEventListener("pointerenter", () => showRest(seg, p, rest));
        seg.addEventListener("focus", () => showRest(seg, p, rest));
        seg.addEventListener("click", (e) => { e.stopPropagation(); showRest(seg, p, rest); });
        seg.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") restTip.hidden = true; });
        seg.addEventListener("blur", () => { restTip.hidden = true; });
      }
      seg.append(el("span", { className: "rt-n", textContent: label }));
      return seg;
    }));
    const top3 = top.reduce((s, [, n]) => s + n, 0);
    const open = openPlayer(change, p.name);
    return el(open ? "button" : "div", { className: "rt-row", ...(open ? { onclick: open } : {}),
      title: `${p.name}: top 3 = ${share(top3)} of ${plural(p.games, "game")}` },
      el("span", { className: "rt-name" }, el("span", { textContent: p.name }),
        el("span", { className: "muted small", textContent: `${plural(p.chars.size, "character")}` })),
      bar,
      el("span", { className: "wr-val" }, el("strong", { textContent: pct ? share(top3) : String(p.games) }),
        el("span", { className: "muted small", textContent: pct ? " top 3" : " games" })));
  }));
  restTip ||= el("div", { className: "tr-tip rt-tip" });
  restTip.hidden = true;
  return el("section", { className: "card lib-section rt-card" }, restTip,
    el("div", { className: "row-between wrap" }, el("h3", { textContent: "Character Loyalty by Player" }),
      seg("", pct ? "pct" : "games", [["games", "Games"], ["pct", "100%"]], (v) => change({ rs: v }))),
    list);
}

// Games played (across) vs how many people really play it (up). Up is the "effective number of
// people": take each player's share of their OWN games on the character, then (sum)² / sum of
// squares. One person = 1, four people using it equally = 4; a couple of tries barely count, and
// someone who plays more games overall doesn't weigh more.
function sharedChart(ps, entries, change) {
  const games = new Map();
  for (const e of entries) if (e.p.character) games.set(e.p.character, (games.get(e.p.character) || 0) + 1);
  const pts = [];
  for (const [char, n] of games) {
    const use = ps.map((p) => [p.name, (p.chars.get(char) || 0) / p.games]).filter(([, u]) => u);
    if (!use.length) continue;  // only played by Other players
    const sum = use.reduce((s, [, u]) => s + u, 0), sq = use.reduce((s, [, u]) => s + u * u, 0);
    pts.push({ x: n, y: (sum * sum) / sq, char, use: use.sort((a, b) => b[1] - a[1]) });
  }
  const maxG = Math.max(4, ...pts.map((p) => p.x));
  const yHi = Math.max(2, Math.ceil(Math.max(...pts.map((p) => p.y)) * 4 + 1) / 4), yLo = 1 - (yHi - 1) * 0.12;
  const yTicks = [];
  const tick = yHi > 3 ? 0.5 : 0.25;
  for (let v = 1; v <= yHi + 1e-9; v += tick) yTicks.push([v, String(Math.round(v * 100) / 100)]);
  return quadChart({
    title: "Group Character Popularity",
    quads: { tr: ["Crowd favourite", "popular, in several people's rotation"], br: ["Someone's main", "popular, really one person's"],
      tl: ["Group side pick", "not played much, but shared"], bl: ["Deep cut", "one person, now and then"] },
    pts: pts.sort((a, b) => b.x - a.x).map((p) => ({ ...p, color: p.y >= 1.5 ? "#9887ef" : "#3d4a66", small: true,
      label: p.y >= 1.5 ? p.char : "",
      tip: [p.char, `${plural(p.x, "game")} · shared by ${p.y.toFixed(2)} people`,
        ...p.use.slice(0, 4).map(([name, u]) => `${name}: ${Math.round(u * 100)}% of their games`)],
      onclick: () => change(onlyThis("mc", p.char)) })),
    sx: (g) => 0.13 + (0.87 * Math.log(g)) / Math.log(maxG), sy: (v) => (v - yLo) / (yHi - yLo),
    splitX: 5, splitY: 1.5, xTicks: [1, 2, 5, 10, 20, 50, 100, 200, 500].filter((g) => g <= maxG * 1.05), yTicks,
    xLabel: "Games played →", yLabel: "People who really play it →",
  });
}

// A 2x2 scatter: dashed split lines, a name in each corner, icon dots with a hover/tap tip.
// sx/sy map a value to 0..1. Dots on the same spot are packed into a small grid.
function quadChart(o) {
  const X = (v) => `${4 + v * 92}%`, Y = (v) => `${8 + (1 - v) * 84}%`;
  const plot = el("div", { className: "cc-plot q-plot" });
  const vline = el("span", { className: "cc-split v" }); vline.style.left = X(o.sx(o.splitX));
  const hline = el("span", { className: "cc-split h" }); hline.style.top = Y(o.sy(o.splitY));
  plot.append(vline, hline);
  for (const [k, [a, b]] of Object.entries(o.quads)) plot.append(el("div", { className: `q-quad ${k}` }, a, el("small", { textContent: b })));
  const tip = el("div", { className: "tr-tip cc-tip", hidden: true });
  let touched = false, tipFor = null;
  const show = (p, dot) => {
    tip.replaceChildren(el("strong", { textContent: p.tip[0] }), ...p.tip.slice(1).map((t, i) => el("span", { className: i ? "muted small" : "", textContent: t })));
    tip.hidden = false;
    tipFor = p;
    const r = plot.getBoundingClientRect(), d = dot.getBoundingClientRect();
    tip.style.left = `${Math.min(Math.max(d.left - r.left + d.width / 2 - tip.offsetWidth / 2, 0), r.width - tip.offsetWidth)}px`;
    const above = d.top - r.top - tip.offsetHeight - 8;
    tip.style.top = `${above >= 0 ? above : d.bottom - r.top + 8}px`;
  };
  const key = (p) => `${Math.round(o.sx(p.x) * 30)}:${Math.round(o.sy(p.y) * 12)}`;
  const groups = new Map();
  for (const p of o.pts) { if (!groups.has(key(p))) groups.set(key(p), []); groups.get(key(p)).push(p); }
  for (const p of o.pts) {
    const g = groups.get(key(p)), n = g.indexOf(p), cols = Math.ceil(Math.sqrt(g.length)), rows = Math.ceil(g.length / cols);
    const inRow = Math.min(cols, g.length - Math.floor(n / cols) * cols);
    const dx = n % cols - (inRow - 1) / 2, dy = Math.floor(n / cols) - (rows - 1) / 2;
    const dot = el("button", { className: `cc-dot q-dot${o.big ? " q-big" : ""}${p.small ? " small" : ""}`, "aria-label": p.tip.join(", "),
      onclick: () => {
        if (touched && tipFor !== p) { show(p, dot); return; }  // on a phone: first tap shows the numbers
        p.onclick();
      } },
      el("img", { src: charIcon(p.char), alt: "", width: 28, height: 28 }));
    dot.style.left = `calc(${X(o.sx(p.x))} + ${dx} * var(--q-step))`;
    dot.style.top = `calc(${Y(o.sy(p.y))} + ${dy} * var(--q-step))`;
    dot.style.borderColor = p.color;
    dot.addEventListener("pointerdown", (e) => { touched = e.pointerType !== "mouse"; });
    dot.addEventListener("pointerenter", () => show(p, dot));
    dot.addEventListener("focus", () => show(p, dot));
    dot.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") { tip.hidden = true; tipFor = null; } });
    dot.addEventListener("blur", () => { tip.hidden = true; tipFor = null; });
    plot.append(dot);
    const label = p.name || p.label;
    if (label) {
      const t = el("span", { className: `q-name${o.sx(p.x) > 0.7 ? " left" : ""}${o.big ? " q-big" : ""}`, textContent: label });
      t.style.left = X(o.sx(p.x)); t.style.top = Y(o.sy(p.y)); t.style.color = p.color;
      plot.append(t);
    }
  }
  plot.append(tip);
  const yAxis = el("div", { className: "cc-y" }, ...o.yTicks.map(([v, label]) => { const t = el("span", { textContent: label }); t.style.top = Y(o.sy(v)); return t; }));
  const xAxis = el("div", { className: "cc-x" }, ...o.xTicks.map((v) => { const t = el("span", { textContent: String(v) }); t.style.left = X(o.sx(v)); return t; }));
  return el("section", { className: "card lib-section" },
    el("h3", { textContent: o.title }),
    el("div", { className: "cc-wrap q-wrap" }, el("div", { className: "q-ytitle" }, el("span", { textContent: o.yLabel })), yAxis, plot,
      el("span"), el("span"), xAxis, el("span"), el("span"), el("div", { className: "q-xtitle", textContent: o.xLabel })));
}

function legend(items) {
  return el("div", { className: "legend" }, ...items.map(([name, color]) => {
    const sw = el("i", { "aria-hidden": "true" });
    sw.style.background = color;
    return el("span", {}, sw, name);
  }));
}

// Bars made of one or more segments (2px surface gap between them), scaled to `max`.
function barList(rows, describe, max, hint, limit = 10) {
  const wrap = el("div", { className: "wr-list" });
  const draw = (all) => {
    wrap.replaceChildren(...(all ? rows : rows.slice(0, limit)).map((r) => {
      const d = describe(r);
      const segs = d.segs.filter(([n]) => n > 0);
      const track = el("span", { className: "stack", "aria-hidden": "true" }, ...segs.map(([n, color, tip], i) => {
        const s = el("span", { className: `stack-seg${i === segs.length - 1 ? " last" : ""}`, title: tip || "" });
        s.style.width = `${(n / max) * 100}%`;
        s.style.background = color;
        return s;
      }));
      const tip = [r.label, ...d.segs.map(([, , t]) => t).filter(Boolean)].join(" · ");
      return el(r.onclick ? "button" : "div", { className: "wr-row", title: tip, ...(r.onclick ? { onclick: r.onclick } : {}) },
        el("span", { className: "wr-label" }, el("span", { textContent: r.label }),
          ...(r.sub ? [el("span", { className: "muted small wr-sub", textContent: r.sub })] : [])),
        track,
        el("span", { className: "wr-val" }, el("strong", { textContent: d.value }), el("span", { className: "muted small", textContent: d.unit })));
    }));
    if (rows.length > limit) {
      wrap.append(el("button", { className: "link small wr-more", textContent: all ? "Show fewer" : `Show all ${rows.length}`, onclick: () => draw(!all) }));
    }
  };
  draw(false);
  return el("div", {}, ...(hint ? [el("p", { className: "muted small", textContent: hint })] : []), wrap);
}

// How much we've played: games per week or month.
function funActivity(games, bounds) {
  const dated = [...games].filter((g) => g.played_at).map((g) => ({ d: new Date(g.played_at) }));
  if (dated.length < 2) return el("span");
  const { buckets, weekly, label } = timeBuckets(dated, bounds);
  if (buckets.length < 2) return el("span");
  const max = Math.max(1, ...buckets.map((b) => b.items.length));
  const cols = el("div", { className: "cols" }, ...buckets.map((b) => {
    const n = b.items.length;
    const c = el("span", { title: `${weekly ? `Week of ${label(b.d)}` : b.d.toLocaleDateString(undefined, { month: "long", year: "numeric" })}: ${plural(n, "game")}` });
    c.style.height = `${(n / max) * 100}%`;
    return c;
  }));
  const ticks = [0, Math.floor((buckets.length - 1) / 2), buckets.length - 1];
  return el("section", { className: "card lib-section" },
    el("div", { className: "row-between" }, el("h3", { textContent: `Games per ${weekly ? "week" : "month"}` }),
      el("span", { className: "muted small", textContent: `most: ${max}` })),
    cols,
    el("div", { className: "cols-x" }, ...ticks.map((i) => el("span", { textContent: label(buckets[i].d) }))));
}

// ---------- the games behind the numbers ----------
function gamesSection(xs, f) {
  const section = el("section", { className: "card lib-section" });
  const clipCount = xs.reduce((s, x) => s + x.g.clip_ids.length, 0);
  const findLink = `#/find?${new URLSearchParams(Object.entries({ p: f.P.single, c: f.MC.single, vs: f.VS.single, vc: f.VC.single, range: f.range === "all" ? "" : f.range,
    from: f.range === "custom" ? f.from : "", to: f.range === "custom" ? f.to : "", show: "clips" }).filter(([, v]) => v))}`;
  section.append(el("div", { className: "row-between" }, el("h3", { textContent: `Games (${xs.length})` }),
    ...(clipCount ? [el("a", { href: findLink, className: "small", textContent: `${clipCount} clip${clipCount > 1 ? "s" : ""} from these games →` })] : [])));
  const shown = statsShowAllGames ? xs : xs.slice(0, 10);
  section.append(el("ul", { className: "lib-games" }, ...shown.map((x) => libGameRow(x.g, x.result, f.P.single))));
  if (xs.length > shown.length) {
    section.append(el("button", { className: "link small", textContent: `Show all ${xs.length}`,
      onclick: () => { statsShowAllGames = true; renderStats(); } }));
  }
  return section;
}

// The game with `name` listed first (so Stats for Sam reads "Sam (Kirby) vs ...").
function meFirst(g, name) {
  const i = (g.players || []).findIndex((p) => name && norm(p.name) === norm(name));
  if (i <= 0 || g.mode === "teams") return g;
  const order = [i, ...g.players.map((_, j) => j).filter((j) => j !== i)];
  const winner = g.winner && g.winner.player != null ? { player: order.indexOf(g.winner.player) } : g.winner;
  return { ...g, players: order.map((j) => g.players[j]), winner };
}

function libGameRow(g, result, name) {
  const badge = result ? el("span", { className: `result ${result === "W" ? "win" : "loss"}`, textContent: result === "W" ? "Won" : "Lost" }) : null;
  return el("li", {},
    el("a", { href: sessionLink(g.session_id, g.start ?? g.end), className: "lib-game" },
      el("span", { className: "lib-game-top" },
        ...(badge ? [badge] : []),
        el("strong", { textContent: matchupText(meFirst(g, name)) || "No players yet" })),
      el("span", { className: "muted small",
        textContent: [dateText(g.played_at), g.session_title, g.label, g.clip_ids.length ? `${g.clip_ids.length} clip${g.clip_ids.length > 1 ? "s" : ""}` : ""]
          .filter(Boolean).join(" · ") })));
}

// =====================================================================
// Find: games and clips by character, player, date or words
// =====================================================================
// c = character, p = player (with c: that player as that character), vs / vc come from Stats links
// c / p are checkbox lists like Stats' (c, xc / p, xp). vs / vc come from Stats links.
const FIND_DEFAULTS = { show: "clips", q: "", c: "", xc: "", p: "", xp: "", vs: "", vc: "", range: "all", from: "", to: "" };
let findLimit = 30;

async function showFind() {
  const pane = $("findPane");
  libLoading(pane);
  try { await loadLibrary(); } catch (err) { libError(pane, err); return; }
  findLimit = 30;
  renderFind(true);
}

// skip: "p" / "c" to ignore that filter (for counting its own options).
function findGameMatches(g, f, bounds, skip = "") {
  if (!inDates(g.played_at, bounds)) return false;
  const pAll = f.P.all || skip === "p", cAll = f.C.all || skip === "c";
  if (pAll && cAll && !f.vs && !f.vc) return true;
  const ps = filled(g).filter((p) => (pAll || f.P.has(p.name || "")) && (cAll || f.C.has(p.character || "")));
  if (!f.vs && !f.vc) return ps.length > 0;
  return ps.some((p) => {
    const x = p.name && perspective(g, p.name);
    return x && statsMatches(x, { ...STATS_DEFAULTS, vs: f.vs, vc: f.vc }, NO_DATES);
  });
}

// Each Find filter's options (with game counts) under the other filters, and every game's date
// under all but the dates.
function findFacets(f, bounds) {
  const players = counter(), chars = counter(), dated = new Map();
  for (const g of library.allGames) {
    if (findGameMatches(g, f, NO_DATES)) dated.set(gameKey(g), g.played_at);
    if (!inDates(g.played_at, bounds)) continue;
    const pOk = findGameMatches(g, f, bounds, "p"), cOk = findGameMatches(g, f, bounds, "c");
    for (const p of filled(g)) {
      if (pOk && (f.C.all || f.C.has(p.character || ""))) players.add(p.name, g);
      if (cOk && (f.P.all || f.P.has(p.name || ""))) chars.add(p.character, g);
    }
  }
  return { players: players.list(), chars: chars.list(), dated };
}

function textMatches(words, ...fields) {
  const hay = norm(fields.filter(Boolean).join(" "));
  return words.every((w) => hay.includes(w));
}

function renderFind(focus = false) {
  const pane = $("findPane");
  const f = readParams(FIND_DEFAULTS);
  f.P = pickOf(f, "p"); f.C = pickOf(f, "c");
  const bounds = dateBounds(f);
  const change = (patch, keepFocus = false) => {
    Object.assign(f, patch);
    findLimit = 30;
    const { P, C, ...write } = f;
    writeParams("find", write, FIND_DEFAULTS);
    if (keepFocus) renderResults(); else renderFind();
  };

  const search = el("input", { type: "search", value: f.q, placeholder: "Search clip titles, sessions, players…",
    "aria-label": "Search", className: "lib-search" });
  search.oninput = () => change({ q: search.value }, true);

  const extra = f.vs || f.vc
    ? [el("button", { className: "chip on", title: "Clear", textContent: `vs ${[f.vs, f.vc].filter(Boolean).join(" as ")} ✕`,
      onclick: () => change({ vs: "", vc: "" }) })]
    : [];
  const facets = findFacets(f, bounds);
  const pickChange = (patch) => change(patch);  // the dropdowns re-draw the whole filter bar
  const filters = el("div", { className: "lib-filters card" },
    search,
    el("div", { className: "lib-selects" },
      multiPick("Character", f.C, facets.chars, pickChange, "Any character"),
      multiPick(f.C.all ? "Player" : "Played by", f.P, facets.players, pickChange, "Anyone"),
      rangePick(f, pickChange, facets.dated)),
    ...(extra.length ? [el("div", { className: "chips" }, ...extra)] : []));

  const showChips = el("div", { className: "chips" });
  const results = el("div", { className: "lib-results" });
  pane.replaceChildren(el("div", { className: "row-between" }, el("h2", { textContent: "Find" }), refreshButton(() => renderFind())),
    filters, showChips, results);
  if (focus && f.q) search.focus();
  if (pickFocus) pane.querySelector(`[data-pick="${CSS.escape(pickFocus)}"]`)?.focus();

  function renderResults() {
    const words = norm(f.q).split(/\s+/).filter(Boolean);
    const gameText = (g) => [g.label, g.name, g.session_title, ...(g.players || []).flatMap((p) => [p.name, p.character])];
    const games = library.allGames.filter((g) => findGameMatches(g, f, bounds) && textMatches(words, ...gameText(g)));
    const clips = library.clips.filter((c) => {
      const g = libClipGame(c);
      const needsGame = !f.C.all || !f.P.all || f.vs || f.vc;
      if (needsGame ? !(g && findGameMatches(g, f, bounds)) : !inDates(c.played_at, bounds)) return false;
      return textMatches(words, c.title, c.session_title, ...(g ? gameText(g) : []));
    });
    showChips.replaceChildren(...[["clips", `Clips (${clips.length})`], ["games", `Games (${games.length})`]].map(([key, label]) =>
      el("button", { className: `chip${f.show === key ? " on" : ""}`, textContent: label, onclick: () => change({ show: key }, true) })));

    const list = f.show === "games" ? games : clips;
    if (!list.length) {
      const why = f.show === "clips" && (!f.C.all || !f.P.all) && !clips.length && games.length
        ? "No clips from these games yet." : `No ${f.show} match.`;
      results.replaceChildren(el("p", { className: "muted lib-empty", textContent: why }));
      return;
    }
    const shown = list.slice(0, findLimit);
    results.replaceChildren(f.show === "games"
      ? el("ul", { className: "lib-games" }, ...shown.map((g) => libGameRow(g, f.P.single ? perspective(g, f.P.single)?.result ?? null : null, f.P.single)))
      : el("ul", { className: "clip-list lib-clips" }, ...shown.map(libClipCard)));
    if (list.length > shown.length) {
      results.append(el("button", { className: "wr-more", textContent: `Show more (${list.length - shown.length} left)`,
        onclick: () => { findLimit += 30; renderResults(); } }));
    }
  }
  renderResults();
}

function libClipCard(c) {
  const g = libClipGame(c);
  const open = sessionLink(c.session_id, c.start);
  const thumb = el("a", { className: "clip-thumb", href: open, title: "Open in its session", "aria-label": `Open ${c.title} in its session` },
    ...(c.thumb_url ? [el("img", { src: c.thumb_url, alt: "", loading: "lazy" })] : []),
    el("span", { className: "thumb-play", "aria-hidden": "true", textContent: "▶" }),
    el("span", { className: "thumb-len", textContent: fmt(c.duration, false) }));
  return el("li", { className: "clip-card" },
    thumb,
    el("div", { className: "clip-info" },
      el("strong", { textContent: c.title },
        ...(c.public ? [el("span", { className: "badge-public", textContent: "Public" })] : [])),
      ...(g && matchupText(g) ? [el("span", { className: "small clip-game-line", textContent: matchupText(g) })] : []),
      el("span", { className: "muted small", textContent: [dateText(c.played_at || c.created_at), c.session_title, g?.label].filter(Boolean).join(" · ") }),
      el("span", { className: "clip-actions" },
        el("a", { href: c.share_url, target: "_blank", rel: "noopener", className: "small", textContent: "Watch" }),
        el("a", { href: open, className: "small", textContent: "Open in session" }),
        el("a", { href: c.download_url, className: "small", textContent: "Download" }))));
}
