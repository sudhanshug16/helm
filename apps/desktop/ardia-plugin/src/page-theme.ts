import { broadcast, message, reply } from "ardia/extensions";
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
    if (event.data === "helm-app-key?") bridge.request("app-key", null).then((payload) => window.postMessage({ helmAppKey: payload?.key ?? "" }, location.origin), () => {});
  });
  ask();
})();`;

/** Runs on Helm's own pages only: tells them the theme, and hands them the key for the Helm app when they ask. */
export function themePages(base: string, appKey: () => string) {
  message.on((event: { client: number; topic: string; requestId: number | null }) => {
    if (event.topic === "app-key" && event.requestId !== null) reply(event.client, event.requestId, { key: appKey() });
    if (event.topic === "theme" && event.requestId !== null) reply(event.client, event.requestId, { dark: isDark() });
  });
  changed.on(() => { broadcast("theme", { dark: isDark() }); });
  registerScript({ id: "theme", matches: [`${base}/*`], code: SCRIPT, runAt: "document_start", world: "ISOLATED" });
}
