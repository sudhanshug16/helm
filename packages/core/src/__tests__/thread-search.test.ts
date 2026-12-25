import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HelmCore } from "../core";

describe("thread search matching", () => {
  let core: HelmCore;
  let roleId: string;
  beforeEach(() => {
    core = new HelmCore({ seedDefaults: true });
    roleId = core.getRole("helm")!.id;
  });
  afterEach(() => core.close());

  const chat = (title: string, ...messages: string[]) => {
    const thread = core.createThread({ roleId: roleId as never, kind: "side_chat", title });
    for (const content of messages) core.replyToThread(thread.id, { content, authorType: "owner", authorId: "owner" });
    return thread;
  };
  const titles = (query: string) => core.threads.search({ query }).map((hit) => hit.title).sort();

  // Each pair differs only where a wildcard would match, so a missing escape finds the decoy too.
  test.each([
    ["100%", "100% done", "100 done"],
    ["5%off", "5%off today", "5 percent off today"],
    ["a_b", "a_b", "axb"],
    ["c:\\temp", "C:\\Temp", "C:Temp"],
    ["\\%", "\\%", "%"],
    ["\\_", "\\_", "_"],
    ["\\", "\\", "/"],
  ])("%j is literal text in messages and titles", (query, match, decoy) => {
    chat("message match", `before ${match} after`);
    chat("message decoy", `before ${decoy} after`);
    chat(`title ${match}`);
    chat(`title ${decoy}`);
    expect(titles(query)).toEqual(["message match", `title ${match}`].sort());
  });

  test("task thread messages use the same matching", () => {
    const task = core.createTask({ title: "Export", domain: "hybrid" });
    core.threads.postToTaskThread(task.id, { content: "Coverage is 80% of a_b", authorType: "agent", authorId: roleId });
    expect(core.threads.search({ query: "80% A_B" }).map((hit) => hit.taskId)).toEqual([task.id]);
    expect(core.threads.search({ query: "8%f" })).toEqual([]);
  });

  test("ignores the case of A-Z, and only of A-Z in the stored text", () => {
    chat("mixed", "The STRIPE Refund");
    chat("lower accent", "un café noir");
    chat("upper accent", "UN CAFÉ NOIR");
    expect(titles("sTrIpE rEFUND")).toEqual(["mixed"]);
    // The query is lower-cased with Unicode rules, the stored text only for A-Z.
    expect(titles("café")).toEqual(["lower accent"]);
    expect(titles("CAFÉ")).toEqual(["lower accent"]);
    expect(titles("NOIR")).toEqual(["lower accent", "upper accent"]);
    expect(titles("cafe")).toEqual([]);
  });

  test("finds non-Latin text and emoji", () => {
    chat("japanese", "請求書を送信しました");
    chat("hindi", "भुगतान पूरा हुआ");
    chat("russian", "счёт оплачен");
    chat("emoji", "shipped 🚀 today");
    expect(titles("請求書")).toEqual(["japanese"]);
    expect(titles("भुगतान")).toEqual(["hindi"]);
    expect(titles("СЧЁТ")).toEqual(["russian"]);
    expect(titles("🚀")).toEqual(["emoji"]);
  });

  test("quotes are ordinary text", () => {
    chat("single", "it's o'clock");
    chat("double", 'say "hello" now');
    expect(titles("o'clock")).toEqual(["single"]);
    expect(titles('"hello"')).toEqual(["double"]);
    expect(titles("' OR '1'='1")).toEqual([]);
  });

  test("every word must be in one message, in any order", () => {
    chat("both", "alpha then 50% beta");
    chat("split", "alpha", "50% beta");
    expect(titles("50% ALPHA beta")).toEqual(["both"]);
  });

  test("the snippet is centred on the word as typed, not on the escaped pattern", () => {
    chat("long", `${"filler words ".repeat(30)}rate_limit at 100% ${"more filler ".repeat(30)}`);
    for (const query of ["rate_limit", "100%"]) expect(core.threads.search({ query })[0]!.snippet).toContain("rate_limit at 100%");
  });
});
