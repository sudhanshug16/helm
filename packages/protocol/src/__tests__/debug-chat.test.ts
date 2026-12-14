import { describe, expect, test } from "bun:test";
import {
  ChatDebugSnapshotSchema,
  DaemonSystemMethods,
  formatChatDebugMarkdown,
  formatChatDebugUri,
  parseChatDebugUri,
  redactChatDebugSnapshot,
  redactChatDebugText,
  redactChatDebugValue,
  type ChatDebugSnapshot,
} from "../index";

const THREAD = "thr_01JABCDEFGHJKMNPQRSTVWXYZ0";
const RUN = "run_01JABCDEFGHJKMNPQRSTVWXYZ1";

describe("chat debug URIs", () => {
  test("format and parse round-trip for both chat kinds", () => {
    const t = formatChatDebugUri({ kind: "thread", threadId: THREAD });
    expect(t).toBe(`helm://chat/thread/${THREAD}`);
    expect(parseChatDebugUri(t)).toEqual({ kind: "thread", threadId: THREAD });

    const tr = formatChatDebugUri({ kind: "thread", threadId: THREAD, runId: RUN });
    expect(tr).toBe(`helm://chat/thread/${THREAD}?run=${RUN}`);
    expect(parseChatDebugUri(tr)).toEqual({ kind: "thread", threadId: THREAD, runId: RUN });

    const s = formatChatDebugUri({ kind: "studio", appId: "app_abc", pageId: "pg_home", turnId: "01TURN" });
    expect(s).toBe("helm://chat/studio/app_abc?page=pg_home&turn=01TURN");
    expect(parseChatDebugUri(s)).toEqual({ kind: "studio", appId: "app_abc", pageId: "pg_home", turnId: "01TURN" });
  });

  test("parse tolerates whitespace, angle brackets, case and trailing slash", () => {
    expect(parseChatDebugUri(`  <HELM://chat/Thread/${THREAD}/>  `)).toEqual({ kind: "thread", threadId: THREAD });
    expect(parseChatDebugUri("helm://chat/studio/app_x?page=&turn=")).toEqual({ kind: "studio", appId: "app_x" });
  });

  test("parse rejects anything that is not a chat debug link", () => {
    for (const bad of [
      "", "thr_123", "https://hub/d/abc", "helm://chat/other/x", "helm://chat/thread/", "helm://chat/thread/a/b",
      "helm://chat/thread/..%2F..%2Fetc", "helm://chat/thread/<script>", "slack://chat/thread/x", 42, null, undefined,
    ]) {
      expect(parseChatDebugUri(bad)).toBeNull();
    }
  });

  test("formatting refuses ids that could escape the path", () => {
    expect(() => formatChatDebugUri({ kind: "thread", threadId: "../x" })).toThrow();
  });

  test("debug RPC methods are declared", () => {
    expect(DaemonSystemMethods["debug.inspectChat"].input.parse({ ref: ` helm://chat/thread/${THREAD} ` }).ref).toBe(`helm://chat/thread/${THREAD}`);
    expect(() => DaemonSystemMethods["debug.publishChat"].input.parse({ ref: "" })).toThrow();
  });
});

describe("chat debug redaction", () => {
  test("strips keys, bearer tokens, cookies and credential assignments but keeps prompts and counts", () => {
    const text = [
      "call with Authorization: Bearer abcdefghijklmnop123456",
      "OPENAI key sk-proj-abcdefghijklmnopqrstuvwxyz",
      "Cookie: session=abc123; other=zzz",
      `{"password": "hunter2hunter2", "api_key": "plainvalue"}`,
      "AKIAABCDEFGHIJKLMNOP",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----",
      "please build the dashboard",
    ].join("\n");
    const out = redactChatDebugText(text);
    expect(out).not.toContain("abcdefghijklmnop123456");
    expect(out).not.toContain("sk-proj-abcdefghij");
    expect(out).not.toContain("session=abc123");
    expect(out).not.toContain("hunter2hunter2");
    expect(out).not.toContain("plainvalue");
    expect(out).not.toContain("AKIAABCDEFGHIJKLMNOP");
    expect(out).not.toContain("MIIabc");
    expect(out).toContain("please build the dashboard");
    expect(redactChatDebugText(out)).toBe(out);

    const value = redactChatDebugValue({ prompt: "keep me", apiKey: "raw-key-value", inputTokens: 42, nested: { refresh_token: "rt", note: "ghp_abcdefghijklmnopqrstu" } }) as Record<string, any>;
    expect(value.prompt).toBe("keep me");
    expect(value.apiKey).toBe("[redacted 13 chars]");
    expect(value.inputTokens).toBe(42);
    expect(value.nested.refresh_token).toBe("[redacted 2 chars]");
    expect(value.nested.note).not.toContain("ghp_abcdefghijklmnopqrstu");
  });
});

