// Storage tab (admin only): see what's stored, rename and delete sessions and clips.
// Was the /admin page; that page is now just the admin login. Loaded before app.js and uses
// its helpers ($, el) at run time. Everything here is wrapped so its names stay private.
"use strict";

const adminStorage = (() => {
const open = new Set(); // sessions expanded to show their clips

function size(bytes) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(0)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

function length(sec) {
  if (!sec) return "";
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}:${String(s).padStart(2, "0")}`;
}

// Its own fetch: an expired admin login says so here instead of leaving the site.
async function storageApi(path, options = {}) {
  const res = await fetch(path, { ...options, headers: { "Content-Type": "application/json" } });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { showLogin(); throw new Error("login"); }
  if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : `Error ${res.status}`);
  return data;
}

function showError(msg) {
  $("storageErr").textContent = msg || "";
  $("storageErr").hidden = !msg;
}

function showLogin() {
  $("storageSessions").replaceChildren();
  $("storageTotals").replaceChildren(document.createTextNode("Your admin login has run out. "),
    el("a", { href: "/admin", textContent: "Log in again" }));
}

// ---------- rename ----------
async function rename(kind, id, current) {
  const title = prompt(`New name for this ${kind}:`, current || "");
  if (title === null || !title.trim() || title.trim() === current) return;
  try {
    await storageApi(`/api/admin/${kind === "clip" ? "clips" : "sessions"}/${id}`,
              { method: "PATCH", body: JSON.stringify({ title: title.trim() }) });
    load();
  } catch (err) {
    if (err.message !== "login") showError(err.message);
  }
}

// ---------- overview ----------
async function load() {
  if (!document.body.classList.contains("is-admin")) return;
  $("storageRefresh").onclick = () => load();
  showError("");
  let data;
  try {
    data = await storageApi("/api/admin/overview");
  } catch (err) {
    if (err.message !== "login") showError(err.message);
    return;
  }

  const clipCount = data.sessions.reduce((n, s) => n + s.clips.length, 0);
  $("storageTotals").textContent =
    `${size(data.total_bytes)} · ${data.sessions.length} sessions · ${clipCount} clips` +
    (data.orphan_clip_bytes ? ` · ${size(data.orphan_clip_bytes)} in clips with no session` : "");

  $("storageSessions").replaceChildren(...data.sessions.map(sessionRow));
  $("storageEmpty").hidden = data.sessions.length > 0;
}

function sessionRow(s) {
  const isOpen = open.has(s.id);
  const toggle = el("button", {
    className: "link expand", textContent: s.clips.length ? `${isOpen ? "▾" : "▸"} ${s.clips.length} clip${s.clips.length > 1 ? "s" : ""}` : "",
    disabled: s.clips.length === 0,
    onclick: () => { isOpen ? open.delete(s.id) : open.add(s.id); load(); },
  });
  const del = iconButton(TRASH_ICON, "Delete session", "danger");
  del.onclick = () => deleteSession(s, del);
  const ren = iconButton(EDIT_ICON, "Rename");
  ren.onclick = () => rename("session", s.id, s.title);

  const li = el("li", {},
    el("div", { className: "admin-row" },
      el("div", { className: "admin-main" },
        el("a", { href: `#/s/${s.id}`, textContent: s.title || s.id }),
        el("div", { className: "muted small", textContent:
          [!/\b20\d\d\b/.test(s.title || "") && s.recorded_at && new Date(s.recorded_at).toLocaleDateString(), length(s.duration)].filter(Boolean).join(" · ") })),
      el("div", { className: "admin-size", textContent: size(s.bytes) }),
      toggle,
      el("span", { className: "row-tools" }, ren, del)));
  if (isOpen && s.clips.length) {
    li.append(el("ul", { className: "admin-clips" }, ...s.clips.map((c) => clipRow(c))));
  }
  return li;
}

function clipRow(c) {
  const del = iconButton(TRASH_ICON, "Delete clip", "danger");
  del.onclick = async () => {
    if (!confirm(`Delete the clip "${c.title || c.id}"?\n\nIts share link will stop working. This can't be undone.`)) return;
    del.disabled = true;
    try { await storageApi(`/api/admin/clips/${c.id}`, { method: "DELETE" }); load(); }
    catch (err) { if (err.message !== "login") showError(err.message); del.disabled = false; }
  };
  const ren = iconButton(EDIT_ICON, "Rename");
  ren.onclick = () => rename("clip", c.id, c.title);
  const pub = el("button", { className: "link", textContent: c.public ? "Make private" : "Make public",
                             disabled: !c.share_url || c.public_by_setting });
  pub.onclick = async () => {
    pub.disabled = true;
    try { await storageApi(`/api/clips/${c.id}/public`, { method: "PUT", body: JSON.stringify({ public: !c.public }) }); load(); }
    catch (err) { if (err.message !== "login") showError(err.message); pub.disabled = false; }
  };
  return el("li", { className: "admin-row" },
    el("div", { className: "admin-main" },
      c.share_url ? el("a", { href: c.share_url, target: "_blank", rel: "noopener", textContent: c.title || c.id })
                  : el("span", { textContent: c.title || c.id }),
      c.public ? el("span", { className: "badge-public", textContent: "Public" }) : "",
      el("div", { className: "muted small", textContent:
        [c.created_at && new Date(c.created_at).toLocaleDateString(), c.duration && `${c.duration.toFixed(1)}s`].filter(Boolean).join(" · ") })),
    el("div", { className: "admin-size", textContent: size(c.bytes) }),
    pub,
    el("span", { className: "row-tools" }, ren, del));
}

async function deleteSession(s, button) {
  const name = s.title || s.id;
  const typed = prompt(
    `Delete "${name}"?\n\nThis removes the recordings, previews and all ${s.clips.length} clip(s) ` +
    `(${size(s.bytes)}). Clip links will stop working. This can't be undone.\n\nType DELETE to confirm:`);
  if (typed === null) return;
  if (typed.trim().toUpperCase() !== "DELETE") { alert("Not deleted (you didn't type DELETE)."); return; }
  button.disabled = true;
  button.textContent = "Deleting…";
  try {
    await storageApi(`/api/admin/sessions/${s.id}`, { method: "DELETE" });
    open.delete(s.id);
    load();
  } catch (err) {
    if (err.message !== "login") showError(err.message);
    button.disabled = false;
    button.textContent = "Delete session";
  }
}

return { load };
})();
