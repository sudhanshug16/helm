import { parseChatDebugUri } from "@helm/protocol";
import { useHelmStore } from "../store/useHelmStore";
import { getDesktopBridge, type DesktopDeepLinkApi } from "./desktop-bridge";

/**
 * `helm://chat/...` links opened from the OS. Links that arrive before the shell is connected to a
 * pod wait until it is live (so a cold start opened by a link still lands on the right chat).
 */
export function routeDeepLink(url: string): () => void {
  if (!parseChatDebugUri(url)) {
    useHelmStore.getState().notify("Helm can’t open that link.");
    return () => {};
  }
  if (useHelmStore.getState().mode === "live") {
    useHelmStore.getState().openDeepLink(url);
    return () => {};
  }
  const unsubscribe = useHelmStore.subscribe((state) => {
    if (state.mode !== "live") return;
    unsubscribe();
    state.openDeepLink(url);
  });
  return unsubscribe;
}

/** Subscribe to deep links from the main process, then drain the ones buffered before the shell was ready. */
export function installDeepLinkBridge(api: DesktopDeepLinkApi | undefined = getDesktopBridge()?.deepLinks): () => void {
  if (!api) return () => {};
  const pending = new Set<() => void>();
  const route = (url: unknown) => {
    if (typeof url !== "string") return;
    const cancel = routeDeepLink(url);
    pending.add(cancel);
  };
  const off = api.onLink(({ url }) => route(url));
  void api.take().then((urls) => { for (const url of urls) route(url); }, () => {});
  return () => {
    off();
    for (const cancel of pending) cancel();
    pending.clear();
  };
}
