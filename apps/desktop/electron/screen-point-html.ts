/**
 * Self-contained pages for Point & Ask (no React boot: they open in a frame or two):
 * - {@link POINT_OVERLAY_HTML}: the full-screen transparent pointing overlay (spring-animated
 *   highlight box, frosted context chip with a semantic app icon, drag-to-select with a dimmed
 *   vignette + live dimension badge, and a minimal bottom hint pill that fades once you engage).
 * - {@link POINT_POPOVER_HTML}: the floating Spotlight-style composer pill that expands into the
 *   mini-chat popover (Markdown answers, live tool activity, docked follow-up composer).
 * - {@link buildDomHitScript}: the DOM hit-test run inside Helm tabs / the shell.
 * - {@link buildDomScreenContextScript}: the visible text of a Helm tab / the shell when Ask Helm opens.
 *
 * Both pages talk to the main process only through `window.helmPoint` (`screen-point-preload.ts`).
 * All dynamic text is inserted with `textContent` or through {@link POINT_MARKDOWN_JS}, which
 * escapes everything before adding its own fixed tags. The only markup set from code is the
 * static icon set below.
 */
import { POINT_POPOVER_PAD } from "../src/lib/point-geometry";

/** Static inline icons (Lucide paths, 24px grid, stroked with currentColor). */
export const POINT_ICONS: Readonly<Record<string, string>> = {
  chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  terminal: '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>',
  code: '<path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/>',
  sheet: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/>',
  doc: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M16 13H8M16 17H8M10 9H8"/>',
  design: '<path d="m12 19 7-7 3 3-7 7-3-3z"/><path d="m18 13-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/><path d="m2 2 7.586 7.586"/><circle cx="11" cy="11" r="2"/>',
  browser: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  region: '<path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M8 12h8"/>',
  helm: '<circle cx="12" cy="12" r="2.6"/><circle cx="12" cy="12" r="7.2"/><path d="M12 1.8v3M12 19.2v3M1.8 12h3M19.2 12h3M4.8 4.8l2.1 2.1M17.1 17.1l2.1 2.1M4.8 19.2l2.1-2.1M17.1 6.9l2.1-2.1"/>',
  pointer: '<path d="M4.04 4.69a.5.5 0 0 1 .65-.65l16 6.5a.5.5 0 0 1-.06.95l-6.12 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.12a.5.5 0 0 1-.95.06z"/>',
  mic: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/>',
  up: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  external: '<path d="M7 7h10v10"/><path d="M7 17 17 7"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>',
};

const icon = (name: string, size = 14, stroke = 2): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${POINT_ICONS[name] ?? ""}</svg>`;

/** Page-side twin of {@link icon} plus the semantic tile helper (icon kinds from `pointIconKind`). */
const ICON_JS = String.raw`
  var ICONS = ${JSON.stringify(POINT_ICONS)};
  function svg(name, size, stroke) {
    return '<svg width="' + (size || 14) + '" height="' + (size || 14) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (stroke || 2) + '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || "") + "</svg>";
  }
  function monogram(label) { var c = String(label || "").trim().charAt(0).toUpperCase(); return c || "?"; }
  function setTile(el, kind, label, size) {
    var k = kind && ICONS[kind] && kind !== "app" ? kind : "app";
    el.className = "tile k-" + k;
    if (k === "app") el.textContent = monogram(label); else el.innerHTML = svg(k, size || 12, 2.1);
  }
`;

const BASE_CSS = String.raw`
  :root { color-scheme: dark;
    --spring: cubic-bezier(0.22, 1, 0.36, 1);
    --surface: rgba(23, 25, 31, 0.955); --glass: rgba(26, 28, 35, 0.86);
    --sheen: rgba(255, 255, 255, 0.07); --line: rgba(255, 255, 255, 0.08); --line-2: rgba(255, 255, 255, 0.13);
    --fill: rgba(255, 255, 255, 0.05); --fill-2: rgba(255, 255, 255, 0.085); --bubble: rgba(255, 255, 255, 0.075);
    --fg: #f3f4f6; --fg2: #a4aab6; --fg3: #6f7685; --primary: #f3f4f6; --primary-ink: #0b0c10;
    --accent: #3b82f6; --accent-fg: #6ea8ff; --link: #7cb1ff; --ok: #34d399; --warn: #fbbf24; --bad: #fb7185;
    --bad-soft: rgba(251, 113, 133, 0.1); --code-bg: rgba(0, 0, 0, 0.26);
    --shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.55), 0 10px 24px -10px rgba(0, 0, 0, 0.7), 0 3px 10px -3px rgba(0, 0, 0, 0.45);
    --mono: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace;
    --k-chat: #b197fc; --k-mail: #74a7ff; --k-calendar: #ff8787; --k-terminal: #a5b0c2; --k-code: #4fd1a5; --k-sheet: #5fd38b;
    --k-doc: #f9c74f; --k-design: #f783c6; --k-browser: #4cc3f7; --k-region: #74a7ff; }
  :root[data-theme="light"] { color-scheme: light;
    --surface: rgba(255, 255, 255, 0.97); --glass: rgba(255, 255, 255, 0.9);
    --sheen: rgba(255, 255, 255, 0.95); --line: rgba(15, 17, 22, 0.085); --line-2: rgba(15, 17, 22, 0.14);
    --fill: rgba(15, 17, 22, 0.04); --fill-2: rgba(15, 17, 22, 0.07); --bubble: rgba(15, 17, 22, 0.055);
    --fg: #0e1015; --fg2: #4b5160; --fg3: #868c99; --primary: #15171d; --primary-ink: #f5f6f8;
    --accent: #2563eb; --accent-fg: #2563eb; --link: #1d5fd6; --ok: #059669; --warn: #b45309; --bad: #e11d48;
    --bad-soft: rgba(225, 29, 72, 0.08); --code-bg: rgba(15, 17, 22, 0.035);
    --shadow: 0 0 0 0.5px rgba(15, 17, 22, 0.12), 0 10px 24px -10px rgba(15, 17, 22, 0.3), 0 3px 10px -3px rgba(15, 17, 22, 0.12);
    --k-chat: #7048e8; --k-mail: #1c64f2; --k-calendar: #e03131; --k-terminal: #495366; --k-code: #0c8a62; --k-sheet: #1f9d55;
    --k-doc: #c2780a; --k-design: #c2255c; --k-browser: #0b7fc0; --k-region: #1c64f2; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; background: transparent; overflow: hidden; -webkit-font-smoothing: antialiased;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", system-ui, sans-serif; font-size: 13px; color: var(--fg); }
  button { font: inherit; color: inherit; }
  svg { display: block; flex-shrink: 0; }
  kbd { font: 500 10.5px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif; min-width: 18px; height: 18px; padding: 0 5px;
    display: inline-flex; align-items: center; justify-content: center; border-radius: 5px; color: var(--fg2);
    background: var(--fill-2); box-shadow: inset 0 -0.5px 0 var(--line-2), inset 0 0 0 0.5px var(--line); }
  .tile { width: 18px; height: 18px; border-radius: 5.5px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
    --k: var(--fg2); color: var(--k); background: color-mix(in srgb, var(--k) 17%, transparent);
    box-shadow: inset 0 0 0 0.5px color-mix(in srgb, var(--k) 32%, transparent); font-size: 10px; font-weight: 700; letter-spacing: 0; }
  .tile.k-app, .tile.k-helm { color: var(--fg); background: var(--fill-2); box-shadow: inset 0 0 0 0.5px var(--line-2); }
  .tile.k-chat { --k: var(--k-chat); } .tile.k-mail { --k: var(--k-mail); } .tile.k-calendar { --k: var(--k-calendar); }
  .tile.k-terminal { --k: var(--k-terminal); } .tile.k-code { --k: var(--k-code); } .tile.k-sheet { --k: var(--k-sheet); }
  .tile.k-doc { --k: var(--k-doc); } .tile.k-design { --k: var(--k-design); } .tile.k-browser { --k: var(--k-browser); }
  .tile.k-region { --k: var(--k-region); }
`;

export const POINT_OVERLAY_HTML = String.raw`<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Helm Point &amp; Ask</title>
<style>${BASE_CSS}
  :root { --hl: #3b82f6; --hl-fill: rgba(59, 130, 246, 0.10); --hl-ring: rgba(59, 130, 246, 0.16); --hl-glow: rgba(59, 130, 246, 0.30);
    --hl-pulse: rgba(59, 130, 246, 0.55); --dim: rgba(6, 8, 12, 0.32); }
  body { cursor: crosshair; user-select: none; -webkit-user-select: none; background: rgba(0, 0, 0, 0.012); }
  body.anchored { cursor: default; background: transparent; }

  /* Highlight box: positioned with transforms so moves glide on the compositor. */
  #box { position: fixed; left: 0; top: 0; width: 0; height: 0; opacity: 0; pointer-events: none; border-radius: 8px;
    border: 1.5px solid var(--hl); background: var(--hl-fill);
    box-shadow: 0 0 0 3px var(--hl-ring), 0 0 24px 0 var(--hl-glow), inset 0 1px 0 rgba(255, 255, 255, 0.16);
    transition: transform 260ms var(--spring), width 260ms var(--spring), height 260ms var(--spring), opacity 140ms ease,
      background-color 220ms ease, box-shadow 220ms ease, border-radius 220ms ease;
    will-change: transform, width, height; }
  #box.on { opacity: 1; }
  #box.snap { transition: opacity 140ms ease; }
  #box.drag { transition: none; opacity: 1; border-radius: 3px; background: transparent;
    box-shadow: 0 0 0 100vmax var(--dim), inset 0 0 0 0.5px rgba(255, 255, 255, 0.35), 0 0 18px 0 var(--hl-glow); }
  #dims { position: absolute; right: -1.5px; top: calc(100% + 8px); display: none; padding: 4px 7px; border-radius: 6px;
    background: rgba(14, 16, 21, 0.88); color: #f5f6f8; font: 600 11px/1 var(--mono); letter-spacing: 0.02em; white-space: nowrap;
    font-variant-numeric: tabular-nums; box-shadow: 0 6px 16px -4px rgba(0, 0, 0, 0.45), inset 0 0 0 0.5px rgba(255, 255, 255, 0.16); }
  #box.drag #dims { display: block; }
  #dims.inside { top: auto; bottom: 8px; right: 8px; }
  body.anchored #box { background: rgba(59, 130, 246, 0.06); box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.12), 0 0 18px 0 rgba(59, 130, 246, 0.22); }
  body.anchored #box::after { content: ""; position: absolute; inset: -1.5px; border-radius: inherit; pointer-events: none;
    animation: lock 900ms var(--spring) both; }
  body.anchored #box::before { content: ""; position: absolute; inset: -1.5px; border-radius: inherit; pointer-events: none;
    box-shadow: 0 0 16px 1px var(--hl-glow); animation: breathe 2.6s ease-in-out 900ms infinite; opacity: 0; }
  @keyframes lock { 0% { box-shadow: 0 0 0 0 var(--hl-pulse); } 100% { box-shadow: 0 0 0 14px rgba(59, 130, 246, 0); } }
  @keyframes breathe { 0%, 100% { opacity: 0; } 50% { opacity: 0.9; } }

  /* Frosted context chip that rides above the highlight. */
  #chip { position: fixed; left: 0; top: 0; display: flex; align-items: center; gap: 7px; max-width: 400px; height: 28px;
    padding: 0 11px 0 5px; border-radius: 999px; pointer-events: none; white-space: nowrap; font-size: 12px;
    background: var(--glass); -webkit-backdrop-filter: blur(20px) saturate(180%); backdrop-filter: blur(20px) saturate(180%);
    border: 0.5px solid var(--line-2); box-shadow: inset 0 1px 0 var(--sheen), var(--shadow);
    opacity: 0; transform: translate3d(var(--x, 0), var(--y, 0), 0) scale(0.94); transform-origin: 14px 50%;
    transition: opacity 150ms ease, transform 300ms var(--spring); will-change: transform; }
  #chip.on { opacity: 1; transform: translate3d(var(--x, 0), var(--y, 0), 0) scale(1); }
  #chip.snap { transition: opacity 150ms ease; }
  #chip .app { font-weight: 600; flex-shrink: 0; letter-spacing: -0.005em; }
  #chip .snip { color: var(--fg2); overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  #chip .snip:empty { display: none; }
  body.anchored #chip { opacity: 0 !important; }

  /* Minimal bottom hint pill: fades out once you are on a target or dragging. */
  #pill { position: fixed; left: 50%; bottom: 28px; display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 6px 0 10px;
    border-radius: 999px; font-size: 12px; color: var(--fg2); white-space: nowrap; cursor: default;
    background: var(--glass); -webkit-backdrop-filter: blur(20px) saturate(180%); backdrop-filter: blur(20px) saturate(180%);
    border: 0.5px solid var(--line-2); box-shadow: inset 0 1px 0 var(--sheen), var(--shadow);
    opacity: 0; transform: translate(-50%, 10px); transition: opacity 280ms ease, transform 420ms var(--spring); }
  #pill .lead { color: var(--accent-fg); display: inline-flex; }
  body.ready #pill { opacity: 1; transform: translate(-50%, 0); }
  body.ready.engaged:not(.perm) #pill { opacity: 0; transform: translate(-50%, 6px); transition-duration: 220ms, 320ms; }
  body.anchored #pill { display: none; }
  #hintBtn { display: none; height: 22px; padding: 0 10px; border-radius: 999px; border: 0; cursor: pointer; font-size: 11.5px; font-weight: 600;
    background: var(--primary); color: var(--primary-ink); }
  #hintBtn:hover { filter: brightness(1.08); }
  body.perm #hintBtn { display: inline-flex; align-items: center; }
  body.perm #pill { padding-right: 5px; }
