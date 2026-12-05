// Admin login. Once logged in, admin lives on the main site: the red Admin tag at the top,
// a Storage tab, Sweat mode in Stats and the session recap. So this page just logs in and goes there.
"use strict";

const $ = (id) => document.getElementById(id);

(async () => {
  const me = await fetch("/api/me").then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  if (me.admin) { location.replace("/#/storage"); return; }
  $("loginView").hidden = false;
  $("pw").focus();
})();

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginErr").hidden = true;
  const res = await fetch("/admin/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: $("pw").value }) });
  if (res.ok) { location.replace("/#/storage"); return; }
  const data = await res.json().catch(() => ({}));
  $("loginErr").textContent = res.status === 401 ? "Wrong password." : (data.detail || `Error ${res.status}`);
  $("loginErr").hidden = false;
});
