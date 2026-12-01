// Smash Clips viewer. Plain JS, no build step.
"use strict";

const $ = (id) => document.getElementById(id);
const main = $("mainVideo");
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
  if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : `Error ${res.status}`);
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
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function showError(msg) {
  $("formError").textContent = msg || "";
  $("formError").hidden = !msg;
}

// ---------- routing: #/ = list, #/s/<id> = session ----------
function route() {
  const m = location.hash.match(/^#\/s\/([a-z0-9-]+)/);
  main.pause();
  if (m) openSession(m[1]);
  else showList();
}
window.addEventListener("hashchange", route);

// ---------- session list ----------
async function showList(refresh = false) {
  $("sessionView").hidden = true;
  $("listView").hidden = false;
  main.removeAttribute("src"); main.load();
  clearCams();
  const sessions = await api(`/api/sessions${refresh ? "?refresh=1" : ""}`);
  const list = $("sessionList");
  list.replaceChildren(...sessions.map((s) => el("li", {},
    el("a", { href: `#/s/${s.id}` },
      el("strong", { textContent: s.title }),
      el("span", { className: "muted", textContent:
        ` ${new Date(s.recorded_at).toLocaleDateString()} · ${fmt(s.duration, false)}` +
        (s.webcam_count ? ` · ${s.webcam_count} webcam${s.webcam_count > 1 ? "s" : ""}` : "") +
        (s.markers && s.markers.length ? ` · ${s.markers.length} markers` : "") }),
    ))));
  $("emptyList").hidden = sessions.length > 0;
}
$("refreshBtn").onclick = () => showList(true);

// ---------- one session ----------
async function openSession(id) {
  $("listView").hidden = true;
  $("sessionView").hidden = false;
  showError("");
  $("jobStatus").hidden = true;
  session = await api(`/api/sessions/${id}`);
  $("sessionTitle").textContent = session.title;
  document.title = `${session.title} · Smash Clips`;

  main.src = session.preview_url;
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
  renderTimelineMarkers();
  renderClips();
}

// Markers (OBS chapter markers, if the uploader found any) as jump buttons.
// Games found by the uploader (countdown -> "GAME!"), paired into whole games.
const GAME_LEAD_IN = 1;  // "Clip game" starts this many seconds before the countdown's "3"
const GAME_TAIL = 9;     // ...and ends this long after "GAME!" (through the win-screen explosion)

function games() {
  const ms = session.markers || [];
  const out = [];
  let lastEnd = null; // end of the previous game, for games whose start wasn't found
  ms.forEach((m) => {
    if (m.kind === "game_start") out.push({ label: m.label, start: m.time, end: null, after: lastEnd });
    else if (m.kind === "game_end") {
      const open = out.length && out[out.length - 1].end == null ? out[out.length - 1] : null;
      if (open) open.end = m.time;
      else out.push({ label: m.label.replace(/ end$/, ""), start: null, end: m.time, after: lastEnd }); // no start found
      lastEnd = m.time;
    }
  });
  return out;
}

function clipGame(g) {
  const total = totalTime();
  // No start found: begin just after the previous game (or at the very start of the video).
  const start = g.start ?? (g.after != null ? g.after + GAME_TAIL : 0);
  inPoint = Math.max(0, start - (g.start != null ? GAME_LEAD_IN : 0));
  outPoint = g.end != null ? Math.min(total, g.end + GAME_TAIL) : total;
  if (!$("clipTitle").value.trim()) $("clipTitle").value = g.label;
  main.pause();
  main.currentTime = inPoint;
  updateInOut();
}

function renderMarkers() {
  const box = $("markers");
  const gameRow = games().map((g) => el("span", { className: "game-chip" },
    el("button", { className: "marker-btn kind-game_start", textContent: `${g.label} (${fmt(g.start ?? g.end, false)})`,
                   title: g.start == null ? "Start not found: jumps to its end" : g.end != null ? `Ends ${fmt(g.end, false)}` : "No end found",
                   onclick: () => { main.currentTime = g.start ?? g.end; } }),
    el("button", { className: "clip-game", textContent: "✂ Clip game", title: "Set In/Out to this whole game",
                   onclick: () => clipGame(g) })));
  const others = (session.markers || []).filter((m) => m.kind !== "game_start" && m.kind !== "game_end");
  const markerRow = others.map((mk) => el("button", { className: "marker-btn kind-marker",
    textContent: `${mk.label} (${fmt(mk.time, false)})`, onclick: () => { main.currentTime = mk.time; } }));
  box.replaceChildren(
    ...(gameRow.length ? [el("div", { className: "marker-row" }, el("span", { className: "muted small", textContent: "Games" }), ...gameRow)] : []),
    ...(markerRow.length ? [el("div", { className: "marker-row" }, el("span", { className: "muted small", textContent: "Markers" }), ...markerRow)] : []));
  box.hidden = !gameRow.length && !markerRow.length;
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
  syncCams();
  if (stopAt != null && main.currentTime >= stopAt) { main.pause(); stopAt = null; }
});

// ---------- In / Out ----------
function updateInOut() {
  $("inTime").textContent = fmt(inPoint);
  $("outTime").textContent = fmt(outPoint);
  const ok = inPoint != null && outPoint != null && outPoint > inPoint;
  $("clipLen").textContent = ok ? fmt(outPoint - inPoint) : "--";
  $("makeClipBtn").disabled = !ok;
  $("playRangeBtn").disabled = !ok;
  renderTimeline();
}

