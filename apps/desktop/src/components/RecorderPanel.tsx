import { AppWindow, Check, ChevronDown, Mic, Monitor, Video, Volume2, X, type LucideIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import icon from "../../assets/icons/64x64.png";
import type { CameraBubbleCorner, ClipCaptureMode, ClipRecordOptions } from "../lib/clip-recorder";
import { readClipHubUploadPref, resolveClipHubUpload, saveClipHubUploadPref } from "../lib/clip-hub";
import type { DesktopClipSource } from "../lib/desktop-bridge";
import type { HelmRecorderBridge, RecorderDevice, RecorderDevices, RecorderPermission, RecorderView } from "../lib/recorder-state";

declare global { interface Window { helmRecorder?: HelmRecorderBridge } }

/** Kept for the next clip. What to record is chosen each time. */
interface Choices {
  mode: ClipCaptureMode; mic: boolean; micId: string; camId: string; corner: CameraBubbleCorner; sound: boolean; countdown: number; transcript: boolean;
}
const FIRST: Choices = { mode: "screen-cam", mic: true, micId: "", camId: "", corner: "bottom-left", sound: false, countdown: 3, transcript: true };
const KEY = "helm.clips.recorder";
function savedChoices(): Choices {
  try { return { ...FIRST, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Choices> }; } catch { return FIRST; }
}

export function recordOptions(choices: Choices, source: DesktopClipSource | undefined, devices: RecorderDevices, uploadToHub: boolean, title: string): ClipRecordOptions {
  const { mode, mic, micId, camId, corner, sound, countdown, transcript } = choices;
  const screen = mode !== "camera";
  // One that was unplugged since is shown as "Same as the system", so that is what it has to be.
  const known = (list: RecorderDevice[], id: string) => list.some((device) => device.deviceId === id);
  return {
    mode, sourceName: screen ? source?.name : "Camera",
    ...(screen && source && { sourceId: source.id, sourceKind: source.kind, ...(source.displayId && { sourceDisplayId: source.displayId }) }),
    ...(mic && known(devices.microphones, micId) && { micDeviceId: micId }), ...(mode !== "screen" && known(devices.cameras, camId) && { camDeviceId: camId }),
    includeMic: mic, includeSystemAudio: screen && sound, bubbleCorner: corner, countdownSec: countdown, autoTranscribe: transcript, uploadToHub,
    ...(title.trim() && { title: title.trim() }),
  };
}

const OFF = "off";
function Devices({ label, icon: Icon, value, devices, off, onChange }: { label: string; icon: LucideIcon; value: string; devices: RecorderDevice[]; off?: string; onChange: (value: string) => void }) {
  // One that was unplugged since is left out, and Helm uses the system's own choice.
  const known = value === OFF || devices.some((device) => device.deviceId === value);
  return (
    <label className="row">
      <span><Icon />{label}</span>
      <select value={known ? value : ""} onChange={(event) => onChange(event.target.value)}>
        <option value="">Same as the system</option>
        {devices.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `${label} ${index + 1}`}</option>)}
        {off && <option value={OFF}>{off}</option>}
      </select>
      <ChevronDown />
    </label>
  );
}

function Switch({ label, icon: Icon, checked, onChange }: { label: string; icon?: LucideIcon; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="row">
      <span>{Icon && <Icon />}{label}</span>
      <input type="checkbox" role="switch" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}

const MODES: { value: ClipCaptureMode; label: string }[] = [{ value: "screen-cam", label: "Screen and camera" }, { value: "screen", label: "Screen" }, { value: "camera", label: "Camera" }];

function moveChoice(event: ReactKeyboardEvent<HTMLDivElement>, columns: number) {
  const row = event.currentTarget.childElementCount > columns ? columns : 1;
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -row, ArrowDown: row }[event.key];
  if (!step) return;
  event.preventDefault();
  const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
  const index = options.findIndex((option) => option === event.target);
  const next = options[(index + step + options.length) % options.length];
  next?.focus();
  next?.click();
}

