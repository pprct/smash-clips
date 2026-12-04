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
  library.clips.sort((a, b) => (b.played_at || b.created_at || "").localeCompare(a.played_at || a.created_at || ""));
  return library;
}
const libClipGame = (c) => (c.game_id ? library.gameByKey.get(`${c.session_id}/${c.game_id}`) : null);

// ---------- shared bits ----------
const norm = (s) => String(s || "").trim().toLowerCase();
const OTHER_PLAYERS = "Other players";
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

function rangeControls(f, change) {
  const chips = RANGES.map(([key, label]) => el("button", {
    className: `chip${f.range === key ? " on" : ""}`, textContent: label, onclick: () => change({ range: key }),
  }));
  const wrap = el("div", { className: "lib-range" }, el("div", { className: "chips" }, ...chips));
  if (f.range === "custom") {
    const input = (key, label) => el("label", { className: "lib-field" }, el("span", { textContent: label }),
      el("input", { type: "date", value: f[key] || "", onchange: (e) => change({ [key]: e.target.value }) }));
    wrap.append(el("div", { className: "lib-dates" }, input("from", "From"), input("to", "To")));
  }
  return wrap;
}

function select(label, value, options, change, anyLabel) {
  const sel = el("select", { onchange: (e) => change(e.target.value) },
    el("option", { value: "", textContent: anyLabel }),
    ...options.map((o) => el("option", { value: o, textContent: o })));
  sel.value = options.some((o) => norm(o) === norm(value)) ? options.find((o) => norm(o) === norm(value)) : "";
  return el("label", { className: "lib-field" }, el("span", { textContent: label }), sel);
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
// Fun control: count = games|kos.
// p / mc / vs / vc are checkbox lists: "a,b" keeps only those, and xp / xmc / xvs / xvc ("a,b")
// leave those out. Neither set = everyone / every character.
const STATS_DEFAULTS = { view: "fun", p: "", xp: "", mc: "", xmc: "", vs: "", xvs: "", vc: "", xvc: "", mode: "",
  range: "all", from: "", to: "", show: "rate", sort: "rate", min: "0", count: "games" };
const MODES = [["1v1", "1v1"], ["ffa", "FFA"], ["teams", "Teams"], ["all", "All modes"]];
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
const effective = (f) => withPicks({ ...f, mode: f.mode || (f.view === "sweat" ? "1v1" : "all"), min: parseInt(f.min, 10) || 0 });

// ---------- checkbox filters ----------
const splitList = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);
// One checkbox filter. has(v): is v ticked. single: the one name when it's "only" one thing.
function pickOf(f, key) {
  const only = splitList(f[key]), except = splitList(f[`x${key}`]);
  const on = new Set(only.map(norm)), off = new Set(except.map(norm));
  return { key, only, except, all: !only.length && !except.length,
    has: (v) => (on.size ? on.has(norm(v)) : !off.has(norm(v))), single: only.length === 1 ? only[0] : "" };
}
const withPicks = (f) => ({ ...f, P: pickOf(f, "p"), MC: pickOf(f, "mc"), VS: pickOf(f, "vs"), VC: pickOf(f, "vc") });
const onlyThis = (key, v) => ({ [key]: v, [`x${key}`]: "" });  // tapping a bar: just that one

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
  return { g, me, opps, result, kosFor: kos ? me.kos : null, kosAgainst: kos ? opps.reduce((s, p) => s + p.kos, 0) : null };
}

