import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Camera,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  Cloud,
  CloudOff,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Film,
  Mic,
  MicOff,
  Monitor,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Scissors,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Video,
  Volume2,
  VolumeX,
} from "lucide-react";
import type { ClipRecord, HubStatus } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, EmptyState, openExternal, Panel, Pill, Segmented, Spinner, Toggle, useAction, ViewHeader } from "../components/ui";
import {
  cancelClipRecording,
  getClipPreviewStream,
  getClipRecorderState,
  recoverableSpools,
  restartClipRecording,
  startClipRecording,
  stopClipRecording,
  subscribeClipRecorder,
  togglePauseClipRecording,
  type CameraBubbleCorner,
  type ClipCaptureMode,
  type ClipRecorderState,
} from "../lib/clip-recorder";
import {
  hubHostLabel,
  isHubConnected,
  publishClipToHub,
  readClipHubUploadPref,
  resolveClipHubUpload,
  saveClipHubUploadPref,
  type ClipHubUploadPref,
} from "../lib/clip-hub";
import { isBrowserTab } from "../lib/browser-tab-flag";
import { getDesktopBridge, type DesktopClipSource, type DesktopClipSpool } from "../lib/desktop-bridge";
import { clearSentDraft, useDraft } from "../lib/drafts";
import { formatBytes } from "../lib/browser-features";
import type { OsPermissionsSnapshot } from "../lib/permissions";
import { tokenForPod } from "../lib/pod-config";
import { age, shortTime } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";

const SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;

function fmtClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

