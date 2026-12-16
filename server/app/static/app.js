// Smash Clips viewer. Plain JS, no build step.
"use strict";

const $ = (id) => document.getElementById(id);
const main = new PiecePlayer($("mainVideo"));  // player.js: looks like one <video>, in session time
const frame = $("frame");

let session = null;   // current session (from /api/sessions/<id>)
let inPoint = null;   // seconds
let outPoint = null;
let stopAt = null;    // used by "Play In→Out"

// ---------- helpers ----------
async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  if (res.status === 401) { location.href = "/"; throw new Error("Not logged in"); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 403 && data.view_only) viewOnlyNote();
  if (!res.ok) {
    const err = new Error(typeof data.detail === "string" ? data.detail : `Error ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function fmt(sec, precise = true) {
  if (sec == null || isNaN(sec)) return "--";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const ss = precise ? s.toFixed(2).padStart(5, "0") : String(Math.floor(s)).padStart(2, "0");
  return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + `:${ss}`;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.includes("-")) node.setAttribute(k, v);  // aria-label, data-x: real attributes
    else node[k] = v;
  }
  node.append(...children);
  return node;
}

function showError(msg) {
  $("formError").textContent = msg || "";
  $("formError").hidden = !msg;
}

// ---------- routing: #/ = sessions, #/stats, #/find, #/s/<id> = session (?t=seconds jumps there) ----------
function route() {
  const m = location.hash.match(/^#\/s\/([a-z0-9-]+)(?:\?t=([\d.]+))?/);
  main.pause();
  if (m) openSession(m[1], m[2] != null ? Number(m[2]) : null);
  else showHome();
}
window.addEventListener("hashchange", route);

// ---------- home: Sessions | Stats | Find ----------
function showHome() {
  let tab = (location.hash.match(/^#\/(stats|find|storage|people)\b/) || [])[1] || "sessions";
  if ((tab === "storage" || tab === "people") && !isAdmin) tab = "sessions";
  main.clear();
  clearCams();
  exitAnalysis(true);
  $("sessionView").hidden = true;
  $("listView").hidden = false;
  document.body.classList.remove("in-session");
  document.title = "Smash Clips";
  for (const t of ["sessions", "stats", "find", "storage", "people"]) {
    $(`${t}Pane`).hidden = t !== tab;
    const link = $(`homeTab${t[0].toUpperCase()}${t.slice(1)}`);
    if (t === tab) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
  }
  if (tab === "stats") showStats();
  else if (tab === "find") showFind();
  else if (tab === "storage") adminStorage.load();
  else if (tab === "people") peopleTab.load();
  else showList();
}

// ---------- session list ----------
// Who played (most games first; people marked "Other" as "+N others") and as whom (head icons).
const charIcon = (c) => `/static/icons/${c.toLowerCase().replace(/é/g, "e").replace(/&/g, "and").replace(/[^a-z0-9]/g, "")}.png`;
function sessionWho(s) {
  const out = [];
  const names = [...(s.players || [])];
  if (s.others) names.push(`+${s.others} other${s.others > 1 ? "s" : ""}`);
  if (names.length) out.push(el("div", { className: "session-players", textContent: names.join(", ") }));
  if (s.characters?.length) {
    out.push(el("div", { className: "session-chars" }, ...s.characters.map(([c, n]) => {
      const label = `${c} · ${n} game${n > 1 ? "s" : ""}`;
      return el("img", { className: "char-icon", src: charIcon(c), alt: c, title: label, width: 28, height: 28, loading: "lazy" });
    })));
  }
  return out;
}
async function showList(refresh = false) {
  const sessions = await api(`/api/sessions${refresh ? "?refresh=1" : ""}`);
  const list = $("sessionList");
  list.replaceChildren(...sessions.map((s) => el("li", {},
    el("a", { href: `#/s/${s.id}` },
      el("strong", { textContent: s.title }),
      el("span", { className: "muted", textContent:
        ` ${new Date(s.recorded_at).toLocaleDateString()}` +
        (s.games ? ` · ${s.games} game${s.games > 1 ? "s" : ""}` : "") +
        ` · ${fmt(s.duration, false)}` +
        (s.webcam_count ? ` · ${s.webcam_count} webcam${s.webcam_count > 1 ? "s" : ""}` : "") }),
      ...sessionWho(s),
    ))));
  $("emptyList").hidden = sessions.length > 0;
}
$("refreshBtn").onclick = () => showList(true);

// ---------- one session ----------
async function openSession(id, jumpTo = null) {
  const notebookId = (location.hash.match(/[?&]a=(a[0-9a-f]{8})\b/) || [])[1];  // #/s/<id>?a=<notebook>
  exitAnalysis(true);
  $("listView").hidden = true;
  $("sessionView").hidden = false;
  document.body.classList.add("in-session");
  showError("");
  $("jobStatus").hidden = true;
  session = await api(`/api/sessions/${id}`);
  $("sessionTitle").textContent = session.title;
  document.title = `${session.title} · Smash Clips`;

  // From Stats / Find: start at that game or clip (kept if HD fails and it falls back to Light).
  // Otherwise start at the first game, not on the menus before it.
  if (jumpTo == null) jumpTo = [...(session.games || [])].map((g) => g.start).filter((t) => t != null).sort((a, b) => a - b)[0] ?? null;
  if (jumpTo != null) resume = { t: jumpTo, play: false };
  setMainSource(wantHD(), jumpTo != null);
  const g = session.game || { width: 16, height: 9 };
  frame.style.setProperty("--ratio", `${g.width} / ${g.height}`);
  frame.style.setProperty("--r", g.width / g.height);
  setupCams();
  // Game-only sessions (no webcams, one audio track): nothing to choose, so the page is just
  // In/Out + Make clip. Everything is included, and the server copies the video (fast path).
  const simple = cams.length === 0 && session.audio_names.length <= 1;
  $("sources").hidden = simple;
  $("audioNote").hidden = session.audio_names.length <= 1;
  if (simple) {
    $("optGame").checked = true;
    ["optAudioGame", "optAudioMic", "optAudioDiscord"].forEach((id) => { $(id).checked = true; });
  }
  updateGameVisibility();
  document.querySelectorAll("[data-audio]").forEach((label) => {
    label.hidden = !session.audio_names.includes(label.dataset.audio);
  });

  inPoint = outPoint = null;
  updateInOut();
  renderMarkers();
  editing = null;
  gameFilter = "all";
  gamesEdit = false;  // every session opens with the games locked
  clipView = "newest";
  clipGameId = null;
  nowGameId = undefined;
  renderGames();
  renderPlayers();
  renderClips();
  setSaveStatus("");
  showTab(savedTab());
  updateNowPlaying(true);
  setRecap(recapWanted());  // ?view=recap opens on the recap
  if (notebookId) openNotebookFromUrl(notebookId);
}

