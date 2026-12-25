import { act, type ReactNode } from "react";

interface Root { render(node: ReactNode): void; unmount(): void }

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "HTMLIFrameElement", "Element", "Node", "Event", "IS_REACT_ACT_ENVIRONMENT"];

/** A document for tests that mount components. Installed only between this call and `restore`: other tests rely on there being none. */
export async function installDom() {
  // Loaded by path: only the desktop app depends on it.
  const { Window } = await import(Bun.resolveSync("happy-dom", `${import.meta.dir}/../../../../desktop`));
  const window = new Window({ url: "http://localhost/" });
  const saved = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const name of GLOBALS) {
    const value = name === "window" ? window : name === "IS_REACT_ACT_ENVIRONMENT" ? true : window[name];
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  // React DOM looks for a document when it loads. This app has no types for it.
  const client: string = "react-dom/client";
  const { createRoot } = await import(client) as { createRoot(container: unknown): Root };
  const roots: Root[] = [];
  return {
    async mount(node: ReactNode): Promise<{ text: () => string }> {
      const container = window.document.createElement("div");
      const root = createRoot(container);
      roots.push(root);
      await act(async () => root.render(node));
      return { text: () => container.textContent };
    },
    async unmount() {
      for (const root of roots.splice(0)) await act(async () => root.unmount());
    },
    async restore() {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
      await window.happyDOM.close();
    },
  };
}
