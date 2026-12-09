// Analysis room: go through a game or clip, snap a still or a short GIF, draw on it,
// write a note, keep going; everything lands in a notebook that downloads as a Word file.
// It's the session page in another mode: the player stays, the In/Out card becomes the snap
// card and the side panel becomes the notebook. #/s/<id>?a=<notebook id> opens it.
// Loaded before app.js; uses its helpers ($, el, fmt, api, main, frame, session, isAdmin...) at run time.
"use strict";

const AN_TAGS = ["Neutral", "Advantage", "Disadvantage", "Edgeguard", "Ledge", "Habit"];
const AN_COLORS = [["#ff3b30", "Red"], ["#111111", "Black"], ["#ffd60a", "Yellow"], ["#ffffff", "White"], ["#34c759", "Green"]];
const AN_TOOLS = [["pen", "Pen", "D"], ["arrow", "Arrow", "A"], ["circle", "Circle", "C"], ["text", "Text", "T"]];
const AN_GIF_DEFAULT = 5;  // seconds; 1 to 10 (analysis.py: GIF_DEFAULT, GIF_MAX)
const AN_OVERLAY_WIDTH = 1280;  // the drawing is sent at this width (the server's still width)

const an = {
  nb: null,          // the open notebook (from the server)
  draft: null,       // the snap being made or edited: {id?, kind, len, shapes, note, tags:Set, t0, changed}
  tool: "pen",
  color: "#ff3b30",
  pending: [],       // entries still being saved: {key, kind, t, note, state: "saving"|"error", error, retry}
  canvas: null,
  stroke: null,      // shape being drawn right now
  summaryTimer: null,
  loop: null,        // GIF preview playing on a loop: {start, end} in session time
};

const analyzing = () => !!an.nb;
const anBase = () => `/api/sessions/${session.id}/analyses`;

// ---------- opening and closing ----------
// The notebook made for a game or clip, if there is one: your own first, else the newest
// (the server sorts them, and leaves out other people's private ones).
function analysisFor(key, id) {
  const all = (session?.analyses || []).filter((a) => a.of?.[key] === id);
  return all.find((a) => a.mine) || all[0];
}

// From a game row or a clip: open its notebook (the newest, if there are several) or start one.
async function analyzeTarget(target) {
  const key = target.game ? "game" : "clip";
  const found = analysisFor(key, target[key]);
  let nb;
  try {
    if (found) nb = await api(`${anBase()}/${found.id}`);
    else {
      const title = target.game ? `${gameName(target.gameObj)} analysis` : `${target.clipObj.title} analysis`;
      nb = await api(anBase(), { method: "POST", body: JSON.stringify({ title, [key]: target[key] }) });
      session.analyses = [{ id: nb.id, title: nb.title, of: nb.of, entries: 0, updated_at: nb.updated_at,
                            owner_name: nb.owner_name, private: nb.private, mine: nb.mine }, ...(session.analyses || [])];
    }
  } catch (err) { alert(`Couldn't open the analysis: ${err.message}`); return; }
  openNotebook(nb, true);
}

function anTargetRange(nb) {
  if (nb.of?.game) {
    const w = gameWindows().find((x) => x.g.id === nb.of.game);
    return w ? { start: w.g.start ?? w.lo, end: w.g.end ?? w.hi } : null;
  }
  if (nb.of?.clip) {
    const c = (session.clips || []).find((x) => x.id === nb.of.clip);
    return c ? { start: c.start, end: c.end } : null;
  }
  return null;
}

function openNotebook(nb, seek) {
  an.nb = nb;
  an.draft = null;
  an.pending = [];
  if (recapOn) setRecap(false);
  $("sessionView").classList.add("analyzing");
  $("anSide").hidden = false;
  $("anCard").hidden = false;
  $("viewSwitchBox").hidden = true;
  history.replaceState(history.state, "", `#/s/${session.id}?a=${nb.id}`);
  anCanvasSetup();
  if (seek) {
    const r = anTargetRange(nb);
    if (r && r.start != null) { main.pause(); main.currentTime = nb.entries.length ? nb.entries.at(-1).t : r.start; }
  }
  anRenderSide();
  anRenderCard();
  renderTimelineMarkers();
}