// ---------- sidebar tabs: Clips | Games ----------
function savedTab() { try { return localStorage.getItem("smashclips.tab") || "clips"; } catch { return "clips"; } }
function showTab(name) {
  if (!["clips", "games", "players"].includes(name)) name = "clips";
  for (const t of ["clips", "games", "players"]) {
    $(`${t}Pane`).hidden = t !== name;
    $(`tab${t[0].toUpperCase()}${t.slice(1)}`).setAttribute("aria-selected", String(t === name));
  }
  try { localStorage.setItem("smashclips.tab", name); } catch { /* not remembered */ }
  if (name === "games" && session) renderGames();  // picks up Players tab changes
}
$("tabClips").onclick = () => showTab("clips");
$("tabGames").onclick = () => showTab("games");
$("tabPlayers").onclick = () => showTab("players");
$("npPrev").onclick = () => jumpGame(-1);
// Share links: /s/<id> and /s/<id>/<game number> show a preview (title, players, a still) in chats.
async function shareLink(btn, path, title) {
  const url = new URL(path, location.origin).href;
  if (navigator.share && matchMedia("(pointer: coarse)").matches) {
    try { await navigator.share({ url, title }); } catch { /* closed the share sheet */ }
    return;
  }
  try { await navigator.clipboard.writeText(url); }
  catch { prompt("Copy this link:", url); return; }
  btn.classList.add("copied"); btn.textContent = "✓";
  setTimeout(() => { btn.classList.remove("copied"); btn.textContent = "🔗"; }, 1500);
}
$("shareSession").onclick = (e) => session && shareLink(e.currentTarget, `/s/${session.id}`, session.title);
$("npShare").onclick = (e) => {
  const w = session && gameAtTime(main.currentTime);
  if (w) shareLink(e.currentTarget, `/s/${session.id}/${w.number}`, `${gameName(w.g)} · ${session.title}`);
};
$("npNext").onclick = () => jumpGame(1);
$("gamesPane").addEventListener("wheel", () => { lastPaneScroll = Date.now(); }, { passive: true });
$("gamesPane").addEventListener("touchmove", () => { lastPaneScroll = Date.now(); }, { passive: true });

// Markers (OBS chapter markers, if the uploader found any) as jump buttons.
// OBS hotkey markers as jump buttons. (Games have their own panel: games.js.)
function renderMarkers() {
  const box = $("markers");
  const others = (session.markers || []).filter((m) => m.kind !== "game_start" && m.kind !== "game_end");
  box.replaceChildren(...(others.length ? [el("div", { className: "marker-row" },
    el("span", { className: "muted small", textContent: "Markers" }),
    ...others.map((mk) => el("button", { className: "marker-btn kind-marker",
      textContent: `${mk.label} (${fmt(mk.time, false)})`, onclick: () => { main.currentTime = mk.time; } })))] : []));
  box.hidden = !others.length;
}

// ---------- webcams: placed on the frame, draggable/resizable, synced to the main video ----------
// Positions are fractions of the game frame: x, y = top-left corner, w = width. The same
// numbers are sent with the clip, so what you see is what the clip gets.
let cams = [];  // {id, label, offset, aspect, wrap, video, cb}, in drawing order (last = on top)
let layout = {}; // id -> {x, y, w}
const layoutKey = () => `smashclips.layout.${session.id}`;

function clearCams() {
  cams.forEach((c) => { c.video.removeAttribute("src"); c.video.load(); c.wrap.remove(); });
  cams = [];
  $("camChecks").replaceChildren();
}

function loadLayout() {
  try { return JSON.parse(localStorage.getItem(layoutKey())) || {}; } catch { return {}; }
}
function saveLayout() {
  try {
    localStorage.setItem(layoutKey(), JSON.stringify({
      pos: layout, on: Object.fromEntries(cams.map((c) => [c.id, c.cb.checked])), order: cams.map((c) => c.id),
    }));
  } catch { /* private mode etc.: layout just isn't remembered */ }
}

function setupCams(reset = false) {
  clearCams();
  const saved = reset ? {} : loadLayout();
  const defaults = Object.fromEntries((session.default_layout || []).map((p) => [p.id, p]));
  let list = (session.webcams || []).filter((c) => c.preview_url);
  if (saved.order) list.sort((a, b) => saved.order.indexOf(a.id) - saved.order.indexOf(b.id));
  for (const c of list) {
    const video = el("video", { muted: true, playsInline: true, preload: "auto", src: c.preview_url });
    video.muted = true;
    const handle = el("div", { className: "cam-resize", title: "Drag to resize" });
    const wrap = el("div", { className: "cam", title: `${c.label}: drag to move` },
      video, el("span", { className: "cam-label", textContent: c.label }), handle);
    wrap.style.aspectRatio = `${c.width || 16} / ${c.height || 9}`;
    frame.append(wrap);
    const cb = el("input", { type: "checkbox", checked: saved.on?.[c.id] ?? true });
    cb.onchange = () => { applyCams(); saveLayout(); };
    $("camChecks").append(el("label", {}, cb, ` ${c.label}${/webcam/i.test(c.label) ? "" : " cam"}`));
    const cam = { ...c, aspect: (c.height || 9) / (c.width || 16), wrap, video, cb };
    cams.push(cam);
    layout[c.id] = saved.pos?.[c.id] || defaults[c.id] || { x: 0.02, y: 0.02, w: 0.2 };
    enableDrag(cam, handle);
  }
  $("camHelp").hidden = cams.length === 0;
  applyCams();
  syncCams(true);
}
$("resetLayoutBtn").onclick = () => {
  try { localStorage.removeItem(layoutKey()); } catch { /* ignore */ }
  setupCams(true);
};

function frameRatio() { const r = frame.getBoundingClientRect(); return r.width / r.height || 16 / 9; }

function applyCams() {
  cams.forEach((c, i) => {
    const p = layout[c.id];
    c.wrap.hidden = !c.cb.checked;
    c.wrap.style.left = `${p.x * 100}%`;
    c.wrap.style.top = `${p.y * 100}%`;
    c.wrap.style.width = `${p.w * 100}%`;
    c.wrap.style.zIndex = 2 + i;
  });
}

