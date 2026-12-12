/**
 * The floating Dictation Pill page + the geometry shared with `dictation.ts`.
 *
 * The page talks to the main process only through `window.helmDictationHud`
 * (`dictation-hud-preload.ts`): it reports its drag layout and mic-picker clicks, and renders
 * whatever state main pushes. Keep this file ASCII (unicode goes in as `\\uXXXX` escapes).
 *
 * Window layout: the pill row is always {@link HUD_PILL_HEIGHT} tall. With the mic list open the
 * window grows by {@link dictationHudPopoverHeight} below the pill (`down`) or above it (`up`, the
 * pill stays at the bottom of the window) so the pill never moves on screen.
 */

export const HUD_WIDTH = 360;
export const HUD_PILL_HEIGHT = 56;
const POP_WIDTH = 300;
const POP_ROW = 30;
const POP_PAD = 5;
const POP_FOOTER = 31;
const POP_GAP = 4;
const POP_SHADOW = 10;
const POP_MAX_ROWS = 6;

export type HudRect = { x: number; y: number; width: number; height: number };
export type HudPopoverDirection = "down" | "up";
export interface HudExpansion { direction: HudPopoverDirection; popoverHeight: number }
/** Page-reported hit areas (page coordinates): drags start on `pill`, never inside `noDrag`. */
export interface HudDragLayout { pill: HudRect; noDrag: HudRect[] }

/** Extra window height for the mic list (`deviceCount` rows, capped + scrolling; footer when overridden). */
export function dictationHudPopoverHeight(deviceCount: number, hasReset: boolean): number {
  const rows = Math.max(1, Math.min(POP_MAX_ROWS, Math.floor(deviceCount)));
  return POP_GAP + POP_PAD * 2 + rows * POP_ROW + (hasReset ? POP_FOOTER : 0) + POP_SHADOW;
}

/**
 * HUD window bounds for a pill anchored at `anchor` (the pill row's top-left on screen). Opens the
 * list downward when it fits in the work area, else upward, else toward the roomier side. The pill
 * row always lands at exactly `anchor`.
 */
export function dictationHudBounds(
  anchor: { x: number; y: number },
  workArea: HudRect,
  popoverHeight: number,
): HudRect & { direction: HudPopoverDirection } {
  const x = Math.round(anchor.x);
  const y = Math.round(anchor.y);
  if (popoverHeight <= 0) return { x, y, width: HUD_WIDTH, height: HUD_PILL_HEIGHT, direction: "down" };
  const below = workArea.y + workArea.height - (y + HUD_PILL_HEIGHT);
  const above = y - workArea.y;
  const direction: HudPopoverDirection = below >= popoverHeight || (above < popoverHeight && below >= above) ? "down" : "up";
  return {
    x,
    y: direction === "down" ? y : y - popoverHeight,
    width: HUD_WIDTH,
    height: HUD_PILL_HEIGHT + popoverHeight,
    direction,
  };
}

/** The pill row's screen top-left for HUD window `bounds` (shifted when the list opens upward). */
export function dictationHudAnchor(bounds: { x: number; y: number }, expansion?: HudExpansion): { x: number; y: number } {
  return { x: bounds.x, y: expansion?.direction === "up" ? bounds.y + expansion.popoverHeight : bounds.y };
}

const inside = (r: HudRect, x: number, y: number) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;

/** Whether a mouse-down at page point (x, y) starts a pill drag (on the pill, outside `[data-no-drag]`). */
export function dictationHudCanDrag(x: number, y: number, layout?: HudDragLayout): boolean {
  if (!layout) return false;
  return inside(layout.pill, x, y) && !layout.noDrag.some((r) => inside(r, x, y));
}

/**
 * `pointer`: Helm moves the window itself from mouse events (never activates the app). `native`:
 * only on Wayland, where clients cannot position windows and the compositor must run the move.
 */
