import { isBrowserTab } from "./browser-tab-flag";

/** False while the Helm app keeps its window hidden because Ardia is the interface. Set from `ardia-app.ts`'s status. */
let appWindowShown = true;
const listeners = new Set<() => void>();
export function setAppWindowShown(shown: boolean): void {
  if (shown === appWindowShown) return;
  appWindowShown = shown;
  for (const listener of listeners) listener();
}

/** Whether the person can see this page. Helm's regular window always counts, as it always has. */
export const onScreen = (): boolean => appWindowShown && (!isBrowserTab() || document.visibilityState === "visible");

export function whenOnScreen(run: () => void): () => void {
  if (onScreen()) { run(); return () => {}; }
  const check = () => { if (onScreen()) { stop(); run(); } };
  const stop = () => { listeners.delete(check); document.removeEventListener("visibilitychange", check); };
  listeners.add(check);
  document.addEventListener("visibilitychange", check);
  return stop;
}
