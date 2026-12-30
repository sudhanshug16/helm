import { create } from "zustand";
import { defaultRoleOf, useHelmStore } from "../store/useHelmStore";
import type { UploadFile } from "./attachments";

/** Resolves when the page is connected to helmd. */
function whenLive(signal: AbortSignal): Promise<void> {
  return new Promise((done, fail) => {
    const check = () => {
      if (!signal.aborted && useHelmStore.getState().mode !== "live") return;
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

/** Set while New Chat's message waits for the connection. Its words are still in the field, like those of any message on its way. */
export const useWaiting = create<{ takeBack?: () => void }>()(() => ({}));

/** Before New Chat sends its message: false when the person took it back, or no agent is set up yet to send it to. */
export async function readyToSend(): Promise<boolean> {
  if (useHelmStore.getState().mode !== "live") {
    const stop = new AbortController();
    useWaiting.setState({ takeBack: () => stop.abort() });
    const there = await whenLive(stop.signal).then(() => true, () => false);
    useWaiting.setState({ takeBack: undefined });
    if (!there) return false;
  }
  return !!defaultRoleOf(useHelmStore.getState());
}
