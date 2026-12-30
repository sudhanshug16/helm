import { call } from "ardia/browser";
import { broadcast, changed as extensionsChanged, message, reply } from "ardia/extensions";
import { snapshot } from "ardia/state";
import { registerScript } from "ardia/scripts";
import { changed, isDark } from "ardia/theme";

// Ardia 0.2.53 on Linux keeps its Light / Dark setting to itself: pages only ever see the desktop's own scheme.
// Helm's pages are told by this script instead, so they match the sidebar around them.
const SCRIPT = `(() => {
  const bridge = globalThis.ardiaPluginBridge;
  if (!bridge || !location.pathname.startsWith("/app/")) return;
  const tell = (dark) => { if (typeof dark === "boolean") window.postMessage({ helmTheme: dark ? "dark" : "light" }, location.origin); };
  bridge.on("theme", (payload) => tell(payload?.dark));
  const ask = () => bridge.request("theme", null).then((payload) => tell(payload?.dark), () => {});
  addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    if (event.data === "helm-theme?") ask();
    if (event.data === "helm-ask-key?") bridge.request("ask-key", null).then((payload) => window.postMessage({ helmAskKey: payload?.key ?? "" }, location.origin), () => {});
    // Going from one of Helm's places to another. The plugin checks the address.
    if (typeof event.data?.helmOpen === "string") {
      const url = event.data.helmOpen, tell = (ok) => window.postMessage({ helmOpened: url, ok }, location.origin);
      bridge.request("open", { url }).then((payload) => tell(payload?.ok === true), () => tell(false));
    }
    // The New Chat page shows Browse once this answers, so never where there is no New Tab to go to.
    if (event.data === "helm-browse?") window.postMessage({ helmCanBrowse: true }, location.origin);
    if (event.data?.helmBrowse) bridge.request("browse", { beside: event.data.helmBrowse === "beside" }).catch(() => {});
    if (event.data === "helm-app-key?") bridge.request("app-key", null).then((payload) => window.postMessage({ helmAppKey: payload?.key ?? "" }, location.origin), () => {});
  });
  // Connect Slack hands over the person's whole Slack account, so no message starts it: only a real click on that button,
  // seen here, where the page's own code can't reach. A click made by script is not trusted. Top page only, never a frame.
  // A site could open this page under a pointer that is just clicking twice, so a click counts once the page has been there.
  // On Linux a press can take the focus from a page that has it and give it straight back: that is no page coming up.
  let shown = performance.now(), blurred = -1e9;
  document.addEventListener("visibilitychange", () => { shown = performance.now(); });
  addEventListener("blur", (event) => { if (event.target === window) blurred = performance.now(); });
  addEventListener("focus", (event) => { if (event.target === window && performance.now() - blurred > 50) shown = performance.now(); });
  addEventListener("click", (event) => {
    if (!event.isTrusted || window !== window.top || new URLSearchParams(location.search).get("popout") !== "section:settings") return;
    const button = event.target instanceof Element && event.target.closest("[data-helm-slack-connect]");
    if (!button || button.disabled) return;
    const tell = (helmSlack) => window.postMessage({ helmSlack }, location.origin);
    if (performance.now() - shown < 600) return tell({ error: "Press the button once more." });
    bridge.request("slack-connect", null).then(tell, () => tell({ error: "Couldn't connect Slack. Try again." }));
  }, true);
  ask();
  // Someone who presses Chat types at once. What they type while the page has no field yet, or is just drawing it anew,
  // waits here and goes in as soon as there is one.
  if (window !== window.top || location.hash !== "#new") return;
  let early = "";
  const put = () => {
    const field = early && document.querySelector("[data-draft-chat] textarea");
    if (!field) return;
    const words = early; early = "";
    field.focus(); field.setSelectionRange(field.value.length, field.value.length);
    document.execCommand("insertText", false, words);
  };
  const type = (event) => {
    if (location.hash !== "#new") return stop();
    if (!event.isTrusted || event.isComposing || ![document.body, document.documentElement].includes(event.target)) return;
    // Option on a Mac and AltGr elsewhere make characters. With a plain letter or digit they are shortcuts.
    if (event.metaKey || ((event.ctrlKey || event.altKey) && !event.getModifierState("AltGraph") && (event.ctrlKey || /^[a-z0-9]$/i.test(event.key)))) return;
    if (event.key === "Backspace" && early) early = early.slice(0, -1); else if (event.key.length === 1) early += event.key; else return;
    event.preventDefault(); put();
  };
  const stop = () => removeEventListener("keydown", type, true);
  addEventListener("keydown", type, true);
  const watch = new MutationObserver(put);
  watch.observe(document, { childList: true, subtree: true });
  // A slower page keeps its keys from then on. What was typed still goes in when the field comes.
  setTimeout(() => { stop(); if (!early) watch.disconnect(); }, 10000);
})();`;

/** Runs on Helm's own pages only: tells them the theme, hands them the key for the Helm app and opens Helm's other places when they ask. */
export function themePages(base: string, appKey: () => string, askKey: Promise<string>, openPage: (url: unknown) => boolean, connectSlack: () => Promise<unknown>, browse: (beside: boolean) => boolean) {
  message.on((event: { client: number; topic: string; payload: any; requestId: number | null }) => {
    // Answered before the tab is there: the page waits only a moment, then opens one itself.
    if (event.topic === "open" && event.requestId !== null) reply(event.client, event.requestId, { ok: openPage(event.payload?.url) });
    if (event.topic === "browse" && event.requestId !== null) reply(event.client, event.requestId, { ok: browse(event.payload?.beside === true) });
    if (event.topic === "app-key" && event.requestId !== null) reply(event.client, event.requestId, { key: appKey() });
    if (event.topic === "ask-key" && event.requestId !== null) void askKey.then((key) => reply(event.client, event.requestId!, { key }));
    // The answer has workspace names only.
    if (event.topic === "slack-connect" && event.requestId !== null) void connectSlack().then((result) => reply(event.client, event.requestId!, result), () => reply(event.client, event.requestId!, { error: "Couldn't connect Slack." }));
    if (event.topic === "theme" && event.requestId !== null) reply(event.client, event.requestId, { dark: isDark() });
  });
  changed.on(() => { broadcast("theme", { dark: isDark() }); });
  extensionsChanged.on(hideScriptButton);
  registerScript({ id: "theme", matches: [`${base}/*`], code: SCRIPT, runAt: "document_start", world: "ISOLATED" });
}

// Wait for script installation. The startup extension list can include profiles
// that haven't loaded yet. Only touch the bridge owned by this plugin.
function hideScriptButton({ extensions }: { extensions: { name: string; id: string; profile: string }[] }) {
  const profiles = snapshot({ include: ["profiles"] }).profiles as Record<string, { id: string; dataId?: string }>;
  for (const { name, id, profile } of extensions) {
    if (name !== "_ardia_scripts") continue;
    // The extension reports a Chromium folder, while setPinned takes an Ardia profile id.
    const dataId = profile === "Default" ? "default" : profile.replace(/^Profile /, "");
    const owner = Object.values(profiles).find((item) => (item.dataId ?? item.id) === dataId);
    if (!owner) continue;
    void call("extensions.setPinned", { id, profile: owner.id, pinned: false })
      .catch((error) => console.warn("[helm] couldn't hide script button", String(error)));
  }
}