function enableDrag(cam, handle) {
  let start = null;
  cam.wrap.addEventListener("pointerdown", (e) => {
    const box = frame.getBoundingClientRect();
    start = { mode: e.target === handle ? "resize" : "move", px: e.clientX, py: e.clientY,
              box, ...layout[cam.id] };
    cams.push(...cams.splice(cams.indexOf(cam), 1)); // bring to front (drawn last = on top)
    applyCams();
    try { cam.wrap.setPointerCapture(e.pointerId); } catch { /* keeps working without capture */ }
    cam.wrap.classList.add("dragging");
    e.preventDefault();
    e.stopPropagation();
  });
  cam.wrap.addEventListener("pointermove", (e) => {
    if (!start) return;
    const dx = (e.clientX - start.px) / start.box.width;
    const dy = (e.clientY - start.py) / start.box.height;
    const p = layout[cam.id];
    if (start.mode === "move") {
      const h = start.w * cam.aspect * frameRatio(); // height as a fraction of the frame
      p.x = Math.min(1 - 0.05, Math.max(-start.w + 0.05, start.x + dx)); // keep a bit on screen
      p.y = Math.min(1 - 0.05, Math.max(-h + 0.05, start.y + dy));
    } else {
      p.w = Math.min(1, Math.max(0.06, start.w + dx));
    }
    applyCams();
  });
  const end = () => {
    if (!start) return;
    start = null;
    cam.wrap.classList.remove("dragging");
    saveLayout();
  };
  cam.wrap.addEventListener("pointerup", end);
  cam.wrap.addEventListener("pointercancel", end);
}

function syncCams(force = false) {
  for (const c of cams) {
    const t = main.currentTime - (c.offset || 0); // webcam time = game time - offset
    const inRange = t >= 0 && (!c.video.duration || t <= c.video.duration);
    c.video.style.visibility = inRange ? "visible" : "hidden";
    if (!inRange) { c.video.pause(); continue; }
    if (force || Math.abs(c.video.currentTime - t) > 0.3) c.video.currentTime = t;
    if (main.paused !== c.video.paused) main.paused ? c.video.pause() : c.video.play().catch(() => {});
  }
}

function updateGameVisibility() { frame.classList.toggle("no-game", !$("optGame").checked); }
$("optGame").addEventListener("change", updateGameVisibility);

main.addEventListener("play", () => syncCams(true));
main.addEventListener("pause", () => { cams.forEach((c) => c.video.pause()); syncCams(true); });
main.addEventListener("seeked", () => syncCams(true));
main.addEventListener("ratechange", () => { cams.forEach((c) => { c.video.playbackRate = main.playbackRate; }); });
main.addEventListener("timeupdate", () => {
  stopAtGameEnd();
  syncCams();
  updateNowPlaying();
  if (stopAt != null && main.currentTime >= stopAt) { main.pause(); stopAt = null; }
});

// ---------- In / Out ----------
// The In/Out card is tucked away until the ✂ Clip button (or I / O, or Clip game) opens it.
const CLIP_KEY = "smashclips.clipControls";  // remembered per browser
function setClipControls(open, remember = true) {
  $("clipControls").hidden = !open;
  $("clipToggle").setAttribute("aria-pressed", String(open));
  $("clipToggle").title = open ? "Hide the clip controls" : "Show the clip controls (In / Out, Make clip)";
  if (remember) try { localStorage.setItem(CLIP_KEY, open ? "1" : ""); } catch { /* not remembered */ }
}
try { setClipControls(localStorage.getItem(CLIP_KEY) === "1", false); } catch { setClipControls(false, false); }
// Opening the card drops In at the playhead and Out 15 s later
// (or at the end of the game on screen, if that comes first).
const AUTO_CLIP_SECONDS = 15;
function autoInOut() {
  const t = main.currentTime;
  const w = gameAtTime(t);
  const end = w ? Math.min(totalTime(), w.hi) : totalTime();
  inPoint = t;
  outPoint = Math.max(t + 0.5, Math.min(t + AUTO_CLIP_SECONDS, end));
  updateInOut();
}
$("clipToggle").onclick = () => {
  const open = $("clipControls").hidden;
  setClipControls(open);
  if (open) autoInOut();
};

function updateInOut() {
  $("inTime").textContent = fmt(inPoint);
  $("outTime").textContent = fmt(outPoint);
  const ok = inPoint != null && outPoint != null && outPoint > inPoint;
  $("clipLen").textContent = ok ? fmt(outPoint - inPoint) : "--";
  $("makeClipBtn").disabled = !ok;
  $("playRangeBtn").disabled = !ok;
  renderTimeline();
  $("clipTitle").placeholder = `Clip title (optional): ${defaultClipTitle(inPoint ?? main.currentTime)}`;
}

function setIn() {
  setClipControls(true);
  inPoint = main.currentTime;
  if (outPoint != null && outPoint <= inPoint) outPoint = null;
  updateInOut();
}
function setOut() {
  setClipControls(true);
  outPoint = main.currentTime;
  if (inPoint != null && inPoint >= outPoint) inPoint = null;
  updateInOut();
}
$("setInBtn").onclick = setIn;
$("setOutBtn").onclick = setOut;
$("inTime").onclick = () => { if (inPoint != null) main.currentTime = inPoint; };
$("outTime").onclick = () => { if (outPoint != null) main.currentTime = outPoint; };

