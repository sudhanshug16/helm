import { safeImageSrc } from "@helm/protocol";
import { RELEASES_PAGE, type System } from "./downloads";

/**
 * What an invite link opens (`/join#<token>`). Opening it changes nothing, so a chat app that previews the link does not use
 * it up. The Hub never sees the token here: the page's own script asks who the link is for, and gives it to Helm.
 */
export const JOIN_PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const esc = (text: string): string => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const button = (href: string, text: string) => `<a class="btn btn-secondary" href="${href}">${text}</a>`;
const copy = (id: string) => `<div class="copy"><code id="${id}"></code><button type="button" data-copy="${id}">Copy</button></div>`;

function getHelm(system: System): string {
  const all = `<a href="${RELEASES_PAGE}">All downloads</a>`;
  switch (system) {
    case "mac": return `${button("download/mac", "Download for Mac")}<p class="small">For Macs with an Apple chip and macOS 15 or newer. ${all}</p>`;
    case "linux": return `${button("download/linux", "Download for Linux")}<p class="small"><a href="download/deb">Debian and Ubuntu package</a> (installs GTK4 &amp; system libraries automatically) · ${all}</p><p class="small">On a computer without a screen, run:</p>${copy("cli")}`;
    case "linux-arm64": return `${button("download/linux-arm64", "Download for Linux (ARM64)")}<p class="small"><a href="download/deb-arm64">Debian and Ubuntu package</a> (installs GTK4 &amp; system libraries automatically) · ${all}</p><p class="small">On a computer without a screen, run:</p>${copy("cli")}`;
    case "windows": return `${button("download/windows", "Download for Windows")}<p class="small">Windows 10 (2004+) or Windows 11, per-user installer (no administrator rights needed). <a href="download/windows-zip">Portable ZIP</a> · ${all}</p><p class="small">If Windows SmartScreen warns about an unrecognized app, click <strong>More info</strong> and then <strong>Run anyway</strong>.</p><p class="small">From PowerShell or Command Prompt:</p>${copy("cli")}`;
    case "android": return `${button("download/android", "Download for Android")}<p class="small">Android asks once if this browser may install apps.</p>`;
    case "iphone": return `<p>There is no Helm download for iPhone and iPad yet. Open this link on your computer instead.</p>`;
    default: return `<p>There is no Helm app for this system yet, only its command line. ${all}</p>${copy("cli")}`;
  }
}

const SCRIPT = `
(function () {
  "use strict";
  var token = location.hash.slice(1), base = location.pathname.replace(/\\/join\\/?$/, "");
  var byId = function (id) { return document.getElementById(id); };
  var say = function (id, text) { var el = byId(id); if (el) el.textContent = text; };
  function show(id) { ["loading", "problem", "open", "done"].forEach(function (s) { byId(s).hidden = s !== id; }); }
  function problem(text) { say("problem-text", text); show("problem"); }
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
    byId("here-button").disabled = true;
    try {
      var made = await post("/api/invites/accept", { token: token, deviceName: byId("device").value.trim() });
      history.replaceState(null, "", location.pathname);
      say("key", made.apiKey.key);
      try { sessionStorage.setItem("helm-hub-key", made.apiKey.key); } catch (e) {}
      show("done");
    } catch (e) { problem(e.message); }
  });
  if (!token) return problem("This link is not complete. Copy all of it, with what comes after the #.");
  say("link", location.href);
  say("cli", byId("cli") && byId("cli").dataset.program + ' hub login "' + location.href + '"');
  byId("helm").href = "helm://join?link=" + encodeURIComponent(location.href);
  post("/api/invites/read", { token: token }).then(function (who) {
    say("who", who.name && who.name !== who.email ? who.name + " (" + who.email + ")" : who.email);
    say("until", new Date(who.expiresAt).toLocaleString());
    show("open");
  }, function (e) { problem(e.message); });
})();
`;

