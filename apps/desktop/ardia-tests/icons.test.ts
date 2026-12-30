// The plugin and Helm's page must pick the same icon for a chat. When this fails: bun run build:ardia-icons
import { expect, test } from "bun:test";
import { chatIcon } from "../ardia-plugin/src/icons";
import { chatIconSvg, preferredChatIcon } from "../src/lib/chat-icons";

test("same icon as Helm for any id and title", () => {
  const titles = ["Fix the login bug", "नई शुरुआत", "", "Quarterly budget", "API capital", "constructor", "zz qq"];
  for (let i = 0; i < 400; i++) {
    const id = `thr_${i * 7919}`, title = titles[i % titles.length]!;
    expect(decodeURIComponent(chatIcon(id, title).split(",").slice(1).join(","))).toBe(chatIconSvg(preferredChatIcon(id, title)));
  }
});