// Against: ticking only some players keeps games with any of them; unticking someone drops
// every game they were an opponent in. Their character works the same way, on the opponents
// "Against" keeps (or all of them). skip: filters to ignore (for counting another filter's options).
const againstOk = (pick, values) => pick.all || (pick.only.length ? values.some((v) => pick.has(v)) : values.every((v) => pick.has(v)));
const targets = (x, f) => (f.VS.only.length ? x.opps.filter((p) => f.VS.has(p.name)) : x.opps);
function statsMatches(x, f, bounds, skip = "") {
  if (!f.P) f = withPicks(f);
  if (!skip.includes("mode") && f.mode !== "all" && x.g.mode !== f.mode) return false;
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
  const t = { games: xs.length, w: 0, l: 0, kosFor: 0, kosAgainst: 0, kosGames: 0 };
  for (const x of xs) {
    if (x.result === "W") t.w++;
    else if (x.result === "L") t.l++;
    if (x.kosFor != null) { t.kosFor += x.kosFor; t.kosAgainst += x.kosAgainst; t.kosGames++; }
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
  const pane = $("statsPane");
  const f = readStatsParams();
  if (f.view === "sweat" && !sweatAgreed()) {  // first time on this device: ask first, Fun mode underneath
    askSweatAgreement((ok) => {
      if (ok) agreeToSweat();
      else leaveSweat();
      renderStats();
    });
    f.view = "fun";
  }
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

  const modeChips = el("div", { className: "chips lib-modes" },
    ...MODES.map(([key, label]) => {
      const n = facets.modes[key] || 0;
      return el("button", { className: `chip${q.mode === key ? " on" : ""}`, disabled: !n && q.mode !== key,
        title: `${plural(n, "game")} with the other filters`, onclick: () => change({ mode: key }) },
        label, el("span", { className: "chip-n", textContent: String(n) }));
    }));
  const filters = el("div", { className: "lib-filters card" },
    el("div", { className: "lib-selects" },
      multiPick("Player", q.P, facets.players, change, "Everyone"),
      multiPick(fun ? "Character" : "Playing as", q.MC, facets.chars, change, "Any character"),
      ...(fun ? [] : [
        multiPick("Against", q.VS, facets.vs, change, "Anyone"),
        multiPick(q.VS.single ? `${q.VS.single} playing` : "Their character", q.VC, facets.vc, change, "Any character")])),
    modeChips,
    rangeControls(f, change));

  const filtered = ["p", "xp", "mc", "xmc", "vs", "xvs", "vc", "xvc", "mode", "from", "to"].some((k) => f[k]) || f.range !== "all";
  const head = el("div", { className: "row-between" },
    el("span", { className: "stats-title" },
      ...(history.state?.statsDepth > 0 ? [el("button", { className: "back-btn", textContent: "← Back",
        title: "Undo the last filter change", onclick: () => history.back() })] : []),
      el("h2", { textContent: q.P.single ? `${q.P.single}'s stats` : "Stats" })),
    el("span", { className: "stats-actions" },
      ...(filtered ? [el("button", { textContent: "Reset", title: "Clear every filter",
        onclick: () => change(Object.fromEntries(["p", "xp", "mc", "xmc", "vs", "xvs", "vc", "xvc", "mode", "from", "to"]
          .map((k) => [k, ""]).concat([["range", "all"]]))) })] : []),
      refreshButton(renderStats)));
  const foot = el("div", { className: "mode-foot" },
    el("div", { className: "seg", role: "group", "aria-label": "Stats view" },
      el("button", { className: fun ? "on" : "", textContent: "🎉 Fun mode", "aria-pressed": String(fun), onclick: () => change({ view: "fun" }) }),
      el("button", { className: fun ? "" : "on", textContent: "💪 Sweat mode", "aria-pressed": String(!fun), onclick: () => change({ view: "sweat" }) })),
    ...(fun ? [] : [el("p", { className: "sweat-note", textContent: "Sweat mode is to be used responsibly for learning and improvement." })]));

  if (!library.games.some((g) => filled(g).length)) {
    pane.replaceChildren(head, el("p", { className: "muted",
      textContent: "No games with players yet. Open a session and fill in its Games tab: players, characters and who won." }));
    return;
  }
  const body = fun ? funStats(q, bounds, change)
    : [charChart(q, bounds, change), sweatControls(q, change), ...(q.P.single ? playerStats(q, bounds, change) : leaderboard(q, bounds, change, knownPlayers()))];
  pane.replaceChildren(head, filters, ...body, foot);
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
function modeCounts(pairs) {  // [mode, game] -> {1v1: n, ..., all: n}
  const sets = { all: new Set() };
  for (const [m, g] of pairs) { (sets[m] ||= new Set()).add(gameKey(g)); sets.all.add(gameKey(g)); }
  return Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, v.size]));
}