/** `hubName`: shown to whoever joins. `system`: the one the reader's browser runs on. */
export function renderJoinPage(hubName: string, system: System, hubIcon = ""): string {
  const name = esc(hubName);
  const icon = hubIcon.trim();
  const safeImg = safeImageSrc(icon);
  const iconHtml = !icon
    ? ""
    : safeImg
      ? `<img class="co-pic" alt="" src="${esc(safeImg)}">`
      : `<span class="co-mark" aria-hidden="true">${esc(icon)}</span>`;
  // Helm's Windows installer adds `helm` (shim to `helmd.exe`) to user PATH.
  const get = getHelm(system).replace('<code id="cli">', '<code id="cli" data-program="helm">');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Join ${name} on Helm</title><style>
:root { color-scheme: light dark; --bg: #f6f7f9; --card: #fff; --line: #e2e6ee; --text: #0e1015; --soft: #4b5160; --main: #15171d; --on-main: #fff; }
@media (prefers-color-scheme: dark) { :root { --bg: #090a0d; --card: #13161d; --line: #2a303a; --text: #f3f4f6; --soft: #a5acb9; --main: #e5e7eb; --on-main: #0b0c10; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; background: var(--bg); color: var(--text); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", system-ui, sans-serif; }
main { width: 100%; max-width: 480px; padding: 28px; background: var(--card); border: 1px solid var(--line); border-radius: 16px; overflow-wrap: anywhere; }
.co-head { display: flex; align-items: center; gap: 12px; margin-bottom: 6px; }
.co-pic { width: 38px; height: 38px; border-radius: 10px; object-fit: cover; border: 1px solid var(--line); flex-shrink: 0; }
.co-mark { width: 38px; height: 38px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; background: var(--bg); border: 1px solid var(--line); font-size: 20px; flex-shrink: 0; }
h1 { margin: 0; font-size: 22px; line-height: 1.25; } h2 { margin: 0 0 10px; font-size: 16px; } p { margin: 0 0 10px; }
ol { margin: 22px 0; padding-left: 22px; display: grid; gap: 22px; } li::marker { color: var(--soft); font-weight: 600; }
.small { margin: 10px 0; font-size: 13px; color: var(--soft); } a { color: inherit; } summary { display: inline-flex; align-items: center; min-height: 32px; cursor: pointer; }
.btn { display: flex; align-items: center; justify-content: center; min-height: 44px; background: var(--main); color: var(--on-main); padding: 10px 16px; border-radius: 10px; border: 1px solid var(--main); text-align: center; text-decoration: none; font-weight: 600; }
.btn.btn-secondary { background: var(--bg); color: var(--text); border-color: var(--line); }
.copy { display: flex; gap: 8px; align-items: center; padding: 6px 6px 6px 12px; border: 1px solid var(--line); border-radius: 10px; }
code { flex: 1; min-width: 0; font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
form { display: flex; flex-wrap: wrap; gap: 8px; }
input, button { font: inherit; font-size: 14px; color: inherit; background: transparent; border: 1px solid var(--line); border-radius: 8px; min-height: 36px; padding: 6px 12px; }
input { flex: 1 1 180px; min-width: 0; } button { cursor: pointer; }
@media (max-width: 640px) {
  main { padding: 20px; }
  input, button, summary { min-height: 44px; }
  .small a { display: inline-flex; align-items: center; min-height: 44px; }
}
:focus-visible { outline: 3px solid #38bdf8; outline-offset: 2px; }
</style></head><body><main>
<section id="loading"><noscript>This page needs JavaScript. Or paste the link in Helm, under Settings › Company.</noscript></section>
<section id="problem" hidden><h1>This link does not work</h1><p id="problem-text" role="alert"></p></section>
<section id="open" hidden>
<div class="co-head">${iconHtml}<h1>Join ${name}</h1></div>
<p>This link signs in one device of <strong id="who"></strong>.</p>
<ol><li><h2>Get Helm</h2>${get}</li>
<li><h2>Open Helm and join</h2><a class="btn" id="helm">Open Helm</a><p class="small">Nothing happens? Install and open Helm once, then come back here. Or paste this link in Helm, under Settings › Company:</p>${copy("link")}</li></ol>
<p class="small">The link works once, until <span id="until"></span>. Do not share it.</p>
<details class="small"><summary>Only the Hub's dashboard, in this browser</summary>
<p class="small">This uses the link up. You can add Helm on your computer and phone from the dashboard.</p>
<form id="here"><input id="device" aria-label="Name of this browser" value="Browser" maxlength="80" required><button id="here-button" type="submit">Sign in here</button></form></details>
</section>
<section id="done" hidden>
<h1>You are signed in</h1>
<p>This is the key of this browser. It is shown only now, and your admin can't see it. Keep it to sign in here again.</p>
${copy("key")}
<p class="small"><a id="dashboard" href="dashboard">Open the dashboard</a></p>
</section>
</main><script>${SCRIPT}</script></body></html>`;
}
