import { afterEach, describe, expect, test } from "bun:test";
import type { AgentId, ThreadSearchHit } from "@helm/protocol";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  cleanupDirs();
});

async function daemon(): Promise<TestDaemon> {
  const t = await startDaemon();
  cleanups.push(() => t.stop());
  return t;
}

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 12, minute)).toISOString();

async function seed(t: TestDaemon) {
  const { roles } = await t.rpc<{ roles: { id: AgentId }[] }>("agents.list", {});
  const roleId = roles[0]!.id;
  const core = t.daemon.core;
  const billing = core.createThread({ roleId, kind: "side_chat", title: "Billing questions" });
  const deploy = core.createThread({ roleId, kind: "side_chat", title: "Deploy chat" });
  const misc = core.createThread({ roleId, kind: "side_chat", title: "Random" });
  const post = (threadId: string, content: string, minute: number) =>
    core.replyToThread(threadId, { content, authorType: "owner", authorId: "owner", createdAt: at(minute) });
  const oldRefund = post(deploy.id, "Issued the Stripe refund for order 4821 yesterday.", 1);
  const newRefund = post(deploy.id, `${"Lots of context before the interesting part. ".repeat(6)}The stripe REFUND for order 4821 is confirmed now.${" Trailing words keep going.".repeat(6)}`, 5);
  post(deploy.id, "unrelated chatter", 6);
  const miscHit = post(misc.id, "Refunds: order 4821 needs a stripe check", 3);
  post(billing.id, "nothing to see here", 2);
  const secret = post(misc.id, "my stripe key api_key: \"sk-live-abcdefghijklmnopqrstuvwx\" for refund", 2);
  const task = core.createTask({ title: "Ship the invoice exporter", domain: "hybrid" });
  const taskMsg = core.threads.postToTaskThread(task.id, { content: "Exporter writes CSV invoices nightly", authorType: "agent", authorId: roleId, createdAt: at(4) });
  return { roleId, billing, deploy, misc, oldRefund, newRefund, miscHit, secret, task, taskMsg };
}

describe("threads.search", () => {
  test("matches thread titles case-insensitively, with no message for a title-only hit", async () => {
    const t = await daemon();
    const s = await seed(t);
    const { items } = await t.rpc<{ items: ThreadSearchHit[] }>("threads.search", { query: "BILLING" });
    expect(items.map((item) => item.threadId)).toEqual([s.billing.id]);
    expect(items[0]).toMatchObject({ title: "Billing questions", kind: "side_chat", roleId: s.roleId });
    expect(items[0]!.messageId).toBeUndefined();
    expect(items[0]!.snippet).toBeUndefined();
  });

  test("searches message contents (thread and task stores) and requires every word", async () => {
    const t = await daemon();
    const s = await seed(t);
    const invoices = await t.rpc<{ items: ThreadSearchHit[] }>("threads.search", { query: "csv invoices" });
    expect(invoices.items).toHaveLength(1);
    expect(invoices.items[0]).toMatchObject({ kind: "task_thread", taskId: s.task.id, messageId: s.taskMsg.id });
    expect(invoices.items[0]!.snippet).toBe("Exporter writes CSV invoices nightly");
    const none = await t.rpc<{ items: ThreadSearchHit[] }>("threads.search", { query: "csv refund" });
    expect(none.items).toEqual([]);
  });

  test("dedupes per thread with the newest matching message and orders by most recent match", async () => {
    const t = await daemon();
    const s = await seed(t);
    const { items } = await t.rpc<{ items: ThreadSearchHit[] }>("threads.search", { query: "stripe 4821" });
    expect(items.map((item) => item.threadId)).toEqual([s.deploy.id, s.misc.id]);
    expect(items[0]!.messageId).toBe(s.newRefund.id);
    expect(items[1]!.messageId).toBe(s.miscHit.id);
  });

  test("title matches rank ahead of message-only matches", async () => {
    const t = await daemon();
    const s = await seed(t);
    t.daemon.core.replyToThread(s.misc.id, { content: "deploy finished", authorType: "owner", authorId: "owner", createdAt: at(9) });
    const { items } = await t.rpc<{ items: ThreadSearchHit[] }>("threads.search", { query: "deploy" });
    expect(items.map((item) => item.title)).toEqual(["Deploy chat", "Random"]);
  });

  test("snippets are compact, centred on the match, and never leak secrets", async () => {
    const t = await daemon();
    const s = await seed(t);
    const { items } = await t.rpc<{ items: ThreadSearchHit[] }>("threads.search", { query: "refund 4821" });
    const deploy = items.find((item) => item.threadId === s.deploy.id)!;
    expect(deploy.snippet!.length).toBeLessThanOrEqual(122);
    expect(deploy.snippet!.startsWith("…")).toBe(true);
    expect(deploy.snippet!.endsWith("…")).toBe(true);
    expect(deploy.snippet!.toLowerCase()).toContain("refund");
    const secret = await t.rpc<{ items: ThreadSearchHit[] }>("threads.search", { query: "stripe key" });
    expect(secret.items[0]!.messageId).toBe(s.secret.id);
    expect(secret.items[0]!.snippet).not.toContain("sk-live-abcdefghijklmnopqrstuvwx");
    expect(secret.items[0]!.snippet).toContain("[redacted");
  });

  test("respects limit, rejects bad input, and treats SQL characters literally", async () => {
    const t = await daemon();
    const s = await seed(t);
    const limited = await t.rpc<{ items: ThreadSearchHit[] }>("threads.search", { query: "4821", limit: 1 });
    expect(limited.items).toHaveLength(1);
    const literal = await t.rpc<{ items: ThreadSearchHit[] }>("threads.search", { query: "%' OR 1=1 --" });
    expect(literal.items).toEqual([]);
    const underscore = await t.rpc<{ items: ThreadSearchHit[] }>("threads.search", { query: "_" });
    // `_` is a literal character (no LIKE wildcard): only the message containing `api_key` matches.
    expect(underscore.items.map((item) => item.messageId)).toEqual([s.secret.id]);
    expect((await t.rpcRaw("threads.search", { query: "   " })).body.ok).toBe(false);
    expect((await t.rpcRaw("threads.search", { query: "x", limit: 31 })).body.ok).toBe(false);
  });
});