export function dictationHudDragMode(platform: NodeJS.Platform, env: { waylandDisplay?: string; ozonePlatform?: string }): "pointer" | "native" {
  return platform === "linux" && Boolean(env.waylandDisplay) && env.ozonePlatform !== "x11" ? "native" : "pointer";
}

const MIC_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/></svg>';
const CHEVRON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
const CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

/**
 * The pill page. `nativeDrag` (Wayland only) marks the pill as a compositor drag region; everywhere
 * else dragging is done by `DictationManager` from mouse events, because a Chromium drag region on
 * macOS runs `performWindowDragWithEvent:`, which activates Helm and raises its main window.
 */
export const hudHtml = (nativeDrag: boolean) => `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; -webkit-user-select: none; }
  html, body { width: 100%; height: 100%; background: transparent; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif; }
  #wrap { display: flex; flex-direction: column; width: 100%; height: 100%; }
  #wrap.up { flex-direction: column-reverse; }
  #row { flex: none; height: ${HUD_PILL_HEIGHT}px; display: flex; align-items: center; justify-content: center; }
  #pill {
    ${nativeDrag ? "-webkit-app-region: drag; app-region: drag;" : ""} cursor: grab;
    display: inline-flex; align-items: center; gap: 10px;
    height: 40px; padding: 0 14px; border-radius: 999px;
    background: rgba(15, 17, 23, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45), 0 1px 0 rgba(255, 255, 255, 0.08) inset;
    color: #f4f5f7; font-size: 12px; font-weight: 500;
    letter-spacing: -0.01em; max-width: 340px;
  }
  #pill.dragging { cursor: grabbing; }
  #pill.has-mic { padding-right: 5px; }
  .grip { width: 8px; height: 14px; flex: none; opacity: .55;
    background: radial-gradient(circle, #e5e7eb 1px, transparent 1.3px) 0 0 / 4px 5px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: #ef4444; }
  .dot.ok { background: #22c55e; }
  .dot.warn { background: #f59e0b; }
  .dot.spin {
    background: transparent; border: 1.75px solid rgba(255,255,255,0.22);
    border-top-color: #60a5fa; animation: spin 0.7s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  .bars { display: flex; align-items: center; gap: 2.5px; height: 18px; }
  .bar { width: 2.5px; border-radius: 2px; background: #e5e7eb; height: 4px; transition: height 55ms ease-out; }
  .label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 220px; }
  #pill.has-mic .label { max-width: 150px; }
  .timer { font-variant-numeric: tabular-nums; color: rgba(244,245,247,0.62); font-size: 11px; }
  .badge { display: none; flex-shrink: 0; height: 18px; padding: 0 7px; border-radius: 999px; align-items: center;
    font-size: 10px; font-weight: 600; letter-spacing: 0.01em; color: #ede9fe; background: rgba(139, 92, 246, 0.32); }
  #mic { ${nativeDrag ? "-webkit-app-region: no-drag; app-region: no-drag;" : ""}
    display: none; position: relative; flex: none; align-items: center; gap: 1px; height: 30px; padding: 0 7px 0 8px;
    border: 0; border-radius: 999px; cursor: pointer; font: inherit;
    color: rgba(244,245,247,0.78); background: rgba(255,255,255,0.07); }
  #mic.show { display: inline-flex; }
  #mic:hover, #mic.open { color: #fff; background: rgba(255,255,255,0.14); }
  #mic svg { width: 14px; height: 14px; }
  #mic .chev { width: 10px; height: 10px; opacity: .7; }
  #mic.switching { opacity: .55; }
  #mic.temp { color: #6ee7b7; background: rgba(16,185,129,0.16); }
  #mic.temp::after { content: ""; position: absolute; top: 5px; right: 5px; width: 5px; height: 5px; border-radius: 50%; background: #34d399; }
  #pop { ${nativeDrag ? "-webkit-app-region: no-drag; app-region: no-drag;" : ""}
    display: none; flex: none; width: ${POP_WIDTH}px; align-self: center; flex-direction: column; overflow: hidden;
    padding: ${POP_PAD}px; border-radius: 14px;
    background: rgba(15, 17, 23, 0.96); border: 1px solid rgba(255,255,255,0.14);
    box-shadow: 0 8px 24px rgba(0,0,0,0.45), 0 1px 0 rgba(255,255,255,0.06) inset;
    color: #f4f5f7; font-size: 12px; animation: pop-in 110ms ease-out; }
  #wrap.open #pop { display: flex; }
  #wrap.down #pop { margin-top: ${POP_GAP}px; }
  #wrap.up #pop { margin-bottom: ${POP_GAP}px; }
  @keyframes pop-in { from { opacity: 0; transform: scale(.98); } to { opacity: 1; transform: none; } }
  #list { overflow-y: auto; max-height: ${POP_MAX_ROWS * POP_ROW}px; }
  #list::-webkit-scrollbar { width: 0; }
  .row { display: flex; align-items: center; gap: 8px; height: ${POP_ROW}px; padding: 0 8px; border-radius: 8px; cursor: pointer; }
  .row:hover { background: rgba(255,255,255,0.09); }
  .row .check { width: 13px; height: 13px; flex: none; color: #f4f5f7; visibility: hidden; }
  .row.active .check { visibility: visible; }
  .row .name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: rgba(244,245,247,0.86); }
  .row.active .name { color: #fff; font-weight: 600; }
  .row.empty { cursor: default; color: rgba(244,245,247,0.55); }
  .row.empty:hover { background: transparent; }
  .tag { flex: none; height: 16px; padding: 0 6px; border-radius: 999px; display: inline-flex; align-items: center;
    font-size: 9.5px; font-weight: 600; letter-spacing: .02em; color: rgba(244,245,247,0.6); background: rgba(255,255,255,0.08); }
  .tag.temp { color: #a7f3d0; background: rgba(16,185,129,0.2); }
  #foot { display: none; align-items: center; justify-content: space-between; gap: 8px; height: ${POP_FOOTER}px;
    margin-top: 0; border-top: 1px solid rgba(255,255,255,0.09); padding: 1px 8px 0; }
  #foot.show { display: flex; }
  #reset { border: 0; background: transparent; font: inherit; font-size: 11.5px; color: #93c5fd; cursor: pointer; padding: 4px 0; }
  #reset:hover { color: #bfdbfe; }
  #note { min-width: 0; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 11px; color: #fbbf24; text-align: right; }
  /* Talk to Agent: violet identity so it is never confused with Dictate & Paste (emerald/red). */
  #pill.agent { border-color: rgba(167, 139, 250, 0.55); box-shadow: 0 10px 30px rgba(0,0,0,0.45), 0 0 0 1px rgba(139,92,246,0.25), 0 0 18px rgba(139,92,246,0.35); }
  #pill.agent .badge { display: inline-flex; }
  #pill.agent .dot { background: #8b5cf6; }
  #pill.agent .dot.ok { background: #a78bfa; }
  #pill.agent .dot.warn { background: #f59e0b; }
  #pill.agent .dot.spin { background: transparent; border-top-color: #a78bfa; }
  #pill.agent .bar { background: #c4b5fd; }
  #pill.agent #mic.temp { color: #ddd6fe; background: rgba(139,92,246,0.24); }
  #pill.agent #mic.temp::after { background: #a78bfa; }
  #wrap.agent #pop { border-color: rgba(167,139,250,0.4); }
  #wrap.agent .tag.temp { color: #ddd6fe; background: rgba(139,92,246,0.26); }
</style>
</head>
<body>
  <div id="wrap" class="down">
    <div id="row">
      <div id="pill" title="Drag to move">
        <span class="grip" aria-hidden="true"></span>
        <span id="badge" class="badge">Agent</span>
        <span id="dot" class="dot"></span>
        <span id="bars" class="bars" style="display:none">
          <span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span>
        </span>
        <span id="label" class="label">Listening</span>
        <span id="timer" class="timer"></span>
        <button id="mic" type="button" data-no-drag aria-haspopup="listbox" aria-label="Switch microphone">${MIC_SVG}<span class="chev">${CHEVRON_SVG}</span></button>
      </div>
    </div>
    <div id="pop" data-no-drag role="listbox" aria-label="Microphones">
      <div id="list"></div>
      <div id="foot"><button id="reset" type="button">Reset to default</button><span id="note"></span></div>
    </div>
  </div>
  <script>
    const hud = window.helmDictationHud;
    const wrap = document.getElementById("wrap");
    const pill = document.getElementById("pill");
    const dot = document.getElementById("dot");
    const bars = document.getElementById("bars");
    const barNodes = [...bars.querySelectorAll(".bar")];
    const label = document.getElementById("label");
    const timer = document.getElementById("timer");
    const micBtn = document.getElementById("mic");
    const list = document.getElementById("list");
    const foot = document.getElementById("foot");
    const note = document.getElementById("note");
    const CHECK = ${JSON.stringify(CHECK_SVG)};
    const weights = [0.45, 0.75, 1.0, 0.85, 0.95, 0.65, 0.4];
    let micKey = "";
    let layoutKey = "";
    let latestMic = null;
    function fmt(ms) {
      const s = Math.max(0, Math.floor((ms || 0) / 1000));
      const m = Math.floor(s / 60);
      return m + ":" + String(s % 60).padStart(2, "0");
    }
    function shortName(raw) {
      const s = String(raw || "").replace(/^(Default|Communications)\\s*-\\s*/i, "")
        .replace(/\\s*\\([0-9a-f]{4}:[0-9a-f]{4}\\)\\s*$/i, "")
        .replace(/\\s*\\((built-in|bluetooth|usb audio|virtual|wireless|hands-free( ag audio)?)\\)\\s*$/i, "")
        .replace(/\\s+(hands-free( ag audio)?|stereo)$/i, "").trim();
      return s || "Microphone";
    }
    function rect(el) {
      const b = el.getBoundingClientRect();
      return { x: Math.round(b.left), y: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height) };
    }
    function reportLayout() {
      if (!hud) return;
      const noDrag = [...document.querySelectorAll("[data-no-drag]")].map(rect).filter((r) => r.width > 0 && r.height > 0);
      const next = { pill: rect(pill), noDrag };
      const key = JSON.stringify(next);
      if (key === layoutKey) return;
      layoutKey = key;
      hud.action("layout", next);
    }
    function renderMics(mic) {
      latestMic = mic;
      const key = JSON.stringify(mic || null);
      if (key === micKey) return;
      micKey = key;
      list.textContent = "";
      const devices = (mic && mic.devices) || [];
      if (devices.length === 0) {
        const empty = document.createElement("div");
        empty.className = "row empty";
        empty.textContent = "No microphones found";
        list.appendChild(empty);
      }
      for (const d of devices) {
        const row = document.createElement("div");
        row.className = "row" + (d.deviceId === mic.activeId ? " active" : "");
        row.setAttribute("role", "option");
        row.title = d.label;
        row.innerHTML = CHECK;
        row.firstChild.setAttribute("class", "check");
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = shortName(d.label);
        row.appendChild(name);
        const temp = mic.isTemporary && d.deviceId === mic.activeId;
        if (temp || d.deviceId === mic.defaultId) {
          const tag = document.createElement("span");
          tag.className = temp ? "tag temp" : "tag";
          tag.textContent = temp ? "Temp" : "Default";
          row.appendChild(tag);
        }
        row.addEventListener("click", (event) => {
          event.stopPropagation();
          // Picking the setup default clears the temporary override.
          hud && hud.action("select-mic", { deviceId: d.deviceId === mic.defaultId ? null : d.deviceId });
        });
        list.appendChild(row);
      }
      foot.className = mic && (mic.isTemporary || mic.error) ? "show" : "";
      document.getElementById("reset").style.visibility = mic && mic.isTemporary ? "visible" : "hidden";
      note.textContent = (mic && mic.error) || "";
      note.title = note.textContent;
      const active = devices.find((d) => d.deviceId === (mic && mic.activeId));
      const activeName = (mic && mic.activeLabel) || (active && active.label) || "System default";
      micBtn.title = (mic && mic.isTemporary ? "Temporary mic: " : "Microphone: ") + activeName + (mic && mic.switching ? " (switching\\u2026)" : "");
    }
    micBtn.addEventListener("click", (event) => { event.stopPropagation(); hud && hud.action("toggle-mics"); });
    document.getElementById("reset").addEventListener("click", (event) => { event.stopPropagation(); hud && hud.action("select-mic", { deviceId: null }); });
    document.getElementById("pop").addEventListener("click", (event) => event.stopPropagation());
    // A click on the transparent area around an open list closes it.
    document.body.addEventListener("click", (event) => {
      if (wrap.classList.contains("open") && !pill.contains(event.target)) hud && hud.action("close-mics");
    });
    function render(state) {
      const phase = state.phase || "idle";
      const agent = state.mode === "agent";
      const who = state.target || "agent";
      const picker = state.picker || {};
      const mic = state.mic;
      const micShown = Boolean(hud) && phase === "listening" && Boolean(mic) && mic.devices.length > 0;
      pill.className = (agent ? "agent" : "") + (micShown ? " has-mic" : "") + (state.dragging ? " dragging" : "");
      wrap.className = (picker.direction === "up" ? "up" : "down") + (picker.open && micShown ? " open" : "") + (agent ? " agent" : "");
      micBtn.className = (micShown ? "show" : "") + (picker.open ? " open" : "") + (mic && mic.isTemporary ? " temp" : "") + (mic && mic.switching ? " switching" : "");
      micBtn.setAttribute("aria-expanded", picker.open ? "true" : "false");
      if (micShown) renderMics(mic);
      if (phase === "listening") {
        dot.className = "dot";
        bars.style.display = "flex";
        const lv = Math.max(0.05, Math.min(1, Number(state.level || 0)));
        barNodes.forEach((b, i) => {
          const jitter = 0.8 + 0.35 * Math.sin(Date.now() / 90 + i * 1.4);
          const h = Math.max(3, Math.min(17, Math.round(3 + lv * 14 * weights[i] * jitter)));
          b.style.height = h + "px";
        });
        label.textContent = state.detail || (agent ? "Listening for " + who + "\\u2026" : "Listening");
        timer.textContent = fmt(state.durationMs);
      } else if (phase === "transcribing" || phase === "polishing") {
        dot.className = "dot spin";
        bars.style.display = "none";
        label.textContent = state.detail || (agent ? "Sending to " + who + "\\u2026" : phase === "polishing" ? "Polishing\\u2026" : "Transcribing\\u2026");
        timer.textContent = state.durationMs ? fmt(state.durationMs) : "";
      } else if (phase === "done") {
        dot.className = "dot ok";
        bars.style.display = "none";
        label.textContent = state.detail || (agent ? "Sent to " + who + " \\u2713" : "Pasted");
        timer.textContent = "";
      } else if (phase === "error") {
        dot.className = "dot warn";
        bars.style.display = "none";
        label.textContent = state.detail || "Saved locally";
        timer.textContent = "";
      }
      requestAnimationFrame(reportLayout);
    }
    // Fallback entry point when the preload is unavailable (state only; no mic switching or drag layout).
    window.__helmHudUpdate = render;
    if (hud) hud.onState(render);
  </script>
</body>
</html>`;
