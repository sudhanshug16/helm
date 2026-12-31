import { registerSlot, unregister } from "ardia/chrome";
import { helm } from "./store";

/** Puts a view of ours in place of a tab's row. The first one registered is the outer one. */
export function wrapRow(tabId: string, view: string, props: object): Promise<number[]> {
  return Promise.all([["src/pointer.tsx", { tabId, label: "Tab" }] as const, [view, { ...props, tabId }] as const]
    .map(([view, props]) => registerSlot({ slot: "sidebar.tabRow", key: tabId, mode: "wrap", view, props })));
}

export function unwrapRow(tabId: string, slots: Promise<number[]> | undefined) {
  helm.pointers.delete(tabId);
  slots?.then((handles) => Promise.all(handles.map((handle) => unregister(handle)))).catch(() => {});
}
