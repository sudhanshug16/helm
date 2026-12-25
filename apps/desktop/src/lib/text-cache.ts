export interface TextCacheLimits {
  maxEntries: number;
  /** Total length of all cached texts. */
  maxChars: number;
  /** Longer texts are computed every time, so one of them can't push everything else out. */
  maxTextChars: number;
}

/** Remembers `compute(text)` for the most recently used texts. Only for results that depend on nothing but the text. */
export function createTextCache<T>(compute: (text: string) => T, { maxEntries, maxChars, maxTextChars }: TextCacheLimits) {
  // A Map iterates in insertion order, and a hit re-inserts its entry, so the first key is the least recently used.
  const entries = new Map<string, T>();
  let chars = 0;
  return {
    get(text: string): T {
      if (entries.has(text)) {
        const value = entries.get(text)!;
        entries.delete(text);
        entries.set(text, value);
        return value;
      }
      const value = compute(text);
      if (text.length > maxTextChars) return value;
      entries.set(text, value);
      chars += text.length;
      for (const oldest of entries.keys()) {
        if (entries.size <= maxEntries && chars <= maxChars) break;
        entries.delete(oldest);
        chars -= oldest.length;
      }
      return value;
    },
    has: (text: string) => entries.has(text),
    clear: () => { entries.clear(); chars = 0; },
    get size() { return entries.size; },
    get chars() { return chars; },
  };
}
