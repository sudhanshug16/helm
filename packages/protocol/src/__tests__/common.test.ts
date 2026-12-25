import { expect, test } from "bun:test";
import { globMatch } from "../index";

test("glob wildcards match line breaks", () => {
  expect(globMatch("**", "first\nsecond")).toBe(true);
  expect(globMatch("#support:**", "#support:Help\r\nwith setup\u2028please")).toBe(true);
  expect(globMatch("#support:*", "#support:Help\nwith setup")).toBe(true);
  expect(globMatch("a?b", "a\nb")).toBe(true);
  expect(globMatch("#support:*", "#support:Help\nwith a/b")).toBe(false);
  expect(globMatch("#support:Help", "#support:Help\n")).toBe(false);
});

test("an unclosed { is a literal instead of an error", () => {
  expect(globMatch("{a,b", "{a,b")).toBe(true);
  expect(globMatch("{a,b", "a")).toBe(false);
  expect(globMatch("{x,{a,b}*", "{x,b1")).toBe(true);
  expect(globMatch("{a,{b,c}}", "c")).toBe(true);
});
