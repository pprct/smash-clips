// People tab (Pro only): who can log in with Discord, which player each person is, and
// invite links. Loaded before app.js and uses its helpers ($, el, api) at run time.
"use strict";

const peopleTab = (() => {
let lastLink = "";  // the invite just made, shown at the top until the tab reloads

function when(iso) {
  return iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
}

async function copy(text, btn) {
  try { await navigator.clipboard.writeText(text); btn.textContent = "Copied"; }
  catch { prompt("Copy this link:", text); }
}

async function act(fn) {
  try { await fn(); load(); } catch (err) { $("peopleErr").textContent = err.message; $("peopleErr").hidden = false; }
}

function playerPicker(value, roster, onPick) {
  const input = el("input", { type: "text", value: value || "", maxLength: 40, placeholder: "Player name",
    className: "people-player" });
  input.setAttribute("list", "peopleRoster");
  input.onchange = () => onPick(input.value.trim());
  return input;
}

// Standard / Pro switch. Pro: Sweat mode, Storage, People, deletes. Discord logins with Pro
// land in Pro mode straight away (no admin password needed).
function levelSwitch(u, isMe) {
  const btn = (pro, label) => el("button", { type: "button", textContent: label,
    className: u.pro === pro ? "on" : "", "aria-pressed": String(u.pro === pro),
    disabled: u.pro === pro || (isMe && !pro),
    onclick: () => (pro || confirm(`Take Pro away from ${u.display || u.username}?`))
      && act(() => api(`/api/admin/users/${u.id}`, { method: "PATCH", body: JSON.stringify({ pro }) })) });
  return el("span", { className: "seg people-level", title: "Standard: edit games, make clips, analyze. Pro: also Sweat mode, Storage, People and deleting." },
    btn(false, "Standard"), btn(true, "Pro"));
}

const LOGOUT_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
  'stroke-linejoin="round" aria-hidden="true"><path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10"/></svg>';
const withClick = (b, f) => { b.onclick = f; return b; };

function userRow(u, data) {
  const isMe = u.id === data.me;
  return el("li", { className: u.pro ? "people-pro" : "" },
    el("div", { className: "admin-row" },
      u.avatar ? el("img", { className: "who-avatar", src: u.avatar, alt: "", width: 32, height: 32 }) : el("span"),
      el("div", { className: "admin-main" },
        el("div", {}, u.display || u.username),
        el("div", { className: "muted small", textContent:
          [`@${u.username}`, u.joined && `joined ${when(u.joined)}`, u.last_login && `last login ${when(u.last_login)}`]
            .filter(Boolean).join(" · ") })),
      levelSwitch(u, isMe),
      playerPicker(u.player, data.roster, (player) => act(() =>
        api(`/api/admin/users/${u.id}`, { method: "PATCH", body: JSON.stringify({ player }) }))),
      el("span", { className: "row-tools" },
        withClick(iconButton(LOGOUT_ICON, "Log them out on every device"),
          () => act(() => api(`/api/admin/users/${u.id}/logout`, { method: "POST" }))),
        isMe ? el("span", { className: "ico" }) : withClick(iconButton(TRASH_ICON, "Remove", "danger"),
          () => confirm(`Remove ${u.display || u.username}? They'd need a new invite to get back in.`)
            && act(() => api(`/api/admin/users/${u.id}`, { method: "DELETE" }))))));
}

function inviteRow(i) {
  const btn = el("button", { className: "go link", textContent: "Copy link" });
  btn.onclick = () => copy(i.link, btn);
  return el("li", {},
    el("div", { className: "admin-row" },
      el("div", { className: "admin-main" },
        el("div", {}, i.player ? `Invite for ${i.player}` : "Invite (they pick their name)",
          ...(i.pro ? [" ", el("span", { className: "admin-tag", textContent: "Pro" })] : [])),
        el("div", { className: "muted small", textContent: `Made ${when(i.created)} · works once, until ${when(i.expires)}` })),
      btn,
      el("button", { className: "link small", textContent: "Cancel",
        onclick: () => act(() => api(`/api/admin/invites/${encodeURIComponent(i.token)}`, { method: "DELETE" })) })));
}

function inviteForm(data) {
  const player = playerPicker("", data.roster, () => {});
  // Pro is just one account (Sam's). Offered only until that account exists.
  const pro = el("input", { type: "checkbox" });
  const form = el("form", { className: "people-invite", title: "A link that works once, for 7 days. They log in with Discord and get Standard." },
    player,
    ...(data.pro_taken ? [] : [el("label", { className: "small" }, pro, " Pro")]),
    el("button", { type: "submit", className: "act", textContent: "+ Invite" }));
  form.onsubmit = (e) => {
    e.preventDefault();
    act(async () => {
      const r = await api("/api/admin/invites", { method: "POST",
        body: JSON.stringify({ player: player.value.trim(), pro: !data.pro_taken && pro.checked }) });
      lastLink = r.link;
    });
  };
  return form;
}

async function load() {
  if (!document.body.classList.contains("is-admin")) return;
  const pane = $("peoplePane");
  let data;
  try { data = await api("/api/admin/people"); }
  catch (err) { pane.replaceChildren(el("p", { className: "error", textContent: err.message })); return; }
  const fresh = lastLink;
  const freshBtn = el("button", { className: "act", textContent: "Copy" });
  freshBtn.onclick = () => copy(fresh, freshBtn);
  pane.replaceChildren(
    el("div", { className: "pane-head" }, el("h2", {}, "People ", el("span", { className: "count", textContent: String(data.users.length) })), inviteForm(data)),
    ...(data.discord ? [] : [el("p", { className: "error", textContent:
      "Discord login isn't set up on the server yet (DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET)." })]),
    el("p", { id: "peopleErr", className: "error", hidden: true }),
    el("datalist", { id: "peopleRoster" }, ...data.roster.map((n) => el("option", { value: n }))),
    ...(fresh ? [el("div", { className: "people-fresh" },
      el("code", { textContent: fresh }), freshBtn)] : []),
    data.users.length ? el("ul", { className: "admin-list" }, ...data.users.map((u) => userRow(u, data)))
      : el("p", { className: "muted", textContent: "Nobody yet. Make an invite link for yourself first (tick \"This is me\")." }),
    ...(data.invites.length ? [el("h3", { className: "sub-head", textContent: "Waiting invites" }),
      el("ul", { className: "admin-list" }, ...data.invites.map(inviteRow))] : []));
}

return { load };
})();
