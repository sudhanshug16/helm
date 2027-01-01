import { isBrowserTab } from "./browser-tab-flag";

/** Whether the person can see this page. */
export const onScreen = (): boolean => !isBrowserTab() || document.visibilityState === "visible";

export function whenOnScreen(run: () => void): () => void {
  if (onScreen()) { run(); return () => {}; }
  const check = () => { if (onScreen()) { stop(); run(); } };
  const stop = () => { document.removeEventListener("visibilitychange", check); };
  document.addEventListener("visibilitychange", check);
  return stop;
}
