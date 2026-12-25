import { describe, expect, test } from "bun:test";
import { createTextCache } from "../text-cache";

function counting(limits: Partial<Parameters<typeof createTextCache>[1]> = {}) {
  const computed: string[] = [];
  const cache = createTextCache((text) => { computed.push(text); return { text }; }, { maxEntries: 3, maxChars: 100, maxTextChars: 50, ...limits });
  return { cache, computed };
}

describe("createTextCache", () => {
  test("computes a text once and returns the same value after that, also for the empty text", () => {
    const { cache, computed } = counting();
    expect(cache.get("a")).toBe(cache.get("a"));
    expect(cache.get("")).toBe(cache.get(""));
    expect(cache.get("a")).toEqual({ text: "a" });
    expect(computed).toEqual(["a", ""]);
  });

  test("past maxEntries, drops the least recently used text", () => {
    const { cache } = counting();
    for (const text of ["a", "b", "c", "a", "d"]) cache.get(text);
    expect(["a", "b", "c", "d"].map(cache.has)).toEqual([true, false, true, true]);
    expect(cache.size).toBe(3);
  });

  test("past maxChars, drops old texts until the rest fits", () => {
    const { cache } = counting({ maxEntries: 10 });
    for (const letter of ["a", "b", "c"]) cache.get(letter.repeat(30));
    expect(cache.chars).toBe(90);
    cache.get("d".repeat(45));
    expect(["a", "b", "c", "d"].map((letter) => cache.has(letter.repeat(letter === "d" ? 45 : 30)))).toEqual([false, false, true, true]);
    expect(cache.chars).toBe(75);
  });

  test("a text over maxTextChars is computed each time and evicts nothing", () => {
    const { cache, computed } = counting();
    cache.get("a");
    const long = "x".repeat(51);
    expect(cache.get(long)).toEqual({ text: long });
    cache.get(long);
    expect(computed).toEqual(["a", long, long]);
    expect([cache.has("a"), cache.has(long), cache.size, cache.chars]).toEqual([true, false, 1, 1]);
  });
});
