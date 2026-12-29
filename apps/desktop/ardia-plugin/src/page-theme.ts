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
    if (event.data === "helm-app-key?") bridge.request("app-key", null).then((payload) => window.postMessage({ helmAppKey: payload?.key ?? "" }, location.origin), () => {});
  });
  ask();
})();`;

/** Runs on Helm's own pages only: tells them the theme, and hands them the key for the Helm app when they ask. */
export function themePages(base: string, appKey: () => string, askKey: Promise<string>) {
  message.on((event: { client: number; topic: string; requestId: number | null }) => {
    if (event.topic === "app-key" && event.requestId !== null) reply(event.client, event.requestId, { key: appKey() });
    if (event.topic === "ask-key" && event.requestId !== null) void askKey.then((key) => reply(event.client, event.requestId!, { key }));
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
