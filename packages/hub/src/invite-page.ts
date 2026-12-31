/**
 * What an invite link opens (`/invite#<token>`). Opening it changes nothing, so a chat app that previews the link does not
 * use it up. The person gives the link to Helm or the `helm` command, or has the key made right here.
 */

export const INVITE_PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SCRIPT = `
(function () {
  "use strict";
  var token = location.hash.slice(1), base = location.pathname.replace(/\\/invite\\/?$/, "");
  var byId = function (id) { return document.getElementById(id); };
  function show(id) { ["loading", "problem", "open", "done"].forEach(function (s) { byId(s).hidden = s !== id; }); }
  function problem(text) { byId("problem-text").textContent = text; show("problem"); }
  async function post(path, body) {
    var res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    var json = await res.json().catch(function () { return {}; });
    if (!res.ok) throw new Error(json.error || "The Hub answered " + res.status + ".");
    return json;
  }
  document.addEventListener("click", function (ev) {
    var button = ev.target.closest("[data-copy]");
    if (!button) return;
    navigator.clipboard.writeText(byId(button.dataset.copy).textContent).then(function () {
      button.textContent = "Copied";
      setTimeout(function () { button.textContent = "Copy"; }, 1600);
    });
  });
  byId("here").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    var button = byId("here-button");
    button.disabled = true;
    try {
      var made = await post("/api/invites/accept", { token: token, deviceName: byId("device").value.trim() });
      history.replaceState(null, "", location.pathname);
      byId("key").textContent = made.apiKey.key;
      byId("login").textContent = "helm hub login --url " + made.hubUrl + " --key " + made.apiKey.key;
      try { sessionStorage.setItem("helm-hub-key", made.apiKey.key); } catch (e) {}
      byId("dashboard").href = base + "/dashboard";
      show("done");
    } catch (e) { problem(e.message); }
  });
  var ua = navigator.userAgent;
  byId("device").value = /iPhone/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android phone" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows PC" : /Linux/.test(ua) ? "Linux PC" : "";
  byId("link").textContent = location.href;
  byId("cli").textContent = "helm hub login '" + location.href + "'";
  if (!token) return problem("This link is not complete. Copy all of it, with what comes after the #.");
  post("/api/invites/read", { token: token }).then(function (who) {
    byId("who").textContent = who.name === who.email ? who.email : who.name + " (" + who.email + ")";
    byId("until").textContent = new Date(who.expiresAt).toLocaleString();
    show("open");
  }, function (e) { problem(e.message); });
})();
`;

export const renderInvitePage = (): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Helm Hub invite</title>
<style>
  :root { color-scheme: dark; --bg: #0d0f14; --panel: #151821; --fg: #f3f4f6; --fg2: #9ca3af; --line: rgba(255,255,255,0.12); --accent: #93c5fd; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif; }
  main { max-width: 640px; margin: 0 auto; padding: 48px 16px; }
  h1 { font-size: 22px; margin: 0 0 8px; } h2 { font-size: 15px; margin: 24px 0 6px; }
  p { margin: 0 0 10px; color: var(--fg2); } strong { color: var(--fg); }
  .copy { display: flex; gap: 8px; align-items: center; padding: 8px 8px 8px 12px; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; }
  code { flex: 1; min-width: 0; overflow-wrap: anywhere; font: 12.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
  form { display: flex; flex-wrap: wrap; gap: 8px; }
  input { flex: 1 1 200px; font: inherit; color: var(--fg); background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 7px 12px; }
  button { font: inherit; font-size: 13px; color: var(--fg); background: transparent; border: 1px solid var(--line); border-radius: 8px; padding: 6px 12px; cursor: pointer; }
  a { color: var(--accent); }
</style>
</head>
<body>
<main>
  <section id="loading"><p>Loading…</p></section>
  <section id="problem" hidden><h1>This link does not work</h1><p id="problem-text" role="alert"></p></section>
  <section id="open" hidden>
    <h1>Sign in to Helm Hub</h1>
    <p>This link signs in one device of <strong id="who"></strong>. It works once, until <span id="until"></span>. Do it on the computer you want to use, and give the link to nobody.</p>
    <h2>In Helm</h2>
    <p>Open Settings, then Helm Hub, and paste this link.</p>
    <div class="copy"><code id="link"></code><button type="button" data-copy="link">Copy</button></div>
    <h2>In a terminal</h2>
    <div class="copy"><code id="cli"></code><button type="button" data-copy="cli">Copy</button></div>
    <h2>Or make a key here</h2>
    <p>For a phone, or for the Hub's dashboard in this browser.</p>
    <form id="here"><input id="device" aria-label="Name of this device" placeholder="Name of this device" maxlength="80" required><button id="here-button" type="submit">Make the key</button></form>
  </section>
  <section id="done" hidden>
    <h1>This is your key</h1>
    <p>It is shown only now. Your admin can't see it.</p>
    <div class="copy"><code id="key"></code><button type="button" data-copy="key">Copy</button></div>
    <h2>In a terminal</h2>
    <div class="copy"><code id="login"></code><button type="button" data-copy="login">Copy</button></div>
    <p style="margin-top:16px"><a id="dashboard" href="/dashboard">Open the dashboard</a></p>
  </section>
</main>
<script>${SCRIPT}</script>
</body>
</html>`;
