// Session recap: the night's games at a glance. Everyone gets it (behind the clip gate, recapGate). Pro
// (the server says so in `admin`) also sees wins and losses and a game type filter; everyone else
// sees characters and teams only, never who won.
// Built from the session's own games and clips. Loaded after games.js and library.js (uses plural
// from there) and before app.js; uses their helpers at run time.
"use strict";

let recapOn = false;

function recapWanted() {
  return /[?&]view=recap\b/.test(location.hash);
}

// "View recap" link in the session header (a small bar chart + words). The recap's way back is "Back to session".
const RECAP_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" ' +
  'stroke-linecap="round" aria-hidden="true"><path d="M5 20V11M12 20V4M19 20v-6"/></svg>';
function viewSwitch() {
  const a = el("a", { href: `#/s/${session.id}?view=recap`, className: "view-recap",
    onclick: (e) => { e.preventDefault(); setRecap(true); } });
  a.innerHTML = RECAP_ICON;
  a.append(el("span", { textContent: "View recap" }));
  return a;
}

function setRecap(on, seekTo = null) {
  recapOn = !!(on && session);
  $("sessionView").classList.toggle("recap-on", recapOn);
  $("recapView").hidden = !recapOn;
  const box = $("viewSwitchBox");
  box.hidden = !session;
  box.replaceChildren(...(session ? [viewSwitch()] : []));
  if (session) {  // keep it in the address (no reload: replaceState doesn't fire hashchange)
    history.replaceState(history.state, "", `#/s/${session.id}${recapOn ? "?view=recap" : ""}`);
  }
  if (recapOn) {
    main.pause();
    renderRecap();
    $("recapView").scrollTop = 0;
  } else if (seekTo != null) {
    main.currentTime = seekTo;
  }
}

// ---------- the numbers ----------
const resultOf = (g, i) => {
  if (!g.winner) return "?";
  const me = g.players[i];
  return (g.mode === "teams" ? g.winner.team === me.team : g.winner.player === i) ? "W" : "L";
};
const topOf = (m) => [...m].sort((a, b) => b[1] - a[1])[0];
const bump = (m, k, n = 1) => m.set(k, (m.get(k) || 0) + n);

function recapData() {
  const wins = gameWindows().filter((w) => !session.admin || !recapHidden.has(w.g.mode));
  const people = new Map();  // lower-case name -> stats
  const charCount = new Map();
  const modes = new Map();
  wins.forEach((w, gi) => {
    const g = w.g;
    bump(modes, g.mode);
    (g.players || []).forEach((p0, i) => {
      const p = shownPlayer(p0);
      if (p.character) bump(charCount, p.character);
      if (!p.name) return;
      const key = p.name.toLowerCase();
      if (!people.has(key)) people.set(key, { name: p.name, cells: new Array(wins.length).fill("-"), chars: new Map(), charAt: [], teamAt: [] });
      const me = people.get(key);
      me.cells[gi] = resultOf(g, i);
      me.charAt[gi] = p.character || "";
      me.teamAt[gi] = g.mode === "teams" ? p.team || "" : "";
      if (p.character) bump(me.chars, p.character);
    });
  });

  const players = [...people.values()].map((p) => {
    const played = p.cells.filter((c) => c !== "-").length;
    const w = p.cells.filter((c) => c === "W").length;
    const l = p.cells.filter((c) => c === "L").length;
    // Best run: wins in a row over the games they played (sitting out doesn't end it).
    let best = { n: 0, from: 0, to: 0 }, run = 0, from = 0;
    const streak = new Array(p.cells.length).fill(false);
    const close = (end) => {
      if (run > best.n) best = { n: run, from, to: end };
      if (run >= 5) for (let j = from; j <= end; j++) if (p.cells[j] === "W") streak[j] = true;
    };
    let last = -1;
    p.cells.forEach((c, i) => {
      if (c === "-") return;
      if (c === "W") { if (!run) from = i; run++; last = i; }
      else { close(last); run = 0; }
    });
    close(last);
    return { ...p, played, w, l, best, streak };
  }).sort((a, b) => b.played - a.played || b.w - a.w || a.name.localeCompare(b.name));

  return { wins, players, charCount, modes };
}

// ---------- the page ----------
const MODE_NAME = { "1v1": "1v1", teams: "Teams", ffa: "Free-for-all" };
const MODE_ORDER = ["1v1", "teams", "ffa"];
let recapHidden = new Set();   // game types left out by the filter at the top
let recapCount = "games";      // Characters card: games or KOs
let recapRnd = false;          // 🎲 Combine Random: every Random pick shows as one "Random" character
let recapAllCombos = false;    // New character combinations: show them all

