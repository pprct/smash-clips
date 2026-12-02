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
  library.clips.sort((a, b) => (b.played_at || b.created_at || "").localeCompare(a.played_at || a.created_at || ""));
  return library;
}
const libClipGame = (c) => (c.game_id ? library.gameByKey.get(`${c.session_id}/${c.game_id}`) : null);

// ---------- shared bits ----------
const norm = (s) => String(s || "").trim().toLowerCase();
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
function writeParams(page, f, defaults) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v && v !== defaults[k]) q.set(k, v);
  const hash = `#/${page}${q.toString() ? `?${q}` : ""}`;
  if (location.hash !== hash) history.replaceState(null, "", hash);  // no hashchange: we re-render ourselves
}

// Every player name in the library (most games first). Names match ignoring case.
function knownPlayers() {
  const count = new Map();
  for (const g of library.games) for (const p of g.players || []) {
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
const STATS_DEFAULTS = { p: "", mc: "", vs: "", vc: "", mode: "1v1", range: "all", from: "", to: "" };
const MODES = [["1v1", "1v1"], ["ffa", "FFA"], ["teams", "Teams"], ["all", "All modes"]];
let statsShowAllGames = false;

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

function statsMatches(x, f, bounds) {
  if (f.mode !== "all" && x.g.mode !== f.mode) return false;
  if (!inDates(x.g.played_at, bounds)) return false;
  if (f.mc && norm(x.me.character) !== norm(f.mc)) return false;
  if (f.vs) {
    const opp = x.opps.find((p) => norm(p.name) === norm(f.vs));
    if (!opp) return false;
    if (f.vc && norm(opp.character) !== norm(f.vc)) return false;
  } else if (f.vc && !x.opps.some((p) => norm(p.character) === norm(f.vc))) return false;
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

function renderStats() {
  const pane = $("statsPane");
  const f = readParams(STATS_DEFAULTS);
  const change = (patch) => {
    Object.assign(f, patch);
    if ("p" in patch) statsShowAllGames = false;
    if (norm(f.vs) && norm(f.vs) === norm(f.p)) f.vs = "";
    writeParams("stats", f, STATS_DEFAULTS);
    renderStats();
  };
  const players = knownPlayers();
  const chars = knownCharacters();
  const bounds = dateBounds(f);

  const filters = el("div", { className: "lib-filters card" },
    el("div", { className: "lib-selects" },
      select("Player", f.p, players, (v) => change({ p: v }), "Everyone"),
      select("Playing as", f.mc, chars, (v) => change({ mc: v }), "Any character"),
      select("Against", f.vs, players.filter((n) => norm(n) !== norm(f.p)), (v) => change({ vs: v }), "Anyone"),
      select(f.vs ? `${f.vs} playing` : "Their character", f.vc, chars, (v) => change({ vc: v }), "Any character")),
    el("div", { className: "chips lib-modes" },
      ...MODES.map(([key, label]) => el("button", { className: `chip${f.mode === key ? " on" : ""}`, textContent: label,
        onclick: () => change({ mode: key }) }))),
    rangeControls(f, change));

  const head = el("div", { className: "row-between" }, el("h2", { textContent: f.p ? `${f.p}'s stats` : "Stats" }),
    refreshButton(renderStats));

  if (!library.games.some((g) => filled(g).length)) {
    pane.replaceChildren(head, el("p", { className: "muted",
      textContent: "No games with players yet. Open a session and fill in its Games tab: players, characters and who won." }));
    return;
  }
  pane.replaceChildren(head, filters, ...(f.p ? playerStats(f, bounds, change) : leaderboard(f, bounds, change, players)));
}

// No player picked: everyone, ranked.
function leaderboard(f, bounds, change, players) {
  const rows = players.map((name) => {
    const xs = perspectives(name, f, bounds);
    const chars = new Map();
    xs.forEach((x) => x.me.character && chars.set(x.me.character, (chars.get(x.me.character) || 0) + 1));
    const top = [...chars].sort((a, b) => b[1] - a[1])[0];
    return { name, t: tally(xs), main: top ? top[0] : "" };
  }).filter((r) => r.t.games);
  rows.sort((a, b) => (b.t.rate ?? -1) - (a.t.rate ?? -1) || b.t.games - a.t.games);
  if (!rows.length) return [noGames()];
  return [el("section", { className: "card lib-section" },
    el("h3", { textContent: "Players" }),
    el("p", { className: "muted small", textContent: "Win rate per player, best first. Pick one to see their characters, matchups and trend." }),
    winRateBars(rows.map((r) => ({ label: r.name, sub: r.main ? `mostly ${r.main}` : "", t: r.t, onclick: () => change({ p: r.name }) }))))];
}

function noGames() {
  return el("p", { className: "muted lib-empty", textContent: "No games match these filters." });
}

function playerStats(f, bounds, change) {
  const xs = perspectives(f.p, f, bounds);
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
  if (!f.mc) groups.push(["Playing as", "Which of your characters does best here", (x) => [x.me.character || "No character set"], "mc"]);
  if (!f.vs) groups.push(["Against each player", "", (x) => x.opps.map((p) => p.name).filter(Boolean), "vs"]);
  if (!f.vc) groups.push([f.vs ? `Against ${f.vs}'s characters` : "Against each character", "",
    (x) => (f.vs ? x.opps.filter((p) => norm(p.name) === norm(f.vs)) : x.opps).map((p) => p.character).filter(Boolean), "vc"]);
  for (const [title, note, keys, param] of groups) {
    const buckets = new Map();
    for (const x of xs) for (const k of new Set(keys(x))) {
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(x);
    }
    if (buckets.size === 0 || (buckets.size === 1 && param !== "mc")) continue;
    const rows = [...buckets].map(([k, list]) => ({ label: k, t: tally(list),
      onclick: k === "No character set" ? null : () => change({ [param]: k }) }));
    rows.sort((a, b) => b.t.games - a.t.games || a.label.localeCompare(b.label));
    markBest(rows, param === "mc");
    out.push(el("section", { className: "card lib-section" },
      el("h3", { textContent: title }),
      ...(note ? [el("p", { className: "muted small", textContent: `${note}. Tap one to filter by it.` })] : []),
      winRateBars(rows)));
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

// Horizontal win-rate bars, 0-100% with a 50% line. Small samples are drawn faded.
function winRateBars(rows, limit = 8) {
  const wrap = el("div", { className: "wr-list" });
  const draw = (all) => {
    const shown = all ? rows : rows.slice(0, limit);
    wrap.replaceChildren(...shown.map((r) => {
      const t = r.t;
      const label = el("span", { className: "wr-label" }, el("span", { textContent: r.label }),
        ...(r.tag ? [el("span", { className: "wr-tag", textContent: r.tag })] : []),
        ...(r.sub ? [el("span", { className: "muted small wr-sub", textContent: r.sub })] : []));
      const fill = el("span", { className: `wr-fill${t.decided < 3 ? " thin" : ""}` });
      fill.style.width = t.rate == null ? "0" : `${Math.max(t.rate * 100, 1.5)}%`;
      const track = el("span", { className: "wr-track", "aria-hidden": "true" }, fill, el("span", { className: "wr-mid" }));
      const value = el("span", { className: "wr-val" },
        el("strong", { textContent: t.rate == null ? "–" : libPct(t.rate) }),
        el("span", { className: "muted small", textContent: t.decided ? ` ${t.w}–${t.l}` : ` ${t.games} game${t.games > 1 ? "s" : ""}` }));
      const tip = `${r.label}: ${t.games} game${t.games > 1 ? "s" : ""}, ${t.w} won, ${t.l} lost` +
        (t.games > t.decided ? `, ${t.games - t.decided} with no winner set` : "");
      return r.onclick
        ? el("button", { className: "wr-row", title: tip, onclick: r.onclick }, label, track, value)
        : el("div", { className: "wr-row", title: tip }, label, track, value);
    }));
    if (rows.length > limit) {
      wrap.append(el("button", { className: "link small wr-more", textContent: all ? "Show fewer" : `Show all ${rows.length}`,
        onclick: () => draw(!all) }));
    }
  };
  draw(false);
  return wrap;
}

// ---------- trend over time ----------
function trendSection(xs, bounds) {
  const section = el("section", { className: "card lib-section" }, el("h3", { textContent: "Win rate over time" }));
  const dated = xs.filter((x) => x.g.played_at && x.result).map((x) => ({ d: new Date(x.g.played_at), w: x.result === "W" }));
  if (dated.length < 2) {
    section.append(el("p", { className: "muted small", textContent: "Not enough games with a winner yet." }));
    return section;
  }
  const first = new Date(Math.min(...dated.map((x) => x.d)));
  const last = bounds.to && bounds.to < new Date() ? bounds.to : new Date(Math.max(...dated.map((x) => x.d), Date.now()));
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
  for (let d = keyOf(start); d <= last; d = step(d)) buckets.push({ d, w: 0, n: 0 });
  const index = new Map(buckets.map((b, i) => [b.d.getTime(), i]));
  for (const x of dated) {
    const i = index.get(keyOf(x.d).getTime());
    if (i != null) { buckets[i].n++; if (x.w) buckets[i].w++; }
  }
  if (buckets.filter((b) => b.n).length < 2) {
    section.append(el("p", { className: "muted small",
      textContent: `All these games are in one ${weekly ? "week" : "month"}, so there's no trend to show yet.` }));
    return section;
  }
  section.append(el("p", { className: "muted small", textContent: `Each point is one ${weekly ? "week" : "month"}. Gaps are ${weekly ? "weeks" : "months"} with no games.` }));
  const box = el("div", { className: "trend" });
  section.append(box);
  const label = (d) => (weekly ? d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
    : d.toLocaleDateString(undefined, { month: "short", year: "2-digit" }));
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

// ---------- the games behind the numbers ----------
function gamesSection(xs, f) {
  const section = el("section", { className: "card lib-section" });
  const clipCount = xs.reduce((s, x) => s + x.g.clip_ids.length, 0);
  const findLink = `#/find?${new URLSearchParams(Object.entries({ p: f.p, c: f.mc, vs: f.vs, vc: f.vc, range: f.range === "all" ? "" : f.range,
    from: f.range === "custom" ? f.from : "", to: f.range === "custom" ? f.to : "", show: "clips" }).filter(([, v]) => v))}`;
  section.append(el("div", { className: "row-between" }, el("h3", { textContent: `Games (${xs.length})` }),
    ...(clipCount ? [el("a", { href: findLink, className: "small", textContent: `${clipCount} clip${clipCount > 1 ? "s" : ""} from these games →` })] : [])));
  const shown = statsShowAllGames ? xs : xs.slice(0, 10);
  section.append(el("ul", { className: "lib-games" }, ...shown.map((x) => libGameRow(x.g, x.result, f.p))));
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
      select(f.c ? `Played by` : "Player", f.p, knownPlayers(), (v) => change({ p: v }), "Anyone")),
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
    const games = library.games.filter((g) => findGameMatches(g, f, bounds) && textMatches(words, ...gameText(g)));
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
