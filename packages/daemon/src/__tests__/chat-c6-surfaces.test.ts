import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_MAIN_AGENT_ID,
  type ChatUiId,
  type HelmStreamEvent,
  type Thread,
} from "@helm/protocol";
import { newCursor, promptTurn } from "../acp/prompt";
import { toLlmHistory } from "../agents/runtime";
import { threadPeek } from "../agents/tools";
import { MemoryWriter, MemoryWriterPlanSchema } from "../memory/writer";
import { toSlackMrkdwn } from "../slack/compact";
import { silentLogger } from "../util/log";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  cleanupDirs();
});

async function daemon(): Promise<TestDaemon> {
  const t = await startDaemon();
  cleanups.push(() => t.stop());
  return t;
}

describe("C6 non-page surfaces through chat-view.ts", () => {
  test("chats.export returns clean Markdown with order, attachments, UI fallbacks, redaction, and no raw XML", async () => {
    const t = await daemon();
    const { core } = t.daemon;
    const th = core.createThread({ title: "Ask · Billing" });
    core.replyToThread(th.id, {
      authorType: "owner",
      authorId: "owner",
      authorName: "Owner",
      content: "Check key sk-live-abcdefghijklmnopqrstuvwxyz1234\n\n<helm_point_context>\nPointed at: Stripe Billing\n</helm_point_context>",
      attachments: [{ id: "att_1", kind: "file", name: "invoice.pdf", mimeType: "application/pdf", sizeBytes: 4096 }],
    });
    const uiId = "ui_01J00000000000000000000801" as ChatUiId;
    const before = "Here is the breakdown.";
    const after = "Everything reconciles.";
    core.replyToThread(th.id, {
      authorType: "agent",
      authorId: DEFAULT_MAIN_AGENT_ID,
      authorName: "Helm",
      content: `${before}${after}`,
      toolCalls: [{ id: "tc_ui", tool: "helm_show", input: {}, status: "succeeded", output: `shown as ${uiId}` }],
      order: [{ text: before.length }, { tool: "tc_ui" }, { text: after.length }],
    });
    core.createChatUi({
      id: uiId,
      threadId: th.id,
      toolCallId: "tc_ui",
      title: "Invoice Table",
      fallback: "| Invoice | Amount |\n|---|---|\n| INV-1 | **$420** |",
      kind: "blocks",
      payload: { blocks: [{ type: "markdown", content: "INV-1 $420" }] },
    });

    const exported = await t.rpc<{ threadId: string; title: string; markdown: string }>("chats.export", { threadId: th.id });
    expect(exported.threadId).toBe(th.id);
    expect(exported.markdown).not.toContain("sk-live-abcdef");
    expect(exported.markdown).not.toContain("<helm_point_context>");
    expect(exported.markdown).toContain("_Context: Stripe Billing_");
    expect(exported.markdown).toContain("_Attachment: invoice.pdf (application/pdf, 4 KB)_");
    expect(exported.markdown.indexOf(before)).toBeLessThan(exported.markdown.indexOf("### Invoice Table"));
    expect(exported.markdown.indexOf("### Invoice Table")).toBeLessThan(exported.markdown.indexOf(after));
  });

  test("helmd sends finished notices on threads.list(includeNotices) and stream events without leaking secrets", async () => {
    const t = await daemon();
    const { core } = t.daemon;
    const published: HelmStreamEvent[] = [];
    const unsub = t.daemon.hub.subscribe((frame) => published.push(frame.event));
    cleanups.push(unsub);

    const task = core.createTask({ title: "Fix login flow" });
    const th = core.createThread({ kind: "task_thread", taskId: task.id });
    const listed = await t.rpc<{ items: Thread[] }>("threads.list", { includeNotices: true });
    const found = listed.items.find((x) => x.id === th.id);
    expect(found?.notices).toEqual({
      shortTitle: "Fix login flow",
      replyReady: "Reply ready · Fix login flow",
      waiting: "Waiting for you · Fix login flow",
      handoffFailed: "Background work needs attention in Chat",
    });

    // Stream event carries finished notices on thread.updated and noticeText on run.finished + secret_request.created.
    const run = core.startRun({ agentId: DEFAULT_MAIN_AGENT_ID, threadId: th.id, taskId: task.id, model: "mock" });
    core.updateRunStatus(run.id, "running");

    const controller = new AbortController();
    const pendingReq = t.daemon.secretRequests.createAndWait(
      {
        threadId: th.id,
        taskId: task.id,
        runId: run.id,
        roleId: DEFAULT_MAIN_AGENT_ID,
        title: "Top Secret Prod Key",
        reason: "Deploy",
        fields: [{ name: "key", label: "Key", secret: true, required: true }],
        delivery: "secretRef",
      },
      controller.signal,
    );
    const createdReq = published.find((e) => e.type === "secret_request.created");
    expect(createdReq?.type === "secret_request.created" && createdReq.noticeText).toBe("Waiting for you · Fix login flow");
    expect(createdReq?.type === "secret_request.created" && createdReq.noticeText).not.toContain("Top Secret");
    controller.abort();
    await pendingReq;

    core.updateRunStatus(run.id, "failed", { error: "**Boom** with sk-live-abcdefghijklmnopqrstuvwxyz1234" });
    const finished = published.find((e) => e.type === "run.finished" && e.run.id === run.id);
    expect(finished?.type === "run.finished" && finished.noticeText).toStartWith("Agent run failed: Boom with ");
    expect(finished?.type === "run.finished" && finished.noticeText).not.toContain("sk-live-abcdef");
    expect(finished?.type === "run.finished" && finished.noticeText).not.toContain("**");
  });

  test("MemoryWriter, threadPeek (helm_thread_read), and model history (promptTurn + toLlmHistory) strip raw XML and include UI fallbacks", async () => {
    const t = await daemon();
    const { core } = t.daemon;
    const role = core.getRole(DEFAULT_MAIN_AGENT_ID)!;
    const th = core.createThread({ title: "Ops review" });

    core.replyToThread(th.id, {
      authorType: "owner",
      authorId: "owner",
      authorName: "Owner",
      content: "Never deploy on Fridays.\n\n<helm_point_context>\nPointed at: Deploy Calendar\nPrivate screen line\n</helm_point_context>",
    });
    const uiId = "ui_01J00000000000000000000802" as ChatUiId;
    const p1 = "Summary first.";
    const p2 = "Closing note.";
    core.replyToThread(th.id, {
      authorType: "agent",
      authorId: role.id,
      authorName: role.name,
      content: `${p1}${p2}`,
      toolCalls: [{ id: "tc_ui2", tool: "helm_show", input: {}, status: "succeeded", output: `shown as ${uiId}` }],
      order: [{ text: p1.length }, { tool: "tc_ui2" }, { text: p2.length }],
    });
    core.createChatUi({
      id: uiId,
      threadId: th.id,
      toolCallId: "tc_ui2",
      title: "Deploy Windows",
      fallback: "Allowed: Mon–Thu only.",
      kind: "html",
      payload: { html: "<script>alert(1)</script>" },
    });

    // 1. threadPeek (helm_thread_read): includes UI fallback in order, no raw XML/HTML
    const peek = threadPeek(core, th.id);
    expect(peek.latestMessage?.content).toContain('[UI "Deploy Windows"');
    expect(peek.latestMessage?.content).toContain("Allowed: Mon–Thu only.");
    expect(peek.latestMessage?.content).not.toContain("<script>");

    // 2. MemoryWriter: strips <helm_point_context> and includes UI fallback
    const prompts: string[] = [];
    const writer = new MemoryWriter({
      core,
      logger: silentLogger,
      complete: async (input) => {
        prompts.push(input.user);
        const plan = MemoryWriterPlanSchema.parse({ decision: "ignore", reason: "test", operations: [] });
        return { text: JSON.stringify(plan), json: plan as never, runId: "run_t" as never, threadId: "thr_t", backend: "cloud", harness: "test", model: "fast" };
      },
    });
    await writer.flushThread(th.id);
    writer.stop();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Never deploy on Fridays.");
    expect(prompts[0]).not.toContain("<helm_point_context>");
    expect(prompts[0]).not.toContain("Private screen line");
    expect(prompts[0]).toContain("Allowed: Mon–Thu only.");
    expect(prompts[0]).not.toContain("<script>");

    // 3. Model history when switching harness (promptTurn) or direct API (toLlmHistory)
    const recent = core.threads.recentTranscript(th.id, 50);
    const { lines } = promptTurn({ history: recent, role, thread: th }, newCursor(), core);
    const joinedHarness = lines.join("\n");
    expect(joinedHarness).not.toContain("<helm_point_context>");
    expect(joinedHarness).toContain("[Context: Deploy Calendar]");
    expect(joinedHarness).toContain("Private screen line");
    expect(joinedHarness).toContain("Allowed: Mon–Thu only.");
    expect(joinedHarness.indexOf(p1)).toBeLessThan(joinedHarness.indexOf('[UI "Deploy Windows"'));
    expect(joinedHarness.indexOf('[UI "Deploy Windows"')).toBeLessThan(joinedHarness.indexOf(p2));

    const llmMsgs = toLlmHistory(recent, role, th, core);
    const joinedLlm = JSON.stringify(llmMsgs);
    expect(joinedLlm).not.toContain("<helm_point_context>");
    expect(joinedLlm).toContain("[Context: Deploy Calendar]");
    expect(joinedLlm).toContain("Allowed: Mon–Thu only.");
    expect(joinedLlm).not.toContain("<script>");
  });

  test("toSlackMrkdwn routes through chat-view.ts and strips raw <helm_...> XML", () => {
    const raw = "## Deploy\n- **Ready** [docs](https://example.test)\n\n<helm_point_context>\nPointed at: Secret\n</helm_point_context>";
    const slack = toSlackMrkdwn(raw);
    expect(slack).toContain("*Deploy*");
    expect(slack).toContain("• *Ready* <https://example.test|docs>");
    expect(slack).not.toContain("<helm_point_context>");
    expect(slack).not.toContain("Secret");
  });
});