export function ClipsView() {
  const { origin, podConfig, callSystem, notify, openSettings, navigate } = useHelmStore(useShallow((s) => ({
    origin: s.origin,
    podConfig: s.podConfig,
    callSystem: s.callSystem,
    notify: s.notify,
    openSettings: s.openSettings,
    navigate: s.navigate,
  })));

  const clipsBridge = getDesktopBridge()?.clips;
  const permsBridge = getDesktopBridge()?.permissions;
  /** Only the app itself records, so a browser tab offers no button for it. */
  const canRecord = !isBrowserTab() || !!clipsBridge;
  const action = useAction();

  const [clips, setClips] = useState<ClipRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [spools, setSpools] = useState<DesktopClipSpool[]>([]);
  const [studioOpen, setStudioOpen] = useState(false);

  const [recState, setRecState] = useState<ClipRecorderState>(() => getClipRecorderState());
  const [sources, setSources] = useState<DesktopClipSource[]>([]);
  const [ffmpegAvailable, setFfmpegAvailable] = useState(false);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [osPerms, setOsPerms] = useState<OsPermissionsSnapshot | null>(null);
  const [mode, setMode] = useState<ClipCaptureMode>("screen-cam");
  const [selectedSourceId, setSelectedSourceId] = useState<string>("");
  const [includeMic, setIncludeMic] = useState(true);
  const [includeSystemAudio, setIncludeSystemAudio] = useState(false);
  const [bubbleCorner, setBubbleCorner] = useState<CameraBubbleCorner>("bottom-left");
  const [countdownSec, setCountdownSec] = useState(3);
  const [autoTranscribe, setAutoTranscribe] = useState(true);
  const [titleDraft, setTitleDraft, clearTitleDraft] = useDraft("clips.record.title");
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [cams, setCams] = useState<MediaDeviceInfo[]>([]);
  const [micDeviceId, setMicDeviceId] = useState<string>("");
  const [camDeviceId, setCamDeviceId] = useState<string>("");
  const [hubStatus, setHubStatus] = useState<HubStatus | null>(null);
  const [hubPref, setHubPref] = useState<ClipHubUploadPref>(() => readClipHubUploadPref());
  const hubConnected = isHubConnected(hubStatus);
  const uploadToHub = resolveClipHubUpload({ hubConnected, pref: hubPref });

  const loadHubStatus = useCallback(async () => {
    try {
      setHubStatus(await callSystem("hub.status", {}));
    } catch {
      setHubStatus(null); // older pods without Hub support → plain pod uploads
    }
  }, [callSystem]);

  const loadClips = useCallback(async () => {
    try {
      const res = await callSystem("clips.list", {});
      setClips(res.clips);
    } catch (e) {
      // Pods without Clips support answer "unknown method".
      if (!/method_not_found|unknown method/i.test(errorText(e))) notify(errorText(e));
    } finally {
      setLoading(false);
    }
    if (clipsBridge) {
      try {
        const list = await clipsBridge.listSpools();
        setSpools(recoverableSpools(list));
      } catch { /* ignore */ }
    }
  }, [callSystem, clipsBridge, notify]);

  const loadStudioDevices = useCallback(async () => {
    if (permsBridge) {
      try {
        const snap = await permsBridge.getSnapshot();
        setOsPerms(snap.os);
      } catch { /* ignore */ }
    }
    if (clipsBridge) {
      setSourcesLoading(true);
      try {
        const res = await clipsBridge.listSources();
        setSources(res.sources);
        setFfmpegAvailable(res.ffmpegAvailable);
        setSelectedSourceId((prev) => prev && res.sources.some((s) => s.id === prev) ? prev : (res.sources[0]?.id ?? ""));
      } catch {
        /* likely missing Screen Recording OS permission */
      } finally {
        setSourcesLoading(false);
      }
    }
    if (typeof navigator !== "undefined" && navigator.mediaDevices?.enumerateDevices) {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        setMics(devices.filter((d) => d.kind === "audioinput"));
        setCams(devices.filter((d) => d.kind === "videoinput"));
      } catch { /* ignore */ }
    }
  }, [clipsBridge, permsBridge]);

  useEffect(() => {
    void loadClips();
  }, [loadClips]);

  useEffect(() => {
    return subscribeClipRecorder(setRecState);
  }, []);

  useEffect(() => {
    if (studioOpen) void loadStudioDevices();
  }, [studioOpen, loadStudioDevices]);

  useEffect(() => {
    void loadHubStatus();
  }, [loadHubStatus, studioOpen]);

  // Listen to global hotkey / HUD commands forwarded from main process
  useEffect(() => {
    if (!clipsBridge?.onHudCommand) return;
    return clipsBridge.onHudCommand(({ action: cmd }) => {
      if (cmd === "toggle-pause") togglePauseClipRecording();
      else if (cmd === "stop") stopClipRecording();
      else if (cmd === "cancel") cancelClipRecording();
      else if (cmd === "restart") restartClipRecording();
      else if (cmd === "shortcut-toggle") {
        const cur = getClipRecorderState();
        if (cur.phase === "recording" || cur.phase === "paused" || cur.phase === "countdown") {
          stopClipRecording();
        } else {
          setSelectedId(undefined);
          setStudioOpen(true);
        }
      }
    });
  }, [clipsBridge]);

  // ⌘P (or another surface) asked for a specific clip: open it.
  const entityLink = useHelmStore((s) => s.entityLink);
  useEffect(() => {
    if (entityLink?.kind !== "clip") return;
    useHelmStore.getState().clearEntityLink(entityLink.nonce);
    setStudioOpen(false);
    setSelectedId(entityLink.id);
  }, [entityLink]);

  const selectedClip = useMemo(() => clips.find((c) => c.id === selectedId), [clips, selectedId]);
  // Activity context: the clip on screen is what "this clip" means to Talk to Agent / helm_user_activity.
  useEffect(() => {
    const { setViewDetail } = useHelmStore.getState();
    setViewDetail(selectedClip ? { section: "clips", entityId: selectedClip.id, title: selectedClip.title } : undefined);
  }, [selectedClip]);

  const handleClipReady = useCallback((clip: ClipRecord) => {
    setClips((prev) => {
      const idx = prev.findIndex((c) => c.id === clip.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = clip;
        return next;
      }
      return [clip, ...prev];
    });
    setSelectedId(clip.id);
    setStudioOpen(false);
    void loadClips();
  }, [loadClips]);

  const handleStartRecording = () => {
    const chosen = sources.find((s) => s.id === selectedSourceId);
    void startClipRecording(
      {
        mode,
        sourceId: mode === "camera" ? undefined : selectedSourceId,
        sourceName: mode === "camera" ? "Camera" : chosen?.name,
        ...(mode !== "camera" && chosen ? { sourceKind: chosen.kind, ...(chosen.displayId ? { sourceDisplayId: chosen.displayId } : {}) } : {}),
        micDeviceId: micDeviceId || undefined,
        camDeviceId: camDeviceId || undefined,
        includeMic,
        includeSystemAudio,
        bubbleCorner,
        countdownSec,
        autoTranscribe,
        uploadToHub,
        title: titleDraft.trim() || undefined,
      },
      (clip) => { clearTitleDraft(); handleClipReady(clip); },
    );
  };

  const fullWatchUrl = (clip: ClipRecord) => `${origin.replace(/\/+$/, "")}${clip.watchPath ?? `/clips/${clip.id}`}`;
  const fullVideoUrl = (clip: ClipRecord) => `${origin.replace(/\/+$/, "")}${clip.videoPath ?? `/clips/${clip.id}/video`}`;
  const fullThumbUrl = (clip: ClipRecord) => clip.thumbPath ? `${origin.replace(/\/+$/, "")}${clip.thumbPath}` : undefined;

  /** The shareable link: the public Hub link once uploaded, otherwise the pod watch page. */
  const shareUrl = (clip: ClipRecord) => clip.hubShare?.watchUrl || fullWatchUrl(clip);

  const copyWatchLink = async (clip: ClipRecord) => {
    try {
      await navigator.clipboard.writeText(shareUrl(clip));
      notify(clip.hubShare?.watchUrl ? "Copied Hub link" : "Copied clip watch link");
    } catch (e) {
      notify(errorText(e));
    }
  };

  const deleteClip = (clip: ClipRecord) => {
    void action.run(async () => {
      await callSystem("clips.delete", { id: clip.id });
      setClips((prev) => prev.filter((c) => c.id !== clip.id));
      if (selectedId === clip.id) setSelectedId(undefined);
      notify(`Deleted "${clip.title}"`);
    });
  };

  const recoverSpool = (spool: DesktopClipSpool) => {
    if (!clipsBridge) return;
    void action.run(async () => {
      const token = tokenForPod(podConfig, origin);
      const uploaded = await clipsBridge.uploadSpoolToPod({ id: spool.id, origin, token }) as { clip: ClipRecord };
      handleClipReady(uploaded.clip);
      notify(`Recovered "${uploaded.clip.title}"`);
    });
  };

  if (selectedClip) {
    return (
      <ClipDetailView
        clip={selectedClip}
        watchUrl={fullWatchUrl(selectedClip)}
        videoUrl={fullVideoUrl(selectedClip)}
        thumbUrl={fullThumbUrl(selectedClip)}
        ffmpegAvailable={ffmpegAvailable}
        onBack={() => setSelectedId(undefined)}
        onUpdated={(next) => setClips((prev) => prev.map((c) => (c.id === next.id ? next : c)))}
        onDelete={() => deleteClip(selectedClip)}
        onCopyLink={() => void copyWatchLink(selectedClip)}
        hubConnected={hubConnected}
        onSendToAgent={() => {
          const snippet = [
            `Clip: ${selectedClip.title} (${fullWatchUrl(selectedClip)})`,
            selectedClip.summary ? `Summary: ${selectedClip.summary}` : "",
            selectedClip.transcript ? `Transcript:\n${selectedClip.transcript}` : "",
          ].filter(Boolean).join("\n\n");
          void navigator.clipboard.writeText(snippet).then(
            // Copied first: a page that is no longer on screen may not write to the clipboard.
            () => { notify("Opened Chat & copied clip context to clipboard"); navigate("agents"); },
            (e: unknown) => notify(errorText(e)),
          );
        }}
      />
    );
  }

  const screenDenied = osPerms?.platform === "darwin" && osPerms.screen !== "granted" && mode !== "camera";
  const micDenied = osPerms?.platform === "darwin" && (osPerms.microphone === "denied" || osPerms.microphone === "restricted") && includeMic;
  const camDenied = osPerms?.platform === "darwin" && (osPerms.camera === "denied" || osPerms.camera === "restricted") && mode !== "screen";
  const isRecording = recState.phase !== "idle";

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-clips-view>
      <ViewHeader title="Clips" icon={Video}>
        <div className="flex items-center gap-2">
          <button type="button" className="btn btn-sm" onClick={() => void loadClips()} title="Refresh clips">
            <RefreshCw size={13} />
          </button>
          {isRecording ? (
            <button type="button" className="btn btn-danger btn-sm" onClick={stopClipRecording}>
              <Square size={12} fill="currentColor" /> Stop ({fmtClock(recState.durationMs)})
            </button>
          ) : !canRecord ? <span className="text-xs text-fg-3">Recording isn't available in this version of Helm.</span> : (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              data-new-clip-btn
              onClick={() => setStudioOpen((v) => !v)}
            >
              <Circle size={11} className="text-bad" fill="currentColor" /> {studioOpen ? "Close Recorder" : "New Clip"}
            </button>
          )}
        </div>
      </ViewHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[1120px] flex-col gap-5 px-5 py-5 md:px-7">
          {isRecording && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-bad/40 bg-bad-soft/40 px-4 py-3" data-recording-banner>
              <div className="flex items-center gap-3">
                <LiveCameraPreview recState={recState} />
                <span className={cx("size-2.5 rounded-full", recState.phase === "paused" ? "bg-warn" : "animate-pulse bg-bad")} />
                <div>
                  <div className="text-sm font-semibold text-fg">
                    {recState.phase === "countdown"
                      ? `Starting in ${recState.countdown}…`
                      : recState.phase === "finishing"
                        ? recState.options?.uploadToHub ? "Saving to pod, then uploading to Hub…" : "Saving & uploading clip…"
                        : recState.phase === "paused"
                          ? `Paused · ${fmtClock(recState.durationMs)}`
                          : `Recording · ${fmtClock(recState.durationMs)}`}
                  </div>
                  <div className="text-xs text-fg-3">
                    Crash-safe disk spool active ({formatBytes(recState.bytesSpool)} saved on disk)
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {(recState.phase === "recording" || recState.phase === "paused") && (
                  <>
                    <button type="button" className="btn btn-sm" onClick={togglePauseClipRecording}>
                      {recState.phase === "paused" ? <><Play size={12} /> Resume</> : <><Pause size={12} /> Pause</>}
                    </button>
                    <button type="button" className="btn btn-sm" onClick={restartClipRecording}>
                      <RotateCcw size={12} /> Restart
                    </button>
                  </>
                )}
                <button type="button" className="btn btn-danger btn-sm" onClick={stopClipRecording}>
                  <Square size={11} fill="currentColor" /> Finish & Save
                </button>
                <button type="button" className="btn btn-sm" onClick={cancelClipRecording}>
                  Discard
                </button>
              </div>
            </div>
          )}

          {studioOpen && !isRecording && (
            <Panel
              title="Record a New Clip"
              icon={Video}
              actions={
                <button type="button" className="btn btn-sm" onClick={() => void loadStudioDevices()}>
                  <RefreshCw size={12} className={cx(sourcesLoading && "animate-spin")} /> Refresh sources
                </button>
              }
            >
              <div className="flex flex-col gap-4 p-4" data-clip-studio>
                {!clipsBridge ? (
                  <div className="rounded-lg border border-warn/40 bg-warn-soft/30 px-3 py-2 text-xs text-fg-2">
                    Screen & camera recording runs inside Helm Desktop. You can still watch and manage existing clips here.
                  </div>
                ) : (
                  <>
                    {(screenDenied || micDenied || camDenied) && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-bad/40 bg-bad-soft/30 px-3.5 py-2.5 text-xs">
                        <div className="flex items-center gap-2 text-fg">
                          <ShieldAlert size={14} className="shrink-0 text-bad" />
                          <span>
                            OS permission needed:{" "}
                            {[screenDenied && "Screen Recording", micDenied && "Microphone", camDenied && "Camera"].filter(Boolean).join(", ")}.
                          </span>
                        </div>
                        <button type="button" className="btn btn-sm" onClick={() => openSettings("permissions")}>
                          Open Settings → Permissions
                        </button>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-3">
                      <Segmented
                        label="Capture mode"
                        value={mode}
                        onChange={setMode}
                        options={[
                          { value: "screen-cam", label: "Screen + Camera" },
                          { value: "screen", label: "Screen only" },
                          { value: "camera", label: "Camera only" },
                        ]}
                      />
                      <input
                        type="text"
                        className="field h-8 min-w-[220px] flex-1 text-xs"
                        placeholder="Optional clip title (auto-named if left blank)…"
                        value={titleDraft}
                        onChange={(e) => setTitleDraft(e.target.value)}
                      />
                    </div>

                    {mode !== "camera" && (
                      <div className="flex flex-col gap-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-medium text-fg-2">Choose screen or window</span>
                          <span className="text-2xs text-fg-3">{sources.length} available</span>
                        </div>
                        {sources.length === 0 ? (
                          <div className="rounded-lg border border-line bg-field/40 px-3 py-4 text-center text-xs text-fg-3">
                            {sourcesLoading ? "Loading displays & windows…" : "No capture sources found — check Screen Recording permission in Settings → Permissions."}
                          </div>
                        ) : (
                          <div className="grid max-h-[240px] grid-cols-2 gap-2.5 overflow-y-auto sm:grid-cols-3 md:grid-cols-4">
                            {sources.map((src) => {
                              const picked = src.id === selectedSourceId;
                              return (
                                <button
                                  key={src.id}
                                  type="button"
                                  onClick={() => setSelectedSourceId(src.id)}
                                  className={cx(
                                    "flex flex-col overflow-hidden rounded-lg border text-left transition-colors",
                                    picked ? "border-info bg-info-soft/20 ring-1 ring-info" : "border-line bg-field/40 hover:border-line-2",
                                  )}
                                >
                                  <div className="relative aspect-video w-full bg-black/50">
                                    {src.thumbnailDataUrl ? (
                                      <img src={src.thumbnailDataUrl} alt={src.name} className="h-full w-full object-cover" />
                                    ) : (
                                      <div className="flex h-full items-center justify-center text-fg-3"><Monitor size={20} /></div>
                                    )}
                                    <span className="absolute top-1.5 left-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white uppercase">
                                      {src.kind}
                                    </span>
                                  </div>
                                  <span className="truncate px-2 py-1.5 text-xs font-medium text-fg">{src.name}</span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="grid grid-cols-1 gap-3 border-t border-line pt-3 sm:grid-cols-2 lg:grid-cols-4">
                      <label className="flex flex-col gap-1 text-xs">
                        <span className="flex items-center justify-between text-fg-2">
                          <span className="flex items-center gap-1.5">{includeMic ? <Mic size={12} /> : <MicOff size={12} />} Microphone</span>
                          <Toggle checked={includeMic} onChange={setIncludeMic} label="Include microphone" />
                        </span>
                        {includeMic && mics.length > 0 && (
                          <select className="field h-7 text-xs" value={micDeviceId} onChange={(e) => setMicDeviceId(e.target.value)}>
                            <option value="">System default mic</option>
                            {mics.map((m) => <option key={m.deviceId} value={m.deviceId}>{m.label || "Microphone"}</option>)}
                          </select>
                        )}
                      </label>

                      {mode !== "screen" && (
                        <label className="flex flex-col gap-1 text-xs">
                          <span className="flex items-center gap-1.5 text-fg-2"><Camera size={12} /> Camera & Bubble</span>
                          <div className="flex items-center gap-1.5">
                            {cams.length > 0 && (
                              <select className="field h-7 min-w-0 flex-1 text-xs" value={camDeviceId} onChange={(e) => setCamDeviceId(e.target.value)}>
                                <option value="">Default camera</option>
                                {cams.map((c) => <option key={c.deviceId} value={c.deviceId}>{c.label || "Camera"}</option>)}
                              </select>
                            )}
                            {mode === "screen-cam" && (
                              <select className="field h-7 w-24 text-xs" value={bubbleCorner} onChange={(e) => setBubbleCorner(e.target.value as CameraBubbleCorner)}>
                                <option value="bottom-left">Bottom Left</option>
                                <option value="bottom-right">Bottom Right</option>
                                <option value="top-left">Top Left</option>
                                <option value="top-right">Top Right</option>
                              </select>
                            )}
                          </div>
                        </label>
                      )}

                      {mode !== "camera" && (
                        <div className="flex items-center justify-between rounded-md border border-line bg-field/40 px-2.5 py-2 text-xs">
                          <span className="flex items-center gap-1.5 text-fg-2">
                            {includeSystemAudio ? <Volume2 size={12} /> : <VolumeX size={12} />} System audio
                          </span>
                          <Toggle checked={includeSystemAudio} onChange={setIncludeSystemAudio} label="Include system audio" />
                        </div>
                      )}

                      <div className="flex items-center justify-between rounded-md border border-line bg-field/40 px-2.5 py-2 text-xs">
                        <span className="text-fg-2">Auto-transcribe</span>
                        <Toggle checked={autoTranscribe} onChange={setAutoTranscribe} label="Auto-transcribe clip" />
                      </div>

                      <div className="flex items-center justify-between gap-2 rounded-md border border-line bg-field/40 px-2.5 py-2 text-xs" data-clip-hub-toggle={hubConnected ? (uploadToHub ? "on" : "off") : "disconnected"}>
                        {hubConnected ? (
                          <>
                            <span className="flex min-w-0 flex-col">
                              <span className="flex items-center gap-1.5 text-fg-2"><Cloud size={12} className="text-ok" /> Upload to Hub</span>
                              <span className="truncate text-2xs text-fg-3" title={hubStatus?.url}>Connected · {hubHostLabel(hubStatus?.url)}</span>
                            </span>
                            <Toggle
                              checked={uploadToHub}
                              onChange={(next) => {
                                saveClipHubUploadPref(next);
                                setHubPref(next ? "on" : "off");
                              }}
                              label="Upload clip to Helm Hub"
                            />
                          </>
                        ) : (
                          <>
                            <span className="flex min-w-0 flex-col">
                              <span className="flex items-center gap-1.5 text-fg-3"><CloudOff size={12} /> Hub not connected</span>
                              <span className="text-2xs text-fg-3">Clips save to your pod</span>
                            </span>
                            <button type="button" className="btn btn-sm" onClick={() => openSettings("hub")}>Set up</button>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
                      <div className="flex items-center gap-2 text-xs text-fg-3">
                        <span>Countdown:</span>
                        <Segmented
                          label="Countdown"
                          size="sm"
                          value={String(countdownSec)}
                          onChange={(v) => setCountdownSec(Number(v))}
                          options={[
                            { value: "0", label: "Off" },
                            { value: "3", label: "3s" },
                            { value: "5", label: "5s" },
                          ]}
                        />
                        <span className="hidden sm:inline">· Shortcut: ⇧⌘2 · Streams safely to disk every 2s</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={mode !== "camera" && !selectedSourceId}
                        onClick={handleStartRecording}
                      >
                        <Circle size={11} className="text-bad" fill="currentColor" /> Start Recording
                      </button>
                    </div>
                  </>
                )}
              </div>
            </Panel>
          )}

          {spools.length > 0 && (
            <Panel title="Recoverable Local Recordings" icon={AlertTriangle}>
              <div className="divide-y divide-line">
                {spools.map((sp) => (
                  <div key={sp.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 font-medium text-fg">
                        <span className="truncate">{sp.title}</span>
                        <Pill tone={sp.status === "error" ? "bad" : "warn"}>
                          {sp.status === "recording" ? "Interrupted — recoverable" : sp.status === "error" ? "Upload failed" : "Saved locally"}
                        </Pill>
                      </div>
                      <div className="mt-0.5 text-fg-3">
                        {fmtClock(sp.durationMs)} · {formatBytes(sp.bytes)} · {shortTime(sp.createdAt)}
                        {sp.error && ` · ${sp.error}`}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button type="button" className="btn btn-primary btn-sm" disabled={action.busy} onClick={() => recoverSpool(sp)}>
                        <Upload size={12} /> Save to Clips
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={action.busy}
                        onClick={() => void action.run(() => clipsBridge!.exportClip({ title: sp.title, format: "webm", spoolId: sp.id }))}
                      >
                        <Download size={12} /> Export WebM
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={action.busy}
                        onClick={() => void action.run(async () => {
                          await clipsBridge!.deleteSpool(sp.id);
                          setSpools((prev) => prev.filter((x) => x.id !== sp.id));
                        })}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </Panel>
          )}

          {loading ? (
            <div className="flex items-center justify-center py-16 text-sm text-fg-3"><Spinner /> Loading clips…</div>
          ) : clips.length === 0 ? (
            <EmptyState
              icon={Film}
              title="No clips recorded yet"
              action={canRecord &&
                <button type="button" className="btn btn-primary" onClick={() => setStudioOpen(true)}>
                  <Circle size={11} className="text-bad" fill="currentColor" /> Record your first clip
                </button>
              }
            >
              {canRecord ? "Record your screen, webcam bubble, and voice with crash-safe local storage, instant pod watch links, auto-transcripts, trimming, and WebM/MP4 export."
                : "Recorded clips appear here."}
            </EmptyState>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3" data-clips-grid>
              {clips.map((clip) => {
                const thumb = fullThumbUrl(clip);
                const effDuration = (clip.trimEndMs ?? clip.durationMs) - (clip.trimStartMs ?? 0);
                return (
                  <div
                    key={clip.id}
                    className="group flex flex-col overflow-hidden rounded-xl border border-line bg-surface transition-colors hover:border-line-2"
                    data-clip-card={clip.id}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedId(clip.id)}
                      className="relative aspect-video w-full overflow-hidden bg-black/60 text-left"
                    >
                      {thumb ? (
                        <img src={thumb} alt={clip.title} className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]" />
                      ) : (
                        <div className="flex h-full items-center justify-center text-fg-3"><Film size={28} /></div>
                      )}
                      <span className="absolute right-2 bottom-2 rounded bg-black/80 px-1.5 py-0.5 text-[11px] font-medium text-white tnum">
                        {fmtClock(effDuration)}
                      </span>
                      {clip.hasCamera && (
                        <span className="absolute top-2 left-2 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
                          Cam
                        </span>
                      )}
                    </button>
                    <div className="flex flex-1 flex-col gap-2 p-3">
                      <button type="button" onClick={() => setSelectedId(clip.id)} className="text-left">
                        <div className="truncate text-sm font-medium text-fg hover:underline">{clip.title}</div>
                        <div className="mt-0.5 flex items-center gap-2 text-2xs text-fg-3">
                          <span className="flex items-center gap-1"><Clock size={10} /> {age(clip.createdAt)}</span>
                          <span>·</span>
                          <span>{formatBytes(clip.sizeBytes)}</span>
                        </div>
                      </button>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {clip.hubShare?.status === "uploaded" && <Pill tone="info">On Hub</Pill>}
                        {clip.hubShare?.status === "uploading" && <Pill tone="info">Uploading to Hub…</Pill>}
                        {clip.hubShare?.status === "error" && <Pill tone="bad">Hub upload failed</Pill>}
                        {clip.transcriptStatus === "ready" && <Pill tone="ok">Transcript</Pill>}
                        {clip.transcriptStatus === "transcribing" && <Pill tone="info">Transcribing…</Pill>}
                        {clip.summary && <Pill tone="quiet">Summary</Pill>}
                        {(clip.trimStartMs > 0 || clip.trimEndMs !== undefined) && <Pill tone="warn">Trimmed</Pill>}
                      </div>
                      <div className="mt-auto flex items-center justify-between gap-1 border-t border-line pt-2">
                        <button type="button" className="btn btn-sm" onClick={() => void copyWatchLink(clip)}>
                          <Copy size={11} /> Copy link
                        </button>
                        <div className="flex items-center gap-1">
                          <button type="button" className="icon-btn size-7" title="Play clip" onClick={() => setSelectedId(clip.id)}>
                            <Play size={13} />
                          </button>
                          <button type="button" className="icon-btn size-7 hover:text-bad" title="Delete clip" onClick={() => deleteClip(clip)}>
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* =========================== Clip Detail & Trim =========================== */

function ClipDetailView({
  clip,
  watchUrl,
  videoUrl,
  thumbUrl,
  ffmpegAvailable,
  onBack,
  onUpdated,
  onDelete,
  onCopyLink,
  onSendToAgent,
  hubConnected,
}: {
  clip: ClipRecord;
  watchUrl: string;
  videoUrl: string;
  thumbUrl?: string;
  ffmpegAvailable: boolean;
  onBack: () => void;
  onUpdated: (next: ClipRecord) => void;
  onDelete: () => void;
  onCopyLink: () => void;
  onSendToAgent: () => void;
  hubConnected: boolean;
}) {
  const { callSystem, notify, origin, podConfig } = useHelmStore(useShallow((s) => ({
    callSystem: s.callSystem,
    notify: s.notify,
    origin: s.origin,
    podConfig: s.podConfig,
  })));
  const clipsBridge = getDesktopBridge()?.clips;
  const action = useAction();

  const videoRef = useRef<HTMLVideoElement>(null);
  const titleKey = `clips.title.${clip.id}`;
  const [title, setTitle, clearTitle] = useDraft(titleKey, clip.title);
  const [speed, setSpeed] = useState<number>(1);
  const [rightTab, setRightTab] = useState<"transcript" | "summary">("transcript");
  const [searchTerm, setSearchTerm] = useDraft(`clips.search.${clip.id}`);
  const [trimOpen, setTrimOpen] = useState(false);
  const [trimStartMs, setTrimStartMs] = useState(clip.trimStartMs ?? 0);
  const [trimEndMs, setTrimEndMs] = useState(clip.trimEndMs ?? clip.durationMs);
  const [previewTrim, setPreviewTrim] = useState(true);
  const [mediaDurationMs, setMediaDurationMs] = useState(clip.durationMs);

  useEffect(() => {
    setTrimStartMs(clip.trimStartMs ?? 0);
    setTrimEndMs(clip.trimEndMs ?? (clip.durationMs || mediaDurationMs));
  }, [clip, mediaDurationMs]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = speed;
  }, [speed]);

  const effectiveDuration = Math.max(1000, mediaDurationMs || clip.durationMs);

  const handleTimeUpdate = () => {
    const el = videoRef.current;
    if (!el || !previewTrim) return;
    const endSec = (trimEndMs || effectiveDuration) / 1000;
    const startSec = trimStartMs / 1000;
    if (endSec > startSec && el.currentTime >= endSec) {
      el.pause();
      el.currentTime = startSec;
    }
  };

  const saveTitle = () => {
    const trimmed = title.trim();
    if (!trimmed || trimmed === clip.title) { clearTitle(); return; }
    void action.run(async () => {
      const res = await callSystem("clips.update", { id: clip.id, title: trimmed });
      onUpdated(res.clip);
      clearSentDraft(titleKey, title);
      notify("Updated title");
    });
  };

  const saveTrim = () => {
    const start = Math.max(0, Math.min(trimStartMs, effectiveDuration - 500));
    const end = trimEndMs >= effectiveDuration - 250 ? null : Math.max(start + 500, trimEndMs);
    void action.run(async () => {
      const res = await callSystem("clips.update", { id: clip.id, trimStartMs: start, trimEndMs: end });
      onUpdated(res.clip);
      notify("Saved trim markers");
    });
  };

  const resetTrim = () => {
    setTrimStartMs(0);
    setTrimEndMs(effectiveDuration);
    void action.run(async () => {
      const res = await callSystem("clips.update", { id: clip.id, trimStartMs: 0, trimEndMs: null });
      onUpdated(res.clip);
      notify("Reset trim");
    });
  };

  const runTranscribe = () => {
    void action.run(async () => {
      const res = await callSystem("clips.transcribe", { id: clip.id });
      onUpdated(res.clip);
      notify("Transcript ready");
    });
  };

  const runSummarize = () => {
    void action.run(async () => {
      const res = await callSystem("clips.summarize", { id: clip.id });
      onUpdated(res.clip);
      setRightTab("summary");
      notify("Generated summary");
    });
  };

  const exportFile = (format: "webm" | "mp4") => {
    if (!clipsBridge) {
      window.open(videoUrl, "_blank", "noopener");
      return;
    }
    void action.run(async () => {
      const token = tokenForPod(podConfig, origin);
      const res = await clipsBridge.exportClip({
        title: clip.title,
        format,
        videoUrl,
        token,
        trimStartMs: trimStartMs > 0 ? trimStartMs : undefined,
        trimEndMs: trimEndMs < effectiveDuration - 250 ? trimEndMs : undefined,
      });
      if (!res.canceled && res.savedPath) {
        notify(`Exported ${format.toUpperCase()} to ${res.savedPath}`);
      }
    });
  };

  const filteredTranscript = useMemo(() => {
    if (!clip.transcript) return "";
    if (!searchTerm.trim()) return clip.transcript;
    const q = searchTerm.trim().toLowerCase();
    return clip.transcript
      .split(/(?<=[.!?])\s+/)
      .filter((s) => s.toLowerCase().includes(q))
      .join(" ");
  }, [clip.transcript, searchTerm]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-clip-detail={clip.id}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button type="button" className="icon-btn" onClick={onBack} aria-label="Back to Clips">
            <ArrowLeft size={15} />
          </button>
          <input
            type="text"
            className="min-w-[180px] flex-1 rounded bg-transparent px-2 py-1 text-sm font-semibold text-fg outline-none focus:bg-field"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={saveTitle}
            onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); else if (e.key === "Escape") clearTitle(); }}
            aria-label="Clip title"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" className="btn btn-primary btn-sm" onClick={onCopyLink}>
            <Copy size={12} /> {clip.hubShare?.watchUrl ? "Copy Hub Link" : "Copy Watch Link"}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void openExternal(watchUrl).catch((e: unknown) => notify(errorText(e)))}
          >
            <ExternalLink size={12} /> Watch Page
          </button>
          <button type="button" className="btn btn-sm" disabled={action.busy} title={clipsBridge ? undefined : "Opens the whole recording, without the trim"} onClick={() => exportFile("webm")}>
            <Download size={12} /> {isBrowserTab() ? "Full video" : "WebM"}
          </button>
          {!(isBrowserTab() && !clipsBridge) && <button
            type="button"
            className="btn btn-sm"
            disabled={action.busy}
            title={ffmpegAvailable ? "Export universal MP4 (H.264/AAC)" : "Requires ffmpeg on PATH"}
            onClick={() => exportFile("mp4")}
          >
            <Download size={12} /> MP4
          </button>}
          <button type="button" className="btn btn-sm" onClick={() => setTrimOpen((v) => !v)}>
            <Scissors size={12} /> Trim
          </button>
          <button type="button" className="btn btn-sm" onClick={onSendToAgent}>
            <Bot size={12} /> Copy to Chat
          </button>
          <button type="button" className="icon-btn hover:text-bad" title="Delete clip" onClick={onDelete}>
            <Trash2 size={14} />
          </button>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto p-5 lg:grid-cols-3">
        <div className="flex flex-col gap-4 lg:col-span-2">
          <ClipHubShareBar clip={clip} hubConnected={hubConnected} onUpdated={onUpdated} />
          <div className="overflow-hidden rounded-xl border border-line bg-black shadow-lg">
            <video
              ref={videoRef}
              src={videoUrl}
              poster={thumbUrl}
              controls
              playsInline
              onLoadedMetadata={(e) => {
                const d = e.currentTarget.duration;
                if (Number.isFinite(d) && d > 0) {
                  const ms = Math.round(d * 1000);
                  setMediaDurationMs(ms);
                }
                if (trimStartMs > 0) e.currentTarget.currentTime = trimStartMs / 1000;
              }}
              onTimeUpdate={handleTimeUpdate}
              className="max-h-[58vh] w-full bg-black"
            />
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface px-3.5 py-2 text-xs text-fg-3">
              <div className="flex items-center gap-2">
                <span>{shortTime(clip.createdAt)}</span>
                <span>·</span>
                <span className="tnum">{fmtClock(Math.max(0, (trimEndMs || effectiveDuration) - trimStartMs))}</span>
                <span>·</span>
                <span>{formatBytes(clip.sizeBytes)}</span>
              </div>
              <div className="flex items-center gap-1" data-speed-controls>
                <span className="mr-1 text-2xs">Speed:</span>
                {SPEEDS.map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => setSpeed(r)}
                    className={cx(
                      "rounded px-1.5 py-0.5 text-xs tnum transition-colors",
                      speed === r ? "bg-active font-semibold text-fg" : "text-fg-3 hover:bg-hover hover:text-fg",
                    )}
                  >
                    {r}x
                  </button>
                ))}
              </div>
            </div>
          </div>

          {trimOpen && (
            <Panel title="Trim Clip (Start & End)" icon={Scissors} data-trim-panel>
              <div className="flex flex-col gap-3 p-4">
                <div className="relative h-3 w-full overflow-hidden rounded-full bg-field">
                  <div
                    className="absolute inset-y-0 rounded-full bg-info/70"
                    style={{
                      left: `${(trimStartMs / effectiveDuration) * 100}%`,
                      right: `${Math.max(0, 100 - ((trimEndMs || effectiveDuration) / effectiveDuration) * 100)}%`,
                    }}
                  />
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="flex justify-between text-fg-2">
                      <span>Start</span>
                      <span className="font-mono tnum">{fmtClock(trimStartMs)}</span>
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={Math.max(0, (trimEndMs || effectiveDuration) - 500)}
                      step={250}
                      value={trimStartMs}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        setTrimStartMs(v);
                        if (videoRef.current) videoRef.current.currentTime = v / 1000;
                      }}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="flex justify-between text-fg-2">
                      <span>End</span>
                      <span className="font-mono tnum">{fmtClock(trimEndMs || effectiveDuration)}</span>
                    </span>
                    <input
                      type="range"
                      min={Math.min(effectiveDuration, trimStartMs + 500)}
                      max={effectiveDuration}
                      step={250}
                      value={trimEndMs || effectiveDuration}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        setTrimEndMs(v);
                        if (videoRef.current) videoRef.current.currentTime = Math.max(0, v / 1000 - 1);
                      }}
                    />
                  </label>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <label className="flex items-center gap-2 text-xs text-fg-2">
                    <Toggle checked={previewTrim} onChange={setPreviewTrim} label="Preview trimmed range" />
                    Preview trimmed range
                  </label>
                  <div className="flex items-center gap-2">
                    <button type="button" className="btn btn-sm" disabled={action.busy} onClick={resetTrim}>
                      Reset
                    </button>
                    <button type="button" className="btn btn-primary btn-sm" disabled={action.busy} onClick={saveTrim}>
                      <Check size={12} /> Save Trim
                    </button>
                  </div>
                </div>
              </div>
            </Panel>
          )}
        </div>

        <Panel
          title={rightTab === "transcript" ? "Transcript" : "Summary & Actions"}
          icon={rightTab === "transcript" ? FileText : Sparkles}
          actions={
            <Segmented
              label="Clip notes"
              size="sm"
              value={rightTab}
              onChange={setRightTab}
              options={[
                { value: "transcript", label: "Transcript" },
                { value: "summary", label: "Summary" },
              ]}
            />
          }
        >
          {rightTab === "transcript" ? (
            <div className="flex flex-col gap-3 p-4">
              {clip.transcript ? (
                <>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      className="field h-7 flex-1 text-xs"
                      placeholder="Search transcript…"
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void navigator.clipboard.writeText(clip.transcript || "").then(() => notify("Copied transcript"))}
                    >
                      <Copy size={11} /> Copy
                    </button>
                  </div>
                  <p className="max-h-[420px] overflow-y-auto text-sm leading-relaxed whitespace-pre-wrap text-fg-2">
                    {filteredTranscript || "No matching sentences."}
                  </p>
                  <div className="flex items-center justify-between border-t border-line pt-2.5">
                    <button type="button" className="btn btn-sm" disabled={action.busy} onClick={runTranscribe}>
                      <RefreshCw size={11} /> Re-transcribe
                    </button>
                    <button type="button" className="btn btn-primary btn-sm" disabled={action.busy} onClick={runSummarize}>
                      <Sparkles size={11} /> Generate Summary
                    </button>
                  </div>
                </>
              ) : (
                <EmptyState compact icon={FileText} title={clip.transcriptStatus === "transcribing" ? "Transcribing audio…" : "No transcript yet"}>
                  {clip.transcriptError ? (
                    <span className="text-bad">{clip.transcriptError}</span>
                  ) : clip.hasAudio ? (
                    "Uses your configured Helm Dictation STT provider (Sarvam AI, Groq, OpenAI, Gemini, or local Whisper)."
                  ) : (
                    "This clip was recorded without a microphone track."
                  )}
                  {clip.hasAudio && (
                    <div className="mt-3">
                      <button type="button" className="btn btn-primary btn-sm" disabled={action.busy} onClick={runTranscribe}>
                        <Mic size={12} /> Transcribe Clip
                      </button>
                    </div>
                  )}
                </EmptyState>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-3 p-4">
              {clip.summary ? (
                <>
                  <div>
                    <h4 className="mb-1 text-xs font-semibold tracking-wide text-fg-3 uppercase">Summary</h4>
                    <p className="text-sm leading-relaxed text-fg-2">{clip.summary}</p>
                  </div>
                  {clip.actionItems.length > 0 && (
                    <div>
                      <h4 className="mb-1.5 text-xs font-semibold tracking-wide text-fg-3 uppercase">Action items</h4>
                      <ul className="flex flex-col gap-1.5 text-xs text-fg-2">
                        {clip.actionItems.map((item, i) => (
                          <li key={i} className="flex items-start gap-1.5">
                            <CheckCircle2 size={13} className="mt-0.5 shrink-0 text-ok" />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <div className="flex items-center justify-between border-t border-line pt-2.5">
                    <button type="button" className="btn btn-sm" disabled={action.busy} onClick={runSummarize}>
                      <RefreshCw size={11} /> Regenerate
                    </button>
                    <button type="button" className="btn btn-primary btn-sm" onClick={onSendToAgent}>
                      <Bot size={11} /> Copy to Chat
                    </button>
                  </div>
                </>
              ) : (
                <EmptyState compact icon={Sparkles} title="No summary yet">
                  {clip.transcript ? "Extract a clean title, summary, and action items from the transcript." : "Transcribe the clip first to generate a summary."}
                  <div className="mt-3">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={action.busy || !clip.transcript}
                      onClick={runSummarize}
                    >
                      <Sparkles size={12} /> Generate Summary
                    </button>
                  </div>
                </EmptyState>
              )}
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}

/* ======================== Live preview & Hub sharing ======================== */

/** Mirrored live camera preview of the active session (same stream the recorder uses — no second camera open). */
function LiveCameraPreview({ recState }: { recState: ClipRecorderState }) {
  const ref = useRef<HTMLVideoElement>(null);
  const mode = recState.options?.mode;
  const live = (recState.phase === "countdown" || recState.phase === "recording" || recState.phase === "paused") && mode !== "screen";
  const stream = live ? getClipPreviewStream() : undefined;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.srcObject !== (stream ?? null)) el.srcObject = stream ?? null;
    if (stream) void el.play().catch(() => {});
  }, [stream]);
  if (!stream) return null;
  return (
    <video
      ref={ref}
      muted
      playsInline
      autoPlay
      data-clip-live-preview={mode}
      aria-label="Live camera preview"
      className={cx(
        "shrink-0 -scale-x-100 bg-black object-cover ring-2 ring-white/80",
        mode === "camera" ? "h-24 w-40 rounded-lg" : "size-14 rounded-full",
      )}
    />
  );
}

/** Hub status for a finished clip: link + copy when uploaded, progress, or a clear Retry on failure. */
export function ClipHubShareBar({ clip, hubConnected, onUpdated }: { clip: ClipRecord; hubConnected: boolean; onUpdated: (next: ClipRecord) => void }) {
  const { callSystem, notify } = useHelmStore(useShallow((s) => ({ callSystem: s.callSystem, notify: s.notify })));
  const [busy, setBusy] = useState(false);
  const share = clip.hubShare;
  if (!share && !hubConnected) return null;

  const publish = () => {
    setBusy(true);
    void publishClipToHub(clip, { callSystem, notify })
      .then((res) => { if (res.clip) onUpdated(res.clip); })
      .finally(() => setBusy(false));
  };
  const copy = (url: string) => {
    void navigator.clipboard.writeText(url).then(() => notify("Copied Hub link"), (e: unknown) => notify(errorText(e)));
  };
  const open = (url: string) => void openExternal(url).catch((e: unknown) => notify(errorText(e)));
  const uploading = busy || share?.status === "uploading";
  const watchUrl = share?.watchUrl;

  return (
    <div
      className={cx(
        "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-xs",
        share?.status === "error" && !busy ? "border-bad/40 bg-bad-soft/30" : "border-line bg-surface",
      )}
      data-clip-hub-share={uploading ? "uploading" : share?.status ?? "none"}
    >
      <div className="flex min-w-0 items-center gap-2">
        {uploading ? (
          <><Spinner /> <span className="text-fg-2">Uploading to Hub…</span></>
        ) : share?.status === "uploaded" && watchUrl ? (
          <>
            <Cloud size={14} className="shrink-0 text-ok" />
            <span className="font-medium text-fg">Uploaded to Hub</span>
            <span className="truncate text-fg-3" title={watchUrl}>{watchUrl}</span>
          </>
        ) : share?.status === "error" ? (
          <>
            <AlertTriangle size={14} className="shrink-0 text-bad" />
            <span className="min-w-0 text-fg">
              Hub upload failed — the clip is safe on your pod.
              {share.error && <span className="block truncate text-fg-3" title={share.error}>{share.error}</span>}
            </span>
          </>
        ) : (
          <><Cloud size={14} className="shrink-0 text-fg-3" /> <span className="text-fg-2">Not on Hub yet</span></>
        )}
      </div>
      <div className="flex items-center gap-1.5">
        {watchUrl && !uploading && (
          <>
            <button type="button" className="btn btn-sm" onClick={() => copy(watchUrl)}><Copy size={11} /> Copy Hub link</button>
            <button type="button" className="btn btn-sm" onClick={() => open(watchUrl)}><ExternalLink size={11} /> Open</button>
          </>
        )}
        {share?.status === "error" && !uploading && (
          <button type="button" className="btn btn-primary btn-sm" disabled={!hubConnected} title={hubConnected ? "Retry Hub upload" : "Connect Helm Hub first"} onClick={publish}>
            <RefreshCw size={11} /> Retry
          </button>
        )}
        {!share && hubConnected && !uploading && (
          <button type="button" className="btn btn-primary btn-sm" onClick={publish}><Upload size={11} /> Upload to Hub</button>
        )}
      </div>
    </div>
  );
}