// Sweat: every game from every player's side.
function sweatFacets(q, bounds) {
  const xs = [];
  for (const name of knownPlayers()) for (const g of library.games) {
    const x = perspective(g, name);
    if (x && inDates(g.played_at, bounds)) xs.push(x);
  }
  const players = counter(), chars = counter(), vs = counter(), vc = counter();
  const modes = [];
  for (const x of xs) {
    if (statsMatches(x, q, bounds)) players.add(x.me.name, x.g);
    if (!q.P.has(x.me.name)) continue;
    if (statsMatches(x, q, bounds, "mc")) chars.add(x.me.character, x.g);
    if (statsMatches(x, q, bounds, "vs vc")) for (const o of x.opps) if (q.VC.all || q.VC.has(o.character || "")) vs.add(o.name, x.g);
    if (statsMatches(x, q, bounds, "vc")) for (const o of targets(x, q)) vc.add(o.character, x.g);
    if (statsMatches(x, q, bounds, "mode")) modes.push([x.g.mode, x.g]);
  }
  return { players: players.list(), chars: chars.list(), vs: vs.list(), vc: vc.list(), modes: modeCounts(modes) };
}

// Fun: every (game, player) in the date range.
function funFacets(q, bounds) {
  const players = counter(), chars = counter();
  const modes = [];
  for (const g of library.games) {
    if (!inDates(g.played_at, bounds)) continue;
    const modeOk = q.mode === "all" || g.mode === q.mode;
    for (const p of g.players || []) {
      if (!p.name && !p.character) continue;
      const pOk = q.P.all || q.P.has(p.name || ""), cOk = q.MC.all || q.MC.has(p.character || "");
      if (modeOk && cOk) players.add(p.name, g);
      if (modeOk && pOk) chars.add(p.character, g);
      if (pOk && cOk) modes.push([g.mode, g]);
    }
  }
  return { players: players.list(), chars: chars.list(), modes: modeCounts(modes) };
}

// ---------- a checkbox list ----------
// Starts with everything ticked. Untick to leave things out (stored as x<key>; "Unselect all"
// leaves out every listed option), or "only" to keep just one (stored as <key>; ticking more adds to it).
let openPick = null;   // which list is open (kept open while its boxes re-render the page)
let pickFocus = null;  // the box that had the keyboard
function multiPick(label, pick, options, change, anyText) {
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
    change({ [pick.key]: only.join(","), [`x${pick.key}`]: except.join(",") }, pick.key);
  };
  const without = (list, v) => list.filter((x) => norm(x) !== norm(v));
  const toggle = (v, on) => {
    if (pick.only.length) set(on ? [...pick.only, v] : without(pick.only, v), []);
    else set([], on ? without(pick.except, v) : [...pick.except, v]);
  };
  const ticked = rows.filter((o) => pick.has(o.v)).map((o) => o.v);
  const summary = pick.all ? anyText : pick.only.length ? pick.only.join(", ")
    : !ticked.length ? "None" : ticked.length <= pick.except.length ? ticked.join(", ") : `All but ${pick.except.join(", ")}`;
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
        el("label", {}, box, el("span", { className: "mp-name", textContent: o.v }),
          el("span", { className: "muted small mp-n", textContent: String(o.n) })),
        el("button", { className: "link small mp-only", textContent: "only", title: `Only ${o.v}`,
          onclick: () => { pickFocus = null; set([o.v], []); } }));
    }),
    ...(rows.length ? [el("p", { className: "muted small mp-note", textContent: "Counts update to reflect all filters" })] : []));
  const d = el("details", { className: "mp" },
    el("summary", { className: "lib-field" },
      el("span", { textContent: label }),
      el("span", { className: `mp-value${pick.all ? "" : " set"}`, textContent: summary })),
    menu);
  d.open = openPick === pick.key;
  d.addEventListener("toggle", () => {
    if (d.open) { openPick = pick.key; document.querySelectorAll("details.mp[open]").forEach((o) => o !== d && (o.open = false)); }
    else if (openPick === pick.key && d.isConnected) { openPick = null; pickFocus = null; statsGroup = null; }
  });
  return d;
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

