import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Film,
  Mic,
  Play,
  RefreshCw,
  Scissors,
  Sparkles,
  Trash2,
  Upload,
  Video,
} from "lucide-react";
import type { ClipRecord, HubStatus } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, EmptyState, openExternal, Panel, Pill, Segmented, Spinner, Toggle, useAction, ViewHeader } from "../components/ui";
import { isHubConnected, publishClipToHub } from "../lib/clip-hub";
import { appClips } from "../lib/helm-app";
import { clearSentDraft, useDraft } from "../lib/drafts";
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
  const { origin, podConfig, callSystem, notify, navigate } = useHelmStore(useShallow((s) => ({
    origin: s.origin,
    podConfig: s.podConfig,
    callSystem: s.callSystem,
    notify: s.notify,
    navigate: s.navigate,
  })));
  const podToken = useMemo(() => tokenForPod(podConfig, origin), [origin, podConfig]);

  const action = useAction();

  const [clips, setClips] = useState<ClipRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [hubStatus, setHubStatus] = useState<HubStatus | null>(null);
  const hubConnected = isHubConnected(hubStatus);

  const loadHubStatus = useCallback(async () => {
    try {
      setHubStatus(await callSystem("hub.status", {}));
    } catch {
      setHubStatus(null); // older pods without Hub support → plain pod uploads
    }
  }, [callSystem]);

  /** `quiet`: nobody asked for it, so a helmd that is away is no news. */
  const loadClips = useCallback(async (quiet = false) => {
    try {
      const res = await callSystem("clips.list", {});
      setClips(res.clips);
    } catch (e) {
      if (!quiet) notify(errorText(e));
    } finally {
      setLoading(false);
    }
  }, [callSystem, notify]);

  useEffect(() => {
    void loadClips();
  }, [loadClips]);

  useEffect(() => {
    void loadHubStatus();
  }, [loadHubStatus]);

  // Another surface asked for a specific clip: open it.
  const entityLink = useHelmStore((s) => s.entityLink);
  useEffect(() => {
    if (entityLink?.kind !== "clip") return;
    useHelmStore.getState().clearEntityLink(entityLink.nonce);
    setSelectedId(entityLink.id);
    // One just recorded is not in the list this page has.
    void loadClips();
  }, [entityLink, loadClips]);

  /** The transcript and the Hub link arrive by themselves, so a page that shows them being made asks again. */
  const working = clips.some((clip) => clip.transcriptStatus === "transcribing" || clip.hubShare?.status === "uploading");
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") void loadClips(true); }, 2000);
    return () => clearInterval(timer);
  }, [working, loadClips]);
  useEffect(() => {
    const back = () => { if (document.visibilityState === "visible") void loadClips(true); };
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, [loadClips]);

  const selectedClip = useMemo(() => clips.find((c) => c.id === selectedId), [clips, selectedId]);
  // Activity context: the clip on screen is what "this clip" means to Talk to Agent / helm_user_activity.
  useEffect(() => {
    const { setViewDetail } = useHelmStore.getState();
    setViewDetail(selectedClip ? { section: "clips", entityId: selectedClip.id, title: selectedClip.title } : undefined);
  }, [selectedClip]);

  /** Opens the Helm app's recorder. Nothing is recorded until the person presses Record there. */
  const record = () => {
    void action.run(async () => {
      if ((await appClips.openRecorder()).recording) notify("A clip is already being recorded.");
    });
  };

  const withPodToken = (path: string) => {
    const base = `${origin.replace(/\/+$/, "")}${path}`;
    if (!podToken) return base;
    return `${base}${base.includes("?") ? "&" : "?"}token=${encodeURIComponent(podToken)}`;
  };
  const fullWatchUrl = (clip: ClipRecord) => withPodToken(clip.watchPath ?? `/clips/${clip.id}`);
  const fullVideoUrl = (clip: ClipRecord) => withPodToken(clip.videoPath ?? `/clips/${clip.id}/video`);
  const fullThumbUrl = (clip: ClipRecord) => clip.thumbPath ? withPodToken(clip.thumbPath) : undefined;

  /** The shareable link: the public Hub link once uploaded, otherwise the clip's own secret link. */
  const shareUrl = (clip: ClipRecord) =>
    clip.hubShare?.watchUrl || (clip.sharePath ? `${origin.replace(/\/+$/, "")}${clip.sharePath}` : fullWatchUrl(clip));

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

  if (selectedClip) {
    return (
      <ClipDetailView
        clip={selectedClip}
        watchUrl={fullWatchUrl(selectedClip)}
        videoUrl={fullVideoUrl(selectedClip)}
        thumbUrl={fullThumbUrl(selectedClip)}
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

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-clips-view>
      <ViewHeader title="Clips" icon={Video}>
        <div className="flex items-center gap-2">
          <button type="button" className="btn btn-sm" onClick={() => void loadClips()} title="Refresh clips">
            <RefreshCw size={13} />
          </button>
          <button type="button" className="btn btn-primary btn-sm" data-record-clip disabled={action.busy} onClick={record}>Record</button>
        </div>
      </ViewHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[1120px] flex-col gap-5 px-5 py-5 md:px-7">
          {loading ? (
            <div className="flex items-center justify-center py-16 text-sm text-fg-3"><Spinner /> Loading clips…</div>
          ) : clips.length === 0 ? (
            <EmptyState
              icon={Film}
              title="No clips recorded yet"
              action={<button type="button" className="btn btn-primary" disabled={action.busy} onClick={record}>Record your first clip</button>}
            >
              Your screen, a window or your camera, with your voice. The clip opens here when you stop.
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
  onBack: () => void;
  onUpdated: (next: ClipRecord) => void;
  onDelete: () => void;
  onCopyLink: () => void;
  onSendToAgent: () => void;
  hubConnected: boolean;
}) {
  const { callSystem, notify } = useHelmStore(useShallow((s) => ({ callSystem: s.callSystem, notify: s.notify })));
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
    // Not the clip itself: the list is read again and again, and a trim being set would be lost each time.
  }, [clip.id, clip.trimStartMs, clip.trimEndMs, clip.durationMs, mediaDurationMs]);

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

  /** The Helm app asks where to put the file, and shows it there when it is done. */
  const exportFile = (format: "webm" | "mp4") => {
    void action.run(async () => {
      await appClips.export({
        id: clip.id, format,
        ...(trimStartMs > 0 && { trimStartMs }), ...(trimEndMs < effectiveDuration - 250 && { trimEndMs }),
      });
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
          <button type="button" className="btn btn-sm" disabled={action.busy} onClick={() => exportFile("webm")}>
            <Download size={12} /> WebM
          </button>
          <button type="button" className="btn btn-sm" disabled={action.busy} onClick={() => exportFile("mp4")}>
            <Download size={12} /> MP4
          </button>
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

/* =============================== Hub sharing ================================ */

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) { val /= 1024; idx++; }
  return `${val >= 10 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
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
