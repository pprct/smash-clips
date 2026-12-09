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
    className: `small-btn${u.pro === pro ? " on" : ""}`, "aria-pressed": String(u.pro === pro),
    disabled: u.pro === pro || (isMe && !pro),
    onclick: () => (pro || confirm(`Take Pro away from ${u.display || u.username}?`))
      && act(() => api(`/api/admin/users/${u.id}`, { method: "PATCH", body: JSON.stringify({ pro }) })) });
  return el("span", { className: "segmented people-level", title: "Standard: edit games, make clips, analyze. Pro: also Sweat mode, Storage, People and deleting." },
    btn(false, "Standard"), btn(true, "Pro"));
}

function userRow(u, data) {
  const isMe = u.id === data.me;
  return el("li", { className: u.pro ? "people-pro" : "" },
    el("div", { className: "admin-row" },
      u.avatar ? el("img", { className: "who-avatar", src: u.avatar, alt: "", width: 32, height: 32 }) : el("span"),
      el("div", { className: "admin-main" },
        el("div", {}, u.display || u.username, ...(u.pro ? [" ", el("span", { className: "admin-tag", textContent: "Pro" })] : [])),
        el("div", { className: "muted small", textContent:
          [`@${u.username}`, u.joined && `joined ${when(u.joined)}`, u.last_login && `last login ${when(u.last_login)}`]
            .filter(Boolean).join(" · ") })),
      levelSwitch(u, isMe),
      playerPicker(u.player, data.roster, (player) => act(() =>
        api(`/api/admin/users/${u.id}`, { method: "PATCH", body: JSON.stringify({ player }) }))),
      el("button", { className: "small-btn", textContent: "Log out", title: "End their logins on every device",
        onclick: () => act(() => api(`/api/admin/users/${u.id}/logout`, { method: "POST" })) }),
      ...(isMe ? [] : [el("button", { className: "danger small-btn", textContent: "Remove",
        onclick: () => confirm(`Remove ${u.display || u.username}? They'd need a new invite to get back in.`)
          && act(() => api(`/api/admin/users/${u.id}`, { method: "DELETE" })) })])));
}

function inviteRow(i) {
  const btn = el("button", { className: "small-btn", textContent: "Copy link" });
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
  const form = el("form", { className: "card people-invite" },
    el("h3", { textContent: "Invite someone" }),
    el("p", { className: "muted small", textContent:
      "Makes a link to send them (Discord DM is fine). It works once, for 7 days. They log in with Discord and get Standard access: edit games, make clips, analyze." }),
    el("div", { className: "chips" }, player,
      ...(data.pro_taken ? [] : [el("label", { className: "small" }, pro, " Give this account Pro")]),
      el("button", { type: "submit", className: "primary", textContent: "Make invite link" })));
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
  const freshBtn = el("button", { className: "small-btn", textContent: "Copy" });
  freshBtn.onclick = () => copy(fresh, freshBtn);
  pane.replaceChildren(
    el("div", { className: "row-between" }, el("h2", { textContent: "People" })),
    el("p", { className: "muted small", textContent:
      "Pro: Sweat mode, Storage, People and deleting. Standard: edit games, make clips, analyze. Anyone with the shared password can watch and filter but can't change anything." }),
    ...(data.discord ? [] : [el("p", { className: "error", textContent:
      "Discord login isn't set up on the server yet (DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET)." })]),
    el("p", { id: "peopleErr", className: "error", hidden: true }),
    el("datalist", { id: "peopleRoster" }, ...data.roster.map((n) => el("option", { value: n }))),
    ...(fresh ? [el("div", { className: "card people-fresh" },
      el("div", { className: "small", textContent: "New invite link:" }),
      el("code", { textContent: fresh }), freshBtn)] : []),
    inviteForm(data),
    el("h3", { textContent: `Accounts (${data.users.length})` }),
    el("p", { className: "small" }, el("span", { className: "admin-tag", textContent: "Pro" }), " ",
      data.users.filter((u) => u.pro).map((u) => u.player || u.display || u.username).join(", ")
        || "Nobody has Pro on a Discord account yet. Switch yours to Pro below."),
    data.users.length ? el("ul", { className: "admin-list" }, ...data.users.map((u) => userRow(u, data)))
      : el("p", { className: "muted", textContent: "Nobody yet. Make an invite link for yourself first (tick \"This is me\")." }),
    ...(data.invites.length ? [el("h3", { textContent: "Waiting invites" }),
      el("ul", { className: "admin-list" }, ...data.invites.map(inviteRow))] : []));
}

return { load };
})();