// ---------- Sweat mode: a shield-safety quiz, then agree (per device, every 7 days) ----------
// There are no user accounts, so the agreement is remembered in this browser (localStorage) for a week.
// A new phone, another browser, a private window or cleared site data asks again.
// The quiz's moves and hitbox videos come from ultimateframedata.com, fetched weekly by the server.
// If the server has no moves yet (or can't reach that site), the old checkbox shows instead.
const AGREE_KEY = "smashclips.sweatQuizPassed";  // new key (Dec 2026): old checkbox agreements don't skip the quiz
const AGREE_DAYS = 7;
const AGREE_TEXT = "By entering Sweat Mode I agree to use these stats for learning, improvement, and fun";
let sweatAgreedHere = false;  // if this browser can't remember: asked once per visit
let sweatDialog = null;

function sweatAgreed() {
  if (sweatAgreedHere) return true;
  try {
    const at = Date.parse(localStorage.getItem(AGREE_KEY) || "");
    return !isNaN(at) && Date.now() - at < AGREE_DAYS * 864e5;
  } catch { return false; }
}
function agreeToSweat() {
  sweatAgreedHere = true;
  try { localStorage.setItem(AGREE_KEY, new Date().toISOString()); } catch { /* remembered for this visit only */ }
}
function leaveSweat() {  // "Back to Fun mode": drop view=sweat from the address and the remembered view
  try { localStorage.setItem(VIEW_KEY, "fun"); } catch { /* not remembered */ }
  const q = new URLSearchParams(location.hash.split("?")[1] || "");
  q.delete("view");
  history.replaceState(null, "", `#/stats${q.toString() ? `?${q}` : ""}`);
}

const signed = (n) => (n > 0 ? `+${n}` : String(n));

