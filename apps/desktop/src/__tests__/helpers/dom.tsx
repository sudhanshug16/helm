import { act, type ReactNode } from "react";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

/**
 * A real (happy-dom) document for the few tests that need to type, click, unmount and come back. Everything
 * else renders with `react-dom/server` and relies on there being no `window`, so the globals are installed only
 * between `installDom()` and `restore()`.
 */
const GLOBALS = [
  "window", "document", "navigator", "sessionStorage", "localStorage", "HTMLElement", "HTMLIFrameElement", "Element", "Node", "Event",
  "KeyboardEvent", "MouseEvent", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT",
] as const;

export async function installDom() {
  const window = new Window({ url: "http://localhost/" });
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const name of GLOBALS) {
    const value = name === "window" ? window : name === "IS_REACT_ACT_ENVIRONMENT" ? true : (window as unknown as Record<string, unknown>)[name];
    Object.defineProperty(globals, name, { configurable: true, writable: true, value });
  }
  // React DOM checks for a document when it loads, so it can't be a static import.
  const { createRoot } = await import("react-dom/client");
  const roots = new Set<Root>();

  return {
    async mount(node: ReactNode) {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      roots.add(root);
      await act(async () => root.render(node));
      return {
        container,
        rerender: (next: ReactNode) => act(async () => root.render(next)),
        unmount: async () => { roots.delete(root); await act(async () => root.unmount()); container.remove(); },
      };
    },
    /** Unmount whatever a (failed) test left behind. */
    async cleanup() {
      for (const root of roots) await act(async () => root.unmount());
      roots.clear();
      document.body.replaceChildren();
    },
    async restore() {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globals[name];
      }
      await window.happyDOM.close();
    },
  };
}

export type TestDom = Awaited<ReturnType<typeof installDom>>;
export type Field = HTMLInputElement | HTMLTextAreaElement;

export function field(root: ParentNode, label: string): Field {
  const node = root.querySelector<Field>(`input[aria-label="${label}"], textarea[aria-label="${label}"]`);
  if (!node) throw new Error(`No field labelled “${label}”`);
  return node;
}

export function button(root: ParentNode, name: string): HTMLButtonElement {
  const node = [...root.querySelectorAll("button")].find((item) => item.getAttribute("aria-label") === name || item.textContent?.trim() === name);
  if (!node) throw new Error(`No button “${name}”`);
  return node;
}

/** Type like a user: through the native setter, so React sees a change. */
export const type = (node: Field, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value")!.set!.call(node, value);
  node.dispatchEvent(new Event("input", { bubbles: true }));
});

export const press = (node: Element, key: string) => act(async () => {
  node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
});

export const click = (node: HTMLElement) => act(async () => { node.click(); });
