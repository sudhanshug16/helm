/**
 * Electron-free HTML for Helm's floating browser chrome overlays (Omnibox suggestions, Find card,
 * agent status pill). One static document per overlay `WebContentsView`; it renders whatever
 * {@link OverlayState} the main process sends through `overlay-preload.ts` and reports user
 * actions back with `helmOverlay.send(...)`. All untrusted strings go through `textContent`.
 */
import { OMNIBOX_LIST_PAD, OMNIBOX_ROW_HEIGHT, OMNIBOX_TOP_PAD, OVERLAY_SHADOW_PAD } from "../src/lib/browser-overlays";

const ICONS: Record<string, string> = {
  search: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z"/></svg>',
  history: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  globe: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
  up: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18 15-6-6-6 6"/></svg>',
  down: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
  close: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  hand: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8a8 8 0 0 0 16 0v-2a2 2 0 0 0-4 0"/></svg>',
  bot: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="2"/><path d="M12 8V4H8M2 14h2M20 14h2M9 13v2M15 13v2"/></svg>',
  play: '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M7 4v16l13-8z"/></svg>',
};

/** Overlay document (also used by tests to check it never interpolates untrusted text into markup). */
export function buildChromeOverlayHtml(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" />
<style>
  :root {
    --raised: #171a22; --line: rgb(255 255 255 / 0.07); --line2: rgb(255 255 255 / 0.12); --fg: #f3f4f6; --fg2: #9ba1ae; --fg3: #5f6675;
    --hover: #1a1e27; --active: #20242e; --field: rgb(255 255 255 / 0.035); --info: #38bdf8; --info-soft: rgb(56 189 248 / 0.1);
    --warn: #fbbf24; --warn-soft: rgb(251 191 36 / 0.1); --bad: #fb7185;
    --shadow: 0 0 0 1px rgb(255 255 255 / 0.06), 0 6px 18px -4px rgb(0 0 0 / 0.55);
  }
  :root.light { --shadow: 0 0 0 1px rgb(15 17 22 / 0.06), 0 6px 18px -6px rgb(15 17 22 / 0.22); }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: transparent; }
  body {
    padding: ${OVERLAY_SHADOW_PAD}px; color: var(--fg); user-select: none; -webkit-font-smoothing: antialiased;
    font: 12px/1.35 Inter, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
  }
  body[data-kind="omnibox"] { padding-top: ${OMNIBOX_TOP_PAD}px; }
  .card {
    width: 100%; height: 100%; overflow: hidden; border-radius: 10px; border: 1px solid var(--line2);
    background: var(--raised); box-shadow: var(--shadow);
  }
  .hidden { display: none !important; }
  .mono { font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace; }
  button { font: inherit; color: inherit; background: none; border: 0; cursor: default; display: inline-flex; align-items: center; justify-content: center; }
  svg { flex-shrink: 0; display: block; }

  /* Omnibox suggestions */
  #omnibox { padding: ${OMNIBOX_LIST_PAD}px; }
  .row { display: flex; align-items: center; gap: 8px; height: ${OMNIBOX_ROW_HEIGHT}px; padding: 0 8px; border-radius: 6px; color: var(--fg2); }
  .row:hover { background: var(--hover); color: var(--fg); }
  .row.sel { background: var(--active); color: var(--fg); }
  .row .ic { color: var(--fg3); display: flex; }
  .row .ic.bookmark { color: var(--warn); }
  .row .title { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 55%; flex-shrink: 0; }
  .row .url { flex: 1; min-width: 0; font-size: 11px; color: var(--fg3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .row .chip { flex-shrink: 0; border-radius: 4px; padding: 1px 6px; font-size: 10px; font-weight: 500; background: var(--info-soft); color: var(--info); }

  /* Find card */
  #find { display: flex; align-items: center; gap: 6px; padding: 0 6px 0 10px; }
  #find .ic { color: var(--fg3); display: flex; }
  #find input {
    flex: 1; min-width: 0; height: 26px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--line2); outline: none;
    background: var(--field); color: var(--fg); font: inherit; user-select: text;
  }
  #find input:focus { border-color: var(--info); }
  #find .count { font-size: 11px; color: var(--fg3); font-variant-numeric: tabular-nums; white-space: nowrap; }
  #find .count.none { color: var(--bad); }
  .ib { width: 26px; height: 26px; border-radius: 6px; color: var(--fg2); }
  .ib:hover:not(:disabled) { background: var(--hover); color: var(--fg); }
  .ib:disabled { opacity: 0.4; }
  .ib.on { background: var(--active); color: var(--fg); }
  .ib.aa { width: auto; padding: 0 6px; font-size: 11px; }
  .sep { width: 1px; height: 16px; background: var(--line2); }

  /* Agent / takeover status pill */
  #status { display: flex; align-items: center; gap: 8px; padding: 0 6px 0 12px; border-radius: 999px; }
  #status.agent { border-color: color-mix(in srgb, var(--info) 35%, transparent); }
  #status.paused { border-color: color-mix(in srgb, var(--warn) 40%, transparent); }
  #status .ic { display: flex; }
  #status.agent .ic { color: var(--info); }
  #status.paused .ic { color: var(--warn); }
  #status .text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #status button { gap: 5px; height: 24px; padding: 0 10px; border-radius: 999px; font-weight: 500; background: var(--active); }
  #status button:hover:not(:disabled) { background: var(--hover); }
  #status button:disabled { opacity: 0.5; }