function askSweatAgreement(done) {
  if (sweatDialog) return;
  const body = el("div", { className: "quiz-body" }, el("p", { className: "muted", textContent: "Loading this week's move…" }));
  const go = el("button", { className: "primary agree-btn", textContent: "Lock in", disabled: true });
  const back = el("button", { textContent: "Back to Fun mode" });
  const d = el("dialog", { className: "sweat-dialog quiz-dialog", "aria-labelledby": "sweatTitle" },
    el("h3", { id: "sweatTitle", textContent: "💪 Sweat mode" }), body,
    el("div", { className: "sweat-actions" }, back, go));
  const close = (ok) => {
    if (!sweatDialog) return;
    sweatDialog = null;
    d.close(); d.remove();
    if (ok != null) done(ok);
  };
  back.onclick = () => close(false);
  d.addEventListener("cancel", (e) => { e.preventDefault(); close(false); });  // Esc = back to Fun mode
  sweatDialog = { close };
  document.body.append(d);
  d.showModal();

  const agreeButton = () => {  // shown once the quiz is passed (or with no quiz)
    go.textContent = AGREE_TEXT;
    go.classList.add("wide");
    go.disabled = false;
    go.onclick = () => close(true);
  };

  // No quiz this week: the old checkbox.
  const checkbox = () => {
    const box = el("input", { type: "checkbox" });
    body.replaceChildren(el("label", { className: "sweat-check" }, box, el("span", {
      textContent: "Sweat mode stats are for learning and improvement. By checking this box you agree to use sweat mode responsibly." })));
    go.textContent = "Continue";
    go.disabled = true;
    box.onchange = () => { go.disabled = !box.checked; };
    go.onclick = () => close(true);
  };

  let q = null;
  const ask = async (avoid = "") => {
    try { q = await api(`/api/quiz?avoid=${encodeURIComponent(avoid)}`); } catch { q = null; }
    if (!sweatDialog) return;
    if (!q || !q.ready) return checkbox();
    const media = q.kind === "video"
      ? el("video", { src: q.media, autoplay: true, loop: true, muted: true, playsInline: true, "aria-label": `${q.character} ${q.move} hitboxes` })
      : el("img", { src: q.media, alt: `${q.character} ${q.move} hitboxes` });
    // Phone number pads have no minus key: start with "-" filled in (most moves are minus) and add a +/- button.
    const input = el("input", { type: "text", inputMode: "numeric", autocomplete: "off", placeholder: "-8", value: "-",
      id: "quizGuess", "aria-describedby": "quizHelp" });
    const flip = el("button", { type: "button", className: "quiz-sign", textContent: "+/−", "aria-label": "Switch plus or minus",
      onclick: () => {
        const v = input.value.trim();
        input.value = v.startsWith("-") ? v.slice(1) : `-${v.replace(/^\+/, "")}`;
        input.focus();
      } });
    const msg = el("p", { className: "quiz-msg muted", id: "quizHelp",
      textContent: `How many frames is this on shield? Minus means the attacker is punishable. Within ${q.tolerance} counts.` });
    body.replaceChildren(
      el("p", { className: "quiz-move" }, el("b", { textContent: q.character }), document.createTextNode(`: ${q.move}`)),
      el("div", { className: "quiz-media" }, media),
      el("label", { className: "quiz-row", htmlFor: "quizGuess" }, el("span", { textContent: "On shield:" }), flip, input,
        el("span", { className: "muted", textContent: "frames" })),
      msg,
      el("p", { className: "quiz-credit" }, document.createTextNode("Frame data and hitbox GIFs: "),
        el("a", { href: q.source, target: "_blank", rel: "noopener", textContent: "ultimateframedata.com" })));
    go.textContent = "Lock in";
    go.disabled = false;
    const lock = async () => {
      const guess = parseInt(input.value.replace("−", "-").replace(/\s/g, ""), 10);
      if (isNaN(guess)) { input.focus(); return; }
      go.disabled = true;
      let r;
      try { r = await api(`/api/quiz/${encodeURIComponent(q.id)}`, { method: "POST", body: JSON.stringify({ guess }) }); }
      catch { return ask(q.id); }  // rotated out mid-week: a new move
      if (!sweatDialog) return;
      input.disabled = true;
      if (r.correct) {
        msg.className = "quiz-msg ok";
        msg.textContent = `${signed(r.answer)} on shield. You said ${signed(guess)}. Close enough. You may enter.`;
        agreeButton();
        go.focus();
      } else {
        msg.className = "quiz-msg error";
        msg.textContent = `Nope: it's ${signed(r.answer)}, not ${signed(guess)}. Try another one.`;
        go.textContent = "Next move";
        go.disabled = false;
        go.onclick = () => ask(q.id);
        go.focus();
      }
    };
    go.onclick = lock;
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); lock(); } });
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  };
  ask();
}
// Leaving Stats (e.g. the Back button) while it's open just closes it.
window.addEventListener("hashchange", () => {
  if (sweatDialog && !location.hash.startsWith("#/stats")) sweatDialog.close(null);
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
    el("p", { className: "muted small", textContent: "Pick one to see their characters, matchups and trend." }),
    winRateBars(rows.map((r) => ({ label: r.name, sub: r.main ? `mostly ${r.main}` : "", t: r.t, onclick: () => change(onlyThis("p", r.name)) })), f, "things"))];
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
      : tile("KOs for / against", "–", "Not tracked yet")));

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
    if (q.mode !== "all" && g.mode !== q.mode) continue;
    if (!inDates(g.played_at, bounds)) continue;
    for (const p of g.players || []) {
      if (!p.name && !p.character) continue;
      if (!q.P.all && !q.P.has(p.name || "")) continue;
      if (!q.MC.all && !q.MC.has(p.character || "")) continue;
      const x = p.name ? perspective(g, p.name) : null;
      out.push({ g, p, x, won: x?.result === "W", decided: !!x?.result, kos: Number.isInteger(p.kos) ? p.kos : null });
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
    tile("Characters played", String(chars.size), `of ${library.characters.length}`),
    tile("Clips", String(clips.length), clips.length ? `from ${plural(new Set(clips.map((c) => c.game_id)).size, "game")}` : ""));

  if (!COUNTS.some(([k]) => k === q.count)) q = { ...q, count: "games" };  // old links: count=wins
  const countSeg = () => seg("", q.count, COUNTS, (v) => change({ count: v }));
  return [tiles, funPlayers(q, entries, change, countSeg), funCharacters(q, entries, change, countSeg),
    funActivity(games, bounds)];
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
      kos: countOf(g.list, "kos"), onclick: q.P.single ? null : () => change(onlyThis("p", g.name)) };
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
  }, max, q.P.single ? "" : "Tap a player to see only their games."));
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
const FIND_DEFAULTS = { show: "clips", q: "", c: "", p: "", vs: "", vc: "", range: "all", from: "", to: "" };
let findLimit = 30;