// ---------- main video source: HD original or light preview ----------
// HD plays the original recording: exactly what clips contain (1080p60 for OBS recordings).
// Light plays the small preview (720p30, every audio track mixed in), for slow connections
// or recordings browsers can't play. The choice is remembered on this device.
const QUALITY_KEY = "smashclips.quality";
const PREVIEW_FPS = 30;
let usingHD = false;
let resume = null; // {t, play} while a switch is loading, so a failed switch still keeps the spot
function wantHD() { return localStorage.getItem(QUALITY_KEY) !== "light"; }
function setMainSource(hd, keepTime) {
  if (session.pieces) {  // one full-quality video per game (and per stretch between games)
    usingHD = true;
    const r = keepTime ? (resume || { t: main.currentTime, play: !main.paused }) : null;
    resume = null;
    main.setPieces(session.pieces);
    if (r) { main.currentTime = r.t; if (r.play) main.play(); }
    $("qualityBtn").hidden = true;
    return;
  }
  usingHD = hd && !!session.original_url;
  if (keepTime) resume = resume || { t: main.currentTime, play: !main.paused };
  else resume = null;
  main.src = usingHD ? session.original_url : session.preview_url;
  if (resume) {
    const r = resume;
    main.addEventListener("loadedmetadata", () => {
      if (resume !== r) return;
      resume = null;
      main.currentTime = r.t;
      if (r.play) main.play();
    }, { once: true });
  }
  const b = $("qualityBtn");
  b.hidden = !session.original_url;
  b.textContent = usingHD ? "Quality: HD" : "Quality: Light";
  b.title = usingHD ? "Full quality, same as the clips. Click for the lighter 720p preview."
                    : "Light 720p preview. Click for full quality.";
}
$("qualityBtn").onclick = () => {
  localStorage.setItem(QUALITY_KEY, usingHD ? "light" : "hd");
  setMainSource(!usingHD, true);
};
// If the original won't play here (old browser, network trouble), fall back to the preview.
main.addEventListener("error", () => { if (usingHD) setMainSource(false, true); });

function frameStep(n) {
  main.pause();
  const fps = usingHD ? (session.game?.fps || 60) : PREVIEW_FPS;
  main.currentTime = Math.max(0, main.currentTime + n / fps);
}
document.querySelectorAll("[data-frames]").forEach((b) => { b.onclick = () => frameStep(parseInt(b.dataset.frames, 10)); });

document.querySelectorAll("[data-nudge]").forEach((b) => {
  b.onclick = () => {
    main.pause();
    main.currentTime = Math.max(0, main.currentTime + parseFloat(b.dataset.nudge));
  };
});

function togglePlay() { main.paused ? main.play() : main.pause(); }
function updatePlayButton() { $("playPauseBtn").innerHTML = main.paused ? "&#9654; Play" : "&#10074;&#10074; Pause"; }
$("playPauseBtn").onclick = () => { stopAt = null; togglePlay(); };
main.addEventListener("play", updatePlayButton);
main.addEventListener("pause", updatePlayButton);

$("playRangeBtn").onclick = () => {
  main.currentTime = inPoint;
  stopAt = outPoint;
  main.play();
};

// ---------- keyboard shortcuts ----------
// YouTube-style J/K/L. Letters D, A, E, T, N, C (and Esc, Ctrl+Z) stay free for the analysis room.
const SPEEDS = [0.25, 0.5, 1, 1.5, 2];
const SHORTCUTS = [
  ["Playback", [
    ["Space / K", "Play / pause"],
    ["J / L", "Back / forward 5 seconds"],
    ["\u2190 / \u2192", "Back / forward 1 second"],
    [", / .", "Back / forward 1 frame"],
    ["< / >", "Slower / faster"],
    ["M", "Mute"],
  ]],
  ["Games", [
    ["\u2191 / \u2193", "Previous / next game"],
    ["Home / End", "Start / end of what the timeline shows"],
    ["W", "Timeline: one game / whole session (while editing games)"],
  ]],
  ["Clips", [
    ["I / O", "Set In / Out"],
    ["Shift+I / Shift+O", "Jump to In / Out"],
    ["P", "Play In \u2192 Out"],
  ]],
  ["Analysis", [
    ["S / G / N", "Snap a still / a GIF / a note only"],
    ["D / A / C / T", "Pen / arrow / circle / text"],
    ["Ctrl+Z", "Undo the last mark"],
    ["Enter / Esc", "Save / cancel the entry"],
    ["R", "Preview the GIF on a loop"],
  ]],
  ["", [["B", "Hide / show the side panel"], ["?", "Show this list"]]],
];

function seekBy(sec) {
  const end = totalTime() || Infinity;
  main.currentTime = Math.min(end, Math.max(0, main.currentTime + sec));
}
function changeSpeed(dir) {
  const now = main.playbackRate;
  let i = SPEEDS.findIndex((s) => s >= now - 0.001);
  if (i < 0) i = SPEEDS.length - 1;
  else if (dir > 0 && SPEEDS[i] <= now + 0.001) i++;
  else if (dir < 0) i--;
  main.playbackRate = SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, i))];
  flashKey(`Speed ${main.playbackRate}\u00d7`);
}
let flashTimer = null;
function flashKey(text) {
  let box = $("keyFlash");
  if (!box) { box = el("div", { id: "keyFlash", className: "key-flash" }); frame.append(box); }
  box.textContent = text;
  box.classList.add("show");
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => box.classList.remove("show"), 900);
}
function showShortcuts() {
  let d = $("shortcutsDialog");
  if (!d) {
    d = el("dialog", { id: "shortcutsDialog", className: "sweat-dialog keys-dialog", "aria-labelledby": "keysTitle" },
      el("h3", { id: "keysTitle", textContent: "Keyboard shortcuts" }),
      ...SHORTCUTS.filter(([title]) => isAdmin || !title.includes("Pro")).map(([title, rows]) => el("div", { className: "keys-group" },
        ...(title ? [el("div", { className: "keys-title muted small", textContent: title })] : []),
        ...rows.map(([k, what]) => el("div", { className: "keys-row" },
          el("span", {}, ...k.split(" / ").flatMap((part, n) => [...(n ? [" / "] : []), el("kbd", { textContent: part })])),
          el("span", { textContent: what }))))),
      el("div", { className: "sweat-actions" }, el("button", { textContent: "Close", onclick: () => d.close() })));
    d.addEventListener("click", (e) => { if (e.target === d) d.close(); });  // click outside closes
    document.body.append(d);
  }
  if (!d.open) d.showModal();
}

// Typing in a box (any text-like input, textarea, select, contenteditable) never triggers shortcuts.
function isTyping(t) {
  if (!t || !t.matches) return false;
  if (t.isContentEditable || t.matches("textarea, select")) return true;
  return t.matches("input") && !["checkbox", "radio", "button", "submit", "reset", "range", "color", "file"].includes(t.type);
}

