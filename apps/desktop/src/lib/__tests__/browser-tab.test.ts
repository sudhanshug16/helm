import { expect, test } from "bun:test";
import { parseChatHash } from "../browser-tab";
import { chatIconSvg, preferredChatIcon } from "../chat-icons";

test("a chat tab's hash names its chat", () => {
  expect(parseChatHash("#thread=thr_1")).toEqual({ kind: "thread", id: "thr_1" });
  expect(parseChatHash("#new")).toEqual({ kind: "new" });
  expect(parseChatHash("")).toBeUndefined();
});

test("a chat's tab icon is a complete, coloured SVG", () => {
  const svg = chatIconSvg(preferredChatIcon("thr_1", "Fix the login bug"));
  expect(svg).toStartWith("<svg xmlns=");
  expect(svg).toContain("stroke-width=");
  expect(svg).not.toContain("currentColor");
  expect(svg).not.toContain("undefined");
});

test("dark browser tabs keep the same chat glyph in a brighter tint", () => {
  const slot = preferredChatIcon("thr_1", "Fix the login bug");
  const light = chatIconSvg(slot);
  const dark = chatIconSvg(slot, true);
  expect(dark).not.toBe(light);
  const withoutTint = (svg: string) => svg.replaceAll(/#[a-f0-9]{6}/g, "");
  expect(withoutTint(dark)).toBe(withoutTint(light));
});
