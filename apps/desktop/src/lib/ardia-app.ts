/**
 * The Helm app's page when Ardia is the interface: answers the calls Helm's pages in Ardia make through helmd
 * (`electron/app-link.ts` has already checked them), and knows whether this window is really on screen.
 */
import { create } from "zustand";
import { getDesktopBridge, type DesktopArdiaStatus } from "./desktop-bridge";
import { syncDictationShortcut } from "./dictation-recorder";
import { getLastPointAskRegistration, syncPointAsk } from "./point-ask";
import { usePointAskPref } from "./point-context";
import { setAppWindowShown } from "./on-screen";

export const useArdia = create<{ status?: DesktopArdiaStatus }>(() => ({}));

export async function answerAppCall(method: string, params: unknown): Promise<unknown> {
  if (method === "dictation.sync") {
    const registration = await syncDictationShortcut();
    await syncPointAsk();
    return registration ?? null;
  }
  if (method === "pointAsk.get") return { config: usePointAskPref.getState().config, registration: getLastPointAskRegistration() ?? null };
  if (method === "pointAsk.set") {
    const { enabled, shortcut } = params as { enabled: boolean; shortcut: string };
    const config = { ...usePointAskPref.getState().config, enabled, shortcut };
    usePointAskPref.getState().setConfig(config);
    return { config, registration: (await syncPointAsk(config)) ?? null };
  }
  throw new Error("Unknown call.");
}

export function installArdiaApp(): () => void {
  const api = getDesktopBridge()?.ardia;
  if (!api) return () => {};
  const take = (status: DesktopArdiaStatus) => {
    useArdia.setState({ status });
    setAppWindowShown(!status.mode || status.windowShown);
  };
  void api.status().then(take).catch(() => {});
  const offs = [
    api.onChanged(take),
    api.onCall(({ id, method, params }) => {
      void answerAppCall(method, params).then(
        (result) => api.answer({ id, ok: true, result }),
        (error: unknown) => api.answer({ id, ok: false, error: error instanceof Error ? error.message : String(error) }));
    }),
  ];
  return () => { for (const off of offs) off(); };
}