</style>
</head>
<body>
  <div id="box"><span id="dims"></span></div>
  <div id="chip"><span class="tile" id="chipIco"></span><span class="app" id="chipApp"></span><span class="snip" id="chipSnip"></span></div>
  <div id="pill"><span class="lead">${icon("pointer", 13, 2)}</span><span id="pillText">Click anything to ask about it &#xB7; drag to capture a region</span><kbd id="pillEsc">esc</kbd><button id="hintBtn" type="button">Enable Accessibility</button></div>
<script>
(function () {
  ${ICON_JS}
  var api = window.helmPoint;
  var body = document.body;
  var box = document.getElementById("box");
  var dims = document.getElementById("dims");
  var chip = document.getElementById("chip");
  var chipIco = document.getElementById("chipIco");
  var chipApp = document.getElementById("chipApp");
  var chipSnip = document.getElementById("chipSnip");
  var pillText = document.getElementById("pillText");
  var hintBtn = document.getElementById("hintBtn");
  var DEFAULT_HINT = pillText.textContent;
  var mode = "pointing";
  var current = null;
  var last = null;
  var inflight = false;
  var again = false;
  var down = null;
  var dragging = false;
  var DRAG = 8;

  function engaged() { body.classList.toggle("engaged", Boolean(current) || dragging); }
  function place(r) {
    box.style.transform = "translate3d(" + Math.round(r.x) + "px," + Math.round(r.y) + "px,0)";
    box.style.width = Math.max(2, Math.round(r.width)) + "px";
    box.style.height = Math.max(2, Math.round(r.height)) + "px";
  }
  function showBox(r) {
    if (!box.classList.contains("on")) {
      // First appearance: jump into place, then fade in (no glide from the corner).
      box.classList.add("snap"); place(r); void box.offsetWidth; box.classList.remove("snap"); box.classList.add("on");
    } else place(r);
  }
  function hideChip() { chip.classList.remove("on"); }
  function showChip(r, app, snippet, kind) {
    setTile(chipIco, kind, app, 11);
    chipApp.textContent = app || "";
    chipSnip.textContent = snippet ? "\u201c" + snippet + "\u201d" : "";
    var w = chip.offsetWidth, h = chip.offsetHeight;
    var x = Math.min(Math.max(6, r.x), window.innerWidth - w - 6);
    var y = r.y - h - 8;
    if (y < 6) y = Math.min(r.y + r.height + 8, window.innerHeight - h - 6);
    if (y < 6) y = r.y + 6;
    var fresh = !chip.classList.contains("on");
    if (fresh) chip.classList.add("snap");
    chip.style.setProperty("--x", Math.round(x) + "px");
    chip.style.setProperty("--y", Math.round(y) + "px");
    if (fresh) { void chip.offsetWidth; chip.classList.remove("snap"); chip.classList.add("on"); }
  }
  function clearTarget() { current = null; box.classList.remove("on"); hideChip(); engaged(); }
  function setHint(kind) {
    body.classList.toggle("perm", kind === "accessibility");
    if (kind === "accessibility") pillText.textContent = "Drag to capture a region \u00b7 allow Accessibility to snap to elements";
    else if (kind === "region-only") pillText.textContent = "Drag to capture a region";
    else pillText.textContent = DEFAULT_HINT;
  }
  function apply(res) {
    if (!res) { clearTarget(); return; }
    setHint(res.hint);
    if (!res.local || res.token === undefined) { clearTarget(); return; }
    current = res;
    box.classList.remove("drag");
    showBox(res.local);
    showChip(res.local, res.appLabel, res.snippet, res.icon);
    engaged();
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
  function showDrag(r) {
    box.classList.add("drag", "on");
    place(r);
    dims.textContent = Math.round(r.width) + " \u00d7 " + Math.round(r.height);
    dims.classList.toggle("inside", r.y + r.height + 34 > window.innerHeight);
  }
  document.addEventListener("mousemove", function (e) {
    if (mode !== "pointing") return;
    last = { x: e.clientX, y: e.clientY };
    if (down) {
      if (!dragging && Math.hypot(last.x - down.x, last.y - down.y) > DRAG) { dragging = true; current = null; hideChip(); engaged(); }
      if (dragging) { showDrag(dragRect(down, last)); return; }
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
      box.classList.remove("drag"); clearTarget(); return;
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
    body.classList.toggle("anchored", mode === "anchored");
    if (mode === "anchored" && state.anchor) {
      box.classList.remove("drag"); showBox(state.anchor); hideChip();
    }
  });
  setTimeout(function () { body.classList.add("ready"); }, 90);
  window.focus();
})();
</script>
</body>
</html>`;

/**
 * Safe, dependency-free Markdown → HTML for the mini-chat (`pointMd(text)`). Every piece of source
 * text is HTML-escaped before the renderer adds its own fixed tags: headings, bold / italic /
 * strike, inline code, lists (nested, ordered), blockquotes, tables, rules, fenced code blocks
 * (language pill + Copy button) and links. Links only ever carry `http(s)` URLs in a `data-href`
 * attribute (no `href`), and the popover opens them through the main process.
 */
export const POINT_MARKDOWN_JS = String.raw`
function pointMd(src, depth) {
  depth = depth || 0;
  var COPY = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; });
  }
  function fmt(h) {
    return h
      .replace(/\*\*(?=\S)([^*\n]*?\S)\*\*/g, "<strong>$1</strong>")
      .replace(/__(?=\S)([^_\n]*?\S)__/g, "<strong>$1</strong>")
      .replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?![*\w])/g, "$1<em>$2</em>")
      .replace(/(^|[^_\w])_(?=\S)([^_\n]*?\S)_(?![_\w])/g, "$1<em>$2</em>")
      .replace(/~~(?=\S)([^~\n]*?\S)~~/g, "<del>$1</del>");
  }
  function link(url, label) {
    return '<a data-href="' + esc(url) + '" title="' + esc(url) + '" role="link" tabindex="0">' + label + "</a>";
  }
  function inline(raw) {
    var keep = [];
    function stash(html) { keep.push(html); return "\u0000" + (keep.length - 1) + "\u0000"; }
    var s = String(raw).replace(/\u0000/g, "");
    s = s.replace(/\`([^\`\n]+)\`/g, function (_, code) { return stash("<code>" + esc(code) + "</code>"); });
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s()\u0000]+(?:\([^\s()\u0000]*\)[^\s()\u0000]*)*)\)/g, function (_, label, url) {
      return stash(link(url, fmt(esc(label))));
    });
    s = s.replace(/\bhttps?:\/\/[^\s<>()\u0000]*[^\s<>().,;:!?'"\]\u0000]/g, function (url) { return stash(link(url, esc(url))); });
    s = fmt(esc(s));
    for (var k = 0; k < 4 && s.indexOf("\u0000") >= 0; k++) {
      s = s.replace(/\u0000(\d+)\u0000/g, function (_, n) { return keep[+n] || ""; });
    }
    return s;
  }
  var FENCE = /^\s{0,3}(\`\`\`+|~~~+)\s*([\w+#.-]*).*$/;
  var HEAD = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  var HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
  var QUOTE = /^\s{0,3}>\s?(.*)$/;
  var ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  var TSEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  var lines = String(src == null ? "" : src).replace(/\r\n?/g, "\n").split("\n");
  var out = [];
  var i = 0;
  function blank(l) { return !/\S/.test(l); }
  function tableAt(j) { return j + 1 < lines.length && lines[j].indexOf("|") >= 0 && lines[j + 1].indexOf("|") >= 0 && TSEP.test(lines[j + 1]); }
  function startsBlock(j) { var l = lines[j]; return FENCE.test(l) || HEAD.test(l) || HR.test(l) || QUOTE.test(l) || ITEM.test(l) || tableAt(j); }
  function cells(l) {
    var t = l.trim();
    if (t.charAt(0) === "|") t = t.slice(1);
    if (t.charAt(t.length - 1) === "|") t = t.slice(0, -1);
    return t.split("|").map(function (c) { return c.trim(); });
  }
  function itemText(t) {
    var task = /^\[( |x|X)\]\s+/.exec(t);
    if (!task) return inline(t);
    return '<span class="task' + (task[1] === " " ? "" : " done") + '"></span>' + inline(t.slice(task[0].length));
  }
  while (i < lines.length) {
    var line = lines[i];
    var m;
    if (blank(line)) { i++; continue; }
    if ((m = FENCE.exec(line))) {
      var fence = m[1].charAt(0);
      var lang = m[2] || "";
      var body = [];
      i++;
      while (i < lines.length && !(new RegExp("^\\s{0,3}" + (fence === "~" ? "~~~" : "\`\`\`") + "+\\s*$").test(lines[i]))) { body.push(lines[i]); i++; }
      i++;
      out.push('<div class="code"><div class="code-h"><span class="lang">' + esc(lang || "code") + '</span><button type="button" class="cbtn" title="Copy code">'
        + COPY + "<span>Copy</span></button></div><pre><code>" + esc(body.join("\n")) + "</code></pre></div>");
      continue;
    }
    if ((m = HEAD.exec(line))) {
      var tag = "h" + (Math.min(3, m[1].length) + 2);
      out.push("<" + tag + ">" + inline(m[2]) + "</" + tag + ">");
      i++;
      continue;
    }
    if (HR.test(line)) { out.push("<hr>"); i++; continue; }
    if (QUOTE.test(line)) {
      var quote = [];
      while (i < lines.length && (m = QUOTE.exec(lines[i]))) { quote.push(m[1]); i++; }
      out.push("<blockquote>" + (depth < 4 ? pointMd(quote.join("\n"), depth + 1) : "<p>" + quote.map(inline).join("<br>") + "</p>") + "</blockquote>");
      continue;
    }
    if (tableAt(i)) {
      var head = cells(line);
      var rows = [];
      i += 2;
      while (i < lines.length && !blank(lines[i]) && lines[i].indexOf("|") >= 0) { rows.push(cells(lines[i])); i++; }
      out.push("<div class=\"tbl\"><table><thead><tr>" + head.map(function (c) { return "<th>" + inline(c) + "</th>"; }).join("") + "</tr></thead><tbody>"
        + rows.map(function (r) { return "<tr>" + head.map(function (_, k) { return "<td>" + inline(r[k] || "") + "</td>"; }).join("") + "</tr>"; }).join("")
        + "</tbody></table></div>");
      continue;
    }
    if (ITEM.test(line)) {
      var html = "";
      var stack = [];
      while (i < lines.length) {
        var l = lines[i];
        if (blank(l)) {
          var j = i + 1;
          while (j < lines.length && blank(lines[j])) j++;
          if (j < lines.length && ITEM.test(lines[j])) { i = j; continue; }
          break;
        }
        var im = ITEM.exec(l);
        if (!im) {
          if (FENCE.test(l) || HEAD.test(l) || HR.test(l) || QUOTE.test(l)) break;
          html += "<br>" + inline(l.trim());
          i++;
          continue;
        }
        var ind = im[1].replace(/\t/g, "    ").length;
        var ordered = /\d/.test(im[2]);
        var ltag = ordered ? "ol" : "ul";
        var start = ordered ? parseInt(im[2], 10) : 1;
        var open = "<" + ltag + (ordered && start !== 1 ? ' start="' + start + '"' : "") + ">";
        var top = stack[stack.length - 1];
        if (!top || (ind > top.indent + 1 && stack.length < 4)) {
          html += open;
          stack.push({ indent: ind, tag: ltag });
        } else {
          while (stack.length > 1 && ind < stack[stack.length - 1].indent - 1) {
            html += "</li></" + stack.pop().tag + ">";
          }
          top = stack[stack.length - 1];
          html += "</li>";
          if (top.tag !== ltag) { html += "</" + top.tag + ">" + open; top.tag = ltag; }
        }
        html += "<li>" + itemText(im[3]);
        i++;
      }
      while (stack.length) html += "</li></" + stack.pop().tag + ">";
      out.push(html);
      continue;
    }
    var para = [];
    while (i < lines.length && !blank(lines[i]) && (para.length === 0 || !startsBlock(i))) { para.push(lines[i].trim()); i++; }
    out.push("<p>" + para.map(inline).join("<br>") + "</p>");
  }
  return out.join("");
}
`;

const PAD = POINT_POPOVER_PAD;

export const POINT_POPOVER_HTML = String.raw`<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Helm Point &amp; Ask</title>
<style>${BASE_CSS}
  body { padding: ${PAD}px; display: flex; flex-direction: column; justify-content: flex-start; }
  body.up { justify-content: flex-end; }

  /* One unified floating surface for both the composer pill and the mini-chat. */
  #card { position: relative; width: 100%; display: flex; flex-direction: column; flex-shrink: 0; min-height: 0; overflow: hidden;
    border-radius: 18px; background: var(--surface); -webkit-backdrop-filter: blur(24px) saturate(180%); backdrop-filter: blur(24px) saturate(180%);
    box-shadow: inset 0 1px 0 var(--sheen), inset 0 0 0 0.5px var(--line-2), var(--shadow); opacity: 0; transform-origin: 30% 0%; }
  body.ready #card { opacity: 1; animation: pop 280ms var(--spring) both; }
  body.ready.up #card { transform-origin: 30% 100%; animation-name: popUp; }
  body.chat #card { height: calc(100vh - ${PAD * 2}px); transition: height 360ms var(--spring); }
  @keyframes pop { from { opacity: 0; transform: translateY(-6px) scale(0.975); } to { opacity: 1; transform: none; } }
  @keyframes popUp { from { opacity: 0; transform: translateY(6px) scale(0.975); } to { opacity: 1; transform: none; } }
  @keyframes fadeUp { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }

  .hbtn { -webkit-app-region: no-drag; height: 26px; min-width: 26px; padding: 0 8px; border-radius: 8px; border: 0; background: transparent;
    color: var(--fg2); font-size: 11.5px; font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    transition: background-color 120ms ease, color 120ms ease; }
  .hbtn.icon { width: 26px; padding: 0; }
  .hbtn:hover:not(:disabled) { background: var(--fill-2); color: var(--fg); }
  .hbtn:disabled { opacity: 0.4; cursor: default; }
  .hbtn:focus-visible, .round:focus-visible { outline: 2px solid color-mix(in srgb, var(--accent) 60%, transparent); outline-offset: 1px; }

  /* Chat header (draggable). */
  header { display: none; align-items: center; gap: 9px; height: 46px; padding: 0 8px 0 12px; flex-shrink: 0; -webkit-app-region: drag;
    border-bottom: 0.5px solid var(--line); }
  body.chat header { display: flex; }
  .emblem { width: 24px; height: 24px; border-radius: 7.5px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
    color: #121419; background: linear-gradient(180deg, #f7f8fa 0%, #d5d9e0 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9), 0 1px 2px rgba(0, 0, 0, 0.35), 0 0 0 0.5px rgba(0, 0, 0, 0.25); }
  :root[data-theme="light"] .emblem { color: #f5f6f8; background: linear-gradient(180deg, #30343d 0%, #121419 100%);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14), 0 1px 2px rgba(15, 17, 22, 0.25); }
  .who { display: flex; flex-direction: column; min-width: 0; flex: 1; gap: 1px; }
  .who .name { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; letter-spacing: -0.01em; min-width: 0; }
  .who .name span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; display: none; position: relative; }
  .dot.live { display: inline-block; background: var(--ok); }
  .dot.live::after { content: ""; position: absolute; inset: 0; border-radius: 50%; background: var(--ok); animation: ping 1.6s cubic-bezier(0, 0, 0.2, 1) infinite; }
  .dot.wait { display: inline-block; background: var(--warn); }
  .dot.err { display: inline-block; background: var(--bad); }
  @keyframes ping { 0% { transform: scale(1); opacity: 0.6; } 80%, 100% { transform: scale(2.6); opacity: 0; } }
  #copy .ic-done { display: none; }
  #copy.done { color: var(--ok); }
  #copy.done .ic-copy { display: none; }
  #copy.done .ic-done { display: block; }

  /* Composer context strip. */
  #ctx { display: flex; align-items: center; gap: 8px; padding: 10px 8px 0 10px; flex-shrink: 0; min-width: 0; }
  body.chat #ctx { display: none; }
  .ctx { display: inline-flex; align-items: center; gap: 7px; height: 28px; max-width: 100%; min-width: 0; padding: 0 10px 0 5px; border-radius: 9px;
    background: var(--fill); box-shadow: inset 0 0 0 0.5px var(--line); font-size: 12px; }
  .ctx .thumb { height: 20px; max-width: 42px; border-radius: 5px; object-fit: cover; flex-shrink: 0;
    box-shadow: 0 0 0 0.5px var(--line-2), 0 1px 2px rgba(0, 0, 0, 0.2); background: var(--fill-2); }
  .ctx .app { font-weight: 600; flex-shrink: 0; letter-spacing: -0.005em; max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ctx .snip { color: var(--fg2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .ctx .snip:empty { display: none; }
  .ctx .app + .thumb { margin-left: 1px; }
  .ctx .drop { width: 18px; height: 18px; margin: 0 -5px 0 -1px; border: 0; border-radius: 5px; background: transparent; color: var(--fg3); cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; transition: background-color 120ms ease, color 120ms ease; }
  .ctx .drop:hover { background: var(--fill-2); color: var(--fg); }
  .ctx .drop:focus-visible { outline: 2px solid color-mix(in srgb, var(--accent) 60%, transparent); }
  .ctx .reading { color: var(--fg3); animation: reading 1.4s ease-in-out infinite; }
  @keyframes reading { 0%, 100% { opacity: 1; } 50% { opacity: 0.55; } }
  #ctx .spacer { flex: 1; }
  #point { flex-shrink: 0; white-space: nowrap; }
  #point svg { display: none; }
  /* With a context chip, pointing is a small button after it. */
  #ctx.has #point { order: 1; width: 26px; padding: 0; }
  #ctx.has #point svg { display: block; }
  #ctx.has #point .lbl { display: none; }
  #ctx.has .spacer { order: 2; }
  #ctx.has #compose-close { order: 3; }

  /* Mini-chat log. */
  #log { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 16px 10px; display: none; flex-direction: column; gap: 14px;
    -webkit-user-select: text; user-select: text; overscroll-behavior: contain; scrollbar-width: thin; }
  body.chat #log { display: flex; animation: fadeUp 320ms 60ms var(--spring) both; }
  #log::-webkit-scrollbar { width: 10px; }
  #log::-webkit-scrollbar-thumb { background: var(--fill-2); border-radius: 10px; border: 3px solid transparent; background-clip: padding-box; }
  #log::-webkit-scrollbar-thumb:hover { background-color: var(--line-2); }
  .ctxline { align-self: flex-end; max-width: 84%; margin-bottom: -8px; }
  .ctxline .ctx { height: 24px; font-size: 11px; padding: 0 9px 0 4px; gap: 6px; border-radius: 8px; background: transparent;
    box-shadow: inset 0 0 0 0.5px var(--line-2); color: var(--fg2); }
  .ctxline .ctx .app { color: var(--fg); }
  .ctxline .tile { width: 16px; height: 16px; border-radius: 5px; font-size: 9px; }
  .ctxline .thumb { height: 16px; border-radius: 4px; }
  .msg { font-size: 13.5px; overflow-wrap: anywhere; word-wrap: break-word; }
  .msg.owner { align-self: flex-end; max-width: 84%; padding: 7px 12px 8px; border-radius: 16px 16px 5px 16px; background: var(--bubble);
    box-shadow: inset 0 0 0 0.5px var(--line); line-height: 1.45; white-space: pre-wrap; animation: fadeUp 240ms var(--spring) both; }
  .msg.agent { align-self: stretch; line-height: 1.6; color: var(--fg); }
  .md p { margin: 0 0 9px; }
  .md > :last-child, .md li > :last-child { margin-bottom: 0; }
  .md h3, .md h4, .md h5 { font-weight: 650; letter-spacing: -0.012em; line-height: 1.35; margin: 14px 0 6px; }
  .md > :first-child { margin-top: 0; }
  .md h3 { font-size: 15.5px; } .md h4 { font-size: 14.5px; } .md h5 { font-size: 13.5px; color: var(--fg2); }
  .md strong { font-weight: 650; }
  .md em { font-style: italic; }
  .md del { color: var(--fg3); }
  .md ul, .md ol { margin: 0 0 9px; padding-left: 20px; }
  .md li { margin: 3px 0; padding-left: 2px; }
  .md li::marker { color: var(--fg3); }
  .md ol > li::marker { font-variant-numeric: tabular-nums; font-size: 12.5px; }
  .md li > ul, .md li > ol { margin: 3px 0 0; }
  .md .task { display: inline-block; width: 12px; height: 12px; margin-right: 6px; vertical-align: -1px; border-radius: 3.5px; box-shadow: inset 0 0 0 1.25px var(--fg3); }
  .md .task.done { background: var(--accent); box-shadow: none; }
  .md blockquote { margin: 0 0 9px; padding: 1px 0 1px 12px; border-left: 2px solid var(--line-2); color: var(--fg2); }
  .md hr { border: 0; height: 0.5px; background: var(--line-2); margin: 14px 0; }
  .md a { color: var(--link); text-decoration: underline; text-decoration-color: color-mix(in srgb, var(--link) 35%, transparent);
    text-underline-offset: 2.5px; cursor: pointer; border-radius: 3px; }
  .md a:hover { text-decoration-color: var(--link); }
  .md code { font: 12px/1.4 var(--mono); padding: 1.5px 5px; border-radius: 5px; background: var(--fill-2); box-shadow: inset 0 0 0 0.5px var(--line); }
  .md .code { margin: 4px 0 11px; border-radius: 11px; background: var(--code-bg); box-shadow: inset 0 0 0 0.5px var(--line-2); overflow: hidden; }
  .md .code-h { display: flex; align-items: center; height: 30px; padding: 0 5px 0 9px; border-bottom: 0.5px solid var(--line); }
  .md .lang { font: 500 10.5px/1 var(--mono); color: var(--fg2); padding: 4px 7px; border-radius: 999px; background: var(--fill-2); text-transform: lowercase; }
  .md .cbtn { margin-left: auto; height: 22px; padding: 0 7px; border-radius: 6px; border: 0; background: transparent; color: var(--fg3); font-size: 11px;
    cursor: pointer; display: inline-flex; align-items: center; gap: 5px; transition: background-color 120ms ease, color 120ms ease; }
  .md .cbtn:hover { background: var(--fill-2); color: var(--fg); }
  .md .cbtn.done { color: var(--ok); }
  .md pre { margin: 0; padding: 10px 12px 11px; overflow-x: auto; scrollbar-width: thin; }
  .md pre code { font: 12px/1.6 var(--mono); padding: 0; background: none; box-shadow: none; white-space: pre; color: var(--fg); }
  .md .tbl { overflow-x: auto; margin: 0 0 10px; border-radius: 9px; box-shadow: inset 0 0 0 0.5px var(--line-2); }
  .md table { border-collapse: collapse; font-size: 12.5px; line-height: 1.45; min-width: 100%; }
  .md th, .md td { padding: 5px 10px; text-align: left; border-bottom: 0.5px solid var(--line); vertical-align: top; }
  .md tr:last-child td { border-bottom: 0; }
  .md th { font-weight: 600; background: var(--fill); color: var(--fg2); font-size: 11.5px; }
  .caret { display: inline-block; width: 7px; height: 14px; margin-left: 3px; vertical-align: -2px; border-radius: 2px; background: var(--fg);
    opacity: 0.85; animation: caret 1.05s ease-in-out infinite; }
  @keyframes caret { 0%, 100% { opacity: 0.85; } 50% { opacity: 0.15; } }

  /* Live activity row (thinking / tool calls / waiting / errors). */
  .activity { display: flex; align-items: center; gap: 9px; min-height: 20px; font-size: 12.5px; color: var(--fg2); animation: fadeUp 220ms var(--spring) both; }
  .activity .orb { width: 14px; height: 14px; flex-shrink: 0; position: relative; display: inline-flex; align-items: center; justify-content: center; }
  .activity .orb i { position: absolute; width: 4px; height: 4px; border-radius: 50%; background: var(--accent-fg); animation: orbit 1.2s var(--spring) infinite; }
  .activity .orb i:nth-child(2) { animation-delay: 0.15s; opacity: 0.7; }
  .activity .orb i:nth-child(3) { animation-delay: 0.3s; opacity: 0.45; }
  @keyframes orbit { 0% { transform: rotate(0deg) translateX(5px); } 100% { transform: rotate(360deg) translateX(5px); } }
  .activity .txt { background: linear-gradient(90deg, var(--fg3) 0%, var(--fg) 45%, var(--fg3) 90%); background-size: 220% 100%;
    -webkit-background-clip: text; background-clip: text; color: transparent; animation: shimmer 1.8s linear infinite; }
  @keyframes shimmer { from { background-position: 110% 0; } to { background-position: -110% 0; } }
  .activity.wait .orb i, .activity.err .orb i { display: none; }
  .activity.wait .orb::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--warn); }
  .activity.wait .txt, .activity.err .txt { animation: none; background: none; color: var(--fg2); }
  .activity.err { color: var(--bad); }
  .activity.err .txt { color: var(--bad); }
  .activity .act { margin-left: 2px; height: 22px; padding: 0 9px; border-radius: 999px; border: 0; cursor: pointer; font-size: 11.5px; font-weight: 600;
    background: var(--fill-2); color: var(--fg); }
  .activity .act:hover { background: var(--line-2); }

  #err { display: none; margin: 0 12px 4px; padding: 7px 10px; border-radius: 10px; background: var(--bad-soft); color: var(--bad); font-size: 12px;
    align-items: center; gap: 7px; flex-shrink: 0; }
  body.compose #err { margin-top: 8px; }

  /* Composer: borderless input on the card surface + action footer. */
  form { display: flex; flex-direction: column; flex-shrink: 0; min-width: 0; }
  textarea { display: block; width: 100%; resize: none; border: 0; outline: none; background: transparent; color: var(--fg);
    font: inherit; font-size: 14px; line-height: 21px; padding: 10px 16px 6px; min-height: 37px; max-height: 168px; overflow-y: hidden;
    caret-color: var(--accent-fg); scrollbar-width: thin; }
  textarea::placeholder { color: var(--fg3); }
  .bar { display: flex; align-items: center; gap: 6px; padding: 4px 10px 10px 10px; min-width: 0; }
  .bar .spacer { flex: 1; }
  .keys { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--fg3); white-space: nowrap; margin-left: 4px; }
  .keys .dim { opacity: 0.55; margin: 0 2px; }
  body.chat form { flex-direction: row; align-items: flex-end; border-top: 0.5px solid var(--line); padding: 6px 8px 8px 2px; }
  body.chat textarea { flex: 1; min-width: 0; font-size: 13.5px; line-height: 20px; padding: 8px 6px 8px 14px; min-height: 36px; max-height: 120px; }
  body.chat .bar { padding: 0; flex-shrink: 0; }
  body.chat .keys, body.chat .bar .spacer { display: none !important; }

  /* Round mic + send. */
  .round { -webkit-app-region: no-drag; position: relative; width: 30px; height: 30px; border-radius: 50%; border: 0; cursor: pointer; flex-shrink: 0;
    display: inline-flex; align-items: center; justify-content: center; transition: background-color 140ms ease, color 140ms ease, transform 160ms var(--spring), opacity 140ms ease; }
  #mic { background: transparent; color: var(--fg2); }
  #mic:hover { background: var(--fill-2); color: var(--fg); }
  #mic.live { background: #ef4444; color: #fff; }
  #mic.live::before, #mic.live::after { content: ""; position: absolute; inset: 0; border-radius: 50%; border: 2px solid rgba(239, 68, 68, 0.55);
    animation: ring 1.5s cubic-bezier(0, 0, 0.2, 1) infinite; pointer-events: none; }
  #mic.live::after { animation-delay: 0.5s; }
  @keyframes ring { 0% { transform: scale(1); opacity: 0.9; } 100% { transform: scale(1.75); opacity: 0; } }
  #send { background: var(--primary); color: var(--primary-ink); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25), inset 0 0 0 0.5px rgba(255, 255, 255, 0.08); }
  #send:hover:not(:disabled) { transform: scale(1.06); }
  #send:active:not(:disabled) { transform: scale(0.96); }
  #send:disabled { background: var(--fill-2); color: var(--fg3); box-shadow: none; cursor: default; }
</style>
</head>
<body class="compose">
<div id="card">
  <header>
    <span class="emblem">${icon("helm", 14, 2)}</span>
    <div class="who"><div class="name"><span id="agentName">Helm</span><span class="dot" id="liveDot"></span></div></div>
    <button type="button" class="hbtn" id="copy" title="Copy the last answer"><span class="ic-copy">${icon("copy", 13)}</span><span class="ic-done">${icon("check", 13, 2.4)}</span><span id="copyLabel">Copy</span></button>
    <button type="button" class="hbtn icon" id="open" title="Open in Ardia" aria-label="Open in Ardia">${icon("external", 15)}</button>
    <button type="button" class="hbtn icon" id="close" title="Close (Esc)" aria-label="Close">${icon("x", 15)}</button>
  </header>
  <div id="ctx"><button class="hbtn" type="button" id="point" title="Select an element or draw a region" aria-label="Point at screen">${icon("pointer", 14)}<span class="lbl">Point at screen</span></button><span class="ctx" id="ctxPill"></span><span class="spacer"></span>
    <button type="button" class="hbtn icon" id="compose-close" title="Cancel (Esc)" aria-label="Cancel">${icon("x", 14)}</button></div>
  <div id="log" aria-live="polite"></div>
  <div id="err" role="alert"></div>
  <form id="form">
    <textarea id="input" rows="1" placeholder="Ask anything about this&#x2026;" spellcheck="true" aria-label="Question"></textarea>
    <div class="bar">
      <span class="keys"><kbd>&#x21B5;</kbd> send<span class="dim">&#xB7;</span><kbd>esc</kbd></span>
      <span class="spacer"></span>
      <button type="button" class="round" id="mic" title="Dictate" aria-label="Dictate" style="display:none">${icon("mic", 15)}</button>
      <button type="submit" class="round" id="send" title="Send (Enter)" aria-label="Send" disabled>${icon("up", 15, 2.4)}</button>
    </div>
  </form>
</div>
<script>
${POINT_MARKDOWN_JS}
(function () {
  ${ICON_JS}
  var api = window.helmPoint;
  var body = document.body;
  var $ = function (id) { return document.getElementById(id); };
  var card = $("card"), input = $("input"), send = $("send"), log = $("log"), mic = $("mic");
  var state = null;
  var phase = "compose";
  var lastInsert = 0;
  var lastAgentText = "";
  var sending = false;
  var stick = true;
  var rows = {};
  var ctxKey = "";
  var ctxLine = null;
  var activity = null;
  var lastFit = 0;
  var copyTimer = 0;

  function fit() {
    if (phase !== "compose") return;
    var h = card.offsetHeight;
    if (!h || Math.abs(h - lastFit) < 1) return;
    lastFit = h;
    api.invoke("fit", { height: h });
  }
  function autosize() {
    var max = phase === "chat" ? 120 : 168;
    input.style.height = "auto";
    var h = Math.min(max, input.scrollHeight);
    input.style.height = h + "px";
    input.style.overflowY = input.scrollHeight > max ? "auto" : "hidden";
    fit();
  }
  function refreshSend() { send.disabled = sending || !input.value.trim(); }

  /* ---- pointed-at context (composer strip + chat chip) ---- */
  function snipText(s) {
    if (s.kind === "region") {
      var dims = String(s.summary || "").split(" \u00b7 ").slice(1).join(" \u00b7 ").replace(/^region\s*/, "").replace("\u00d7", " \u00d7 ");
      return "Region" + (dims ? " \u00b7 " + dims : "");
    }
    if (s.kind === "screen") return s.snippet || "";
    return s.snippet ? "\u201c" + s.snippet + "\u201d" : "";
  }
  function fillCtx(el, s) {
    el.textContent = "";
    var img = null;
    if (s.thumb) { img = document.createElement("img"); img.className = "thumb"; img.alt = ""; img.src = s.thumb; }
    if (img && s.kind !== "screen") el.appendChild(img);
    else {
      var tile = document.createElement("span"); setTile(tile, s.icon, s.appLabel, 11); el.appendChild(tile);
    }
    var app = document.createElement("span"); app.className = "app"; app.textContent = s.appLabel || "";
    var snip = document.createElement("span"); snip.className = "snip"; snip.textContent = snipText(s);
    el.appendChild(app); el.appendChild(snip);
    // A screen's thumbnail arrives after its name: last in the row, so nothing already shown moves.
    if (img && s.kind === "screen") el.appendChild(img);
    el.title = s.summary || "";
  }

  /** The composer strip: context with an optional x, a quiet reading hint, or the plain label. */
  function renderStrip(s) {
    var pill = $("ctxPill");
    var has = s.kind !== "plain";
    $("ctx").classList.toggle("has", has);
    if (has) fillCtx(pill, s);
    else {
      pill.textContent = ""; pill.title = "";
      var label = document.createElement("span");
      label.className = s.capturing ? "reading" : "";
      label.textContent = s.capturing ? "Reading screen\u2026" : "Ask Helm";
      pill.appendChild(label);
    }
    if (has && s.clearable) {
      var drop = document.createElement("button");
      drop.type = "button"; drop.className = "drop"; drop.title = "Don't include screen context";
      drop.setAttribute("aria-label", drop.title);
      drop.innerHTML = svg("x", 11, 2.4);
      drop.addEventListener("mousedown", function (e) { e.preventDefault(); });
      drop.addEventListener("click", function () { api.invoke("clear-context", {}); input.focus(); });
      pill.appendChild(drop);
    }
  }

  /* ---- mini-chat ---- */
  function addCaret(el) {
    var t = el.lastElementChild;
    while (t && t.lastElementChild && (/^(UL|OL|BLOCKQUOTE)$/.test(t.tagName) || (t.tagName === "LI" && /^(UL|OL)$/.test(t.lastElementChild.tagName)))) t = t.lastElementChild;
    var c = document.createElement("span"); c.className = "caret";
    if (t && /^(P|LI|H3|H4|H5)$/.test(t.tagName)) t.appendChild(c); else el.appendChild(c);
  }
  function activityRow() {
    if (activity) return activity;
    activity = document.createElement("div");
    activity.className = "activity";
    activity.innerHTML = '<span class="orb"><i></i><i></i><i></i></span><span class="txt"></span>';
    return activity;
  }
  function renderChat(chat) {
    var busy = chat.phase === "sending" || chat.phase === "working";
    $("agentName").textContent = chat.agentName || "Helm";
    $("liveDot").className = "dot" + (busy ? " live" : chat.phase === "waiting" ? " wait" : chat.phase === "error" ? " err" : "");
    if (!ctxLine) { ctxLine = document.createElement("div"); ctxLine.className = "ctxline"; var pill = document.createElement("span"); pill.className = "ctx"; fillCtx(pill, state); ctxLine.appendChild(pill); }
    ctxLine.style.display = state.kind === "plain" ? "none" : "";
    if (log.firstChild !== ctxLine) log.insertBefore(ctxLine, log.firstChild);
    var seen = {};
    var after = ctxLine;
    var streamingNow = false;
    lastAgentText = "";
    chat.messages.forEach(function (m) {
      var key = m.role + ":" + m.id;
      seen[key] = true;
      var row = rows[key];
      if (!row) { row = rows[key] = { el: document.createElement("div"), text: null, streaming: null }; row.el.className = "msg " + m.role + (m.role === "agent" ? " md" : ""); }
      if (row.text !== m.text || row.streaming !== Boolean(m.streaming)) {
        row.text = m.text; row.streaming = Boolean(m.streaming);
        if (m.role === "agent") { row.el.innerHTML = pointMd(m.text); if (m.streaming) addCaret(row.el); }
        else row.el.textContent = m.text;
      }
      if (after.nextSibling !== row.el) log.insertBefore(row.el, after.nextSibling);
      after = row.el;
      if (m.streaming) streamingNow = true;
      if (m.role === "agent" && m.text) lastAgentText = m.text;
    });
    Object.keys(rows).forEach(function (k) {
      if (seen[k]) return;
      var el = rows[k].el;
      if (el.parentNode) el.parentNode.removeChild(el);
      delete rows[k];
    });
    var row = activityRow();
    var kind = chat.phase === "error" ? "err" : chat.phase === "waiting" ? "wait" : busy && (chat.status || !streamingNow) ? "busy" : "";
    if (kind) {
      if (row.getAttribute("data-kind") !== kind) {
        row.setAttribute("data-kind", kind);
        row.querySelector(".orb").innerHTML = kind === "err" ? svg("alert", 14, 2.2) : kind === "wait" ? "" : "<i></i><i></i><i></i>";
      }
      row.className = "activity " + kind;
      row.querySelector(".txt").textContent = kind === "err" ? (chat.error || "Something went wrong") : (chat.status || "Thinking\u2026");
      var act = row.querySelector(".act");
      if (kind === "wait" && chat.threadId && !act) {
        act = document.createElement("button"); act.type = "button"; act.className = "act"; act.textContent = "Open in Ardia";
        act.addEventListener("click", function () { api.invoke("open-thread", {}); });
        row.appendChild(act);
      } else if (kind !== "wait" && act) row.removeChild(act);
      if (after.nextSibling !== row) log.insertBefore(row, after.nextSibling);
    } else if (row.parentNode) row.parentNode.removeChild(row);
    if (stick) log.scrollTop = log.scrollHeight;
    sending = chat.phase === "sending";
    $("copy").disabled = !lastAgentText;
    $("open").disabled = !chat.threadId;
  }
  function expand() {
    var h0 = card.offsetHeight;
    card.style.transition = "none";
    card.style.height = h0 + "px";
    body.classList.remove("compose"); body.classList.add("chat");
    void card.offsetHeight;
    card.style.transition = "";
    card.style.height = "";
    stick = true;
  }

  function render(s) {
    state = s;
    body.classList.add("ready");
    document.documentElement.setAttribute("data-theme", s.theme === "light" ? "light" : "dark");
    body.classList.toggle("up", Boolean(s.growUp));
    var key = [s.icon, s.appLabel, s.snippet, s.summary, s.kind, s.thumb ? s.thumb.length : 0, Boolean(s.clearable), s.kind === "plain" && Boolean(s.capturing)].join("|");
    if (key !== ctxKey) {
      ctxKey = key;
      renderStrip(s);
      if (ctxLine && ctxLine.parentNode) ctxLine.parentNode.removeChild(ctxLine);
      ctxLine = null;
    }
    $("point").style.display = s.kind === "plain" || s.kind === "screen" ? "" : "none";
    mic.style.display = s.dictationAvailable ? "" : "none";
    if (s.insert && s.insert.id !== lastInsert) {
      lastInsert = s.insert.id;
      mic.classList.remove("live");
      input.value = (input.value ? input.value.replace(/\s*$/, " ") : "") + s.insert.text;
      autosize(); input.focus();
    }
    var err = $("err");
    err.textContent = s.error || ""; err.style.display = s.error ? "flex" : "none";
    if (s.phase === "chat" && phase !== "chat") { expand(); phase = "chat"; autosize(); }
    phase = s.phase;
    body.classList.toggle("compose", phase === "compose");
    body.classList.toggle("chat", phase === "chat");
    input.placeholder = phase === "chat" ? "Ask a follow-up\u2026" : s.kind === "plain" || s.kind === "screen" ? "Ask Helm anything\u2026" : "Ask anything about this\u2026";
    if (s.chat) renderChat(s.chat);
    refreshSend();
    fit();
  }
  function submit() {
    var text = input.value.trim();
    if (!text || sending) return;
    // The answer can take a moment while the screen is still being read: hold the text until it is sent.
    sending = true; stick = true; input.readOnly = true; refreshSend();
    api.invoke("send", { text: text }).then(function (res) {
      input.readOnly = false;
      if (res && res.ok) { input.value = ""; autosize(); }
      else sending = false;
      refreshSend();
    }, function () { sending = false; input.readOnly = false; refreshSend(); });
  }

  $("form").addEventListener("submit", function (e) { e.preventDefault(); submit(); });
  input.addEventListener("input", function () { autosize(); refreshSend(); });
  input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  });
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    e.preventDefault();
    api.invoke("close", {});
  });
  log.addEventListener("scroll", function () { stick = log.scrollHeight - log.scrollTop - log.clientHeight < 32; });
  log.addEventListener("click", function (e) {
    var target = e.target && e.target.closest ? e.target : null;
    if (!target) return;
    var a = target.closest("a[data-href]");
    if (a) { e.preventDefault(); api.invoke("open-link", { url: a.getAttribute("data-href") }); return; }
    var b = target.closest(".cbtn");
    if (b) {
      var pre = b.closest(".code") && b.closest(".code").querySelector("pre");
      api.invoke("copy", { text: pre ? pre.textContent : "" }).then(function () {
        b.classList.add("done"); b.lastChild.textContent = "Copied \u2713";
        setTimeout(function () { b.classList.remove("done"); b.lastChild.textContent = "Copy"; }, 1500);
      });
    }
  });
  log.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && e.target && e.target.getAttribute && e.target.getAttribute("data-href")) {
      e.preventDefault(); api.invoke("open-link", { url: e.target.getAttribute("data-href") });
    }
  });
  $("close").addEventListener("click", function () { api.invoke("close", {}); });
  $("point").addEventListener("click", function () { api.invoke("point", {}); });
  $("compose-close").addEventListener("click", function () { api.invoke("close", {}); });
  $("open").addEventListener("click", function () { api.invoke("open-thread", {}); });
  $("copy").addEventListener("click", function () {
    if (!lastAgentText) return;
    api.invoke("copy", { text: lastAgentText }).then(function () {
      var b = $("copy");
      b.classList.add("done"); $("copyLabel").textContent = "Copied \u2713";
      clearTimeout(copyTimer);
      copyTimer = setTimeout(function () { b.classList.remove("done"); $("copyLabel").textContent = "Copy"; }, 1500);
    });
  });
  mic.addEventListener("mousedown", function (e) { e.preventDefault(); });
  mic.addEventListener("click", function () { mic.classList.toggle("live"); api.invoke("dictate", {}); input.focus(); });
  api.onState(render);
  setTimeout(function () { input.focus(); fit(); }, 0);
  window.addEventListener("focus", function () { input.focus(); });
})();
</script>
</body>
</html>`;

/** Upper bound for text the DOM hit-test returns (matches the AX helper's context cap). */
export const DOM_CONTEXT_MAX = 6000;

/**
 * DOM hit-test for Helm tabs / the shell, run via `executeJavaScript(InIsolatedWorld)`. `x` / `y`
 * are CSS px inside the page viewport. Resolves to `null` or
 * `{ rect, role, title, snippet, contextText, docTitle, url }` (rect in viewport CSS px).
 * Password fields never contribute their value.
 *
 * Context is generic (no site-specific selectors): besides the element's own text it
 * reports the enclosing list entry / card ("Surrounding item": a semantic item, or a
 * wrapper repeated among its siblings) and the nearest text-bearing neighbours
 * ("Before" / "After"), found by walking up through wrapper `<div>`s until a level
 * with siblings: modern apps nest each feed / list entry several levels deep, so the
 * pointed node itself rarely has siblings.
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
  const ownFlat = flat(own);
  const areaOf = (n) => { const b = n.getBoundingClientRect(); return b.width * b.height; };
  const isItem = (n) => SEMANTIC.test(n.tagName) || /^(row|listitem|article|treeitem|option)$/.test(roleOf(n));
  const sig = (n) => n.tagName + "|" + (typeof n.className === "string" ? n.className : "") + "|" + roleOf(n);
  const repeated = (n) => {
    const p = n.parentElement; if (!p) return false;
    const strict = sig(n) + "|" + n.childElementCount, loose = typeof n.className === "string" && n.className.trim() ? sig(n) : "";
    let seen = 0;
    for (const c of p.children) {
      if (c === n || seen > 24) continue; seen++;
      if ((sig(c) + "|" + c.childElementCount === strict || loose && sig(c) === loose) && textOf(c)) return true;
    }
    return false;
  };
  // Enclosing list entry / card: a semantic item, or a wrapper repeated among its siblings.
  let item = null;
  for (let a = pick, k = 0; a && a !== doc.body && k < 8; k++, a = a.parentElement) {
    if (areaOf(a) > VA * 0.35) break;
    if (isItem(a) || repeated(a)) { item = a; break; }
    if (textOf(a).length > 2400) break;
  }
  const itemText = item && item !== pick ? String(item.innerText !== undefined ? item.innerText : item.textContent || "").trim().replace(/\\n{3,}/g, "\\n\\n") : "";
  const itemFlat = flat(itemText);
  if (itemFlat && itemFlat !== ownFlat && itemFlat.length > ownFlat.length) add("Surrounding item:\\n" + clip(itemText, 1200));
  const seenText = new Set([ownFlat, itemFlat].filter(Boolean));
  const fresh = (t) => t && !seenText.has(t) && !(ownFlat && ownFlat.includes(t)) && !(itemFlat && itemFlat.includes(t));
  const collect = (start, dir, max, len) => {
    const out = []; let s = start;
    for (let k = 0; s && k < 8 && out.length < max; k++) {
      s = dir < 0 ? s.previousElementSibling : s.nextElementSibling;
      if (!s || isSecret(s)) continue;
      const t = textOf(s);
      if (fresh(t)) { seenText.add(t); out.push(clip(t, len)); }
    }
    return out;
  };
  let before = [], after = [];
  for (let a = item || pick, k = 0; a && a !== doc.body && k < 7; k++, a = a.parentElement) {
    if (a !== pick && areaOf(a) > VA * 0.65) break;
    before = collect(a, -1, 4, 400); after = collect(a, 1, 3, 300);
    if (before.length || after.length) break;
  }
  if (before.length) add("Before:\\n" + before.reverse().map((t) => "- " + t).join("\\n"));
  if (after.length) add("After:\\n" + after.map((t) => "- " + t).join("\\n"));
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

/**
 * What the owner can read on a Helm surface right now, run via `executeJavaScript(InIsolatedWorld)`.
 * Resolves to `{ title, url, heading, selection, contextText }` and never changes the page.
 *
 * `contextText` is the selection (labelled) followed by the text inside the viewport, in reading order:
 * open dialogs, then the main content, then everything around it. Text scrolled out of view, hidden or
 * marked `aria-hidden` is skipped, as are secret fields; cross-origin frames are skipped. The walk stops at
 * {@link DOM_CONTEXT_MAX} characters or after 25 ms, whichever comes first.
 *
 * `heading` names the current page in Helm's own navigation (its document title is always "Helm").
 */
export function buildDomScreenContextScript(): string {
  return `(() => {
  const MAX = ${DOM_CONTEXT_MAX}, STOP = performance.now() + 25;
  const flat = (s) => String(s || "").replace(/\\s+/g, " ").trim();
  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "\\u2026" : s);
  const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|CANVAS|VIDEO|AUDIO|OBJECT|EMBED|HEAD)$/i;
  const secret = (n) => n.tagName === "INPUT" && /^(password|hidden|file)$/i.test(n.type || "")
    || /password|one-time-code|cc-/i.test(n.getAttribute("autocomplete") || "")
    || /passw|passcode|secret|cvv|cvc/i.test((n.name || "") + " " + (n.id || ""));
  const isField = (n) => n.tagName === "INPUT" || n.tagName === "TEXTAREA" || n.tagName === "SELECT";
  const fieldText = (n) => {
    if (secret(n)) return "";
    if (n.tagName === "SELECT") return flat(n.selectedOptions && n.selectedOptions[0] && n.selectedOptions[0].textContent);
    if (/^(checkbox|radio)$/i.test(n.type || "")) return n.checked ? "[x]" : "[ ]";
    if (/^(range|color|image|reset)$/i.test(n.type || "")) return "";
    return n.tagName === "TEXTAREA" ? String(n.value || "").trim() : flat(n.value);
  };
  const meet = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const empty = (r) => r.right - r.left < 1 || r.bottom - r.top < 1;

  const lines = [], done = new Set();
  let used = 0, line = "";
  const over = () => used >= MAX || performance.now() > STOP;
  const flush = () => {
    const text = line.replace(/[ \\t]+/g, " ").replace(/^[ |]+|[ |]+$/g, "");
    line = "";
    if (!text || text === lines[lines.length - 1] || used >= MAX) return;
    const piece = clip(text, MAX - used);
    lines.push(piece); used += piece.length + 1;
  };
  // A long run of text (a log, a source file) is mostly scrolled away: keep the part inside the clip.
  const visiblePart = (node, text, clipRect) => {
    if (text.length < 1500) return text;
    const range = node.ownerDocument.createRange();
    const search = (past) => {
      let lo = 0, hi = text.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        range.setStart(node, mid); range.setEnd(node, Math.min(text.length, mid + 1));
        if (past(range.getBoundingClientRect())) hi = mid; else lo = mid + 1;
      }
      return lo;
    };
    const from = search((r) => r.bottom > clipRect.top);
    return text.slice(from, Math.min(Math.max(from, search((r) => r.top >= clipRect.bottom)), from + MAX));
  };
  // A long list scrolled far away from its start: bisect to the entries on screen instead of measuring every one
  // before them. Entries laid out in no particular order find nothing there, and are all looked at.
  const near = (kids, clipRect) => {
    if (kids.length < 80) return kids;
    const box = (i) => {
      for (let j = i; j < kids.length && j < i + 20; j++) {
        const r = kids[j].nodeType === 1 && kids[j].getBoundingClientRect();
        if (r && r.width > 0 && r.height > 0) return r;
      }
      return null;
    };
    const start = box(0), end = box(kids.length - 20);
    if (!start || !end) return kids;
    const down = end.top >= start.top;
    let lo = 0, hi = kids.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1, r = box(mid);
      if (!r) return kids;
      if (down ? r.bottom > clipRect.top : r.top < clipRect.bottom) hi = mid; else lo = mid + 1;
    }
    let first = -1, last = -1;
    for (let i = Math.max(0, lo - 20), miss = 0; i < kids.length && miss < 40; i++) {
      const r = kids[i].nodeType === 1 && kids[i].getBoundingClientRect();
      if (r && !empty(meet(r, clipRect))) { if (first < 0) first = i; last = i; miss = 0; } else miss++;
    }
    return first < 0 ? kids : kids.slice(first, last + 1);
  };
  const walk = (node, view, clipRect, pre, depth) => {
    if (over() || depth > 200) return;
    if (node.nodeType === 3) {
      if (empty(clipRect)) return;
      if (!/\\S/.test(node.data)) { line += " "; return; }
      const text = visiblePart(node, node.data, clipRect);
      if (!pre) { line += text.replace(/\\s+/g, " "); return; }
      text.split("\\n").forEach((part, i) => { if (i) flush(); line += part; });
      return;
    }
    if (node.nodeType !== 1 || SKIP.test(node.tagName) || done.has(node) || node.getAttribute("aria-hidden") === "true") return;
    const rect = node.getBoundingClientRect();
    const sized = rect.width > 0 && rect.height > 0;
    // Off screen and nothing spills out of the box: skip it before paying for its style (long lists are mostly this).
    const spills = () => node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1;
    const away = sized && empty(meet(rect, clipRect));
    if (away && !node.childElementCount) return;
    if (away && !spills()) return;
    const style = view.getComputedStyle(node);
    if (!style || style.display === "none" || style.opacity === "0") return;
    const bounds = style.position === "fixed" ? { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight } : clipRect;
    const seen = meet(rect, bounds);
    const clips = /auto|scroll|hidden|clip/.test(style.overflowX + " " + style.overflowY);
    // Off screen with content that spills out (a full-height body, a positioned child): go on, unless the box cuts it off.
    if (sized && empty(seen) && clips) return;
    if (clips && !sized && node !== node.ownerDocument.body) return;
    const block = !/^(inline|contents)/.test(style.display) && style.display !== "table-cell" || node.tagName === "BR";
    if (block) flush(); else if (style.display === "table-cell") line += line.trim() ? " | " : ""; else if (style.display !== "inline" && style.display !== "contents") line += " ";
    const hidden = /hidden|collapse/.test(style.visibility);
    if (node.tagName === "IFRAME" || node.tagName === "FRAME") {
      let doc = null;
      try { doc = node.contentDocument; } catch { doc = null; }
      if (doc && doc.body && !hidden) {
        const w = doc.defaultView;
        walk(doc.body, w, { left: Math.max(0, seen.left - rect.left), top: Math.max(0, seen.top - rect.top), right: seen.right - rect.left, bottom: seen.bottom - rect.top }, false, depth + 1);
      }
      flush();
    } else if (isField(node)) {
      if (!hidden && !empty(seen)) fieldText(node).split("\\n").forEach((part, i) => { if (i) flush(); line += part + " "; });
    } else if (node.tagName === "IMG") {
      const alt = flat(node.getAttribute("alt"));
      if (alt && !hidden && !empty(seen)) line += " " + clip(alt, 200) + " ";
    } else {
      const assigned = node.tagName === "SLOT" && node.assignedNodes ? node.assignedNodes() : [];
      const kids = node.shadowRoot ? node.shadowRoot.childNodes : assigned.length ? assigned : node.childNodes;
      // Bare text inside this box is only on screen when the box is.
      const inner = clips ? seen : bounds;
      const keep = /^(pre|break-spaces)/.test(style.whiteSpace || "");
      for (const child of near(Array.from(kids), inner)) {
        if (child.nodeType === 3 && (hidden || sized && empty(seen))) continue;
        walk(child, view, child.nodeType === 3 && sized ? seen : inner, keep, depth + 1);
        if (over()) break;
      }
    }
    if (block) flush();
  };

  let selection = "";
  try {
    const active = document.activeElement;
    if (active && isField(active) && active.tagName !== "SELECT") {
      if (!secret(active) && typeof active.selectionStart === "number") selection = String(active.value).slice(active.selectionStart, active.selectionEnd).trim();
    } else selection = String(window.getSelection() || "").trim();
  } catch { selection = ""; }
  selection = clip(selection, 2000);
  if (selection) { lines.push("Selected text: " + selection); used += selection.length + 16; }

  const viewport = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  const shown = (n) => { const r = n.getBoundingClientRect(); return !empty(meet(r, viewport)); };
  const roots = [];
  try {
    roots.push(...Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')).filter(shown).reverse());
    const main = Array.from(document.querySelectorAll('main, [role="main"]')).find(shown);
    const articles = main ? [] : Array.from(document.querySelectorAll("article")).filter(shown);
    if (main) roots.push(main); else if (articles.length === 1) roots.push(articles[0]);
  } catch { /* an unusual document: read the body */ }
  if (document.body) roots.push(document.body);
  for (const root of roots) {
    if (over()) break;
    try { walk(root, window, viewport, false, 0); } catch { /* a node went away: keep what was read */ }
    flush();
    done.add(root);
  }

  let heading = "";
  try {
    const current = Array.from(document.querySelectorAll('[aria-current="page"]')).find(shown);
    heading = current ? flat((current.getAttribute("title") || "").split("  ")[0]) || flat(current.textContent) : "";
  } catch { heading = ""; }
  return {
    title: clip(flat(document.title), 300), url: String(location.href).slice(0, 2000), heading: clip(heading, 80),
    selection, contextText: clip(lines.join("\\n"), MAX),
  };
})()`;
}