// A player as the recap shows them: with Combine Random on, a Random pick is the "Random" character.
const shownPlayer = (p) => (recapRnd && p.random && p.character ? { ...p, character: RANDOM, got: p.character } : p);
const sessionHasRandom = () => gameList().some((g) => (g.players || []).some((p) => p.random && p.character));
const WON = "var(--viz)", LOST = "#4a5163", NO_WINNER = "#2b303c";

function card(title, ...children) {
  return el("section", { className: "card recap-card" }, ...(title ? [el("h3", { textContent: title })] : []), ...children);
}

// The one filter: game type, as a checkbox list (same look as the Stats filters).
function recapFilter() {
  const all = gameWindows();
  const counts = new Map();
  for (const w of all) bump(counts, w.g.mode);
  const modes = MODE_ORDER.filter((m) => counts.has(m)).concat([...counts.keys()].filter((m) => !MODE_ORDER.includes(m)));
  const shown = modes.filter((m) => !recapHidden.has(m));
  const summary = shown.length === modes.length ? "All game types" : !shown.length ? "None"
    : shown.map((m) => MODE_NAME[m] || m).join(", ");
  const set = (hidden) => { recapHidden = new Set(hidden); renderRecap(); };
  const menu = el("div", { className: "mp-menu" },
    el("div", { className: "mp-top" },
      el("button", { className: "link small", textContent: "Select all", disabled: !recapHidden.size, onclick: () => set([]) }),
      el("button", { className: "link small", textContent: "Unselect all", disabled: !shown.length, onclick: () => set(modes) })),
    ...modes.map((m) => {
      const box = el("input", { type: "checkbox", checked: !recapHidden.has(m) });
      box.onchange = () => { const h = new Set(recapHidden); box.checked ? h.delete(m) : h.add(m); set(h); };
      return el("div", { className: "mp-row" },
        el("label", {}, box, el("span", { className: "mp-name", textContent: MODE_NAME[m] || m }),
          el("span", { className: "muted small mp-n", textContent: String(counts.get(m)) })),
        el("button", { className: "link small mp-only", textContent: "only", onclick: () => set(modes.filter((x) => x !== m)) }));
    }));
  // dropdown() (library.js) is the same details/summary as the Stats filters, and stays open across redraws.
  return el("div", { className: "recap-filter" }, dropdown("recap-mode", "Game type", summary, recapHidden.size > 0, menu));
}

// A stacked bar per person (or team): wins, losses, and games with no winner set.
function winLossCard(title, rows, note) {
  const any = (k) => rows.some((r) => r[k]);
  const parts = [["Won", WON, "w"], ["Lost", LOST, "l"], ["No winner set", NO_WINNER, "u"]].filter(([, , k]) => any(k));
  const max = Math.max(1, ...rows.map((r) => r.w + r.l + r.u));
  return card(title, ...(note ? [el("p", { className: "muted small", textContent: note })] : []),
    legend(parts.map(([t, c]) => [t, c])),
    barList(rows, (r) => ({
      segs: parts.map(([t, c, k]) => [r[k], c, `${t}: ${r[k]}`]),
      value: `${r.w}`, unit: ` of ${r.w + r.l + r.u} won`,
    }), max, "", 12));
}

// Characters, each bar stacked by who played them (the Stats chart, for this session only).
function recapCharacters(d) {
  const kos = recapCount === "kos";
  const byChar = new Map();
  d.wins.forEach((w) => (w.g.players || []).forEach((p) => {
    p = shownPlayer(p);
    if (!p.character) return;
    if (!byChar.has(p.character)) byChar.set(p.character, new Map());
    const k = p.name || "Others";
    bump(byChar.get(p.character), k, kos ? (Number.isInteger(p.kos) ? p.kos : 0) : 1);
  }));
  const color = (n) => (n === "Others" ? OTHERS_COLOR : library ? playerColor(n) : PLAYER_COLORS[d.players.findIndex((p) => p.name === n)] || OTHERS_COLOR);
  const rows = [...byChar].map(([char, m]) => {
    const parts = [...m].filter(([, n]) => n).sort((a, b) => b[1] - a[1]);
    return { label: char, total: parts.reduce((s, [, n]) => s + n, 0), parts, href: charStatsLink(char),
      subLinks: parts.map(([n]) => [n, n === "Others" ? null : charStatsLink(char, n)]) };
  }).filter((r) => r.total).sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));
  const unit = kos ? " KOs" : " games";
  const head = el("div", { className: "row-between wrap" }, el("h3", { textContent: "Characters played" }),
    seg("", recapCount, [["games", "Games"], ["kos", "KOs"]], (v) => { recapCount = v; renderRecap(); }));
  const box = el("section", { className: "card recap-card" }, head);
  if (!rows.length) {
    box.append(el("p", { className: "muted small", textContent: kos ? "No KOs read for these games yet." : "No characters set in these games." }));
    return box;
  }
  const names = d.players.map((p) => p.name).filter((n) => rows.some((r) => r.parts.some(([x]) => x === n)));
  if (names.length > 1) box.append(legend(names.map((n) => [n, color(n)])));
  box.append(barList(rows, (r) => ({ segs: r.parts.map(([n, k]) => [k, color(n), `${n}: ${k}${unit}`, n === "Others" ? null : charStatsLink(r.label, n)]), value: String(r.total), unit }),
    Math.max(1, ...rows.map((r) => r.total)), "", 10));
  return box;
}

