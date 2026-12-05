// Session recap: the night's games at a glance, with wins and losses. Admin only: the
// Session / Recap switch shows only with the admin login (the server says so in `admin`).
// Built from the session's own games and clips. Loaded after games.js and library.js (uses plural
// from there) and before app.js; uses their helpers at run time.
"use strict";

let recapOn = false;

function recapWanted() {
  return /[?&]view=recap\b/.test(location.hash);
}

// Session / Recap switch (one in the session header, one in the recap header).
function viewSwitch() {
  return el("span", { className: "seg view-switch", role: "group", "aria-label": "Session view" },
    el("button", { className: recapOn ? "" : "on", textContent: "Session", "aria-pressed": String(!recapOn), onclick: () => setRecap(false) }),
    el("button", { className: recapOn ? "on" : "", textContent: "Recap", "aria-pressed": String(recapOn), onclick: () => setRecap(true) }));
}

function setRecap(on, seekTo = null) {
  recapOn = !!(on && session?.admin);
  $("sessionView").classList.toggle("recap-on", recapOn);
  $("recapView").hidden = !recapOn;
  const box = $("viewSwitchBox");
  box.hidden = !session?.admin;
  box.replaceChildren(...(session?.admin ? [viewSwitch()] : []));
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
const countText = (m, max = 3) => {
  const list = [...m].sort((a, b) => b[1] - a[1]);
  const shown = list.slice(0, max).map(([c, n]) => `${c} ${n}`);
  const rest = list.length - shown.length;
  return shown.join(" · ") + (rest > 0 ? ` · ${rest} more` : "");
};
const topOf = (m) => [...m].sort((a, b) => b[1] - a[1])[0];
const bump = (m, k, n = 1) => m.set(k, (m.get(k) || 0) + n);

function recapData() {
  const wins = gameWindows();
  const people = new Map();  // lower-case name -> stats
  const duos = new Map();
  const charCount = new Map();
  const modes = new Map();
  wins.forEach((w, gi) => {
    const g = w.g;
    bump(modes, g.mode);
    (g.players || []).forEach((p, i) => {
      if (p.character) bump(charCount, p.character);
      if (!p.name) return;
      const key = p.name.toLowerCase();
      if (!people.has(key)) people.set(key, { name: p.name, cells: new Array(wins.length).fill("-"), chars: new Map(), charAt: [] });
      const me = people.get(key);
      me.cells[gi] = resultOf(g, i);
      me.charAt[gi] = p.character || "";
      if (p.character) bump(me.chars, p.character);
    });
    if (g.mode === "teams") {
      for (const team of ["red", "blue"]) {
        const names = g.players.filter((p) => p.team === team && p.name).map((p) => p.name).sort((a, b) => a.localeCompare(b));
        if (names.length !== 2) continue;
        const key = names.join(" + ");
        if (!duos.has(key)) duos.set(key, { name: key, w: 0, l: 0 });
        if (g.winner) duos.get(key)[g.winner.team === team ? "w" : "l"]++;
      }
    }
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

  return { wins, players, duos: [...duos.values()].filter((d) => d.w + d.l).sort((a, b) => b.w - a.w || a.l - b.l),
    charCount, modes };
}

function highlights(d) {
  const out = [];
  const decided = d.players.filter((p) => p.w + p.l > 0);
  const pon = [...decided].sort((a, b) => b.w - a.w || b.w / (b.w + b.l) - a.w / (a.w + a.l))[0];
  if (pon && pon.w) {
    const top = topOf(pon.chars);
    out.push({ label: "Player of the night", big: pon.name,
      note: `${plural(pon.w, "win")} from ${plural(pon.played, "game")}${top ? `, mostly as ${top[0]}` : ""}` });
  }
  const hot = [...d.players].sort((a, b) => b.best.n - a.best.n)[0];
  if (hot && hot.best.n >= 3) {
    const nums = d.wins.map((w) => w.number);
    const chars = new Set(hot.charAt.slice(hot.best.from, hot.best.to + 1).filter((c, i) => c && hot.cells[hot.best.from + i] === "W"));
    out.push({ label: "Hot streak", big: `${hot.best.n} in a row`,
      note: `${hot.name}, games ${nums[hot.best.from]} to ${nums[hot.best.to]}${chars.size === 1 ? `, all as ${[...chars][0]}` : ""}` });
  }
  const duo = d.duos.filter((x) => x.w + x.l >= 2).sort((a, b) => b.w / (b.w + b.l) - a.w / (a.w + a.l) || b.w - a.w)[0];
  if (duo && duo.w) out.push({ label: "Duo of the night", big: duo.name, note: `Won ${duo.w} of their ${duo.w + duo.l} team games together` });
  const roulette = [...d.players].sort((a, b) => b.chars.size - a.chars.size)[0];
  if (roulette && roulette.chars.size >= 3) {
    out.push({ label: "Character roulette", big: plural(roulette.chars.size, "character"),
      note: `${roulette.name}: ${[...roulette.chars.keys()].slice(0, 3).join(", ")}${roulette.chars.size > 3 ? " and more" : ""}` });
  }
  return out;
}

// ---------- the page ----------
const MODE_SHORT = { "1v1": "1", teams: "T", ffa: "F" };
const MODE_NAME = { "1v1": "1v1", teams: "Teams", ffa: "Free-for-all" };

function card(title, ...children) {
  return el("section", { className: "card recap-card" }, ...(title ? [el("h3", { textContent: title })] : []), ...children);
}

function renderRecap() {
  const box = $("recapView");
  const d = recapData();
  const start = new Date(session.recorded_at);
  const timed = d.wins.filter((w) => w.g.start != null && w.g.end != null);
  const playSec = timed.reduce((s, w) => s + (w.g.end - w.g.start), 0);
  const at = (sec) => new Date(start.getTime() + sec * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const span = timed.length ? `${at(timed[0].g.start)} – ${at(timed[timed.length - 1].g.end)}` : "";
  const watch = () => setRecap(false, d.wins.length ? (d.wins[0].g.start ?? d.wins[0].lo) : null);

  const head = el("div", { className: "recap-head" },
    el("div", { className: "recap-title" },
      el("a", { href: "#/", className: "back", textContent: "← All sessions" }),
      el("span", { className: "recap-kicker", textContent: "Night recap" }),
      el("h2", { textContent: start.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" }) }),
      el("span", { className: "muted", textContent: [session.title, span, plural(d.wins.length, "game"),
        playSec ? `${fmt(playSec, false)} of play` : "", d.players.map((p) => p.name).join(", ")].filter(Boolean).join(" · ") })),
    el("div", { className: "recap-actions" }, viewSwitch(), el("button", { className: "primary", textContent: "Watch the night", onclick: watch })));

  if (!d.wins.length) {
    box.replaceChildren(head, el("p", { className: "muted", textContent: "No games in this session yet." }));
    return;
  }

  const parts = [head];
  const hl = highlights(d);
  if (hl.length) {
    parts.push(el("div", { className: "recap-highlights" }, ...hl.map((h) => el("div", { className: "card recap-hl" },
      el("span", { className: "recap-hl-label", textContent: h.label }),
      el("strong", { textContent: h.big }),
      el("span", { className: "muted small", textContent: h.note })))));
  }

  // Game by game: a row per player, a square per game.
  const n = d.wins.length;
  const gridStyle = `grid-template-columns: 110px repeat(${n}, minmax(26px, 40px)); min-width: ${110 + n * 31}px`;
  const jump = (w) => setRecap(false, w.g.start ?? w.lo);
  const cellTitle = (w, c, ch) => `${gameName(w.g)}: ${{ W: "won", L: "lost", "?": "no winner set", "-": "sat out" }[c]}${ch ? ` (${ch})` : ""}`;
  const grid = el("div", { className: "recap-grid", style: gridStyle },
    el("span"),
    ...d.wins.map((w) => el("span", { className: "recap-mode", title: MODE_NAME[w.g.mode], textContent: MODE_SHORT[w.g.mode] || "" })),
    ...d.players.flatMap((p) => [
      el("span", { className: "recap-name", textContent: p.name }),
      ...d.wins.map((w, i) => {
        const c = p.cells[i];
        const cls = c === "-" ? "A" : c === "?" ? "U" : p.streak[i] ? "S" : c;
        // The character's icon, framed by the result: blue = won, gold = part of a 5+ win run,
        // grey = lost (icon dimmed), dashed = no winner set. Empty dashed box = sat out.
        const ch = p.charAt[i];
        return el("button", { className: `recap-cell ${cls}${ch ? " icon" : ""}`, title: cellTitle(w, c, ch),
          "aria-label": cellTitle(w, c, ch), onclick: () => jump(w) },
          ...(ch && c !== "-" ? [el("img", { src: charIcon(ch), alt: "", loading: "lazy" })] : []));
      })]),
    el("span"),
    ...d.wins.map((w) => el("span", { className: "recap-mode num", textContent: String(w.number) })));
  const legend = el("span", { className: "recap-legend" },
    ...[["W", "Won"], ["S", "Win streak of 5+"], ["L", "Lost"], ["U", "No winner set"], ["A", "Sat out"]]  // borders, as on the squares
      .map(([cls, label]) => el("span", {}, el("i", { className: `recap-cell ${cls}` }), document.createTextNode(label))));
  parts.push(card("", el("div", { className: "row-between recap-grid-head" }, el("h3", { textContent: "Game by game" }), legend),
    el("div", { className: "recap-scroll" }, grid),
    el("p", { className: "muted small", textContent: "1 = 1v1, T = teams, F = free-for-all. Tap a square to watch that game." })));

  // Everyone's night + Team-ups
  const pair = [card("Everyone's night", ...d.players.map((p) => el("div", { className: "recap-player" },
    el("strong", { textContent: p.name }),
    el("span", { className: "recap-rec" }, el("strong", { textContent: String(p.w) }),
      el("span", { className: "muted", textContent: ` wins of ${p.played}${p.played > p.w + p.l ? ` (${p.played - p.w - p.l} no winner)` : ""}` })),
    el("span", { className: "muted small", textContent: countText(p.chars) || "No characters set" }),
    el("span", { className: "muted small recap-run", textContent: `best run ${p.best.n}` }))))];
  if (d.duos.length) {
    const teamGames = d.modes.get("teams") || 0;
    pair.push(card("Team-ups", el("p", { className: "muted small", textContent: `${plural(teamGames, "team game")} tonight` }),
      ...d.duos.map((x) => el("div", { className: "recap-duo" },
        el("span", { textContent: x.name }),
        el("span", { className: "recap-bar" }, el("span", { style: `width: ${Math.round((x.w / (x.w + x.l)) * 100)}%` })),
        el("strong", { textContent: `${x.w}–${x.l}` })))));
  }
  parts.push(el("div", { className: "recap-pair" }, ...pair));

  // Clips + Odds and ends
  const clips = [...(session.clips || [])].sort((a, b) => a.start - b.start);
  const clipCardEl = clips.length ? card("Clips from tonight", ...clips.map((c) => {
    const found = gameForClip(c);
    return el("button", { className: "recap-clip", onclick: () => setRecap(false, c.start) },
      el("span", { className: "recap-thumb" }, ...(c.thumb_url ? [el("img", { src: c.thumb_url, alt: "", loading: "lazy" })] : []),
        el("span", { className: "thumb-len", textContent: fmt(c.duration, false) })),
      el("span", { className: "recap-clip-text" }, el("strong", { textContent: c.title }),
        el("span", { className: "muted small", textContent: found ? `${gameName(found.game)} · ${winnerText(found.game) || MODE_NAME[found.game.mode]}` : "" })));
  })) : null;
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
  const unset = d.wins.filter((w) => !w.g.winner).length;
  if (unset) facts.push(["No winner set", `${plural(unset, "game")} (fill in the Games tab)`]);
  const factsCard = card("Odds and ends", ...facts.map(([k, v]) => el("div", { className: "recap-fact" },
    el("span", { className: "muted", textContent: k }), el("span", { textContent: v }))));
  parts.push(el("div", { className: "recap-pair" }, ...(clipCardEl ? [clipCardEl] : []), factsCard));

  box.replaceChildren(...parts);
}
