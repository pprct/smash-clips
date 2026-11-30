// Smash Clips viewer. Plain JS, no build step.
"use strict";

const $ = (id) => document.getElementById(id);
const main = $("mainVideo");
const cam = $("camVideo");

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
  if (res.status === 401) { location.href = "/login"; throw new Error("Not logged in"); }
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
  cam.removeAttribute("src"); cam.load();
  const sessions = await api(`/api/sessions${refresh ? "?refresh=1" : ""}`);
  const list = $("sessionList");
  list.replaceChildren(...sessions.map((s) => el("li", {},
    el("a", { href: `#/s/${s.id}` },
      el("strong", { textContent: s.title }),
      el("span", { className: "muted", textContent:
        ` ${new Date(s.recorded_at).toLocaleDateString()} · ${fmt(s.duration, false)}` +
        (s.has_webcam ? " · webcam" : "") +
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
  if (session.webcam_preview_url) {
    cam.src = session.webcam_preview_url;
    placeCam();
  } else {
    cam.removeAttribute("src");
  }
  $("optCamLabel").hidden = !session.webcam_preview_url;
  $("optCam").checked = !!session.webcam_preview_url;
  document.querySelectorAll("[data-audio]").forEach((label) => {
    label.hidden = !session.audio_names.includes(label.dataset.audio);
  });

  inPoint = outPoint = null;
  updateInOut();
  renderMarkers();
  renderTimelineMarkers();
  renderClips();
  updateCamVisibility();
}

// Markers (OBS chapter markers, if the uploader found any) as jump buttons.
function renderMarkers() {
  const box = $("markers");
  const markers = session.markers || [];
  box.replaceChildren(...markers.map((mk) =>
    el("button", { textContent: `${mk.label} (${fmt(mk.time, false)})`, onclick: () => { main.currentTime = mk.time; } })));
  box.hidden = markers.length === 0;
}

// ---------- webcam overlay preview, kept in sync with the main video ----------
function placeCam() {
  const { scale, corner } = session.overlay;
  cam.style.width = `${scale * 100}%`;
  cam.style.top = cam.style.bottom = cam.style.left = cam.style.right = "";
  cam.style[corner.includes("top") ? "top" : "bottom"] = "2%";
  cam.style[corner.includes("left") ? "left" : "right"] = "1.5%";
}

function camTarget() { return main.currentTime - (session?.webcam_offset || 0); }

function syncCam(force = false) {
  if (!cam.getAttribute("src")) return;
  const t = camTarget();
  const inRange = t >= 0 && (!cam.duration || t <= cam.duration);
  cam.style.visibility = inRange ? "visible" : "hidden";
  if (!inRange) return;
  if (force || Math.abs(cam.currentTime - t) > 0.3) cam.currentTime = t;
  if (main.paused !== cam.paused) main.paused ? cam.pause() : cam.play().catch(() => {});
}

function updateCamVisibility() {
  cam.hidden = !$("optCam").checked || !cam.getAttribute("src");
}

main.addEventListener("play", () => syncCam(true));
main.addEventListener("pause", () => { cam.pause(); syncCam(true); });
main.addEventListener("seeked", () => syncCam(true));
main.addEventListener("ratechange", () => { cam.playbackRate = main.playbackRate; });
main.addEventListener("timeupdate", () => {
  syncCam();
  if (stopAt != null && main.currentTime >= stopAt) { main.pause(); stopAt = null; }
});
$("optCam").addEventListener("change", updateCamVisibility);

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
    el("div", { className: "tl-marker", title: `${mk.label} (${fmt(mk.time, false)})`, style: `left:${pct(mk.time)}%` })));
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
  $("timeline").setPointerCapture(e.pointerId);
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
    webcam: $("optCam").checked && !!session.webcam_preview_url,
    audio,
  };
  if (!body.game_video && !body.webcam && audio.length === 0) return showError("Pick at least one thing to include.");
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
      c.game_video && "game", c.webcam && "webcam",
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
  location.href = "/login";
};

route();