// Capture phase: runs before the video's own controls, so a focused player doesn't act twice.
window.addEventListener("keydown", (e) => {
  if ($("sessionView").hidden || recapOn || !session || isTyping(e.target)) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;  // leave copy/paste and browser shortcuts alone
  if (document.querySelector("dialog[open]")) return;
  let k = e.key;
  // Some layouts/tools report Shift+, Shift+. Shift+/ as the unshifted key.
  if (e.shiftKey) k = { ",": "<", ".": ">", "/": "?" }[k] || k;
  const lower = k.length === 1 ? k.toLowerCase() : k;
  let handled = true;
  switch (lower) {
    case " ":
      // A focused button already "clicks" on Space; don't also toggle play.
      if (e.target.matches("button, a, summary, input")) return;
      stopAt = null; togglePlay(); break;
    case "k": stopAt = null; togglePlay(); break;
    case "j": seekBy(-5); break;
    case "l": seekBy(5); break;
    case "ArrowLeft": seekBy(-1); break;
    case "ArrowRight": seekBy(1); break;
    case "ArrowUp": jumpGame(-1); break;
    case "ArrowDown": jumpGame(1); break;
    case "Home": main.currentTime = view.lo; break;
    case "End": main.currentTime = Math.max(view.lo, view.hi - 0.05); break;
    case "w": toggleWhole(); break;
    case ",": frameStep(-1); break;
    case ".": frameStep(1); break;
    case "<": changeSpeed(-1); break;
    case ">": changeSpeed(1); break;
    case "m": main.muted = !main.muted; flashKey(main.muted ? "Muted" : "Sound on"); break;
    case "i": if (e.shiftKey) { if (inPoint != null) main.currentTime = inPoint; } else setIn(); break;
    case "o": if (e.shiftKey) { if (outPoint != null) main.currentTime = outPoint; } else setOut(); break;
    case "p": if (inPoint != null && outPoint != null) $("playRangeBtn").click(); break;
    case "?": showShortcuts(); break;
    case "b": if (wideLayout.matches) toggleSide(); else handled = false; break;
    default: handled = false;
  }
  if (handled) { e.preventDefault(); e.stopPropagation(); }  // no page scroll, no double action
}, true);
$("keysLink").onclick = (e) => { e.preventDefault(); showShortcuts(); };

// ---------- hide / show the side panel (desktop): the player takes the room ----------
const SIDE_KEY = "smashclips.sideHidden";  // remembered per browser
const wideLayout = window.matchMedia("(min-width: 1000px)");  // below this the panel sits under the player
function setSideHidden(hidden) {
  const b = $("sideBtn");
  $("sessionView").classList.toggle("side-hidden", hidden);
  b.innerHTML = hidden ? "&lsaquo;" : "&rsaquo;";  // the arrow points where the panel will go
  b.setAttribute("aria-pressed", String(hidden));
  b.title = `${hidden ? "Show the side panel" : "Hide the side panel for a bigger player"} (B)`;
  b.setAttribute("aria-label", hidden ? "Show the side panel" : "Hide the side panel");
}
function toggleSide() {
  const hidden = !$("sessionView").classList.contains("side-hidden");
  setSideHidden(hidden);
  try { localStorage.setItem(SIDE_KEY, hidden ? "1" : ""); } catch { /* not remembered */ }
}
try { setSideHidden(localStorage.getItem(SIDE_KEY) === "1"); } catch { setSideHidden(false); }
$("sideBtn").onclick = toggleSide;

// ---------- timeline under the video ----------
// Shows the In→Out frame, the playhead and markers. Click/drag to seek; drag the frame's end
// tabs to trim, or the frame itself to slide the clip (the video follows, so you see the frame).
const track = $("tlTrack");
const minGap = 0.05; // In and Out never cross

function totalTime() { return main.duration || session?.duration || 0; }
// The timeline shows one stretch of the session (the "view"): by default the game under the
// playhead, from just before its countdown to after its win screen, or the stretch between two
// games; with "Whole session" on, everything. pct/timeAt convert within the view.
function pct(t) { const d = view.hi - view.lo; return d > 0 ? Math.min(100, Math.max(0, ((t - view.lo) / d) * 100)) : 0; }
function inView(t) { return t != null && t >= view.lo - 0.01 && t <= view.hi + 0.01; }
function timeAt(clientX) {
  const r = track.getBoundingClientRect();
  return view.lo + Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * (view.hi - view.lo);
}

// ---------- one game at a time, or the whole session ----------
const WHOLE_KEY = "smashclips.wholeSession";  // remembered per browser
let wholeSession = false;
try { wholeSession = localStorage.getItem(WHOLE_KEY) === "1"; } catch { /* default: one game */ }
let view = { lo: 0, hi: 0, kind: "session", key: "" };
const EDIT_ROOM = 30;  // while a game's times are unlocked, its view gets this much room to drag

function computeView(t) {
  const len = totalTime();
  if ((wholeSession && gamesEdit) || !session || !gameList().length || !len) return { lo: 0, hi: len, kind: "session", key: `s${len}` };
  const segs = viewSegments(len);
  const seg = segs.find((s) => s.lo <= t && t < s.hi) || segs[segs.length - 1];
  let { lo, hi } = seg;
  if (seg.kind === "game" && editing && editing.id === seg.g.id && (editing.unlocked.start || editing.unlocked.end)) {
    lo = Math.max(0, lo - EDIT_ROOM);
    hi = Math.min(len, hi + EDIT_ROOM);
  }
  return { ...seg, lo, hi, key: `${seg.kind}:${lo.toFixed(2)}-${hi.toFixed(2)}` };
}
function renderViewBar() {
  const label = $("tlLabel");
  if (view.kind === "game") {
    const g = view.g;
    label.replaceChildren(el("strong", { textContent: gameName(g) }),
      el("span", { className: "muted", textContent: g.start != null && g.end != null ? ` · ${fmt(g.end - g.start, false)}` : "" }));
  } else {
    label.replaceChildren(el("strong", { textContent: view.kind === "between" ? "Between games" : "Whole session" }),
      el("span", { className: "muted", textContent: ` · ${fmt(view.hi - view.lo, false)}` }));
  }
  const b = $("wholeBtn");
  b.hidden = !session || !gameList().length || !gamesEdit;  // Whole session: only while editing games
  b.textContent = wholeSession ? "One game" : "Whole session";
  b.setAttribute("aria-pressed", String(wholeSession));
  b.title = `${wholeSession ? "Show just the game that's playing" : "Show the whole session on the timeline"} (W)`;
}
// Re-scales the timeline when the playhead moves into another game (never mid-drag).
function refreshView(force = false) {
  if (drag || !session) return;
  const v = computeView(main.currentTime);
  if (!force && v.key === view.key) return;
  renderTimelineMarkers();
  renderTimeline();
}
function toggleWhole() {
  if (!gamesEdit) return;  // the whole-session timeline is an editing tool
  wholeSession = !wholeSession;
  try { localStorage.setItem(WHOLE_KEY, wholeSession ? "1" : ""); } catch { /* not remembered */ }
  flashKey(wholeSession ? "Whole session" : "One game");
  refreshView(true);
}
$("wholeBtn").onclick = toggleWhole;

