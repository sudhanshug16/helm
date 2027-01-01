/**
 * The Helm app's hidden page. Nobody sees it. It exists because recording a microphone needs a page, and because
 * dictation, Ask Helm and the app's updates talk to helmd through the store.
 */
import { AppNotices } from "./lib/app-notices";
import { news } from "./lib/attention";
import { installArdiaApp } from "./lib/ardia-app";
import { getDesktopBridge } from "./lib/desktop-bridge";
import { appUpdate } from "./lib/desktop-updates";
import { clipCommand, recoverClips } from "./lib/clip-recorder";
import { cancelDictation, handleDictationHotkey, isDictationRecording, refreshDictationMics, switchDictationMic, syncDictationShortcut } from "./lib/dictation-recorder";
import { probePod } from "./lib/pod-config";
import { installPointAskBridge, syncPointAsk } from "./lib/point-ask";
import { installRendererDiagnostics } from "./lib/renderer-diagnostics";
import { initRendererSentry } from "./lib/sentry";
import { WaitingNotices } from "./lib/waiting-notices";
import { useHelmStore } from "./store/useHelmStore";

installRendererDiagnostics(window);
void initRendererSentry();

// Ask Helm over the screen follows the system.
window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => { void syncPointAsk(); });

installArdiaApp();
installPointAskBridge();

const dictation = getDesktopBridge()?.dictation;
/** The event stream can take half a minute to come back, so a quiet one is not proof that helmd is gone. */
const engineAnswers = async () => {
  const { mode, streamOnline, origin } = useHelmStore.getState();
  return mode === "live" && (streamOnline || (await probePod(origin, undefined, 400)).ok);
};
dictation?.onToggle(async ({ appName, action }) => {
  // Without helmd nothing can be transcribed. Said at once, not after someone has talked for a minute.
  if (action !== "stop" && !isDictationRecording() && !(await engineAnswers())) {
    useHelmStore.getState().notify("Dictation needs Helm's engine, which isn't running.");
    return;
  }
  void handleDictationHotkey(action, { appName });
});
dictation?.onCancel(() => { void cancelDictation(); });
dictation?.onSelectMic?.(({ deviceId }) => { void switchDictationMic(deviceId); });
dictation?.onRequestMics?.(() => { void refreshDictationMics(); });

getDesktopBridge()?.clips?.onHudCommand(({ action }) => clipCommand(action));

const helmdHere = ({ mode, streamOnline }: Pick<ReturnType<typeof useHelmStore.getState>, "mode" | "streamOnline">) => mode === "live" && streamOnline;
// One helmd refused, such as for a full disk, is tried again.
setInterval(() => { if (helmdHere(useHelmStore.getState())) void recoverClips(); }, 5 * 60_000);

const waiting = new WaitingNotices(getDesktopBridge, useHelmStore.getState);
const notices = new AppNotices(getDesktopBridge, Date.now, (chat) => waiting.asks(chat));
let session = -1;
let shownNews = "[]", shownCount = 0;
let wantedNews = "[]";
let newsTimer: ReturnType<typeof setTimeout> | undefined;
let shownUpdate: ReturnType<typeof appUpdate>;
useHelmStore.subscribe((state, before) => {
  if (state.mode === "live" && state.session !== session) {
    session = state.session;
    void syncDictationShortcut().finally(() => { void syncPointAsk(); });
  } else if (state.roles !== before.roles || state.defaultRoleId !== before.defaultRoleId) void syncPointAsk();
  // helmd is here: at the start, and each time it comes back.
  if (helmdHere(state) && !helmdHere(before)) void recoverClips();
  const asked = state.threads !== before.threads || state.secretRequests !== before.secretRequests || state.runs !== before.runs || state.mode !== before.mode || state.notLoaded !== before.notLoaded;
  if (asked) waiting.update();
  // Quiet on the menu bar item, as the app has no Dock icon to put it on.
  if (asked || state.tasks !== before.tasks) {
    const items = state.mode === "live" ? news(state) : [], now = JSON.stringify(items);
    if (now !== wantedNews) {
      wantedNews = now;
      clearTimeout(newsTimer);
      // A reply in the chat being read counts for a moment, until its page says it was read.
      newsTimer = setTimeout(() => { if (now !== shownNews) { shownNews = now; shownCount = items.length; getDesktopBridge()?.setNews(items); } }, items.length > shownCount ? 1500 : 0);
    }
  }
  const update = state.mode === "live" ? appUpdate(state) : undefined;
  if (JSON.stringify(update) !== JSON.stringify(shownUpdate)) { shownUpdate = update; getDesktopBridge()?.setUpdate(update); }
  if (state.session === before.session) notices.threads(before.threads, state.threads);
  if (state.notices.length) {
    for (const notice of state.notices) notices.send(notice);
    useHelmStore.setState({ notices: [] });
  }
});
void syncPointAsk();
void useHelmStore.getState().start();
