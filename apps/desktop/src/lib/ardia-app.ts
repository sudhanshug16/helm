/**
 * The Helm app's hidden page: answers the calls Helm's pages in Ardia make through helmd (`electron/app-link.ts` has
 * already checked them) about what lives here: dictation, its saved recordings and microphones, and Ask Helm.
 */
import { isNewerVersion, type ProjectId, type SavedRecording, type ThreadId } from "@helm/protocol";
import { useHelmStore } from "../store/useHelmStore";
import { news } from "./attention";
import { finishClipRecording, startClipRecording, type ClipRecordOptions } from "./clip-recorder";
import { getDesktopBridge, type UpdateCheck } from "./desktop-bridge";
import { canUpdateClient, isUpdateStale } from "./desktop-updates";
import { getCachedDictationConfig, isSpoolInUse, retryLocalSpool, setTemporaryMic, syncDictationShortcut } from "./dictation-recorder";
import {
  deleteManualMicProfile, enumerateLiveAudioInputs, forgetMicForCurrentSetup, micChoice, readMicProfiles, rememberMicForCurrentSetup, saveManualMicProfile, selectMicProfileMode,
} from "./mic-profiles";
import { getLastPointAskRegistration, syncPointAsk } from "./point-ask";
import { usePointAskPref } from "./point-context";
import { chatOnScreen } from "./waiting-notices";
import { setAppWindowShown } from "./on-screen";
import type { RecorderDevices } from "./recorder-state";
import { searchHelmd, searchItems } from "./search-source";

/** A page that keeps recording a hotkey asks again well before this. */
export const HOTKEY_PAUSE_MS = 8000;
let pauseEnds: ReturnType<typeof setTimeout> | undefined;
/** One hotkey change at a time: an older answer from helmd must not undo a newer choice. */
let turn: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = turn.then(work);
  turn = run.catch(() => {});
  return run;
}

async function syncHotkeys() {
  clearTimeout(pauseEnds);
  const known = getCachedDictationConfig();
  // Without helmd the last known key must still come back after a pause.
  const registration = await syncDictationShortcut() ?? (known && await syncDictationShortcut(known));
  await syncPointAsk();
  return registration ?? null;
}

async function pauseHotkeys() {
  clearTimeout(pauseEnds);
  pauseEnds = setTimeout(() => { void inTurn(syncHotkeys).catch(() => {}); }, HOTKEY_PAUSE_MS);
  await getDesktopBridge()?.dictation?.configureShortcut({ enabled: false, shortcut: "" });
  await syncPointAsk({ ...usePointAskPref.getState().config, enabled: false });
  return null;
}

const retrying = new Set<string>();
function spoolApi() {
  const api = getDesktopBridge()?.dictation;
  if (!api) throw new Error("Dictation is not available on this computer.");
  return api;
}

async function savedRecordings(): Promise<SavedRecording[]> {
  return (await spoolApi().listSpools()).filter((spool) => spool.status !== "completed" && !isSpoolInUse(spool.id))
    .map(({ id, createdAt, durationMs, status, error }) => ({ id, createdAt, durationMs, status, ...(error && { error: error.slice(0, 300) }), ...(retrying.has(id) && { busy: true }) }));
}

async function idleRecording(id: string): Promise<void> {
  const saved = (await savedRecordings()).find((item) => item.id === id);
  if (!saved) throw new Error("That recording is no longer here.");
  if (saved.busy || retrying.has(id)) throw new Error("Helm is already transcribing that recording.");
}

/** Transcribing can outlast the call, so the list tells how it went. The words reach the page only through helmd's history. */
async function retryRecording(id: string) {
  await idleRecording(id);
  if (retrying.has(id)) return { ok: true };
  retrying.add(id);
  void retryLocalSpool(id)
    .catch((error: unknown) => spoolApi().markSpool({ id, status: "failed", error: error instanceof Error ? error.message : String(error) }))
    .catch(() => {})
    .finally(() => retrying.delete(id));
  return { ok: true };
}

type MicrophoneChange = { deviceId: string | null } | { setup: string } | { name: string; deviceId: string } | { forget: string };
async function changeMicrophone(change: MicrophoneChange) {
  const devices = await enumerateLiveAudioInputs();
  const apply = () => {
    if ("forget" in change) return deleteManualMicProfile(change.forget);
    if ("setup" in change) {
      if (!readMicProfiles().manualProfiles[change.setup]) throw new Error("That name is no longer here.");
      return selectMicProfileMode(change.setup);
    }
    if (change.deviceId === null) return forgetMicForCurrentSetup(devices);
    const mic = devices.find((device) => device.deviceId === change.deviceId);
    if (!mic) throw new Error("That microphone is no longer connected.");
    if (!("name" in change)) return rememberMicForCurrentSetup(devices, mic);
    // The same name again means this microphone from now on, not two of that name.
    for (const [id, { name }] of Object.entries(readMicProfiles().manualProfiles)) if (name.toLowerCase() === change.name.toLowerCase()) deleteManualMicProfile(id);
    return saveManualMicProfile(change.name, mic).state;
  };
  const profiles = apply();
  // One picked in the pill "for now" would hide this choice.
  setTemporaryMic(null);
  return micChoice(devices, profiles);
}