// Playback stops at the end of a game (after its win screen). Press play again to carry on.
let playFrom = 0;
main.addEventListener("play", () => { playFrom = main.currentTime; });
function stopAtGameEnd() {
  if (view.kind !== "game" || main.paused || stopAt != null) return;
  if (playFrom < view.hi - 0.3 && main.currentTime >= view.hi - 0.05) {
    main.pause();
    main.currentTime = Math.max(view.lo, view.hi - 0.05);
  }
}

function renderTimeline() {
  $("tlPlayhead").style.left = `${pct(main.currentTime)}%`;
  const hasIn = inPoint != null, hasOut = outPoint != null;
  $("tlIn").hidden = !hasIn;
  $("tlOut").hidden = !hasOut;
  if (hasIn) $("tlIn").style.left = `${pct(inPoint)}%`;
  if (hasOut) $("tlOut").style.left = `${pct(outPoint)}%`;
  const range = $("tlRange");
  range.hidden = !(hasIn && hasOut);
  if (!range.hidden) {
    range.style.left = `${pct(inPoint)}%`;
    range.style.width = `${pct(outPoint) - pct(inPoint)}%`;
    range.dataset.len = fmt(outPoint - inPoint, false);  // shown above the frame
  }
}

function renderTimelineMarkers() {
  if (!drag) { view = computeView(main.currentTime); renderViewBar(); }
  const hotkeys = (session?.markers || []).filter((m) => m.kind !== "game_start" && m.kind !== "game_end" && inView(m.time));
  $("tlMarkers").replaceChildren(
    ...hotkeys.map((mk) => el("div", { className: "tl-marker kind-marker", title: `${mk.label} (${fmt(mk.time, false)})`,
                                       style: `left:${pct(mk.time)}%` })),
    ...(session ? gameTimelineElements() : []),
    ...analysisTimelineElements());
}

let drag = null;   // "seek" | "in" | "out" | "pair" (handles overlap: first move decides) | "grab" / "move"
let dragStartX = 0;
let grabbed = null; // pressed inside the In→Out frame: {t, inP, outP}. A drag slides the frame, a click seeks.
function dragTo(clientX) {
  let t = timeAt(clientX);
  if (drag === "move") {  // slide the whole frame, same length, kept inside this view
    const lo = Math.max(0, Math.min(view.lo, grabbed.inP)), hi = Math.min(totalTime(), Math.max(view.hi, grabbed.outP));
    const dt = Math.min(hi - grabbed.outP, Math.max(lo - grabbed.inP, t - grabbed.t));
    inPoint = grabbed.inP + dt;
    outPoint = grabbed.outP + dt;
    main.currentTime = inPoint;
    updateInOut();
    return;
  }
  if (drag === "in") {
    if (outPoint != null) t = Math.min(t, outPoint - minGap);
    inPoint = Math.max(0, t);
    t = inPoint;
  } else if (drag === "gstart" || drag === "gend") {
    setDraftTime(drag === "gstart" ? "start" : "end", t);
    main.currentTime = t;
    return;
  } else if (drag === "out") {
    if (inPoint != null) t = Math.max(t, inPoint + minGap);
    outPoint = Math.min(totalTime(), t);
    t = outPoint;
  }
  main.currentTime = t;
  updateInOut();
}

$("timeline").addEventListener("pointerdown", (e) => {
  if (!totalTime()) return;
  const gflag = e.target.closest(".tl-ghandle");  // S/E flag of the game being edited
  const handle = e.target.closest(".tl-handle");
  drag = gflag ? `g${gflag.dataset.which}` : handle === $("tlIn") ? "in" : handle === $("tlOut") ? "out" : "seek";
  if (drag === "seek" && e.target === $("tlRange")) {
    drag = "grab";
    grabbed = { t: timeAt(e.clientX), inP: inPoint, outP: outPoint };
  }
  const w = track.getBoundingClientRect().width;
  if (!gflag && handle && inPoint != null && outPoint != null && Math.abs(pct(outPoint) - pct(inPoint)) * w / 100 < 16) {
    drag = "pair"; // In and Out are on top of each other: drag left = In, right = Out
  }
  dragStartX = e.clientX;
  main.pause();
  try { $("timeline").setPointerCapture(e.pointerId); } catch { /* keeps working without capture */ }
  $("timeline").classList.add("dragging");
  if (drag !== "pair" && drag !== "grab") dragTo(e.clientX);
  e.preventDefault();
});
$("timeline").addEventListener("pointermove", (e) => {
  if (drag === "pair" && Math.abs(e.clientX - dragStartX) > 2) drag = e.clientX < dragStartX ? "in" : "out";
  if (drag === "grab" && Math.abs(e.clientX - dragStartX) > 3) drag = "move";
  if (drag && drag !== "pair" && drag !== "grab") dragTo(e.clientX);
  if (!totalTime() || e.pointerType === "touch" && !drag) return;
  const hover = $("tlHover");
  const r = track.getBoundingClientRect();
  hover.hidden = false;
  hover.textContent = fmt(timeAt(e.clientX));
  hover.style.left = `${Math.min(r.width - 30, Math.max(30, e.clientX - r.left))}px`;
});
function endDrag(e) {
  if (drag === "gstart" || drag === "gend") gameDragEnded();  // save the game's new time
  if (drag === "grab" && e.type === "pointerup") { drag = "seek"; dragTo(e.clientX); }  // a click in the frame seeks
  grabbed = null;
  drag = null;
  refreshView();
  $("timeline").classList.remove("dragging");
}
$("timeline").addEventListener("pointerup", endDrag);
$("timeline").addEventListener("pointercancel", endDrag);
$("timeline").addEventListener("pointerleave", () => { if (!drag) $("tlHover").hidden = true; });

main.addEventListener("loadedmetadata", () => { renderTimelineMarkers(); renderTimeline(); });
main.addEventListener("timeupdate", () => { refreshView(); renderTimeline(); });
main.addEventListener("seeking", () => { refreshView(); renderTimeline(); });
main.addEventListener("seeked", () => updateNowPlaying());
(function smoothPlayhead() { // keep the playhead smooth while playing
  if (!main.paused && !$("sessionView").hidden) $("tlPlayhead").style.left = `${pct(main.currentTime)}%`;
  requestAnimationFrame(smoothPlayhead);
})();