function exitAnalysis(keepUrl = false) {
  if (!an.nb) return;
  const left = an.nb;
  const row = (session?.analyses || []).find((a) => a.id === left.id);
  if (row) { row.entries = left.entries.length; row.title = left.title; row.private = !!left.private; }
  stopGifLoop();
  an.nb = null;
  an.draft = null;
  $("sessionView").classList.remove("analyzing");
  $("anSide").hidden = true;
  $("anCard").hidden = true;
  if (an.canvas) an.canvas.hidden = true;
  if (!keepUrl && session) setRecap(false);  // puts the switch and the plain #/s/<id> address back
  renderTimelineMarkers();
  if (session) { renderGames(); renderClips(); }
}

// app.js: a session page opened with ?a=<id> in its address
async function openNotebookFromUrl(aid) {
  try { openNotebook(await api(`${anBase()}/${aid}`), true); }
  catch { history.replaceState(history.state, "", `#/s/${session.id}`); }
}

// ---------- snap card (under the player) ----------
function anRenderCard() {
  const card = $("anCard");
  const d = an.draft;
  if (!d) {
    card.classList.remove("drafting");
    card.replaceChildren(el("div", { className: "an-snapbar" },
      el("span", { className: "muted small an-snapbar-lbl", textContent: "Pause on a moment, then" }),
      el("button", { className: "primary", textContent: "Snap still", title: "Shortcut: S", onclick: () => beginSnap("still") }),
      el("button", { className: "primary", textContent: "Snap GIF", title: "Shortcut: G", onclick: () => beginSnap("gif") }),
      el("button", { textContent: "Note only", title: "Shortcut: N", onclick: () => beginSnap("note") })));
    anPaint();
    return;
  }
  card.classList.add("drafting");
  const drawable = d.kind !== "note";
  const toolBtns = AN_TOOLS.map(([k, label, key]) => el("button", {
    className: `small-btn${an.tool === k ? " on" : ""}`, textContent: label, title: `Shortcut: ${key}`,
    onclick: () => { an.tool = k; anRenderCard(); } }));
  const swatches = AN_COLORS.map(([c, name]) => el("button", {
    className: `an-swatch${an.color === c ? " on" : ""}`, style: `--c:${c}`, "aria-label": name, title: name,
    onclick: () => { an.color = c; anRenderCard(); } }));
  const kindSeg = el("span", { className: "segmented" }, ...["still", "gif", "note"].map((k) => el("button", {
    className: `small-btn${d.kind === k ? " on" : ""}`, textContent: { still: "Still", gif: "GIF", note: "Note only" }[k],
    onclick: () => { if (k !== "gif") stopGifLoop(); d.kind = k; d.changed = true; anRenderCard(); } })));
  const len = el("input", { type: "range", min: 1, max: 10, step: 0.5, value: d.len, "aria-label": "GIF length" });
  const lenText = el("strong", { textContent: `${Number(d.len).toFixed(1)} s` });
  len.oninput = () => {
    d.len = Number(len.value); d.changed = true; lenText.textContent = `${d.len.toFixed(1)} s`;
    if (an.loop) startGifLoop(an.loop.end); else anRenderWhen();  // a running preview follows the new length
  };
  const loopBtn = el("button", { id: "anLoopBtn", className: `small-btn${an.loop ? " on" : ""}`,
    textContent: an.loop ? "■ Stop preview" : "▶ Preview loop", title: "Plays just the GIF's stretch, over and over (shortcut: R)",
    onclick: toggleGifLoop });
  const note = el("textarea", { id: "anNote", rows: 3, placeholder: "What happened here?", value: d.note });
  note.oninput = () => { d.note = note.value; };
  note.onkeydown = (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); saveSnap(); }
    else if (e.key === "Escape") { e.preventDefault(); cancelSnap(); }
  };
  const tags = el("div", { className: "an-tags" }, ...AN_TAGS.map((g) => el("button", {
    type: "button", className: `chip${d.tags.has(g) ? " on" : ""}`, textContent: g,
    onclick: (e) => { d.tags.has(g) ? d.tags.delete(g) : d.tags.add(g); e.currentTarget.classList.toggle("on"); } })));
  card.replaceChildren(
    el("div", { className: "an-edhead" },
      el("strong", { textContent: d.id ? "Edit entry" : "New entry" }), kindSeg,
      el("span", { id: "anWhen", className: "muted small" })),
    ...(drawable ? [el("div", { className: "an-tools" }, ...toolBtns, el("span", { className: "an-sep" }), ...swatches,
      el("span", { className: "an-sep" }),
      el("button", { className: "small-btn", textContent: "Undo", title: "Shortcut: Ctrl+Z", onclick: anUndo }),
      el("button", { className: "small-btn", textContent: "Clear", onclick: () => { d.shapes = []; d.changed = true; anPaint(); } }),
      el("span", { className: "muted small an-hint", textContent: "Draw on the video." }))] : []),
    ...(d.kind === "gif" ? [el("div", { className: "an-len" }, el("span", { className: "muted small", textContent: "GIF length" }), len, lenText,
      loopBtn,
      el("span", { className: "muted small", textContent: "ending at the frame you're on; the drawing stays the whole time" }))] : []),
    note, tags,
    el("div", { className: "an-actions" },
      el("button", { className: "primary", textContent: d.id ? "Save" : "Save & continue", title: "Shortcut: Enter (in the note)", onclick: saveSnap }),
      el("button", { textContent: "Cancel", title: "Shortcut: Esc", onclick: cancelSnap }),
      ...(d.id && d.t0 != null ? [el("button", { className: "link small", textContent: `Back to ${fmt(d.t0)}`, onclick: () => { main.pause(); main.currentTime = d.t0; } })] : [])));
  anRenderWhen();
  anPaint();
  if (!d.id && d.kind === "note") note.focus({ preventScroll: true });
}