</style>
</head>
<body>
<div id="omnibox" class="card hidden" role="listbox" aria-label="Address suggestions"></div>
<div id="find" class="card hidden" role="search" aria-label="Find in page">
  <span class="ic">${ICONS.search}</span>
  <input id="find-input" aria-label="Find in page" placeholder="Find in page…" spellcheck="false" autocomplete="off" />
  <span id="find-count" class="count"></span>
  <button id="find-case" class="ib aa mono" title="Match case" aria-pressed="false">Aa</button>
  <span class="sep"></span>
  <button id="find-prev" class="ib" aria-label="Previous match">${ICONS.up}</button>
  <button id="find-next" class="ib" aria-label="Next match">${ICONS.down}</button>
  <button id="find-close" class="ib" aria-label="Close find" title="Close find (Esc)">${ICONS.close}</button>
</div>
<div id="status" class="card hidden" role="status">
  <span class="ic" id="status-icon"></span>
  <span class="text" id="status-text"></span>
  <button id="status-toggle"></button>
</div>
<script>
(function () {
  var bridge = window.helmOverlay;
  var send = function (action) { if (bridge) bridge.send(action); };
  var ICONS = ${JSON.stringify(ICONS)};
  var $ = function (id) { return document.getElementById(id); };
  var omnibox = $("omnibox"), find = $("find"), status = $("status");
  var input = $("find-input");
  var lastFocusToken = -1, lastKind = "", hovered = -1;

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function applyTheme(theme) {
    if (!theme) return;
    var root = document.documentElement, map = {
      raised: "--raised", line: "--line", line2: "--line2", fg: "--fg", fg2: "--fg2", fg3: "--fg3", hover: "--hover", active: "--active",
      field: "--field", info: "--info", infoSoft: "--info-soft", warn: "--warn", warnSoft: "--warn-soft", bad: "--bad"
    };
    for (var key in map) if (typeof theme[key] === "string" && theme[key]) root.style.setProperty(map[key], theme[key]);
    root.classList.toggle("light", theme.dark === false);
  }

  function renderOmnibox(state) {
    omnibox.textContent = "";
    hovered = -1;
    (state.items || []).forEach(function (item, index) {
      var row = el("div", "row" + (index === state.selected ? " sel" : ""));
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(index === state.selected));
      var kind = item.kind === "search" ? "search" : item.kind === "bookmark" ? "bookmark" : item.kind === "history" ? "history" : "globe";
      var icon = el("span", "ic " + kind);
      icon.innerHTML = ICONS[kind];
      row.appendChild(icon);
      row.appendChild(el("span", "title", String(item.title || "")));
      if (item.kind !== "search") row.appendChild(el("span", "url mono", String(item.url || "")));
      if (item.kind === "tab") row.appendChild(el("span", "chip", "Switch to tab"));
      // Pick on mousedown, like the DOM list: the shell's address field is still focused at this point.
      row.addEventListener("mousedown", function (event) { event.preventDefault(); send({ type: "pick", index: index }); });
      row.addEventListener("mouseenter", function () {
        if (hovered === index) return;
        hovered = index;
        send({ type: "hover", index: index });
      });
      omnibox.appendChild(row);
    });
  }

  function renderFind(state, focusToken) {
    var focused = document.activeElement === input;
    if (!focused || input.value === "") { if (input.value !== state.query) input.value = state.query || ""; }
    var count = $("find-count");
    count.textContent = state.count || "";
    count.className = "count" + (state.noMatches ? " none" : "");
    var mc = $("find-case");
    mc.className = "ib aa mono" + (state.matchCase ? " on" : "");
    mc.setAttribute("aria-pressed", String(!!state.matchCase));
    var mod = state.mod || "Ctrl+";
    $("find-prev").title = "Previous match (Shift+Enter · ⇧" + mod + "G)";
    $("find-next").title = "Next match (Enter · " + mod + "G)";
    $("find-prev").disabled = !state.query;
    $("find-next").disabled = !state.query;
    if (typeof focusToken === "number" && focusToken !== lastFocusToken) {
      lastFocusToken = focusToken;
      input.focus();
      input.select();
    }
  }

  function renderStatus(state) {
    status.className = "card " + (state.paused ? "paused" : "agent");
    $("status-icon").innerHTML = state.paused ? ICONS.hand : ICONS.bot;
    $("status-text").textContent = state.paused
      ? "Human takeover active — agent actions are paused on this tab."
      : "Agent is acting on this tab…";
    var button = $("status-toggle");
    button.disabled = !!state.busy;
    button.innerHTML = state.paused ? ICONS.play : ICONS.hand;
    button.appendChild(document.createTextNode(state.paused ? "Resume agent" : "Take over"));
  }

  function render(message) {
    if (!message || !message.state) return;
    applyTheme(message.theme);
    var state = message.state;
    if (state.kind !== lastKind) {
      lastKind = state.kind;
      document.body.setAttribute("data-kind", state.kind);
      omnibox.classList.toggle("hidden", state.kind !== "omnibox");
      find.classList.toggle("hidden", state.kind !== "find");
      status.classList.toggle("hidden", state.kind !== "status");
    }
    if (state.kind === "omnibox") renderOmnibox(state);
    else if (state.kind === "find") renderFind(state, message.focusToken);
    else if (state.kind === "status") renderStatus(state);
  }

  input.addEventListener("input", function () { send({ type: "query", value: input.value }); });
  input.addEventListener("keydown", function (event) {
    if (event.key === "Escape") { event.preventDefault(); send({ type: "close" }); }
    else if (event.key === "Enter") { event.preventDefault(); send({ type: event.shiftKey ? "prev" : "next" }); }
  });
  $("find-case").addEventListener("click", function () { send({ type: "match-case" }); });
  $("find-prev").addEventListener("click", function () { send({ type: "prev" }); });
  $("find-next").addEventListener("click", function () { send({ type: "next" }); });
  $("find-close").addEventListener("click", function () { send({ type: "close" }); });
  $("status-toggle").addEventListener("click", function () { send({ type: "toggle" }); });
  // Buttons never keep focus (the Find input or the page does).
  document.addEventListener("mousedown", function (event) {
    var target = event.target;
    if (target && target.closest && target.closest("button")) event.preventDefault();
  });
  if (bridge) bridge.onState(render);
})();
</script>
</body>
</html>`;
}

export const chromeOverlayUrl = (): string => `data:text/html;charset=utf-8,${encodeURIComponent(buildChromeOverlayHtml())}`;
