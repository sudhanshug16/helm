/**
 * Self-contained pages for Point & Ask (no React boot: they open in a frame or two):
 * - {@link POINT_OVERLAY_HTML}: the full-screen transparent pointing overlay (live highlight box,
 *   floating context chip, drag-to-select rectangle, hint pill).
 * - {@link POINT_POPOVER_HTML}: the floating composer pill that expands into the mini-chat popover.
 * - {@link buildDomHitScript}: the DOM hit-test run inside Helm tabs / the shell.
 *
 * Both pages talk to the main process only through `window.helmPoint` (`screen-point-preload.ts`).
 * All text is inserted with `textContent` / escaped HTML, never as raw markup.
 */

const BASE_CSS = `
  :root { color-scheme: dark; --bg: rgba(17,19,24,0.97); --bg2: rgba(255,255,255,0.06); --line: rgba(255,255,255,0.12);
    --fg: #f4f5f7; --fg2: rgba(244,245,247,0.72); --fg3: rgba(244,245,247,0.5); --accent: #3b82f6; --accent2: #60a5fa;
    --shadow: 0 18px 48px rgba(0,0,0,0.5), 0 2px 8px rgba(0,0,0,0.3); --bad: #f87171; --chip: rgba(15,17,23,0.94); }
  :root[data-theme="light"] { color-scheme: light; --bg: rgba(255,255,255,0.98); --bg2: rgba(15,23,42,0.05); --line: rgba(15,23,42,0.12);
    --fg: #0f172a; --fg2: rgba(15,23,42,0.72); --fg3: rgba(15,23,42,0.5); --shadow: 0 18px 48px rgba(15,23,42,0.22), 0 2px 8px rgba(15,23,42,0.12);
    --bad: #dc2626; --chip: rgba(255,255,255,0.97); }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; background: transparent; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", system-ui, sans-serif; font-size: 13px; color: var(--fg); }
`;

export const POINT_OVERLAY_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Helm Point &amp; Ask</title>
<style>${BASE_CSS}
  body { cursor: crosshair; user-select: none; -webkit-user-select: none; background: rgba(0,0,0,0.012); }
  body.anchored { cursor: default; background: transparent; }
  #box { position: fixed; display: none; pointer-events: none; border: 1.5px solid #3b82f6; background: rgba(59,130,246,0.12);
    border-radius: 6px; box-shadow: 0 0 0 1px rgba(59,130,246,0.25), 0 0 18px rgba(59,130,246,0.28);
    transition: left 90ms ease-out, top 90ms ease-out, width 90ms ease-out, height 90ms ease-out, opacity 140ms; }
  #box.drag { transition: none; border-style: solid; background: rgba(59,130,246,0.10); }
  body.anchored #box { opacity: 0.75; background: rgba(59,130,246,0.07); box-shadow: 0 0 0 1px rgba(59,130,246,0.18); }
  #chip { position: fixed; display: none; pointer-events: none; align-items: center; gap: 7px; max-width: 420px; height: 26px;
    padding: 0 10px 0 4px; border-radius: 999px; background: var(--chip); border: 1px solid var(--line); box-shadow: var(--shadow);
    font-size: 12px; white-space: nowrap; }
  #chip .ico { width: 18px; height: 18px; border-radius: 50%; background: #3b82f6; color: #fff; font-size: 10px; font-weight: 700;
    display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
  #chip .app { font-weight: 600; flex-shrink: 0; }
  #chip .snip { color: var(--fg2); overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  body.anchored #chip { display: none !important; }
  #banner { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 8px;
    height: 30px; padding: 0 12px; border-radius: 999px; background: var(--chip); border: 1px solid var(--line); box-shadow: var(--shadow);
    font-size: 12px; color: var(--fg2); pointer-events: none; }
  #banner b { color: var(--fg); font-weight: 600; }
  #banner kbd { font: inherit; font-size: 11px; padding: 1px 5px; border-radius: 4px; border: 1px solid var(--line); color: var(--fg2); }
  body.anchored #banner, body.anchored #hint { display: none !important; }
  #hint { position: fixed; bottom: 22px; left: 50%; transform: translateX(-50%); display: none; align-items: center; gap: 8px;
    height: 30px; padding: 0 6px 0 12px; border-radius: 999px; background: var(--chip); border: 1px solid var(--line); box-shadow: var(--shadow);
    font-size: 12px; color: var(--fg2); cursor: default; }
  #hint button { height: 22px; padding: 0 9px; border-radius: 999px; border: 0; background: #3b82f6; color: #fff; font: inherit;
    font-size: 11px; font-weight: 600; cursor: pointer; }
  #hint button:hover { background: #2563eb; }