// The moment the snap is of: where the video is, or, while a GIF preview loops, where the GIF ends.
const anSnapTime = () => (an.loop ? an.loop.end : main.currentTime);

function anRenderWhen() {
  anRenderGifRange();
  const box = $("anWhen");
  if (!box || !an.draft) return;
  const t = anSnapTime();
  const d = an.draft;
  box.textContent = d.kind === "gif" ? `${fmt(Math.max(0, t - d.len))} → ${fmt(t)}` : `at ${fmt(t)}`;
  box.classList.toggle("moved", d.t0 != null && Math.abs(t - d.t0) > 0.01);
}

// ---------- GIF preview: play the GIF's stretch on a loop in the player ----------
function startGifLoop(end = anSnapTime()) {
  const d = an.draft;
  if (!d || d.kind !== "gif") return;
  const start = Math.max(0, end - d.len);
  an.loop = { start, end };
  stopAt = end + 0.5;  // keeps app.js's stop-at-the-end-of-a-game from pausing the loop
  main.currentTime = start;
  main.play()?.catch?.(() => {});
  anSyncLoopBtn();
  anRenderWhen();
}
// Back on the GIF's last frame, paused (where it was snapped from).
function stopGifLoop() {
  if (!an.loop) return;
  const end = an.loop.end;
  an.loop = null;
  stopAt = null;
  main.pause();
  main.currentTime = end;
  anSyncLoopBtn();
  anRenderWhen();
}
function toggleGifLoop() { if (an.loop) stopGifLoop(); else startGifLoop(); }
function anSyncLoopBtn() {
  const b = $("anLoopBtn");
  if (!b) return;
  b.textContent = an.loop ? "■ Stop preview" : "▶ Preview loop";
  b.classList.toggle("on", !!an.loop);
}
(function anLoopTick() {  // every frame, so the jump back is on time (timeupdate is only ~4 a second)
  const l = an.loop;
  if (l && !main.paused && main.currentTime >= l.end - 0.03) main.currentTime = l.start;
  requestAnimationFrame(anLoopTick);
})();

