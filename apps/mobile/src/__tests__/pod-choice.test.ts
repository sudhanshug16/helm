import { expect, test } from "bun:test";
import { covers, freshest } from "../lib/pod-choice";

test("the pod that lacks the fewest changes wins, however slow", () => {
  const laptop = { url: "laptop", latencyMs: 5, cursor: { a: 100, b: 10 } };
  const cloud = { url: "cloud", latencyMs: 300, cursor: { a: 98, b: 50 } };
  expect(freshest([laptop, cloud])).toBe(cloud);
  expect(freshest([cloud, laptop])).toBe(cloud);
});

test("equally fresh pods: the fastest; one that does not say how fresh it is comes last", () => {
  const slow = { url: "slow", latencyMs: 90, cursor: { a: 5 } };
  const fast = { url: "fast", latencyMs: 20, cursor: { a: 5 } };
  const silent = { url: "silent", latencyMs: 1 };
  expect(freshest([slow, silent, fast])).toBe(fast);
  expect(freshest([silent])).toBe(silent);
  expect(freshest([])).toBeUndefined();
});

test("covers: nothing the phone has is missing on the pod", () => {
  expect(covers({ a: 5, b: 2 }, { a: 5 })).toBe(true);
  expect(covers({ a: 4, b: 2 }, { a: 5 })).toBe(false);
  expect(covers({ a: 5 }, { a: 5, b: 1 })).toBe(false);
  expect(covers({}, {})).toBe(true);
});