</style>
</head>
<body>
  <div id="box"></div>
  <div id="chip"><span class="ico" id="chipIco">H</span><span class="app" id="chipApp"></span><span class="snip" id="chipSnip"></span></div>
  <div id="banner"><b>Point &amp; Ask</b><span>Click anything · drag to select a region</span><kbd>esc</kbd></div>
  <div id="hint"><span id="hintText"></span><button id="hintBtn" type="button">Enable Accessibility</button></div>
<script>
(function () {
  var api = window.helmPoint;
  var box = document.getElementById("box");
  var chip = document.getElementById("chip");
  var chipIco = document.getElementById("chipIco");
  var chipApp = document.getElementById("chipApp");
  var chipSnip = document.getElementById("chipSnip");
  var hint = document.getElementById("hint");
  var hintText = document.getElementById("hintText");
  var hintBtn = document.getElementById("hintBtn");
  var mode = "pointing";
  var current = null;
  var last = null;
  var inflight = false;
  var again = false;
  var down = null;
  var dragging = false;
  var DRAG = 8;

  function place(el, r) {
    el.style.left = Math.round(r.x) + "px"; el.style.top = Math.round(r.y) + "px";
    el.style.width = Math.max(2, Math.round(r.width)) + "px"; el.style.height = Math.max(2, Math.round(r.height)) + "px";
  }
  function showChip(r, app, snippet) {
    chipIco.textContent = (app || "?").trim().charAt(0).toUpperCase() || "?";
    chipApp.textContent = app || "";
    chipSnip.textContent = snippet ? "\\u00b7  \\u201c" + snippet + "\\u201d" : "";
    chip.style.display = "inline-flex";
    var w = chip.offsetWidth, h = chip.offsetHeight;
    var x = Math.min(Math.max(4, r.x), window.innerWidth - w - 4);
    var y = r.y - h - 6;
    if (y < 4) y = Math.min(r.y + r.height + 6, window.innerHeight - h - 4);
    if (y < 4) y = r.y + 6;
    chip.style.left = Math.round(x) + "px"; chip.style.top = Math.round(y) + "px";
  }
  function clearTarget() { current = null; box.style.display = "none"; chip.style.display = "none"; }
  function setHint(kind) {
    if (kind === "accessibility") {
      hintText.textContent = "Drag to select region \\u00b7 Enable Accessibility for element snapping";
      hintBtn.style.display = ""; hint.style.display = "flex";
    } else if (kind === "region-only") {
      hintText.textContent = "Drag to select a region"; hintBtn.style.display = "none"; hint.style.display = "flex";
    } else { hint.style.display = "none"; }
  }
  function apply(res) {
    if (!res) { clearTarget(); return; }
    setHint(res.hint);
    if (!res.local || res.token === undefined) { clearTarget(); return; }
    current = res;
    box.classList.remove("drag");
    box.style.display = "block";
    place(box, res.local);
    showChip(res.local, res.appLabel, res.snippet);
  }
  function query() {
    if (!last || mode !== "pointing" || dragging) return;
    if (inflight) { again = true; return; }
    inflight = true;
    var p = last;
    api.invoke("hit", { x: p.x, y: p.y }).then(function (res) {
      inflight = false;
      if (mode === "pointing" && !dragging) apply(res);
      if (again) { again = false; query(); }
    }, function () { inflight = false; if (again) { again = false; query(); } });
  }
  function dragRect(a, b) {
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
  }
  document.addEventListener("mousemove", function (e) {
    if (mode !== "pointing") return;
    last = { x: e.clientX, y: e.clientY };
    if (down) {
      if (!dragging && Math.hypot(last.x - down.x, last.y - down.y) > DRAG) { dragging = true; chip.style.display = "none"; }
      if (dragging) { box.classList.add("drag"); box.style.display = "block"; place(box, dragRect(down, last)); return; }
    }
    query();
  });
  document.addEventListener("mousedown", function (e) {
    if (mode !== "pointing" || e.button !== 0 || e.target === hintBtn) return;
    e.preventDefault();
    down = { x: e.clientX, y: e.clientY }; dragging = false;
  });
  document.addEventListener("mouseup", function (e) {
    if (mode !== "pointing" || !down) return;
    var start = down; down = null;
    if (dragging) {
      dragging = false;
      var r = dragRect(start, { x: e.clientX, y: e.clientY });
      if (r.width >= 4 && r.height >= 4) { api.invoke("select-region", { rect: r }); return; }
      clearTarget(); return;
    }
    if (current && current.token !== undefined) api.invoke("select", { token: current.token });
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") { e.preventDefault(); api.invoke("cancel", {}); }
  });
  document.addEventListener("contextmenu", function (e) { e.preventDefault(); api.invoke("cancel", {}); });
  hintBtn.addEventListener("click", function (e) { e.preventDefault(); e.stopPropagation(); api.invoke("open-accessibility", {}); });
  api.onState(function (state) {
    document.documentElement.setAttribute("data-theme", state.theme === "light" ? "light" : "dark");
    mode = state.mode;
    document.body.classList.toggle("anchored", mode === "anchored");
    if (mode === "anchored" && state.anchor) {
      box.classList.remove("drag"); box.style.display = "block"; place(box, state.anchor); chip.style.display = "none";
    }
  });
  window.focus();
})();
</script>
</body>
</html>`;

export const POINT_POPOVER_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Helm Point &amp; Ask</title>
<style>${BASE_CSS}
  body { padding: 8px; }
  #card { width: 100%; height: 100%; display: flex; flex-direction: column; background: var(--bg); border: 1px solid var(--line);
    border-radius: 14px; box-shadow: var(--shadow); overflow: hidden; }
  header { display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 6px 0 10px; flex-shrink: 0; -webkit-app-region: drag;
    border-bottom: 1px solid var(--line); }
  body.compose header { display: none; }
  header .title { font-size: 12px; font-weight: 600; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  header .title span { color: var(--fg3); font-weight: 500; }
  header button, .icon-btn { -webkit-app-region: no-drag; height: 24px; min-width: 24px; padding: 0 7px; border-radius: 6px; border: 0;
    background: transparent; color: var(--fg2); font: inherit; font-size: 11px; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; }
  header button:hover, .icon-btn:hover { background: var(--bg2); color: var(--fg); }
  #attach { display: flex; align-items: center; gap: 8px; padding: 8px 10px 0; flex-shrink: 0; min-width: 0; }
  #attach .pill { display: inline-flex; align-items: center; gap: 6px; height: 26px; max-width: 100%; padding: 0 9px 0 3px; border-radius: 8px;
    background: var(--bg2); border: 1px solid var(--line); font-size: 11.5px; min-width: 0; }
  #attach img { height: 20px; max-width: 44px; border-radius: 4px; object-fit: cover; border: 1px solid var(--line); flex-shrink: 0; }
  #attach .ico { width: 20px; height: 20px; border-radius: 5px; background: #3b82f6; color: #fff; font-size: 10px; font-weight: 700;
    display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
  #attach .app { font-weight: 600; flex-shrink: 0; }
  #attach .snip { color: var(--fg2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  #log { flex: 1; min-height: 0; overflow-y: auto; padding: 8px 12px; display: none; flex-direction: column; gap: 10px; -webkit-user-select: text; user-select: text; }
  body.chat #log { display: flex; }
  .msg { font-size: 12.5px; line-height: 1.5; white-space: pre-wrap; word-wrap: break-word; overflow-wrap: anywhere; }
  .msg.owner { align-self: flex-end; max-width: 85%; padding: 6px 10px; border-radius: 10px 10px 3px 10px; background: rgba(59,130,246,0.16);
    border: 1px solid rgba(59,130,246,0.3); }
  .msg.agent { align-self: stretch; color: var(--fg); }
  .msg code { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 11.5px; padding: 1px 4px; border-radius: 4px; background: var(--bg2); }
  .msg pre { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 11.5px; padding: 8px; border-radius: 8px; background: var(--bg2);
    border: 1px solid var(--line); overflow-x: auto; white-space: pre; margin: 4px 0; }
  .caret::after { content: ""; display: inline-block; width: 6px; height: 12px; margin-left: 2px; vertical-align: -2px; background: var(--accent2);
    animation: blink 1s steps(2) infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  #status { display: none; align-items: center; gap: 7px; padding: 0 12px 6px; font-size: 11.5px; color: var(--fg3); flex-shrink: 0; }
  body.chat #status.on { display: flex; }
  #status.err { color: var(--bad); }
  .spin { width: 10px; height: 10px; border-radius: 50%; border: 1.5px solid var(--line); border-top-color: var(--accent2); animation: spin .7s linear infinite; flex-shrink: 0; }
  #status.err .spin, #status.idle .spin { display: none; }
  @keyframes spin { to { transform: rotate(360deg); } }
  form { display: flex; align-items: flex-end; gap: 6px; padding: 8px; flex-shrink: 0; }
  body.chat form { border-top: 1px solid var(--line); }
  textarea { flex: 1; min-width: 0; resize: none; height: 32px; max-height: 96px; padding: 7px 10px; border-radius: 9px; border: 1px solid var(--line);
    background: var(--bg2); color: var(--fg); font: inherit; font-size: 13px; line-height: 18px; outline: none; overflow-y: hidden; }
  textarea:focus { border-color: rgba(59,130,246,0.65); box-shadow: 0 0 0 3px rgba(59,130,246,0.18); }
  select { -webkit-app-region: no-drag; height: 32px; max-width: 120px; padding: 0 6px; border-radius: 9px; border: 1px solid var(--line);
    background: var(--bg2); color: var(--fg2); font: inherit; font-size: 11.5px; outline: none; }
  body.chat select { display: none; }
  #mic, #send { height: 32px; width: 32px; border-radius: 9px; border: 0; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
  #mic { background: var(--bg2); color: var(--fg2); border: 1px solid var(--line); }
  #mic:hover { color: var(--fg); }
  #mic.live { color: #fff; background: #ef4444; border-color: #ef4444; }
  #send { background: #3b82f6; color: #fff; font-size: 15px; font-weight: 700; }
  #send:disabled { opacity: 0.45; cursor: default; }
  #compose-close { align-self: center; }
  body.chat #compose-close { display: none; }
  #err { display: none; padding: 0 12px 6px; color: var(--bad); font-size: 11.5px; }
</style>
</head>
<body class="compose">
<div id="card">
  <header>
    <div class="title" id="title">Point &amp; Ask</div>
    <button type="button" id="copy" title="Copy the last answer">Copy</button>
    <button type="button" id="open" title="Open this thread in Helm">Open in Helm</button>
    <button type="button" id="close" title="Close (Esc)" aria-label="Close">✕</button>
  </header>
  <div id="attach"><span class="pill"><span class="ico" id="ico">H</span><img id="thumb" alt="" style="display:none" /><span class="app" id="app"></span><span class="snip" id="snip"></span></span></div>
  <div id="log" aria-live="polite"></div>
  <div id="status"><span class="spin"></span><span id="statusText"></span></div>
  <div id="err"></div>
  <form id="form">
    <button type="button" id="mic" title="Dictate" aria-label="Dictate" style="display:none">\u{1F399}︎</button>
    <textarea id="input" rows="1" placeholder="Ask Helm…" spellcheck="true"></textarea>
    <select id="agent" aria-label="Agent"></select>
    <button type="submit" id="send" title="Send (Enter)" aria-label="Send" disabled>↑</button>
    <button type="button" class="icon-btn" id="compose-close" title="Cancel (Esc)" aria-label="Cancel">✕</button>
  </form>
</div>
<script>
(function () {
  var api = window.helmPoint;
  var $ = function (id) { return document.getElementById(id); };
  var input = $("input"), send = $("send"), agent = $("agent"), log = $("log"), mic = $("mic");
  var state = null;
  var lastInsert = 0;
  var lastAgentText = "";
  var sending = false;

  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function md(text) {
    var parts = String(text).split("\`\`\`");
    return parts.map(function (part, i) {
      if (i % 2 === 1) return "<pre>" + esc(part.replace(/^[a-zA-Z0-9_-]*\\n/, "")) + "</pre>";
      return esc(part).replace(/\`([^\`\\n]+)\`/g, "<code>$1</code>").replace(/\\*\\*([^*\\n]+)\\*\\*/g, "<b>$1</b>");
    }).join("");
  }
  function autosize() {
    input.style.height = "32px";
    input.style.height = Math.min(96, input.scrollHeight + 2) + "px";
    input.style.overflowY = input.scrollHeight + 2 > 96 ? "auto" : "hidden";
  }
  function refreshSend() { send.disabled = sending || !input.value.trim(); }
  function render(s) {
    state = s;
    document.documentElement.setAttribute("data-theme", s.theme === "light" ? "light" : "dark");
    document.body.className = s.phase;
    $("ico").textContent = (s.appLabel || "?").charAt(0).toUpperCase();
    $("app").textContent = s.appLabel || "";
    $("snip").textContent = s.kind === "region" ? "Region screenshot" : (s.snippet ? "\\u201c" + s.snippet + "\\u201d" : "");
    var thumb = $("thumb");
    if (s.thumb) { thumb.src = s.thumb; thumb.style.display = ""; $("ico").style.display = "none"; }
    else { thumb.style.display = "none"; $("ico").style.display = ""; }
    mic.style.display = s.dictationAvailable ? "" : "none";
    if (agent.options.length !== s.agents.length) {
      agent.innerHTML = "";
      s.agents.forEach(function (a) { var o = document.createElement("option"); o.value = a.id; o.textContent = a.name; agent.appendChild(o); });
    }
    agent.style.display = s.agents.length > 1 && s.phase === "compose" ? "" : "none";
    if (s.agentRoleId) agent.value = s.agentRoleId;
    if (s.insert && s.insert.id !== lastInsert) {
      lastInsert = s.insert.id;
      mic.classList.remove("live");
      input.value = (input.value ? input.value.replace(/\\s*$/, " ") : "") + s.insert.text;
      autosize(); input.focus();
    }
    var err = $("err");
    err.textContent = s.error || ""; err.style.display = s.error ? "block" : "none";
    var chat = s.chat;
    if (chat) {
      $("title").innerHTML = esc(chat.agentName || "Helm") + " <span>\\u00b7 " + esc(s.summary || "") + "</span>";
      var atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
      log.innerHTML = "";
      lastAgentText = "";
      chat.messages.forEach(function (m) {
        var div = document.createElement("div");
        div.className = "msg " + m.role + (m.streaming ? " caret" : "");
        div.innerHTML = md(m.text);
        log.appendChild(div);
        if (m.role === "agent" && m.text) lastAgentText = m.text;
      });
      if (atBottom || sending) log.scrollTop = log.scrollHeight;
      var status = $("status");
      var busy = chat.phase === "sending" || chat.phase === "working";
      status.className = "on" + (chat.phase === "error" ? " err" : busy ? "" : " idle");
      if (chat.phase === "done" && !chat.status) status.className = "";
      $("statusText").textContent = chat.phase === "error" ? (chat.error || "Something went wrong") : (chat.status || (busy ? "Thinking\\u2026" : ""));
      sending = chat.phase === "sending";
      $("copy").disabled = !lastAgentText;
      $("open").disabled = !chat.threadId;
    }
    refreshSend();
  }
  function submit() {
    var text = input.value.trim();
    if (!text || sending) return;
    sending = true; refreshSend();
    api.invoke("send", { text: text, agentRoleId: agent.value || undefined }).then(function (res) {
      if (res && res.ok) { input.value = ""; autosize(); }
      else sending = false;
      refreshSend();
    }, function () { sending = false; refreshSend(); });
  }
  $("form").addEventListener("submit", function (e) { e.preventDefault(); submit(); });
  input.addEventListener("input", function () { autosize(); refreshSend(); });
  input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") { e.preventDefault(); api.invoke("close", {}); }
  });
  $("close").addEventListener("click", function () { api.invoke("close", {}); });
  $("compose-close").addEventListener("click", function () { api.invoke("close", {}); });
  $("open").addEventListener("click", function () { api.invoke("open-thread", {}); });
  $("copy").addEventListener("click", function () {
    if (!lastAgentText) return;
    api.invoke("copy", { text: lastAgentText }).then(function () {
      var b = $("copy"); b.textContent = "Copied"; setTimeout(function () { b.textContent = "Copy"; }, 1200);
    });
  });
  mic.addEventListener("click", function () { mic.classList.toggle("live"); api.invoke("dictate", {}); input.focus(); });
  agent.addEventListener("change", function () { input.focus(); });
  api.onState(render);
  setTimeout(function () { input.focus(); }, 0);
  window.addEventListener("focus", function () { input.focus(); });
})();
</script>
</body>
</html>`;

