// The session player. Sessions are stored as back-to-back pieces (one video per game, one per
// stretch between games); older sessions as one big file. This looks like a single <video>
// to the rest of the page: currentTime and duration are in SESSION time, and it sends the
// usual video events (timeupdate, play, pause, seeking, seeked, ...). Underneath it keeps a
// few <video> elements: the piece on screen, plus its neighbours and the previous/next
// games already loaded, so switching games (up/down) is instant.
"use strict";

class PiecePlayer extends EventTarget {
  static EVENTS = ["timeupdate", "play", "pause", "playing", "waiting", "seeking", "seeked", "ratechange",
                   "loadedmetadata", "loadeddata", "error", "volumechange"];
  static POOL_MAX = 5;  // video elements kept: the one on screen + up to 4 loading in the background

  constructor(video) {
    super();
    this.frame = video.parentNode;
    this.first = video;
    this.pool = [];
    this.pieces = [];   // [{start, end, url, kind}] in session time
    this.owner = new Map();  // video element -> piece index it holds
    this.active = -1;
    this.pending = null;     // session time asked for before anything loaded
    this._rate = 1;
    this._adopt(video);
  }

  // ---------- sources ----------
  /** Old sessions: one file for the whole session. */
  set src(url) { this.setPieces(url ? [{ start: 0, end: Infinity, url, kind: "session" }] : []); }
  /** Sessions stored as pieces: [{start, end, url, kind}], sorted, session times. */
  setPieces(pieces) {
    this.clear();
    this.pieces = pieces.map((p) => ({ ...p }));
    if (!this.pieces.length) return;
    this._show(0, 0, false);
  }
  clear() {
    for (const v of this.pool) {
      v.pause();
      if (v.getAttribute("src")) { v.removeAttribute("src"); v.load(); }
      if (v !== this.first) v.remove();
    }
    this.pool = [this.first];
    this.owner = new Map();
    this.first.classList.remove("standby");
    this.first.controls = true;
    this.pieces = [];
    this.active = -1;
    this.pending = null;
  }
  get multi() { return this.pieces.length > 1; }

  // ---------- what the page uses, in session time ----------
  get el() { return this.pool.find((v) => this.owner.get(v) === this.active) || this.first; }
  get piece() { return this.pieces[this.active]; }
  get currentTime() {
    if (!this.piece) return this.pending ?? 0;
    // While a seek is still loading, report where it's going, so the page (game label, green
    // game number, timeline) moves at once instead of after the video catches up.
    if (this.target != null) {
      if (this.el.seeking || this.el.readyState < 1) return this.target;
      this.target = null;
    }
    return this.piece.start + (this.el.currentTime || 0);
  }
  set currentTime(t) {
    this.target = t;
    if (!this.pieces.length) { this.pending = t; return; }
    this.gen = (this.gen || 0) + 1;  // a newer seek wins over a switch still waiting to load
    const i = this.indexAt(t);
    const p = this.pieces[i];
    const local = Math.max(0, Math.min(t, p.end) - p.start);
    if (i === this.active) this.el.currentTime = local;
    else this._show(i, local, !this.paused);
  }
  get duration() {
    if (!this.pieces.length) return NaN;
    const last = this.pieces[this.pieces.length - 1];
    if (last.end !== Infinity) return last.end;
    return this.active === this.pieces.length - 1 ? last.start + this.el.duration : NaN;
  }
  get paused() { return this.el.paused; }
  get readyState() { return this.el.readyState; }
  play() { return this.el.play(); }
  pause() { this.el.pause(); }
  get playbackRate() { return this._rate; }
  set playbackRate(r) { this._rate = r; this.pool.forEach((v) => { v.playbackRate = r; }); }
  get muted() { return this.el.muted; }
  set muted(m) { this.pool.forEach((v) => { v.muted = m; }); }

  /** The piece holding session time t (a missing piece: the next one there is). */
  indexAt(t) {
    const i = this.pieces.findIndex((p) => t < p.end);
    return i < 0 ? this.pieces.length - 1 : i;
  }

  // ---------- switching pieces ----------
  _adopt(v) {
    v.classList.add("piece-video");
    for (const type of PiecePlayer.EVENTS) v.addEventListener(type, () => this._forward(v, type));
    v.addEventListener("ended", () => { if (this.owner.get(v) === this.active) this._ended(); });
    this.pool.push(v);
  }
  _forward(v, type) {
    if (this.owner.get(v) !== this.active) return;  // a piece loading in the background
    if (type === "volumechange") this.pool.forEach((o) => { if (o !== v) { o.muted = v.muted; o.volume = v.volume; } });
    if (type === "ratechange" && v.playbackRate !== this._rate) this.playbackRate = v.playbackRate;  // changed in the video's own menu
    this.dispatchEvent(new Event(type));
  }
  _ended() {
    // Played to the end of a piece: carry on into the next one (the page decides where to stop).
    if (this.active < this.pieces.length - 1) this._show(this.active + 1, 0, true);
    else this.dispatchEvent(new Event("ended"));
  }
  /** The element holding piece i, loading it into a free element if needed. */
  _element(i, keep) {
    for (const [v, idx] of this.owner) if (idx === i) return v;
    let v = this.pool.find((x) => !this.owner.has(x));
    if (!v && this.pool.length < PiecePlayer.POOL_MAX) {
      v = this.first.cloneNode(false);
      v.removeAttribute("id");
      v.removeAttribute("src");
      v.classList.add("standby");
      v.controls = false;
      this.frame.insertBefore(v, this.first.nextSibling);
      this._adopt(v);
    }
    if (!v) v = this.pool.find((x) => !keep.has(this.owner.get(x)));
    v.pause();
    this.owner.set(v, i);
    v.preload = "auto";
    v.muted = this.el.muted;
    v.volume = this.el.volume;
    v.playbackRate = this._rate;
    v.src = this.pieces[i].url;
    return v;
  }
  _show(i, local, play) {
    const old = this.piece ? this.el : null;
    const keep = new Set([i]);
    const v = this._element(i, keep);
    this.active = i;
    this.pending = null;
    if (old && old !== v) { old.pause(); old.classList.add("standby"); old.controls = false; }
    v.classList.remove("standby");
    v.controls = true;
    const gen = this.gen = (this.gen || 0) + 1;
    const seekTo = () => {
      if (gen !== this.gen && this.owner.get(v) === this.active && this.active === i) { if (play) v.play().catch(() => {}); return; }
      if (Math.abs(v.currentTime - local) > 0.01) v.currentTime = local;
      if (play) v.play().catch(() => {});
    };
    if (v.readyState >= 1) seekTo(); else v.addEventListener("loadedmetadata", seekTo, { once: true });
    this.dispatchEvent(new Event("seeking"));
    if (v.readyState >= 1) this.dispatchEvent(new Event("loadedmetadata"));
    this._preloadAround(i);
  }
  /** Keep the neighbours and the previous/next games loading, so switching to them is instant. */
  _preloadAround(i) {
    if (!this.multi) return;
    const want = [i + 1, i - 1];
    const gameNear = (dir) => {
      for (let j = i + dir; j >= 0 && j < this.pieces.length; j += dir) if (this.pieces[j].kind === "game") return j;
      return -1;
    };
    want.push(gameNear(1), gameNear(-1));
    const wanted = new Set([i, ...want.filter((j) => j >= 0 && j < this.pieces.length)]);
    // Free elements holding pieces nobody needs now.
    for (const [v, idx] of [...this.owner]) if (!wanted.has(idx)) this.owner.delete(v);
    for (const j of wanted) if (j !== i) this._element(j, wanted);
  }
}