/** What the recorder panel offers. Names only: nothing is opened. */
async function clipDevices(): Promise<RecorderDevices> {
  const [devices, hub] = await Promise.all([
    navigator.mediaDevices.enumerateDevices().catch(() => []),
    useHelmStore.getState().callSystem("hub.status", {}).catch(() => undefined),
  ]);
  const named = (kind: MediaDeviceKind) => devices.filter((device) => device.kind === kind && device.deviceId && device.deviceId !== "default")
    .map(({ deviceId, label }) => ({ deviceId, label }));
  return { microphones: named("audioinput"), cameras: named("videoinput"), hub: !!hub?.connected };
}

export async function answerAppCall(method: string, params: unknown): Promise<unknown> {
  switch (method) {
    case "dictation.sync": return inTurn(syncHotkeys);
    /** From the app itself, never from a page: it is not in `DESKTOP_CALLS`. */
    case "engine.ready": useHelmStore.getState().retryNow(); return null;
    /** The menu bar item's own line. */
    case "update.install": {
      return useHelmStore.getState().callSystem("system.update_apply", { scope: "client" });
    }
    /** What the menu lists as new. A chat that waits for an answer stays as it is. */
    case "news.read": {
      const ids = news(useHelmStore.getState()).flatMap((item) => item.kind === "new" && item.id ? [item.id as ThreadId] : []);
      if (ids.length) await useHelmStore.getState().bulkUpdateThreads(ids, "mark_read");
      return null;
    }
    case "update.check": {
      const maxAgeMs = typeof (params as { maxAgeMs?: unknown } | undefined)?.maxAgeMs === "number"
        ? (params as { maxAgeMs: number }).maxAgeMs : undefined;
      const current = useHelmStore.getState().updateStatus;
      const toCheck = (status: NonNullable<typeof current>): UpdateCheck => {
        const { updateClient } = useHelmStore.getState();
        return { latest: status.latestVersion ?? null, newer: isNewerVersion(status.latestVersion, updateClient?.version), fits: !!updateClient && canUpdateClient(status, updateClient) };
      };
      if (maxAgeMs !== undefined && current && !isUpdateStale(current.checkedAt, Date.now(), maxAgeMs)) return toCheck(current);
      const updateStatus = await useHelmStore.getState().callSystem("system.update_check", {});
      useHelmStore.setState({ updateStatus });
      return toCheck(updateStatus);
    }
    /** These three too come only from the app: its recorder panel, and a quit while it records. */
    case "clips.devices": return clipDevices();
    case "clips.start": await startClipRecording(params as ClipRecordOptions); return null;
    case "clips.finish": await finishClipRecording(); return null;
    case "hotkeys.pause": return inTurn((params as { on: boolean }).on ? pauseHotkeys : syncHotkeys);
    case "recordings.list": return savedRecordings();
    case "recordings.retry": return retryRecording((params as { id: string }).id);
    case "recordings.delete": {
      const { id } = params as { id: string };
      await idleRecording(id);
      return spoolApi().deleteSpool(id);
    }
    case "microphone.get": return micChoice(await enumerateLiveAudioInputs());
    case "microphone.set": case "microphone.name": return changeMicrophone(params as MicrophoneChange);
    case "microphone.forget": return changeMicrophone({ forget: (params as { setup: string }).setup });
    case "pointAsk.get": return { config: usePointAskPref.getState().config, registration: getLastPointAskRegistration() ?? null };
    case "pointAsk.set": return inTurn(async () => {
      const { enabled, shortcut } = params as { enabled: boolean; shortcut: string };
      const config = { ...usePointAskPref.getState().config, enabled, shortcut };
      usePointAskPref.getState().setConfig(config);
      return { config, registration: (await syncPointAsk(config)) ?? null };
    });
    case "chat.onScreen": { const { threadId, on } = params as { threadId: string; on: boolean }; chatOnScreen(threadId, on); return null; }
    /** For the app's search panel, never for a page. */
    case "search.items": return searchItems(useHelmStore.getState());
    case "search.find": return searchHelmd(useHelmStore.getState(), (params as { typed: string }).typed);
    case "search.project": {
      const { projectId } = params as { projectId: ProjectId }, { thread } = await useHelmStore.getState().call("projects.thread", { projectId });
      return thread.id;
    }
    default: throw new Error("Unknown call.");
  }
}

export function installArdiaApp(): () => void {
  const api = getDesktopBridge()?.ardia;
  if (!api) return () => {};
  // Nobody sees this page, so nothing in it may count as read.
  setAppWindowShown(false);
  return api.onCall(({ id, method, params }) => {
    void answerAppCall(method, params).then(
      (result) => api.answer({ id, ok: true, result }),
      (error: unknown) => api.answer({ id, ok: false, error: error instanceof Error ? error.message : String(error) }));
  });
}
