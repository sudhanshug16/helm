/** Side-effect import: an in-memory `localStorage` for tests that run without a DOM. */
const memory = new Map<string, string>();
if (!globalThis.localStorage) {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, value),
      removeItem: (key: string) => void memory.delete(key),
      clear: () => memory.clear(),
      key: () => null,
      get length() { return memory.size; },
    } as Storage,
  });
}