function setIn() {
  inPoint = main.currentTime;
  if (outPoint != null && outPoint <= inPoint) outPoint = null;
  updateInOut();
}
function setOut() {
  outPoint = main.currentTime;
  if (inPoint != null && inPoint >= outPoint) inPoint = null;
  updateInOut();
}
$("setInBtn").onclick = setIn;
$("setOutBtn").onclick = setOut;
$("inTime").onclick = () => { if (inPoint != null) main.currentTime = inPoint; };
$("outTime").onclick = () => { if (outPoint != null) main.currentTime = outPoint; };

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

// Keyboard shortcuts (ignored while typing in a text box).
document.addEventListener("keydown", (e) => {
  if ($("sessionView").hidden || e.target.matches("input[type=text], input[type=password]")) return;
  const k = e.key.toLowerCase();
  if (k === "i") setIn();
  else if (k === "o") setOut();
  else if (k === ",") { main.pause(); main.currentTime -= 1 / 30; }
  else if (k === ".") { main.pause(); main.currentTime += 1 / 30; }
  else if (k === " " && !e.target.matches("button, video")) { e.preventDefault(); togglePlay(); }
});

// ---------- timeline under the video ----------
// Shows the In→Out range, the playhead and markers. Click/drag to seek; drag the IN/OUT
// handles to adjust them (the video follows, so you see the exact frame).
const track = $("tlTrack");
const minGap = 0.05; // In and Out never cross

function totalTime() { return main.duration || session?.duration || 0; }
function pct(t) { const d = totalTime(); return d ? Math.min(100, Math.max(0, (t / d) * 100)) : 0; }
function timeAt(clientX) {
  const r = track.getBoundingClientRect();
  return Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * totalTime();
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
  }
}

function renderTimelineMarkers() {
  $("tlMarkers").replaceChildren(...(session?.markers || []).map((mk) =>
    el("div", { className: `tl-marker kind-${mk.kind || "marker"}`, title: `${mk.label} (${fmt(mk.time, false)})`,
                style: `left:${pct(mk.time)}%` })));
}

let drag = null;   // "seek" | "in" | "out" | "pair" (handles overlap: first move decides)
let dragStartX = 0;
function dragTo(clientX) {
  let t = timeAt(clientX);
  if (drag === "in") {
    if (outPoint != null) t = Math.min(t, outPoint - minGap);
    inPoint = Math.max(0, t);
    t = inPoint;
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
  const handle = e.target.closest(".tl-handle");
  drag = handle === $("tlIn") ? "in" : handle === $("tlOut") ? "out" : "seek";
  const w = track.getBoundingClientRect().width;
  if (handle && inPoint != null && outPoint != null && Math.abs(pct(outPoint) - pct(inPoint)) * w / 100 < 16) {
    drag = "pair"; // In and Out are on top of each other: drag left = In, right = Out
  }
  dragStartX = e.clientX;
  main.pause();
  try { $("timeline").setPointerCapture(e.pointerId); } catch { /* keeps working without capture */ }
  $("timeline").classList.add("dragging");
  if (drag !== "pair") dragTo(e.clientX);
  e.preventDefault();
});
$("timeline").addEventListener("pointermove", (e) => {
  if (drag === "pair" && Math.abs(e.clientX - dragStartX) > 2) drag = e.clientX < dragStartX ? "in" : "out";
  if (drag && drag !== "pair") dragTo(e.clientX);
  if (!totalTime() || e.pointerType === "touch" && !drag) return;
  const hover = $("tlHover");
  const r = track.getBoundingClientRect();
  hover.hidden = false;
  hover.textContent = fmt(timeAt(e.clientX));
  hover.style.left = `${Math.min(r.width - 30, Math.max(30, e.clientX - r.left))}px`;
});
function endDrag() {
  drag = null;
  $("timeline").classList.remove("dragging");
}
$("timeline").addEventListener("pointerup", endDrag);
$("timeline").addEventListener("pointercancel", endDrag);
$("timeline").addEventListener("pointerleave", () => { if (!drag) $("tlHover").hidden = true; });

main.addEventListener("loadedmetadata", () => { renderTimelineMarkers(); renderTimeline(); });
main.addEventListener("timeupdate", renderTimeline);
main.addEventListener("seeking", renderTimeline);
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
        renderClips(job.clip.id);
      }
      setTimeout(() => { $("jobStatus").hidden = true; }, 2000);
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

function renderClips(highlightId) {
  const list = $("clipList");
  list.replaceChildren(...session.clips.map((c) => {
    const parts = [
      c.game_video && "game",
      ...(c.cams ? c.cams.map((w) => w.label) : [c.webcam && "webcam"]),
      ...c.audio.map((a) => ({ game: "game audio", mic: "mic", discord: "discord" }[a])),
    ].filter(Boolean).join(", ");
    const shareUrl = new URL(c.share_url, location.origin).href;
    const copyBtn = el("button", { textContent: "Copy link" });
    copyBtn.onclick = async () => {
      try { await navigator.clipboard.writeText(shareUrl); copyBtn.textContent = "Copied!"; }
      catch { prompt("Copy this link:", shareUrl); }
      setTimeout(() => { copyBtn.textContent = "Copy link"; }, 1500);
    };
    return el("li", { className: c.id === highlightId ? "new" : "" },
      el("div", {},
        el("strong", { textContent: c.title }),
        el("div", { className: "muted small", textContent: `${fmt(c.start)} → ${fmt(c.end)} (${fmt(c.duration)}) · ${parts}` })),
      el("div", { className: "clip-actions" },
        el("a", { href: c.share_url, target: "_blank", rel: "noopener", textContent: "Watch" }),
        el("a", { href: c.download_url, textContent: "Download" }),
        copyBtn,
        el("button", { textContent: "Jump here", onclick: () => { main.currentTime = c.start; } })));
  }));
  $("noClips").hidden = session.clips.length > 0;
}

$("logoutBtn").onclick = async () => {
  await fetch("/logout", { method: "POST" });
  location.href = "/";
};

route();