// The GIF's stretch, highlighted on the timeline while one is being made.
function anRenderGifRange() {
  const box = $("anGifRange");
  const d = an.draft;
  if (!box) return;
  const on = !!(analyzing() && d && d.kind === "gif");
  box.hidden = !on;
  if (!on) return;
  const end = anSnapTime();
  const lo = pct(Math.max(0, end - d.len));
  box.style.left = `${lo}%`;
  box.style.width = `${Math.max(0.3, pct(end) - lo)}%`;
  box.classList.toggle("looping", !!an.loop);
}

function beginSnap(kind) {
  if (!analyzing()) return;
  main.pause();
  if (an.draft && !an.draft.id) { an.draft.kind = kind; anRenderCard(); return; }
  an.draft = { kind, len: AN_GIF_DEFAULT, shapes: [], note: "", tags: new Set(), changed: true };
  anRenderCard();
}

function editEntry(e) {
  main.pause();
  main.currentTime = e.t;
  an.draft = { id: e.id, kind: e.kind, len: e.len || AN_GIF_DEFAULT, shapes: JSON.parse(JSON.stringify(e.shapes || [])),
               note: e.note || "", tags: new Set(e.tags || []), t0: e.t, changed: false };
  anRenderCard();
  $("anCard").scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function cancelSnap() {
  stopGifLoop();
  an.draft = null;
  an.stroke = null;
  anRenderCard();
}

// Saves in the background so you can carry on; the notebook shows it as "Making the picture…".
function saveSnap() {
  const d = an.draft;
  if (!d) return;
  stopGifLoop();  // back on the GIF's last frame: that's the moment it's of
  const t = Math.round(main.currentTime * 1000) / 1000;
  const moved = d.t0 == null || Math.abs(t - d.t0) > 0.01;
  const body = { kind: d.kind, t, len: d.len, note: d.note.trim(), tags: [...d.tags],
                 shapes: d.kind === "note" ? [] : d.shapes, render: !d.id || d.changed || moved };
  if (body.render && body.shapes.length) body.overlay = anOverlayPNG(body.shapes);
  const nb = an.nb;
  const url = d.id ? `${anBase()}/${nb.id}/entries/${d.id}` : `${anBase()}/${nb.id}/entries`;
  const p = { key: Math.random(), kind: d.kind, t, note: body.note, state: "saving", replaces: d.id };
  const send = async () => {
    p.state = "saving";
    anRenderSide();
    try {
      const entry = await api(url, { method: d.id ? "PUT" : "POST", body: JSON.stringify(body) });
      nb.entries = [...nb.entries.filter((x) => x.id !== entry.id), entry].sort((a, b) => a.t - b.t);
      an.pending = an.pending.filter((x) => x !== p);
    } catch (err) {
      p.state = "error";
      p.error = err.message;
    }
    if (an.nb === nb) { anRenderSide(); renderTimelineMarkers(); }
  };
  p.retry = send;
  an.pending.push(p);
  an.draft = null;
  anRenderCard();
  send();
}

async function deleteEntry(e) {
  if (!confirm(`Delete the ${e.kind === "note" ? "note" : e.kind === "gif" ? "GIF" : "still"} at ${fmt(e.t)}?`)) return;
  try {
    await api(`${anBase()}/${an.nb.id}/entries/${e.id}`, { method: "DELETE" });
    an.nb.entries = an.nb.entries.filter((x) => x.id !== e.id);
    if (an.draft?.id === e.id) cancelSnap();
    anRenderSide();
    renderTimelineMarkers();
  } catch (err) { alert(err.message); }
}

// ---------- notebook (side panel) ----------
function anSaveMeta(fields) {
  const nb = an.nb;
  $("anSaveState").textContent = "Saving…";
  api(`${anBase()}/${nb.id}`, { method: "PATCH", body: JSON.stringify(fields) })
    .then(() => { if (an.nb === nb) $("anSaveState").textContent = "Saved"; })
    .catch((err) => { if (an.nb === nb) $("anSaveState").textContent = `Not saved: ${err.message}`; });
}

// Who made the notebook, and (for its maker) the Private switch. Private = only you and Pros
// see it; the server enforces that. Notebooks from before logins have no maker: shared.
function anAccessRow(nb) {
  if (nb.mine) {
    const box = el("input", { type: "checkbox", checked: !!nb.private });
    box.onchange = async () => {
      box.disabled = true;
      $("anSaveState").textContent = "Saving…";
      try {
        const r = await api(`${anBase()}/${nb.id}`, { method: "PATCH", body: JSON.stringify({ private: box.checked }) });
        nb.private = r.private;
        const row = (session?.analyses || []).find((a) => a.id === nb.id);
        if (row) row.private = r.private;
        if (an.nb === nb) $("anSaveState").textContent = "Saved";
      } catch (err) {
        box.checked = !!nb.private;
        if (an.nb === nb) $("anSaveState").textContent = `Not saved: ${err.message}`;
      }
      box.disabled = false;
      hint.textContent = nb.private ? "Only you and Pros can see it" : "Everyone logged in can see it";
    };
    const hint = el("span", { className: "muted small", textContent: nb.private ? "Only you and Pros can see it" : "Everyone logged in can see it" });
    return el("div", { className: "an-access" },
      el("label", { className: "an-private", title: "Private notebooks don't show up for anyone else (Pros excepted)" }, box, " Private"), hint);
  }
  const by = nb.owner_name ? `By ${nb.owner_name}` : "Shared notebook";
  return el("div", { className: "an-access muted small", textContent: nb.private ? `${by} · Private (only they and Pros can see it)` : by });
}

function anRenderSide() {
  const nb = an.nb;
  if (!nb) return;
  const title = el("input", { type: "text", className: "an-title", value: nb.title, maxLength: 120, "aria-label": "Notebook title" });
  title.onchange = () => { nb.title = title.value.trim() || nb.title; anSaveMeta({ title: nb.title }); };
  const summary = el("textarea", { className: "an-summary", rows: 2, value: nb.summary || "",
    placeholder: "Takeaways from the whole game (goes at the top of the export)" });
  summary.oninput = () => {
    nb.summary = summary.value;
    clearTimeout(an.summaryTimer);
    an.summaryTimer = setTimeout(() => anSaveMeta({ summary: nb.summary }), 800);
  };
  const shown = [
    ...nb.entries.filter((e) => !an.pending.some((p) => p.replaces === e.id)).map((e) => ({ e })),
    ...an.pending.map((p) => ({ p })),
  ].sort((a, b) => (a.e || a.p).t - (b.e || b.p).t);
  const n = nb.entries.length;
  const side = $("anSide");
  const scroll = side.querySelector(".side-pane")?.scrollTop || 0;
  side.replaceChildren(
    el("div", { className: "an-sidehead" },
      el("div", { className: "an-sidetop" },
        el("strong", { textContent: "Analysis" }),
        el("span", { id: "anSaveState", className: "muted small" }),
        el("button", { className: "small-btn an-done", textContent: "Done", title: "Back to the session", onclick: () => exitAnalysis() })),
      title,
      anAccessRow(nb)),
    el("div", { className: "side-pane an-pane" },
      summary,
      ...(shown.length ? [el("ol", { className: "an-entries" }, ...shown.map(({ e, p }) => (e ? anEntryRow(e) : anPendingRow(p))))]
        : [el("p", { className: "muted small an-empty", textContent: "Nothing yet. Go through the game; when something happens, pause and snap it (S for a still, G for a GIF)." })])),
    el("div", { className: "an-sidefoot" },
      el("a", { className: `an-export${n ? "" : " disabled"}`, href: n ? `${anBase()}/${nb.id}/docx` : "#",
                textContent: "Download Word file", title: "Opens in Word; upload it to Google Drive to make it a Google Doc",
                onclick: (ev) => { if (!n) ev.preventDefault(); } }),
      el("span", { className: "muted small", textContent: `${n} entr${n === 1 ? "y" : "ies"}` }),
      ...(isAdmin ? [el("button", { className: "link small danger-link", textContent: "Delete notebook", onclick: anDeleteNotebook })] : [])));
  const pane = side.querySelector(".side-pane");
  if (pane) pane.scrollTop = scroll;
}

function anEntryRow(e) {
  const pic = e.gif_url || e.image_url;
  const thumb = pic
    ? el("a", { className: "an-thumb", href: pic, target: "_blank", rel: "noopener", title: "Open the picture" },
        el("img", { src: e.image_url || pic, alt: "", loading: "lazy" }),
        el("span", { className: "an-kind", textContent: e.kind === "gif" ? "GIF" : "STILL" }))
    : el("span", { className: "an-thumb an-thumb-note", textContent: "Note" });
  // GIF thumbnails play while hovered
  if (e.gif_url) {
    const img = thumb.querySelector("img");
    thumb.onmouseenter = () => { img.src = e.gif_url; };
    thumb.onmouseleave = () => { img.src = e.image_url; };
  }
  const editing = an.draft?.id === e.id;
  return el("li", { className: `an-entry${editing ? " editing" : ""}` },
    thumb,
    el("div", { className: "an-entry-body" },
      el("div", { className: "an-entry-top" },
        el("button", { className: "link an-time", textContent: fmt(e.t), title: "Go to this moment",
          onclick: () => { main.pause(); main.currentTime = e.t; } }),
        ...(e.tags || []).map((g) => el("span", { className: "an-tag", textContent: g }))),
      el("div", { className: "an-note", textContent: e.note || "" }),
      el("div", { className: "an-entry-actions" },
        el("button", { className: "link small", textContent: "Edit", onclick: () => editEntry(e) }),
        el("button", { className: "link small", textContent: "Delete", onclick: () => deleteEntry(e) }))));
}

function anPendingRow(p) {
  return el("li", { className: `an-entry pending${p.state === "error" ? " failed" : ""}` },
    el("span", { className: "an-thumb an-thumb-note", textContent: p.state === "error" ? "!" : p.kind === "note" ? "Note" : "…" }),
    el("div", { className: "an-entry-body" },
      el("div", { className: "an-entry-top" }, el("span", { className: "an-time", textContent: fmt(p.t) })),
      el("div", { className: "an-note", textContent: p.note }),
      el("div", { className: "muted small", textContent: p.state === "error" ? `Not saved: ${p.error}`
        : p.kind === "gif" ? "Making the GIF…" : p.kind === "still" ? "Making the picture…" : "Saving…" }),
      ...(p.state === "error" ? [el("div", { className: "an-entry-actions" },
        el("button", { className: "link small", textContent: "Try again", onclick: () => p.retry() }),
        el("button", { className: "link small", textContent: "Discard", onclick: () => { an.pending = an.pending.filter((x) => x !== p); anRenderSide(); } }))] : [])));
}

async function anDeleteNotebook() {
  const nb = an.nb;
  if (!confirm(`Delete "${nb.title}" and its ${nb.entries.length} entries? This can't be undone.`)) return;
  try {
    await api(`/api/admin/sessions/${session.id}/analyses/${nb.id}`, { method: "DELETE" });  // Pro only
    session.analyses = (session.analyses || []).filter((a) => a.id !== nb.id);
    exitAnalysis();
  } catch (err) { alert(err.message); }
}

// Snaps on the session timeline
function analysisTimelineElements() {
  if (!an.nb) return [];
  const range = el("div", { id: "anGifRange", className: "an-gif-range", hidden: true, title: "The GIF being made" });
  queueMicrotask(anRenderGifRange);
  return [range, ...an.nb.entries.filter((e) => e.t > view.lo && e.t - (e.kind === "gif" ? (e.len || AN_GIF_DEFAULT) : 0) <= view.hi).map((e) => el("div", {
    className: `tl-marker an-tl${e.kind === "gif" ? " gif" : ""}`, title: `${fmt(e.t)} ${e.note || ""}`,
    style: e.kind === "gif" ? `left:${pct(Math.max(0, e.t - (e.len || AN_GIF_DEFAULT)))}%;width:${pct(e.t) - pct(Math.max(0, e.t - (e.len || AN_GIF_DEFAULT)))}%`
                            : `left:${pct(e.t)}%` }))];
}

// ---------- drawing on the video ----------
// Shapes are fractions of the frame (0..1), so they line up at any size and on the snap.
function anCanvasSetup() {
  if (!an.canvas) {
    const c = el("canvas", { className: "an-canvas" });
    an.canvas = c;
    c.addEventListener("pointerdown", anDown);
    c.addEventListener("pointermove", anMove);
    c.addEventListener("pointerup", anUp);
    c.addEventListener("pointercancel", anUp);
    new ResizeObserver(anSizeCanvas).observe(frame);
    main.addEventListener("timeupdate", anRenderWhen);  // app.js's player: ready by now
    main.addEventListener("seeked", anRenderWhen);
    // Pausing during the GIF preview ends it (a piece of video reaching its end also says "pause": not that).
    main.addEventListener("pause", () => { if (an.loop && !main.el?.ended) stopGifLoop(); });
  }
  if (an.canvas.parentNode !== frame) frame.append(an.canvas);
  an.canvas.hidden = false;
  anSizeCanvas();
}

function anSizeCanvas() {
  const c = an.canvas;
  if (!c || c.hidden) return;
  const r = frame.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  c.width = Math.max(1, Math.round(r.width * dpr));
  c.height = Math.max(1, Math.round(r.height * dpr));
  anPaint();
}

function anDrawShapes(ctx, shapes, W, H) {
  const lw = Math.max(2, W * 0.004);
  for (const s of shapes) {
    const P = s.points.map(([x, y]) => [x * W, y * H]);
    ctx.strokeStyle = ctx.fillStyle = s.color;
    ctx.lineWidth = lw;
    ctx.lineCap = ctx.lineJoin = "round";
    ctx.beginPath();
    if (s.shape === "circle" && P.length > 1) {
      const [a, b] = [P[0], P.at(-1)];
      ctx.ellipse((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, Math.abs(b[0] - a[0]) / 2 || 1, Math.abs(b[1] - a[1]) / 2 || 1, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (s.shape === "arrow" && P.length > 1) {
      const [a, b] = [P[0], P.at(-1)];
      const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
      const head = lw * 5;
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0] - Math.cos(ang) * head * 0.6, b[1] - Math.sin(ang) * head * 0.6);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(b[0], b[1]);
      ctx.lineTo(b[0] - head * Math.cos(ang - 0.45), b[1] - head * Math.sin(ang - 0.45));
      ctx.lineTo(b[0] - head * Math.cos(ang + 0.45), b[1] - head * Math.sin(ang + 0.45));
      ctx.closePath();
      ctx.fill();
    } else if (s.shape === "text") {
      ctx.font = `800 ${Math.round(W / 26)}px system-ui, sans-serif`;
      ctx.textBaseline = "middle";
      ctx.lineWidth = Math.max(3, W / 220);
      ctx.strokeStyle = s.color.toLowerCase() === "#111111" ? "#ffffff" : "#000000";
      ctx.strokeText(s.text, P[0][0], P[0][1]);
      ctx.fillText(s.text, P[0][0], P[0][1]);
    } else {
      P.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      if (P.length === 1) ctx.lineTo(P[0][0] + 0.1, P[0][1]);
      ctx.stroke();
    }
  }
}

function anPaint() {
  const c = an.canvas;
  if (!c) return;
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, c.width, c.height);
  const d = an.draft;
  const live = !!(analyzing() && d && d.kind !== "note");
  c.classList.toggle("live", live);
  if (!live) return;
  anDrawShapes(ctx, [...d.shapes, ...(an.stroke ? [an.stroke] : [])], c.width, c.height);
}

function anOverlayPNG(shapes) {
  const g = session.game || { width: 1920, height: 1080 };
  const W = Math.min(AN_OVERLAY_WIDTH, g.width || AN_OVERLAY_WIDTH);
  const H = Math.round(W * (g.height || 1080) / (g.width || 1920));
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  anDrawShapes(c.getContext("2d"), shapes, W, H);
  return c.toDataURL("image/png");
}

function anPoint(e) {
  const r = an.canvas.getBoundingClientRect();
  return [Math.round(((e.clientX - r.left) / r.width) * 10000) / 10000, Math.round(((e.clientY - r.top) / r.height) * 10000) / 10000];
}
function anDown(e) {
  const d = an.draft;
  if (!d || d.kind === "note") return;
  e.preventDefault();
  stopGifLoop();
  main.pause();
  const p = anPoint(e);
  if (an.tool === "text") {
    const text = prompt("Text to put here:");
    if (text && text.trim()) { d.shapes.push({ shape: "text", color: an.color, points: [p], text: text.trim().slice(0, 80) }); d.changed = true; }
    anPaint();
    return;
  }
  try { an.canvas.setPointerCapture(e.pointerId); } catch { /* fine without */ }
  an.stroke = { shape: an.tool, color: an.color, points: [p, p] };
  anPaint();
}
function anMove(e) {
  if (!an.stroke) return;
  const p = anPoint(e);
  if (an.stroke.shape === "pen") an.stroke.points.push(p); else an.stroke.points[1] = p;
  anPaint();
}
function anUp() {
  const s = an.stroke;
  if (!s) return;
  an.stroke = null;
  const [a, b] = [s.points[0], s.points.at(-1)];
  if (s.shape === "pen" || Math.hypot(b[0] - a[0], b[1] - a[1]) > 0.005) { an.draft.shapes.push(s); an.draft.changed = true; }
  anPaint();
}
function anUndo() {
  if (!an.draft) return;
  an.draft.shapes.pop();
  an.draft.changed = true;
  anPaint();
}

// ---------- keyboard (runs before app.js's shortcuts) ----------
window.addEventListener("keydown", (e) => {
  if (!analyzing() || $("sessionView").hidden || isTyping(e.target) || document.querySelector("dialog[open]")) return;
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z" && an.draft) {
    e.preventDefault(); e.stopImmediatePropagation(); anUndo(); return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const tool = { d: "pen", a: "arrow", c: "circle", t: "text" }[k];
  let handled = true;
  if (k === "r" && an.draft?.kind === "gif") toggleGifLoop();
  else if (k === "s") beginSnap("still");
  else if (k === "g") beginSnap("gif");
  else if (k === "n") { beginSnap("note"); }
  else if (k === "Escape" && an.draft) cancelSnap();
  else if (k === "Enter" && an.draft && !e.target.matches("button, a")) saveSnap();
  else if (tool && an.draft && an.draft.kind !== "note") { an.tool = tool; anRenderCard(); }
  else handled = false;
  if (handled) { e.preventDefault(); e.stopImmediatePropagation(); }
}, true);
