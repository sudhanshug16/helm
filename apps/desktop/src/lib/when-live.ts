import { create } from "zustand";
import { defaultRoleOf, useHelmStore } from "../store/useHelmStore";
import type { UploadFile } from "./attachments";

/** Resolves when the page is connected to helmd (and not in a dropped-stream state). */
export function whenLive(signal: AbortSignal): Promise<void> {
  return new Promise((done, fail) => {
    const check = () => {
      const { mode, streamDisconnected } = useHelmStore.getState();
      if (!signal.aborted && (mode !== "live" || streamDisconnected)) return;
      off();
      signal.removeEventListener("abort", check);
      if (signal.aborted) fail(signal.reason); else done();
    };
    const off = useHelmStore.subscribe(check);
    signal.addEventListener("abort", check);
    check();
  });
}

/** Files can be added to a new chat before the page is connected. */
export const uploadWhenLive: UploadFile = async (file, signal) => {
  await whenLive(signal);
  return useHelmStore.getState().uploadAttachment(file, signal);
};

/** Set while a message waits for the connection. Its words are still in the field, like those of any message on its way. */
export const useWaiting = create<{ takeBack?: () => void }>()(() => ({}));

/** Wait for the connection to come back; false if the person clicked Take back. */
export async function waitForConnection(): Promise<boolean> {
  const { mode, streamDisconnected } = useHelmStore.getState();
  if (mode === "live" && !streamDisconnected) return true;
  const stop = new AbortController();
  useWaiting.setState({ takeBack: () => stop.abort() });
  const there = await whenLive(stop.signal).then(() => true, () => false);
  useWaiting.setState({ takeBack: undefined });
  return there;
}

/** Before New Chat sends its message: false when the person took it back, or no agent is set up yet to send it to. */
export async function readyToSend(): Promise<boolean> {
  const there = await waitForConnection();
  if (!there) return false;
  return !!defaultRoleOf(useHelmStore.getState());
}
