import { useEffect } from "react";
import { create } from "zustand";

/**
 * OS autocorrect / spellcheck preference. Off by default: macOS otherwise
 * "fixes" code, handles, task keys and shell commands as you type them.
 */
const KEY = "helm.autocorrect";
/** Marks elements whose spellcheck this module turned off (vs. ones that opted out themselves). */
export const MANAGED_ATTR = "data-helm-ac-managed";
const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel"]);
const SELECTOR = "input, textarea, [contenteditable]";

export function savedAutocorrect(): boolean {
  try { return localStorage.getItem(KEY) === "on"; } catch { return false; }
}

export function saveAutocorrect(enabled: boolean) {
  try { localStorage.setItem(KEY, enabled ? "on" : "off"); } catch { /* storage may be disabled */ }
}

/** The minimal element surface used here (lets tests run without a DOM). */
type El = Pick<Element, "tagName" | "getAttribute" | "setAttribute" | "hasAttribute" | "removeAttribute">;

function isTextTarget(el: El) {
  const tag = el.tagName.toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") return TEXT_INPUT_TYPES.has((el.getAttribute("type") ?? "").toLowerCase());
  const editable = el.getAttribute("contenteditable");
  return editable !== null && editable !== "false";
}

/** Apply the preference to one element. No-op for non-text inputs (password, checkbox, …). */
export function applyAutocorrectToElement(el: El, enabled: boolean) {
  if (!isTextTarget(el)) return;
  const managed = el.hasAttribute(MANAGED_ATTR);
  if (enabled) {
    // An explicit spellcheck="false" we didn't set (code, token, URL fields) stays opted out.
    if (!managed && el.getAttribute("spellcheck") === "false") return;
    el.setAttribute("spellcheck", "true");
    el.setAttribute("autocorrect", "on");
    el.setAttribute("autocapitalize", "sentences");
    el.removeAttribute(MANAGED_ATTR);
    return;
  }
  if (!managed && el.getAttribute("spellcheck") !== "false") el.setAttribute(MANAGED_ATTR, "");
  el.setAttribute("spellcheck", "false");
  el.setAttribute("autocorrect", "off");
  el.setAttribute("autocapitalize", "off");
}

function applyTree(node: Pick<Element, "querySelectorAll">, enabled: boolean) {
  for (const el of node.querySelectorAll(SELECTOR)) applyAutocorrectToElement(el, enabled);
}

/**
 * Apply the preference to everything under `root`. While disabled, a
 * MutationObserver (childList only — no attribute or text churn) covers
 * newly mounted modals, drawers and composers. Returns a cleanup.
 */
export function applyAutocorrectPreference(enabled: boolean, root: Pick<Document, "querySelectorAll"> & { body?: HTMLElement | null } = document): () => void {
  if (root.body) root.body.spellcheck = enabled;
  applyTree(root, enabled);
  if (enabled || typeof MutationObserver === "undefined" || !root.body) return () => {};
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        const el = node as Element;
        applyAutocorrectToElement(el, false);
        applyTree(el, false);
      }
    }
  });
  observer.observe(root.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}

export const useInputPrefs = create<{ autocorrect: boolean; setAutocorrect(enabled: boolean): void }>((set) => ({
  autocorrect: savedAutocorrect(),
  setAutocorrect: (autocorrect) => { saveAutocorrect(autocorrect); set({ autocorrect }); },
}));

/** Mount once at the app root: keeps every text field in line with the preference. */
export function useAutocorrectPreference() {
  const enabled = useInputPrefs((state) => state.autocorrect);
  useEffect(() => applyAutocorrectPreference(enabled), [enabled]);
}