export function RecorderPanel({ bridge }: { bridge: HelmRecorderBridge }) {
  const [view, setView] = useState<RecorderView>();
  const [sources, setSources] = useState<DesktopClipSource[]>();
  const [sourceId, setSourceId] = useState<string>();
  const [choices, setChoices] = useState(savedChoices);
  const [hubPref, setHubPref] = useState(() => readClipHubUploadPref());
  const [title, setTitle] = useState("");
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  const lastPress = useRef(0);
  const pickedSource = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    pickedSource.current?.scrollIntoView({ block: "nearest" });
  }, [more, sourceId, choices.mode, error]);

  const change = (patch: Partial<Choices>) => setChoices((before) => {
    const next = { ...before, ...patch };
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* kept for this clip only */ }
    return next;
  });
  const look = () => Promise.all([
    bridge.get().then(setView),
    bridge.sources().then((found) => {
      setSources(found);
      setSourceId((picked) => found.some((source) => source.id === picked) ? picked : found[0]?.id);
    }, () => setSources([])),
  ]).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));

  useEffect(() => {
    void look();
    // A key or click meant for another app must never start a clip: no button has the keyboard when the panel appears.
    const shown = () => { heading.current?.focus(); lastPress.current = performance.now(); };
    shown();
    const unheard = bridge.onShown(shown);
    // Windows were opened or closed, or macOS allowed the screen in the meantime.
    window.addEventListener("focus", look);
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") bridge.close(); };
    window.addEventListener("keydown", key);
    return () => { unheard(); window.removeEventListener("focus", look); window.removeEventListener("keydown", key); };
  }, []);

  const header = (
    <header>
      <img src={icon} width="34" height="34" alt="" />
      <h1 ref={heading} tabIndex={-1}>Record a clip</h1>
      <button type="button" className="close" aria-label="Close" onClick={() => bridge.close()}><X size={18} /></button>
    </header>
  );
  if (!view) return <main data-recorder>{header}{error && <p role="alert">{error}</p>}</main>;
  const { mode } = choices;
  const source = sources?.find((item) => item.id === sourceId);
  const screenOff = mode !== "camera" && view.platform === "darwin" && view.os.screen !== "granted";
  const upload = resolveClipHubUpload({ hubConnected: view.hub, pref: hubPref });
  const ready = mode === "camera" || (!screenOff && !!source);

  async function record() {
    if (busy || !ready) return;
    // Someone pressing again and again under this window hasn't seen it yet. (The app checks this too, from when it showed the panel.)
    const now = performance.now(), early = now - lastPress.current < 400;
    lastPress.current = now;
    if (early) return;
    setBusy(true);
    setError(undefined);
    try { await bridge.start(recordOptions(choices, source, view!, upload, title)); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setBusy(false); heading.current?.focus(); }
  }
  const allow = (kind: RecorderPermission) => { void bridge.permission(kind).then(look); };

  return (
    <main data-recorder>
      {header}
      <div className="modes" role="radiogroup" aria-label="What to record" onKeyDown={(event) => moveChoice(event, 1)}>
        {MODES.map(({ value, label }) => (
          <button key={value} type="button" role="radio" aria-checked={mode === value} tabIndex={mode === value ? 0 : -1}
            onClick={() => change({ mode: value })}>{label}</button>
        ))}
      </div>
      {mode === "camera" ? (
        <div className="camera">
          <Video size={40} strokeWidth={1.4} />
          <p>Your screen won’t be recorded.</p>
        </div>
      ) : screenOff ? (
        <section className="blocked">
          <p>Allow Helm to record your screen in macOS. You may need to reopen Helm.</p>
          <button type="button" onClick={() => allow("screen")}>Allow</button>
        </section>
      ) : (
        <div className={more ? "sources compact" : "sources"} role="radiogroup" aria-label="Screen or window"
          onKeyDown={(event) => moveChoice(event, more ? 2 : 3)}>
          {sources?.map((item) => {
            const picked = item.id === sourceId;
            const SourceIcon = item.kind === "screen" ? Monitor : AppWindow;
            return (
              <button key={item.id} type="button" role="radio" aria-checked={picked} data-source={item.id} title={item.name}
                ref={picked ? pickedSource : null} tabIndex={picked ? 0 : -1} onClick={() => setSourceId(item.id)}>
                {!more && <span className="picture">
                  {item.thumbnailDataUrl ? <img src={item.thumbnailDataUrl} alt="" /> : <SourceIcon />}
                </span>}
                <span className="caption">
                  {picked ? <Check size={14} strokeWidth={2.5} /> : more && <SourceIcon size={14} />}
                  <span className="name">{item.name}</span>
                </span>
              </button>
            );
          })}
          {sources?.length === 0 && <p>No screen or window found.</p>}
        </div>
      )}
      <section className={more ? "rows expanded" : "rows"}>
        <Devices icon={Mic} label="Microphone" value={choices.mic ? choices.micId : OFF} devices={view.microphones} off="Off" onChange={(value) => change(value === OFF ? { mic: false } : { mic: true, micId: value })} />
        {mode !== "screen" && <Devices icon={Video} label="Camera" value={choices.camId} devices={view.cameras} onChange={(camId) => change({ camId })} />}
        {mode !== "camera" && <Switch icon={Volume2} label="Computer sound" checked={choices.sound} onChange={(sound) => change({ sound })} />}
        {more && <>
          {mode === "screen-cam" && (
            <label className="row">
              <span>Camera corner</span>
              <select value={choices.corner} onChange={(event) => change({ corner: event.target.value as CameraBubbleCorner })}>
                <option value="bottom-left">Bottom left</option><option value="bottom-right">Bottom right</option><option value="top-left">Top left</option><option value="top-right">Top right</option>
              </select>
              <ChevronDown />
            </label>
          )}
          <label className="row">
            <span>Countdown</span>
            <select value={choices.countdown} onChange={(event) => change({ countdown: Number(event.target.value) })}>
              <option value={0}>Off</option><option value={3}>3 seconds</option><option value={5}>5 seconds</option>
            </select>
            <ChevronDown />
          </label>
          <Switch label="Transcript" checked={choices.transcript} onChange={(transcript) => change({ transcript })} />
          {view.hub && <Switch label="Share link on the Hub" checked={upload} onChange={(on) => { saveClipHubUploadPref(on); setHubPref(on ? "on" : "off"); }} />}
          <label className="row"><span>Title</span><input type="text" value={title} placeholder="Named by date" onChange={(event) => setTitle(event.target.value)} /></label>
        </>}
      </section>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" className="more" aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Less" : "More"}<ChevronDown size={15} /></button>
        <button type="button" className="record" data-record disabled={!ready} aria-busy={busy} onClick={() => void record()}>{busy ? "Starting…" : "Record"}</button>
      </footer>
    </main>
  );
}