/** Upper bound for text the DOM hit-test returns (matches the AX helper's context cap). */
export const DOM_CONTEXT_MAX = 4000;

/**
 * DOM hit-test for Helm tabs / the shell, run via `executeJavaScript(InIsolatedWorld)`. `x` / `y`
 * are CSS px inside the page viewport. Resolves to `null` or
 * `{ rect, role, title, snippet, contextText, docTitle, url }` (rect in viewport CSS px).
 * Password fields never contribute their value.
 */
export function buildDomHitScript(x: number, y: number): string {
  const px = Number.isFinite(x) ? Math.round(x) : -1;
  const py = Number.isFinite(y) ? Math.round(y) : -1;
  return `(() => {
  const X = ${px}, Y = ${py}, MAX = ${DOM_CONTEXT_MAX};
  if (X < 0 || Y < 0) return null;
  let doc = document, el = document.elementFromPoint(X, Y), offX = 0, offY = 0;
  for (let i = 0; i < 4 && el && (el.tagName === "IFRAME" || el.tagName === "FRAME"); i++) {
    try {
      const r = el.getBoundingClientRect(); const d = el.contentDocument; if (!d) break;
      offX += r.left + el.clientLeft; offY += r.top + el.clientTop; doc = d; el = d.elementFromPoint(X - offX, Y - offY);
    } catch { break; }
  }
  if (!el || el === doc.documentElement || el === doc.body) return null;
  const vw = innerWidth || 1, vh = innerHeight || 1, VA = vw * vh;
  const flat = (s) => String(s || "").replace(/\\s+/g, " ").trim();
  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  const isSecret = (n) => n && n.tagName === "INPUT" && /^(password|hidden)$/i.test(n.type || "");
  const textOf = (n) => {
    if (!n) return "";
    if (n.tagName === "INPUT" || n.tagName === "TEXTAREA" || n.tagName === "SELECT") return isSecret(n) ? "" : flat(n.value || n.placeholder || "");
    if (n.tagName === "IMG") return flat(n.alt || n.title || "");
    return flat(n.innerText !== undefined ? n.innerText : n.textContent);
  };
  const roleOf = (n) => (n.getAttribute && n.getAttribute("role") || "").toLowerCase();
  const INTERACTIVE = /^(BUTTON|A|INPUT|TEXTAREA|SELECT|SUMMARY|LABEL|IMG|VIDEO|CANVAS|svg)$/;
  const INTERACTIVE_ROLE = /^(button|link|checkbox|radio|tab|menuitem|option|switch|textbox|combobox|img|slider)$/;
  const SEMANTIC = /^(TR|LI|ARTICLE|DT|DD|FIGURE|BLOCKQUOTE|PRE)$/;
  const SEMANTIC_ROLE = /^(row|listitem|article|gridcell|cell|treeitem|dialog|region|log|alert|status|heading)$/;
  const BLOCK = /^(P|H[1-6]|TD|TH|SECTION|CODE|TABLE|FORM|NAV|ASIDE|HEADER|FOOTER|MAIN|UL|OL|DIV|SPAN)$/;
  let pick = null, n = el;
  for (let i = 0; n && n !== doc.body && i < 14; i++, n = n.parentElement) {
    const r = n.getBoundingClientRect(); const area = r.width * r.height;
    if (area > VA * 0.6) break;
    if (r.width < 14 || r.height < 10) continue;
    const role = roleOf(n);
    if (INTERACTIVE.test(n.tagName) || INTERACTIVE_ROLE.test(role)) { pick = n; break; }
    if ((SEMANTIC.test(n.tagName) || SEMANTIC_ROLE.test(role) || n.hasAttribute("data-qa") && /message|item|row/i.test(n.getAttribute("data-qa"))) && area < VA * 0.3) { pick = n; break; }
    if (!pick && BLOCK.test(n.tagName) && textOf(n)) pick = n;
  }
  pick = pick || el;
  const r = pick.getBoundingClientRect();
  const lines = [];
  let used = 0;
  const add = (s) => { if (!s || used >= MAX) return; const piece = clip(s, MAX - used); lines.push(piece); used += piece.length + 1; };
  const sel = flat(doc.getSelection && doc.getSelection().toString());
  if (sel) add("Selected text: " + clip(sel, 1200));
  const own = pick.innerText !== undefined && !/^(INPUT|TEXTAREA|SELECT)$/.test(pick.tagName) ? String(pick.innerText || "").trim() : textOf(pick);
  if (own) add("Element text:\\n" + clip(own.replace(/\\n{3,}/g, "\\n\\n"), 1800));
  const table = pick.closest && pick.closest("table");
  if (table) {
    const heads = Array.from(table.querySelectorAll("thead th, tr:first-child th")).slice(0, 20).map(textOf).filter(Boolean);
    if (heads.length) add("Table columns: " + heads.join(" | "));
  }
  const near = (start, dir) => { const out = []; let s = start; for (let k = 0; s && k < 3; k++) { s = dir < 0 ? s.previousElementSibling : s.nextElementSibling; const t = s && textOf(s); if (t) out.push(clip(t, 240)); } return out; };
  const before = near(pick, -1), after = near(pick, 1);
  if (before.length) add("Before: " + before.reverse().join(" · "));
  if (after.length) add("After: " + after.join(" · "));
  let anc = pick.parentElement;
  for (let k = 0; anc && anc !== doc.body && k < 6; k++, anc = anc.parentElement) {
    const label = anc.getAttribute("aria-label") || anc.getAttribute("title");
    if (label) { add("Inside: " + clip(flat(label), 200)); break; }
  }
  const role = roleOf(pick) || pick.tagName.toLowerCase();
  const title = flat(pick.getAttribute("aria-label") || pick.getAttribute("title") || pick.getAttribute("alt") || "");
  const snippet = clip(title || flat(own).slice(0, 200) || role, 90);
  return {
    rect: { x: r.left + offX, y: r.top + offY, width: r.width, height: r.height },
    role, title: clip(title, 200), snippet, contextText: lines.join("\\n"), docTitle: clip(flat(document.title), 300), url: String(location.href).slice(0, 2000),
  };
})()`;
}