function snapshot(over: Partial<ChatDebugSnapshot> = {}): ChatDebugSnapshot {
  return ChatDebugSnapshotSchema.parse({
    version: 1,
    uri: `helm://chat/thread/${THREAD}`,
    target: { kind: "thread", threadId: THREAD },
    title: "Fix the build",
    generatedAt: "2026-12-12T10:00:30.000Z",
    helm: { version: "0.9.0", podId: "pod_1", platform: "linux" },
    model: { roleName: "Builder", roleSlug: "builder", provider: "acp", model: "default", harness: "codex-app-server", acpPreset: "codex-acp" },
    thread: { id: THREAD, kind: "role_main", status: "active", title: "Builder" },
    activeRun: {
      run: { id: RUN, status: "running", startedAt: "2026-12-12T10:00:00.000Z" },
      elapsedMs: 30_000,
      text: "Running the tests now",
      summary: "⚙ Bash: bun test",
      harness: "codex-app-server",
      toolCalls: [
        { id: "tc1", tool: "Read", status: "succeeded", input: { path: "a.ts" }, output: "ok", durationMs: 120 },
        { id: "tc2", tool: "Bash", status: "running", input: { command: "bun test ```weird```" }, startedAt: "2026-12-12T10:00:05.000Z" },
      ],
    },
    runs: [{ id: RUN, status: "running", startedAt: "2026-12-12T10:00:00.000Z", summary: "a | b" }],
    messages: [
      { id: "msg_1", at: "2026-12-12T09:59:59.000Z", authorType: "owner", authorName: "Owner", content: "run the tests" },
      { id: "msg_0", at: "2026-12-12T09:00:00.000Z", authorType: "agent", authorName: "Builder", content: "Earlier", runId: "run_old",
        toolCalls: [{ id: "x", tool: "helm_task_get", status: "failed", error: "boom", durationMs: 2_500 }] },
    ],
    decisions: [{ id: "dec_1", status: "pending", summary: "Push to main", actionTool: "git.push", actionTarget: "origin/main" }],
    secretRequests: [{ id: "sr_1", status: "pending", title: "GitHub token" }],
    logs: [{ ts: "2026-12-12T10:00:01.000Z", level: "warn", area: "harness", msg: "codex slow", data: { threadId: THREAD } }],
    ...over,
  });
}

describe("chat debug redaction of helm_ names", () => {
  test("Helm tool names and point context tags survive while helm_ tokens are redacted", () => {
    const text = "<helm_point_context>Order #12</helm_point_context> used helm_browser_action, helm_thread_send and helm_task_get; key helm_live_0123456789abcdef";
    expect(redactChatDebugText(text)).toBe(
      "<helm_point_context>Order #12</helm_point_context> used helm_browser_action, helm_thread_send and helm_task_get; key [redacted]",
    );
    const value = redactChatDebugValue({
      toolCalls: [{ id: "c1", tool: "helm_browser_action", status: "succeeded", input: { tabId: "t1", action: "click" } }, { id: "c2", tool: "helm_debug_chat", status: "running" }],
      content: "Ask helm_thread_send with interrupt: true; secret helm_Zx9-Qa_3kLmN0pR7sTuVwXyZ12345abcdeFGHIJ",
    }) as { toolCalls: { tool: string }[]; content: string };
    expect(value.toolCalls.map((c) => c.tool)).toEqual(["helm_browser_action", "helm_debug_chat"]);
    expect(value.content).toBe("Ask helm_thread_send with interrupt: true; secret [redacted]");
  });
});

describe("formatChatDebugMarkdown", () => {
  test("renders the header, live run with the in-flight tool call, runs, decisions, transcript and logs", () => {
    const md = formatChatDebugMarkdown(snapshot());
    expect(md).toStartWith("# Helm chat debug: Fix the build");
    expect(md).toContain(`- **Link:** \`helm://chat/thread/${THREAD}\``);
    expect(md).toContain("harness codex-app-server");
    expect(md).toContain(`**Run \`${RUN}\` is running** for 30s via codex-app-server.`);
    expect(md).toContain("Live summary: ⚙ Bash: bun test");
    expect(md).toContain("**In-flight tool call:**");
    expect(md).toContain("- ⏳ `Bash` · **running**");
    // Nested backticks never break the fence.
    expect(md).toContain("````json");
    expect(md).toContain("Running the tests now");
    expect(md).toContain("a \\| b");
    expect(md).toContain("⏸ Decision `dec_1` **pending**: Push to main (`git.push` on origin/main)");
    expect(md).toContain("Secret card `sr_1` **pending**: GitHub token");
    expect(md).toContain("## Transcript (2 messages, oldest first)");
    expect(md).toContain("`helm_task_get` · **failed** · 2.5s");
    expect(md).toContain("WARN  harness     codex slow");
  });

  test("renders a Studio live phase with elapsed time and the raw error", () => {
    const md = formatChatDebugMarkdown(snapshot({
      uri: "helm://chat/studio/app_x",
      target: { kind: "studio", appId: "app_x" },
      thread: undefined,
      activeRun: undefined,
      runs: [],
      studio: {
        appId: "app_x", name: "Orders", revision: 4, pageId: "pg_home", pageName: "Home",
        live: {
          appId: "app_x", turnId: "T1", phase: "prompting_acp", outcome: "running",
          startedAt: "2026-12-12T09:58:30.000Z", phaseStartedAt: "2026-12-12T09:59:00.000Z",
          provider: "acp", harness: "claude-acp", model: "default", charsReceived: 0, rawError: "socket hang up", phases: [],
        },
      },
    }));
    expect(md).toContain("Studio App Editor chat");
    expect(md).toContain("**Studio request `T1` is in phase `prompting_acp`** for 1m 30s (total 2m 0s).");
    expect(md).toContain("harness claude-acp");
    expect(md).toContain("socket hang up");
  });

  test("snapshot redaction keeps link ids and scrubs content", () => {
    const s = redactChatDebugSnapshot(snapshot({
      messages: [{ id: "m", at: "t", authorType: "owner", authorName: "Owner", content: "token: Bearer abcdefghijklmnopqrst", toolCalls: [] }],
    }));
    expect(s.uri).toBe(`helm://chat/thread/${THREAD}`);
    expect(s.messages[0]?.content).not.toContain("abcdefghijklmnopqrst");
  });
});