async function showFind() {
  const pane = $("findPane");
  libLoading(pane);
  try { await loadLibrary(); } catch (err) { libError(pane, err); return; }
  findLimit = 30;
  renderFind(true);
}

function findGameMatches(g, f, bounds) {
  if (!inDates(g.played_at, bounds)) return false;
  const ps = filled(g);
  if (f.p) {
    const x = perspective(g, f.p);
    if (!x) return false;
    if (f.c && norm(x.me.character) !== norm(f.c)) return false;
    if (f.vs || f.vc) return statsMatches(x, { ...STATS_DEFAULTS, mode: "all", vs: f.vs, vc: f.vc }, {});
  } else if (f.c && !ps.some((p) => norm(p.character) === norm(f.c))) return false;
  return true;
}

function textMatches(words, ...fields) {
  const hay = norm(fields.filter(Boolean).join(" "));
  return words.every((w) => hay.includes(w));
}

function renderFind(focus = false) {
  const pane = $("findPane");
  const f = readParams(FIND_DEFAULTS);
  const bounds = dateBounds(f);
  const change = (patch, keepFocus = false) => {
    Object.assign(f, patch);
    findLimit = 30;
    writeParams("find", f, FIND_DEFAULTS);
    if (keepFocus) renderResults(); else renderFind();
  };

  const search = el("input", { type: "search", value: f.q, placeholder: "Search clip titles, sessions, players…",
    "aria-label": "Search", className: "lib-search" });
  search.oninput = () => change({ q: search.value }, true);

  const extra = f.vs || f.vc
    ? [el("button", { className: "chip on", title: "Clear", textContent: `vs ${[f.vs, f.vc].filter(Boolean).join(" as ")} ✕`,
      onclick: () => change({ vs: "", vc: "" }) })]
    : [];
  const filters = el("div", { className: "lib-filters card" },
    search,
    el("div", { className: "lib-selects" },
      select("Character", f.c, knownCharacters(), (v) => change({ c: v }), "Any character"),
      select(f.c ? `Played by` : "Player", f.p, knownPlayers(library.allGames), (v) => change({ p: v }), "Anyone")),
    ...(extra.length ? [el("div", { className: "chips" }, ...extra)] : []),
    rangeControls(f, change));

  const showChips = el("div", { className: "chips" });
  const results = el("div", { className: "lib-results" });
  pane.replaceChildren(el("div", { className: "row-between" }, el("h2", { textContent: "Find" }), refreshButton(() => renderFind())),
    filters, showChips, results);
  if (focus && f.q) search.focus();

  function renderResults() {
    const words = norm(f.q).split(/\s+/).filter(Boolean);
    const gameText = (g) => [g.label, g.name, g.session_title, ...(g.players || []).flatMap((p) => [p.name, p.character])];
    const games = library.allGames.filter((g) => findGameMatches(g, f, bounds) && textMatches(words, ...gameText(g)));
    const clips = library.clips.filter((c) => {
      const g = libClipGame(c);
      const needsGame = f.c || f.p || f.vs || f.vc;
      if (needsGame ? !(g && findGameMatches(g, f, bounds)) : !inDates(c.played_at, bounds)) return false;
      return textMatches(words, c.title, c.session_title, ...(g ? gameText(g) : []));
    });
    showChips.replaceChildren(...[["clips", `Clips (${clips.length})`], ["games", `Games (${games.length})`]].map(([key, label]) =>
      el("button", { className: `chip${f.show === key ? " on" : ""}`, textContent: label, onclick: () => change({ show: key }, true) })));

    const list = f.show === "games" ? games : clips;
    if (!list.length) {
      const why = f.show === "clips" && (f.c || f.p) && !clips.length && games.length
        ? "No clips from these games yet." : `No ${f.show} match.`;
      results.replaceChildren(el("p", { className: "muted lib-empty", textContent: why }));
      return;
    }
    const shown = list.slice(0, findLimit);
    results.replaceChildren(f.show === "games"
      ? el("ul", { className: "lib-games" }, ...shown.map((g) => libGameRow(g, f.p ? perspective(g, f.p).result : null, f.p)))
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
