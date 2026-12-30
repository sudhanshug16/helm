// Leave room for the shadow in the transparent window.
export const CLIP_HUD_SIZE = { width: 412, height: 76 };

export const CLIP_HUD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  body {
    height: 100vh;
    display: grid;
    place-items: center;
    font: 500 13px/18px system-ui, sans-serif;
    font-variant-numeric: tabular-nums;
    color: #f3f4f6;
  }
  #pill {
    display: flex;
    align-items: center;
    width: 388px;
    height: 50px;
    padding: 8px 8px 8px 18px;
    border-radius: 25px;
    background: #2b3138;
    box-shadow: 0 2px 5px rgb(0 0 0 / 24%), 0 5px 14px -5px rgb(0 0 0 / 32%);
    -webkit-app-region: drag;
  }
  #dot { width: 9px; height: 9px; margin-right: 8px; background: #ff6565; border-radius: 50%; }
  #timer { margin-left: 8px; font-size: 14px; font-weight: 600; }
  #meter { display: flex; gap: 2px; align-items: center; margin-left: 14px; margin-right: auto; }
  #meter i { width: 3px; border-radius: 2px; background: #697684; }
  #meter i.lit { background: #f3f4f6; }
  button {
    display: grid;
    place-items: center;
    width: 35px;
    height: 34px;
    border: none;
    border-radius: 18px;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
    -webkit-app-region: no-drag;
  }
  svg { width: 17px; height: 17px; }
  #btn-cancel { color: #c5cfd9; }
  button:hover, #btn-cancel:hover { background: #404953; color: white; }
  #btn-stop {
    display: flex;
    justify-content: center;
    gap: 7px;
    width: 78px;
    margin-left: 8px;
    background: #c93636;
    color: white;
    font-weight: 600;
  }
  #btn-stop::before { content: ""; width: 10px; height: 10px; border-radius: 2px; background: currentColor; }
  #btn-stop:hover { background: #b02c2c; }
  #play, #cancel { display: none; }
  .paused #dot { background: #b2becb; }
  #pill:not(.countdown) #status { width: 65px; }
  .paused #pause { display: none; }
  .paused #play { display: block; }
  #pill.countdown { width: auto; padding-left: 20px; }
  .countdown :is(#dot, #meter, #btn-pause, #btn-restart, #btn-stop, #trash) { display: none; }
  .countdown #btn-cancel { margin-left: 18px; width: 76px; background: #404953; color: inherit; }
  .countdown #btn-cancel:hover { background: #526376; }
  .countdown #cancel { display: block; }
  #pill button:is(:focus-visible, :active) { background: #f3f4f6; color: #192431; outline: none; }
</style>
</head>
<body>
  <div id="pill" class="countdown">
    <span id="dot"></span>
    <span id="status">Recording in</span>
    <span id="timer" role="timer"></span>
    <div id="meter" role="meter" aria-label="Sound level" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"></div>
    <button id="btn-pause" type="button" title="Pause" aria-label="Pause">
      <svg viewBox="0 0 18 18" fill="currentColor" aria-hidden="true">
        <path id="pause" d="M3.5 2.5h4v13h-4zM10.5 2.5h4v13h-4z"/>
        <path id="play" d="M4 2 16 9 4 16Z"/>
      </svg>
    </button>
    <button id="btn-restart" type="button" title="Restart" aria-label="Restart">
      <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M2 2.7v4.7h4.7M2.3 7.2a6.7 6.7 0 1 1 .8 5.5"/>
      </svg>
    </button>
    <button id="btn-cancel" type="button" title="Cancel" aria-label="Cancel">
      <svg id="trash" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M2 4.5h14M6.5 4V2h5v2M4 5l.7 10q0 1 1 1h6.6q1 0 1-1L14 5M7.5 8v5M10.5 8v5"/>
      </svg>
      <span id="cancel">Cancel</span>
    </button>
    <button id="btn-stop" type="button" title="Stop and save">Stop</button>
  </div>
  <script>
    const pill = document.getElementById("pill");
    const label = document.getElementById("status");
    const timer = document.getElementById("timer");
    const meter = document.getElementById("meter");
    const btnPause = document.getElementById("btn-pause");
    const btnCancel = document.getElementById("btn-cancel");
    for (let i = 0; i < 6; i++) {
      const bar = document.createElement("i");
      bar.style.height = (5 + i * 2) + "px";
      meter.append(bar);
    }
    function fmt(ms) {
      const s = Math.max(0, Math.floor((ms || 0) / 1000));
      return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
    }
    function send(action) {
      document.title = "HELM_CLIP_CMD:" + action + ":" + Date.now();
    }
    btnPause.addEventListener("click", () => send("toggle-pause"));
    document.getElementById("btn-restart").addEventListener("click", () => send("restart"));
    document.getElementById("btn-stop").addEventListener("click", () => send("stop"));
    btnCancel.addEventListener("click", () => send("cancel"));
    window.__helmClipHudUpdate = function(state) {
      const starting = state.phase === "starting";
      const counting = starting || state.phase === "countdown";
      const paused = state.phase === "paused";
      pill.className = counting ? "countdown" : state.phase;
      label.textContent = starting ? "Starting…" : counting ? "Recording in" : paused ? "Paused" : "Recording";
      timer.textContent = starting ? "" : counting ? String(state.countdown || 3) : fmt(state.durationMs);
      btnPause.title = btnPause.ariaLabel = paused ? "Resume" : "Pause";
      btnCancel.title = btnCancel.ariaLabel = counting ? "Cancel" : "Discard";
      const level = paused || counting ? 0 : Math.max(0, Math.min(1, state.level || 0));
      meter.setAttribute("aria-valuenow", Math.round(level * 100));
      Array.from(meter.children).forEach((bar, i) => bar.classList.toggle("lit", i < level * meter.children.length));
    };
  </script>
</body>
</html>`;