// ---------- make a clip ----------
$("makeClipBtn").onclick = async () => {
  showError("");
  const audio = [];
  if ($("optAudioGame").checked && session.audio_names.includes("game")) audio.push("game");
  if ($("optAudioMic").checked && session.audio_names.includes("mic")) audio.push("mic");
  if ($("optAudioDiscord").checked && session.audio_names.includes("discord")) audio.push("discord");
  const body = {
    start: inPoint, end: outPoint, title: $("clipTitle").value.trim(),
    game_video: $("optGame").checked,
    cams: cams.filter((c) => c.cb.checked).map((c) => ({ id: c.id, ...layout[c.id] })), // drawing order
    audio,
  };
  if (!body.game_video && !body.cams.length && audio.length === 0) return showError("Pick at least one thing to include.");
  if (outPoint - inPoint > session.max_clip_seconds) return showError(`Clips can be at most ${session.max_clip_seconds} seconds.`);

  $("makeClipBtn").disabled = true;
  try {
    const { job_id } = await api(`/api/sessions/${session.id}/clips`, { method: "POST", body: JSON.stringify(body) });
    await watchJob(job_id, session.id);
  } catch (err) {
    showError(err.message);
  } finally {
    updateInOut();
  }
};

async function watchJob(jobId, sessionId) {
  $("jobStatus").hidden = false;
  for (;;) {
    const job = await api(`/api/jobs/${jobId}`);
    const pct = Math.round(job.progress * 100);
    $("jobBar").style.width = `${pct}%`;
    $("jobText").textContent = {
      queued: "Waiting for another clip to finish…",
      encoding: `Cutting clip… ${pct}%`,
      uploading: "Saving…",
      done: "Done!",
      error: "Failed",
    }[job.status] || job.status;
    if (job.status === "error") throw new Error(job.error);
    if (job.status === "done") {
      if (session && session.id === sessionId) {
        session.clips.unshift(job.clip);
        $("clipTitle").value = "";  // next clip starts untitled, not with this one's name
        renderGames();  // e.g. "Game already clipped"
        clipView = "newest";
        clipGameId = null;
        renderClips(job.clip.id);
        clipDoneToast(job.clip);
      }
      setTimeout(() => { $("jobStatus").hidden = true; }, 2000);
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// A finished clip: its link is copied straight away; the toast offers the next steps.
async function clipDoneToast(c) {
  document.querySelector(".clip-toast")?.remove();
  if (myLogin.user) myLogin.recap_unlocked = true;  // a clip of your own opens recaps
  const url = new URL(c.share_url, location.origin).href;
  let copied = false;
  try { await navigator.clipboard.writeText(url); copied = true; } catch { /* Copy link button instead */ }
  const close = () => toast.remove();
  const copyBtn = el("button", { className: "small-btn", textContent: copied ? "Copied ✓" : "Copy link" });
  copyBtn.onclick = async () => { try { await navigator.clipboard.writeText(url); copyBtn.textContent = "Copied ✓"; } catch { prompt("Copy this link:", url); } };
  const toast = el("div", { className: "toast clip-toast", role: "status" },
    c.thumb_url ? el("img", { src: c.thumb_url, alt: "" }) : "",
    el("div", { className: "clip-toast-text" },
      el("strong", { textContent: "Clip saved" }),
      el("span", { className: "muted small", textContent: copied ? "Link copied" : c.title })),
    copyBtn,
    el("a", { className: "small-btn", href: c.download_url, textContent: "Download" }),
    el("button", { className: "small-btn", textContent: "Show", onclick: () => { showTab("clips"); renderClips(c.id); $("clipsPane").scrollTop = 0; close(); } }),
    el("button", { className: "toast-x", "aria-label": "Close", textContent: "✕", onclick: close }));
  document.body.append(toast);
  setTimeout(close, 12000);
}

// ---------- Clips tab ----------
let clipView = "newest";  // "newest" | "game" (the game on screen) | "order" (by time in the video)
let clipGameId = null;    // set from a game's "N clips" link: only that game's clips

function showClipsOf(g) {
  clipGameId = g.id;
  showTab("clips");
  renderClips();
}

function renderClips(highlightId) {
  const all = session.clips || [];
  $("clipCount").textContent = all.length || "";
  let list = [...all];
  const onlyGame = clipGameId ?? (clipView === "game" ? nowGameId : null);
  if (clipGameId || clipView === "game") list = list.filter((c) => gameForClip(c)?.game.id === onlyGame);
  if (clipView === "order") list.sort((a, b) => a.start - b.start);

  const chip = (key, label) => el("button", { className: `chip${!clipGameId && clipView === key ? " on" : ""}`, textContent: label,
    onclick: () => { clipView = key; clipGameId = null; renderClips(); } });
  const chips = [chip("newest", "Newest"), chip("game", "This game"), chip("order", "In order")];
  if (clipGameId) {
    const g = gameList().find((x) => x.id === clipGameId);
    chips.push(el("button", { className: "chip on", title: "Show all clips", textContent: `${g ? gameName(g) : "Game"} ✕`,
      onclick: () => { clipGameId = null; renderClips(); } }));
  }
  $("clipChips").replaceChildren(...chips);

  $("clipList").replaceChildren(...list.map((c) => clipCard(c, c.id === highlightId)));
  $("noClips").hidden = list.length > 0;
  $("noClips").textContent = all.length ? "No clips here yet." : "No clips yet. Set In and Out, then Make clip.";
  renderTimelineMarkers();
}

function ago(iso) {
  const s = (Date.now() - new Date(iso)) / 1000;
  if (!(s >= 0)) return "";
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

function clipCard(c, isNew) {
  const shareUrl = new URL(c.share_url, location.origin).href;
  const copyBtn = el("button", { className: "link small", textContent: "Copy link" });
  copyBtn.onclick = async () => {
    try { await navigator.clipboard.writeText(shareUrl); copyBtn.textContent = "Copied!"; }
    catch { prompt("Copy this link:", shareUrl); }
    setTimeout(() => { copyBtn.textContent = "Copy link"; }, 1500);
  };
  // Tapping the picture plays the clip right here in the main player.
  const playHere = () => { inPoint = c.start; outPoint = c.end; updateInOut(); main.currentTime = c.start; stopAt = c.end; main.play(); };
  const thumb = el("button", { className: "clip-thumb", title: "Play here", "aria-label": `Play ${c.title} here`, onclick: playHere },
    ...(c.thumb_url ? [el("img", { src: c.thumb_url, alt: "", loading: "lazy" })] : []),
    el("span", { className: "thumb-play", "aria-hidden": "true", textContent: "▶" }),
    el("span", { className: "thumb-len", textContent: fmt(c.duration, false) }));
  const publicBtn = el("button", {
    className: "link small public-btn", textContent: c.public ? "Make private" : "Make public",
    title: c.public ? "Only people with the site password can open the link"
                    : "Anyone with the link can watch, no password needed",
    disabled: c.public_by_setting,  // PUBLIC_CLIP_LINKS=true makes every clip public
  });
  publicBtn.onclick = async () => {
    if (!c.public && !confirm(`Make "${c.title}" public?\n\nAnyone with its link will be able to watch and download it, ` +
                              "no password needed. You can make it private again later.")) return;
    publicBtn.disabled = true;
    try {
      const res = await api(`/api/clips/${c.id}/public`, { method: "PUT", body: JSON.stringify({ public: !c.public }) });
      c.public = res.public;
      renderClips();
    } catch (err) { showError(err.message); publicBtn.disabled = false; }
  };
  const done = analysisFor("clip", c.id);  // this clip already has a notebook
  const found = gameForClip(c);
  const gameLine = found ? `${gameName(found.game)}${matchupText(found.game) ? ` · ${matchupText(found.game)}` : ""}` : "";
  return el("li", { className: `clip-card${isNew ? " new" : ""}` },
    thumb,
    el("div", { className: "clip-info" },
      el("strong", { textContent: c.title },
        ...(c.public ? [el("span", { className: "badge-public", textContent: "Public" })] : []),
        ...(done ? [el("span", { className: "badge-analyzed", title: `${done.title}: ${done.entries} entr${done.entries === 1 ? "y" : "ies"}${done.private ? " (private)" : ""}`,
          textContent: `${done.private ? "🔒 " : ""}Analyzed${done.entries ? ` · ${done.entries}` : ""}` })] : [])),
      ...(gameLine ? [el("span", { className: "small clip-game-line", textContent: gameLine })] : []),
      el("span", { className: "muted small", textContent: [fmt(c.start, false), ago(c.created_at)].filter(Boolean).join(" · ") }),
      el("span", { className: "clip-actions" },
        el("a", { href: c.share_url, target: "_blank", rel: "noopener", className: "small", textContent: "Watch" }),
        el("a", { href: c.download_url, className: "small", textContent: "Download" }),
        copyBtn,
        publicBtn,
        el("button", { className: "link small an-open", textContent: done ? "Open analysis" : "Analyze",
          title: done ? `Open "${done.title}"` : "Snap and annotate moments from this clip, with notes",
          onclick: () => { main.pause(); main.currentTime = c.start; analyzeTarget({ clip: c.id, clipObj: c }); } }))));
}

$("logoutBtn").onclick = async () => {
  await fetch("/logout", { method: "POST" });
  location.href = "/";
};

// Who's logged in. Three levels: Pro (Sam: the red Pro tag, Storage and People tabs, Sweat
// mode, recaps), Standard (Discord login: can edit games, make clips, analyze) and viewer
// (the shared password: can watch and filter, but not change anything).
let isAdmin = false;
let myLogin = { level: "viewer", user: null };
async function loadMe() {
  try { myLogin = await api("/api/me"); } catch { myLogin = { level: "viewer", user: null }; }
  isAdmin = !!myLogin.admin;
  document.body.classList.toggle("is-admin", isAdmin);
  document.body.classList.toggle("viewer", myLogin.level === "viewer");
  $("adminTag").hidden = !isAdmin;
  $("homeTabStorage").hidden = !isAdmin;
  $("homeTabPeople").hidden = !isAdmin;
  const who = myLogin.user ? (myLogin.user.player || myLogin.user.display || myLogin.user.username) : (myLogin.level === "viewer" ? "Viewing only" : "");
  $("whoAmI").hidden = !who;
  $("whoAmI").replaceChildren(
    ...(myLogin.user?.avatar ? [el("img", { className: "who-avatar", src: myLogin.user.avatar, alt: "", width: 22, height: 22 })] : []),
    who,
    ...(myLogin.level === "viewer" && myLogin.discord ? [" · ", el("a", { href: "/auth/discord", textContent: "Log in with Discord" })] : []));
  if (myLogin.user && !myLogin.user.player) askWhoAmI();
}

// Shown when a viewer tries to change something (the server said no).
let viewOnlyShown = 0;
function viewOnlyNote() {
  if (Date.now() - viewOnlyShown < 4000) return;
  viewOnlyShown = Date.now();
  const note = el("div", { className: "toast", role: "status",
    textContent: "View only. Log in with Discord to change things." });
  document.body.append(note);
  setTimeout(() => note.remove(), 4000);
}

// First Discord login: link the account to a player name, so the site knows who you are in games.
async function askWhoAmI() {
  let roster = [];
  try { roster = (await api("/api/meta")).roster.map((r) => r.name); } catch { /* type it instead */ }
  const input = el("input", { type: "text", maxLength: 40, placeholder: "Your name in games", required: true,
    autocomplete: "off" });
  input.setAttribute("list", "whoAmIList");
  const err = el("p", { className: "error small", hidden: true });
  const dlg = el("dialog", { className: "card who-dialog" },
    el("form", { method: "dialog" },
      el("h2", { textContent: "Which player are you?" }),
      el("p", { className: "muted small", textContent:
        "Pick the name you show up as in games. Sam can change it later if it's wrong." }),
      el("datalist", { id: "whoAmIList" }, ...roster.map((n) => el("option", { value: n }))),
      input, err,
      el("div", { className: "row-between" },
        el("button", { type: "button", className: "link", textContent: "Later", onclick: () => dlg.close() }),
        el("button", { type: "submit", className: "primary", textContent: "That's me" }))));
  dlg.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    err.hidden = true;
    try {
      myLogin.user = await api("/api/me/player", { method: "PUT", body: JSON.stringify({ player: input.value }) });
      dlg.close();
      loadMe();
    } catch (ex) { err.textContent = ex.message; err.hidden = false; }
  };
  dlg.addEventListener("close", () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

loadGameMeta();
loadMe().then(route);