// Stats (Fun), filtered to games played as this character (and by this player, if given);
// "Random" keeps the 🎲 combine on.
function charStatsLink(char, player = "") {
  const q = new URLSearchParams({ view: "fun", ...(player ? { p: player } : {}), mc: char });
  if (char === RANDOM) q.set("rnd", "1");
  return `#/stats?${q}`;
}

async function renderRecap() {
  if (!library) { try { await loadLibrary(); } catch { /* colours fall back to this session's order */ } }
  const box = $("recapView");
  const d = recapData();
  const start = new Date(session.recorded_at);
  const timed = d.wins.filter((w) => w.g.start != null && w.g.end != null);
  const playSec = timed.reduce((s, w) => s + (w.g.end - w.g.start), 0);
  const at = (sec) => new Date(start.getTime() + sec * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const span = timed.length ? `${at(timed[0].g.start)} – ${at(timed[timed.length - 1].g.end)}` : "";

  const head = el("div", { className: "recap-head" },
    el("div", { className: "recap-title" },
      el("a", { href: `#/s/${session.id}`, className: "back", textContent: "← Back to session",
        onclick: (e) => { e.preventDefault(); setRecap(false); } }),
      el("span", { className: "recap-kicker", textContent: "Night recap" }),
      el("h2", { textContent: start.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" }) }),
      el("span", { className: "muted", textContent: [session.title, span, plural(d.wins.length, "game"),
        playSec ? `${fmt(playSec, false)} of play` : "", d.players.map((p) => p.name).join(", ")].filter(Boolean).join(" · ") })));
  // Game type filter (Pro) and Combine Random (nights with Random picks) share one row.
  const rnd = sessionHasRandom() ? [el("button", { className: `rnd-toggle${recapRnd ? " on" : ""}`, "aria-pressed": String(recapRnd),
    textContent: "🎲 Combine Random", title: recapRnd ? "Random picks show as one \"Random\" character. Tap to show what Random gave them."
      : "Show every Random pick as one \"Random\" character", onclick: () => { recapRnd = !recapRnd; renderRecap(); } })] : [];
  const tools = [...(session.admin ? [recapFilter()] : []), ...rnd];
  const parts = [head, ...(tools.length ? [el("div", { className: "recap-tools" }, ...tools)] : [])];
  if (!d.wins.length) {
    parts.push(el("p", { className: "muted", textContent: gameWindows().length ? "No games of the ticked types." : "No games in this session yet." }));
    box.replaceChildren(...parts);
    recapGate(box);
    return;
  }

  // Game by game: a row per player, a square per game.
  const n = d.wins.length;
  const gridStyle = `grid-template-columns: 110px repeat(${n}, minmax(26px, 40px)); min-width: ${110 + n * 31}px`;
  const jump = (w) => setRecap(false, w.g.start ?? w.lo);
  const pro = !!session.admin;
  const cellTitle = (w, c, ch) => (pro ? `${gameName(w.g)}: ${{ W: "won", L: "lost", "?": "no winner set", "-": "sat out" }[c]}${ch ? ` (${ch})` : ""}`
    : `${gameName(w.g)}: ${c === "-" ? "sat out" : ch || "?"}`);
  const grid = el("div", { className: "recap-grid", style: gridStyle },
    ...d.players.flatMap((p) => [
      el("span", { className: "recap-name", textContent: p.name }),
      ...d.wins.map((w, i) => {
        const c = p.cells[i];
        // Pro: coloured by win/loss. Everyone else: no result, a red/blue edge in team games.
        const cls = c === "-" ? "A" : !pro ? `N ${p.teamAt[i] || ""}` : c === "?" ? "U" : p.streak[i] ? "S" : c;
        const ch = p.charAt[i];
        return el("button", { className: `recap-cell ${cls}${ch ? " icon" : ""}`, title: cellTitle(w, c, ch),
          "aria-label": cellTitle(w, c, ch), onclick: () => jump(w), onmouseenter: () => colHl(i), onfocus: () => colHl(i) },
          ...(ch && c !== "-" ? [el("img", { src: charIcon(ch), alt: "", loading: "lazy" })] : []));
      })]));
  // Hovering a square outlines that game's whole column (every player), so it reads as one link.
  const hl = el("span", { className: "recap-colhl", hidden: true, "aria-hidden": "true" });
  grid.append(hl);
  grid.addEventListener("mouseleave", () => { hl.hidden = true; });
  function colHl(i) {
    hl.style.gridColumn = `${i + 2} / span 1`;
    hl.style.gridRow = `1 / span ${d.players.length}`;
    hl.hidden = false;
  }
  parts.push(card("", el("h3", { className: "recap-grid-title", textContent: "Game by game" }),
    el("div", { className: "recap-scroll" }, grid)));

  // Characters played (full width, like on Stats)
  parts.push(recapCharacters(d));
  parts.push(newCombosCard(d));

  // Individual + team games and wins (Pro only)
  if (pro) {
  const solo = d.players.map((p) => ({ label: p.name, w: p.w, l: p.l, u: p.played - p.w - p.l }));
  const teamRows = [];
  const teams = new Map();
  for (const w of d.wins) {
    if (w.g.mode !== "teams") continue;
    for (const t of ["red", "blue"]) {
      const names = w.g.players.filter((p) => p.team === t && p.name).map((p) => p.name).sort((a, b) => a.localeCompare(b));
      if (names.length < 2) continue;
      const k = names.join(" + ");
      if (!teams.has(k)) teams.set(k, { label: k, w: 0, l: 0, u: 0 });
      teams.get(k)[!w.g.winner ? "u" : w.g.winner.team === t ? "w" : "l"]++;
    }
  }
  teamRows.push(...[...teams.values()].sort((a, b) => (b.w + b.l + b.u) - (a.w + a.l + a.u) || b.w - a.w));
  const pair = [winLossCard("Games and wins", solo)];
  pair.push(teamRows.length ? winLossCard("Team games and wins", teamRows, `${plural(d.modes.get("teams") || 0, "team game")}`)
    : card("Team games and wins", el("p", { className: "muted small", textContent: "No team games of the ticked types." })));
  parts.push(el("div", { className: "recap-pair" }, ...pair));
  }

  // Clips + Odds and ends (clips follow the filter: a clip shows if its game is ticked, or it's between games)
  const shownIds = new Set(d.wins.map((w) => w.g.id));
  const clips = [...(session.clips || [])].filter((c) => { const f = gameForClip(c); return !f || shownIds.has(f.game.id); })
    .sort((a, b) => a.start - b.start);
  const clipCardEl = card("Clips from tonight", ...(clips.length ? clips.map((c) => {
    const found = gameForClip(c);
    return el("button", { className: "recap-clip", onclick: () => setRecap(false, c.start) },
      el("span", { className: "recap-thumb" }, ...(c.thumb_url ? [el("img", { src: c.thumb_url, alt: "", loading: "lazy" })] : []),
        el("span", { className: "thumb-len", textContent: fmt(c.duration, false) })),
      el("span", { className: "recap-clip-text" }, el("strong", { textContent: c.title }),
        el("span", { className: "muted small", textContent: found ? (pro ? `${gameName(found.game)} · ${winnerText(found.game) || MODE_NAME[found.game.mode]}` : gameName(found.game)) : "" })));
  }) : [el("p", { className: "muted small", textContent: "No clips yet." })]));
  const facts = [];
  if (timed.length) {
    const len = (w) => w.g.end - w.g.start;
    const longest = timed.reduce((a, b) => (len(b) > len(a) ? b : a));
    const quickest = timed.reduce((a, b) => (len(b) < len(a) ? b : a));
    facts.push(["Longest game", `${gameName(longest.g)}, ${fmt(len(longest), false)}`]);
    if (len(quickest) < len(longest)) facts.push(["Quickest game", `${gameName(quickest.g)}, ${fmt(len(quickest), false)}`]);
  }
  facts.push(["Modes", [...d.modes].sort((a, b) => b[1] - a[1]).map(([m, k]) => `${k} ${MODE_NAME[m] || m}`).join(" · ")]);
  const pick = topOf(d.charCount);
  if (pick) facts.push(["Most picked", `${pick[0]}, ${plural(pick[1], "game")}`]);
  const roulette = [...d.players].sort((a, b) => b.chars.size - a.chars.size)[0];
  if (roulette && roulette.chars.size >= 3) facts.push(["Most characters", `${roulette.name}, ${roulette.chars.size}`]);
  const unset = d.wins.filter((w) => !w.g.winner).length;
  if (unset && pro) facts.push(["No winner set", `${plural(unset, "game")} (fill in the Games tab)`]);
  const factsCard = card("Odds and ends", ...facts.map(([k, v]) => el("div", { className: "recap-fact" },
    el("span", { className: "muted", textContent: k }), el("span", { textContent: v }))));
  parts.push(el("div", { className: "recap-pair" }, clipCardEl, factsCard));

  box.replaceChildren(...parts);
  recapGate(box);
}

// ---------- new character combinations ----------
// A game is new when that exact group of characters (whoever played them, whatever the teams) never
// played together in any earlier game, this night or before. Real characters, even with Combine
// Random on. Games with a character missing are left out.
const comboKey = (g) => {
  const chars = (g.players || []).map((p) => p.character);
  return chars.length >= 2 && chars.every(Boolean) ? chars.map(norm).sort().join("|") : null;
};
function newCombos(d) {
  const seen = new Set();
  const before = new Date(session.recorded_at).getTime();
  for (const g of library?.allGames || []) {
    if (g.session_id === session.id || !g.played_at || !(new Date(g.played_at).getTime() < before)) continue;
    const k = comboKey(g);
    if (k) seen.add(k);
  }
  const out = [];
  let counted = 0;
  const shownIds = new Set(d.wins.map((w) => w.g.id));
  for (const w of gameWindows()) {  // the whole night in order, so the filter can't make a repeat look new
    const k = comboKey(w.g);
    if (!k) continue;
    const shown = shownIds.has(w.g.id);
    if (shown) counted++;
    if (!seen.has(k) && shown) out.push(w);
    seen.add(k);
  }
  return { list: out, counted };
}
function newCombosCard(d) {
  const { list, counted } = newCombos(d);
  const SHOW = 8;
  const box = el("section", { className: "card recap-card" },
    el("div", { className: "row-between" }, el("h3", { textContent: "New character combinations" }),
      ...(counted ? [el("span", { className: "muted small", textContent: `${list.length} of ${plural(counted, "game")}` })] : [])));
  if (!list.length) {
    box.append(el("p", { className: "muted small", textContent: "None tonight." }));
    return box;
  }
  box.append(el("div", { className: "recap-combos" }, ...(recapAllCombos ? list : list.slice(0, SHOW)).map((w) =>
    el("button", { className: "recap-combo", title: (w.g.players || []).map((p) => p.character).join(", "), onclick: () => setRecap(false, w.g.start ?? w.lo) },
      el("span", { className: "muted small recap-combo-n", textContent: gameName(w.g) }),
      ...(w.g.players || []).map((p) => el("img", { className: "recap-combo-icon", src: charIcon(p.character), alt: p.character, loading: "lazy" }))))));
  if (list.length > SHOW) {
    box.append(el("button", { className: "link small wr-more", textContent: recapAllCombos ? "Show fewer" : `Show all ${list.length}`,
      onclick: () => { recapAllCombos = !recapAllCombos; renderRecap(); } }));
  }
  return box;
}

// ---------- the gate: recaps open once you've made a clip (any session, any time; Pro always) ----------
// The server says so in /api/me's recap_unlocked. Until then the recap is blurred behind a card
// that takes you to the session with the clip controls open.
function recapGate(box) {
  const locked = !myLogin.recap_unlocked;
  box.classList.toggle("locked", locked);
  if (!locked) return;
  const viewer = myLogin.level === "viewer";
  box.append(el("div", { className: "recap-lock", role: "dialog", "aria-label": "Recap locked" },
    el("div", { className: "recap-lock-icon", textContent: "✂", "aria-hidden": "true" }),
    el("h3", { textContent: "Make a clip to unlock recaps" }),
    el("p", { className: "muted small", textContent: "Any clip, any session." }),
    viewer
      ? el("a", { className: "primary-link", href: "/auth/discord", textContent: "Log in with Discord" })
      : el("button", { className: "primary", textContent: "✂ Clip this night", onclick: () => {
        setRecap(false);
        if (!clipMode) $("clipToggle").click();
      } })));
}
