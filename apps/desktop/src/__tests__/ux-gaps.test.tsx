import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { shallow } from "zustand/shallow";
import {
  newId, nowIso, type AgentRun, type HelmStreamEvent, type PeerSyncProgress, type Task, type Thread,
  type ThreadId, type ThreadMessage,
  toolInputLine,
} from "@helm/protocol";
import { applyEvent, failedRunNotice, MESSAGE_PAGE, useHelmStore, type HelmState } from "../store/useHelmStore";
import { latestRun, recentRuns, runDuration, taskSearch } from "../lib/presentation";
import { joinArgs, splitArgs } from "../lib/shell-args";
import { Markdown, safeImageSource } from "../components/ui";
import { selectStreamSignal, selectThreadView } from "../components/ThreadMessages";
import { selectLiveRun } from "../components/ActiveRunBar";
import { AgentForm, effortLabel } from "../components/AgentForm";
import { buildConnectorConfig, sanitizeSecretSlug } from "../components/ConnectorForm";
import { defaultThreadFor } from "../views/AgentsView";
import { toLocalInput } from "../components/TaskDetailDrawer";
import { fakeTransport } from "./helpers/store";

const initial = useHelmStore.getInitialState();
afterEach(() => { useHelmStore.setState(initial, true); });

const run = (overrides: Partial<AgentRun> = {}): AgentRun => ({
  id: newId("run"), agentId: newId("agent"), threadId: newId("thread"), podId: newId("pod"), status: "running", model: "test-model",
  epoch: 1, inputTokens: 0, outputTokens: 0, cachedTokens: 0, estimatedCostUsd: 0, startedAt: "2026-12-08T10:00:00.000Z", ...overrides,
});

const message = (threadId: ThreadId, n: number): ThreadMessage => ({
  id: `message_${String(n).padStart(4, "0")}` as ThreadMessage["id"], threadId, authorType: "agent", authorId: "agent", authorName: "Builder",
  content: `#${n}`, attachments: [], toolCalls: [], createdAt: new Date(Date.UTC(2026, 11, 8, 10, 0, n)).toISOString(),
});

function receive(state: HelmState, event: HelmStreamEvent): HelmState {
  return { ...state, ...applyEvent(state, event) };
}

describe("failed agent runs", () => {
  test("run.finished with status failed toasts the error once and keeps the run in state", () => {
    const failed = run({ status: "failed", error: "Provider returned 529: overloaded", finishedAt: "2026-12-08T10:01:00.000Z" });
    let state = receive(useHelmStore.getInitialState(), { type: "run.started", run: { ...failed, status: "running", error: undefined, finishedAt: undefined } });
    state = receive(state, { type: "run.finished", run: failed });
    expect(state.notices.map((item) => item.text)).toEqual(["Agent run failed: Provider returned 529: overloaded"]);
    expect(state.runs.find((item) => item.id === failed.id)).toMatchObject({ status: "failed", error: failed.error });

    // A replayed frame (e.g. after reconnect) does not toast again.
    state = receive(state, { type: "run.finished", run: failed });
    expect(state.notices).toHaveLength(1);
    expect(state.runs.filter((item) => item.id === failed.id)).toHaveLength(1);
  });

  test("a browser tab only toasts a failure of its own chat, and never that a reply is ready", () => {
    const threadId = newId("thread"), before = globalThis.window;
    const base = { ...useHelmStore.getInitialState(), section: "agents" as const, threadId };
    globalThis.window = { ...before, location: { search: "?popout=section:agents&bare=1", hash: "" } } as unknown as typeof globalThis.window;
    try {
      expect(receive(base, { type: "run.finished", run: run({ status: "failed", error: "no" }) }).notices).toEqual([]);
      expect(receive(base, { type: "run.finished", run: run({ status: "failed", error: "no", threadId }) }).notices.map((item) => item.text)).toEqual(["Agent run failed: no"]);
    } finally { globalThis.window = before; }
  });

  test("completed runs stay quiet and long errors are trimmed in the toast", () => {
    const state = receive(useHelmStore.getInitialState(), { type: "run.finished", run: run({ status: "completed" }) });
    expect(state.notices ?? []).toEqual([]);
    expect(failedRunNotice({ error: "x".repeat(400) })).toHaveLength("Agent run failed: ".length + 201);
    expect(failedRunNotice({})).toBe("Agent run failed: unknown error");
  });

  test("the thread view surfaces only a failed latest run", () => {
    const threadId = newId("thread");
    const older = run({ threadId, status: "failed", startedAt: "2026-12-08T09:00:00.000Z" });
    const newer = run({ threadId, status: "completed", startedAt: "2026-12-08T10:00:00.000Z" });
    const state = { ...useHelmStore.getInitialState(), runs: [older, newer] };
    expect(latestRun(state.runs, threadId)?.id).toBe(newer.id);
    expect(selectThreadView(threadId)(state).failedRun).toBeUndefined();
    const failing = { ...state, runs: [older, { ...newer, status: "failed" as const, error: "boom" }] };
    expect(selectThreadView(threadId)(failing).failedRun?.error).toBe("boom");
  });

  test("retry re-wakes the thread without re-posting a message", async () => {
    const threadId = newId("thread");
    const runId = newId("run");
    const calls = fakeTransport({
      "run.dispatch": () => ({ runId, threadId }),
      "runs.list": () => ({ items: [run({ id: runId, threadId, status: "queued" })] }),
    });
    await useHelmStore.getState().retryThread(threadId);
    expect(calls[0]).toEqual({ method: "run.dispatch", params: { threadId } });
    await Bun.sleep(5);
    expect(useHelmStore.getState().runs.find((item) => item.id === runId)?.status).toBe("queued");
  });

  test("recent runs list finished runs newest first with durations", () => {
    const a = run({ status: "completed", startedAt: "2026-12-08T10:00:00.000Z", finishedAt: "2026-12-08T10:00:42.000Z" });
    const b = run({ status: "failed", startedAt: "2026-12-08T10:01:00.000Z", finishedAt: "2026-12-08T10:04:05.000Z" });
    const live = run({ status: "running" });
    expect(recentRuns([a, live, b]).map((item) => item.id)).toEqual([b.id, a.id]);
    expect(runDuration(a)).toBe("42s");
    expect(runDuration(b)).toBe("3m 05s");
    expect(runDuration({ startedAt: "2026-12-08T10:00:00.000Z" }, Date.parse("2026-12-08T11:12:00.000Z"))).toBe("1h 12m");
    expect(runDuration({})).toBe("—");
  });
});

describe("thread history pagination", () => {
  test("loadOlderMessages pages with the cursor, skips duplicates and stops at the end", async () => {
    const threadId = newId("thread");
    const all = Array.from({ length: 150 }, (_, i) => message(threadId, i + 1));
    const newestFirst = [...all].reverse();
    const calls = fakeTransport({
      "threads.messages": ({ cursor }: { cursor?: string }) => cursor === "page-2"
        // Overlaps one message with the first page (e.g. a message landed between requests).
        ? { items: newestFirst.slice(99) }
        : { items: newestFirst.slice(0, 100), nextCursor: "page-2" },
    });
    const store = useHelmStore.getState();
    await store.loadMessages(threadId);
    expect(useHelmStore.getState().messages[threadId]).toHaveLength(100);
    expect(useHelmStore.getState().messageCursors[threadId]).toBe("page-2");
    expect(selectThreadView(threadId)(useHelmStore.getState()).hasOlder).toBe(true);

    await store.loadOlderMessages(threadId);
    const loaded = useHelmStore.getState().messages[threadId]!;
    expect(loaded).toHaveLength(150);
    expect(new Set(loaded.map((item) => item.id)).size).toBe(150);
    expect(calls.at(-1)).toEqual({ method: "threads.messages", params: { threadId, cursor: "page-2", limit: MESSAGE_PAGE } });
    expect(Object.hasOwn(useHelmStore.getState().messageCursors, threadId)).toBe(true);
    expect(useHelmStore.getState().messageCursors[threadId]).toBeUndefined();
    expect(selectThreadView(threadId)(useHelmStore.getState()).hasOlder).toBe(false);

    // Exhausted: no further request. A refresh of the newest page does not rewind paging.
    const count = calls.length;
    await store.loadOlderMessages(threadId);
    expect(calls).toHaveLength(count);
    await store.loadMessages(threadId);
    expect(useHelmStore.getState().messageCursors[threadId]).toBeUndefined();
    expect(useHelmStore.getState().messages[threadId]).toHaveLength(150);
  });

  test("concurrent older-page requests collapse into one", async () => {
    const threadId = newId("thread");
    let requests = 0;
    fakeTransport({
      "threads.messages": async () => { requests++; await Bun.sleep(5); return { items: [message(threadId, 1)] }; },
    });
    useHelmStore.setState({ messageCursors: { [threadId]: "next" } });
    await Promise.all([useHelmStore.getState().loadOlderMessages(threadId), useHelmStore.getState().loadOlderMessages(threadId)]);
    expect(requests).toBe(1);
  });
});

describe("board ergonomics", () => {
  const task = (overrides: Partial<Task> = {}): Task => ({
    id: newId("task"), key: "T-7", title: "Fix the login form", description: "", status: "backlog", domain: "engineering", priority: "normal",
    assigneeRoleIds: [], labels: [], createdBy: "owner", createdAt: nowIso(), updatedAt: nowIso(), ...overrides,
  });

  test("taskSearch matches descriptions and labels", () => {
    const item = task({ description: "Safari drops the **session cookie** after OAuth", labels: ["auth", "customer-reported"] });
    expect(taskSearch(item, "cookie")).toBe(true);
    expect(taskSearch(item, "safari oauth")).toBe(true);
    expect(taskSearch(item, "customer-reported")).toBe(true);
    expect(taskSearch(item, "#auth login")).toBe(true);
    expect(taskSearch(item, "billing")).toBe(false);
  });

  test("quick add to Backlog files the task without waking an agent", async () => {
    const created = task();
    const calls = fakeTransport({ "tasks.create": () => ({ task: created }) });
    const result = await useHelmStore.getState().quickAdd("Fix the login form", { dispatch: false });
    expect(result.id).toBe(created.id);
    expect(calls.map(({ method }) => method)).toEqual(["tasks.create"]);
    expect(calls[0]!.params).toMatchObject({ status: "backlog" });
    expect(calls[0]!.params).not.toHaveProperty("description");
    expect(useHelmStore.getState().tasks.map(({ id }) => id)).toEqual([created.id]);
    expect(useHelmStore.getState().notices.at(-1)?.text).toBe("T-7 added to Backlog");
  });

  test("due-date input round-trips local time", () => {
    const iso = new Date(2026, 11, 24, 9, 5).toISOString();
    expect(toLocalInput(iso)).toBe("2026-12-24T09:05");
    expect(new Date(toLocalInput(iso)).toISOString()).toBe(iso);
    expect(toLocalInput(undefined)).toBe("");
  });
});

describe("shell-quoted CLI arguments", () => {
  test("splits on whitespace and honours quotes and escapes", () => {
    expect(splitArgs("")).toEqual([]);
    expect(splitArgs("  -y   @acme/mcp-server  ")).toEqual(["-y", "@acme/mcp-server"]);
    expect(splitArgs(`--cwd "/Users/me/My Project" -y`)).toEqual(["--cwd", "/Users/me/My Project", "-y"]);
    expect(splitArgs(`--root '/tmp/a b' --name="x y"`)).toEqual(["--root", "/tmp/a b", "--name=x y"]);
    expect(splitArgs(String.raw`say "a \"quoted\" word" back\ slash`)).toEqual(["say", `a "quoted" word`, "back slash"]);
    expect(splitArgs(`'it''s' "" ''`)).toEqual(["its", "", ""]);
    expect(splitArgs("$HOME ~ *.ts")).toEqual(["$HOME", "~", "*.ts"]);
  });

  test("rejects unclosed quotes and round-trips through joinArgs", () => {
    expect(() => splitArgs(`--cwd "/Users/me`)).toThrow("Unclosed double quote");
    expect(() => splitArgs(`'oops`)).toThrow("Unclosed single quote");
    const args = ["--cwd", "/Users/me/My Project", `say "hi"`, "", "plain", String.raw`C:\dir`];
    expect(splitArgs(joinArgs(args))).toEqual(args);
    expect(joinArgs(["-y", "@acme/mcp"])).toBe("-y @acme/mcp");
  });
});

describe("GitHub-flavored Markdown", () => {
  const html = (content: string) => renderToStaticMarkup(<Markdown content={content} />);

  test("renders tables, task lists, strikethrough and autolinks", () => {
    expect(html("| a | b |\n|---|---|\n| 1 | 2 |")).toContain("<table>");
    expect(html("| a | b |\n|---|---|\n| 1 | 2 |")).toContain("<td>2</td>");
    const tasks = html("- [x] shipped\n- [ ] pending");
    expect(tasks).toContain('type="checkbox"');
    expect(tasks).toMatch(/aria-label="Done"[^>]*checked=""/);
    expect(tasks).toContain('aria-label="Not done"');
    expect(html("~~old~~ new")).toContain("<del>old</del>");
    expect(html("see https://example.com/docs")).toContain('href="https://example.com/docs"');
  });

  test("never renders raw HTML or unsafe links", () => {
    const out = html('<script>alert(1)</script><img src=x onerror=alert(1)> [x](javascript:alert(1))');
    expect(out).not.toContain("<script");
    expect(out).not.toContain("onerror");
    expect(out).not.toContain("javascript:");
  });

  test("images become safe link chips or inline data previews", () => {
    const remote = html("![diagram](https://example.com/d.png)");
    expect(remote).not.toContain("<img");
    expect(remote).toContain('href="https://example.com/d.png"');
    expect(remote).toContain("diagram");
    const inline = html("![dot](data:image/png;base64,iVBORw0KGgo=)");
    expect(inline).toContain('<img src="data:image/png;base64,iVBORw0KGgo="');
    expect(safeImageSource("data:image/svg+xml;base64,PHN2Zz4=")).toBeUndefined();
    expect(safeImageSource("file:///etc/passwd")).toBeUndefined();
  });
});

describe("selector stability (useShallow regressions)", () => {
  const progress = (): PeerSyncProgress => ({
    peerUrl: "http://100.64.0.9:4242", phase: "pulling", pulledOps: 10, appliedOps: 10, pushedOps: 0, startedAt: nowIso(), updatedAt: nowIso(),
  });

  test("the transcript ignores other threads' deltas and sync progress", () => {
    const threadId = newId("thread");
    const other = newId("thread");
    let state: HelmState = { ...useHelmStore.getInitialState(), messages: { [threadId]: [message(threadId, 1)] } };
    const view = selectThreadView(threadId);
    const before = view(state);
    state = receive(state, { type: "message.delta", threadId: other, messageId: newId("message"), runId: newId("run"), delta: "hi" });
    state = receive(state, { type: "mesh.sync.progress", progress: progress() });
    expect(shallow(before, view(state))).toBe(true);

    // Our own stream starts: the row list changes once, then further deltas only move the stream signal.
    const messageId = newId("message");
    const runId = newId("run");
    state = receive(state, { type: "message.delta", threadId, messageId, runId, delta: "Hel" });
    const streaming = view(state);
    expect(shallow(before, streaming)).toBe(false);
    const signal = selectStreamSignal(threadId)(state);
    state = receive(state, { type: "message.delta", threadId, messageId, runId, delta: "lo" });
    expect(shallow(streaming, view(state))).toBe(true);
    expect(selectStreamSignal(threadId)(state)).toBeGreaterThan(signal);
  });

  test("run bar selectors are stable across unrelated updates", () => {
    const threadId = newId("thread");
    const live = run({ threadId, status: "running", summary: "⚙ github.create_pr" });
    let state: HelmState = { ...useHelmStore.getInitialState(), runs: [live, run({ status: "completed", threadId })] };
    expect(selectLiveRun(threadId)(state)?.summary).toBe("⚙ github.create_pr");
    const before = selectLiveRun(threadId)(state);
    state = receive(state, { type: "mesh.sync.progress", progress: progress() });
    expect(selectLiveRun(threadId)(state)).toBe(before);
  });

  test("high-traffic views never subscribe to the whole store", () => {
    const files = [
      "components/ThreadMessages.tsx", "components/TaskDetailDrawer.tsx", "components/ActiveRunBar.tsx",
      "components/ConnectorForm.tsx", "views/AgentsView.tsx", "views/QuietTimeSettings.tsx", "views/SettingsView.tsx", "views/SettingsGeneral.tsx", "views/SystemIntegrations.tsx",
      "views/HabitsSettings.tsx", "components/SecretRequestCard.tsx", "components/DiagnosticsPanel.tsx", "components/T3CodeIntegrationPanel.tsx",
      "views/BoardView.tsx", "components/PopoutShell.tsx", "components/WaitingPill.tsx",
      "components/ConnectPodScreen.tsx", "views/MemoryView.tsx", "views/SystemUpdates.tsx", "components/AddPodModal.tsx",
      "components/ProjectPicker.tsx", "components/ModelPicker.tsx", "components/AgentForm.tsx",
    ];
    for (const file of files) {
      const source = readFileSync(join(import.meta.dir, "..", file), "utf8");
      expect({ file, bare: /useHelmStore\(\s*\)/.test(source) }).toEqual({ file, bare: false });
    }
  });
});

describe("agent form and agents view", () => {
  test("the agent form offers MCP servers", () => {
    expect(effortLabel("none")).toBe("Disabled");
    const html = renderToStaticMarkup(<AgentForm close={() => {}} />);
    expect(html).toContain("MCP servers");
  });

  test("an agent without a main thread falls back to its most recent active chat", () => {
    const roleId = newId("agent");
    const thread = (kind: Thread["kind"], updatedAt: string, status: Thread["status"] = "active"): Thread => ({
      id: newId("thread"), roleId, kind, title: kind, status, autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: updatedAt, updatedAt,
      ...(kind === "task_thread" && { taskId: newId("task") }),
    });
    const old = thread("side_chat", "2026-12-01T00:00:00.000Z");
    const recent = thread("task_thread", "2026-12-07T00:00:00.000Z");
    const archived = thread("side_chat", "2026-12-08T00:00:00.000Z", "archived");
    expect(defaultThreadFor([old, recent, archived])?.id).toBe(recent.id);
    const main = thread("role_main", "2026-11-01T00:00:00.000Z");
    expect(defaultThreadFor([old, recent, main])?.id).toBe(main.id);
    expect(defaultThreadFor([])).toBeUndefined();
  });

  test("tool chips preview arguments compactly", () => {
    expect(toolInputLine({ path: "src/a.ts", line: 3 })).toBe("path: src/a.ts, line: 3");
    expect(toolInputLine("ls -la")).toBe("ls -la");
    expect(toolInputLine(undefined)).toBe("");
    expect(toolInputLine({ text: "x".repeat(100) }, 20)).toHaveLength(20);
  });
});

describe("guided connector forms", () => {
  test("buildConnectorConfig maps Slack/GitHub fields cleanly and preserves custom keys", () => {
    const slack = buildConnectorConfig({
      kind: "slack",
      base: { customKey: 42, appToken: "env:OLD" },
      slack: { socketMode: true, appToken: "secret:slack_app_token", botToken: "secret:slack_bot_token", signingSecret: "", ownerUserId: "U123", botUserId: "" },
      github: { webhookSecret: "", reviewerLogin: "" },
      webhook: { secret: "" },
    });
    expect(slack).toEqual({
      customKey: 42,
      socketMode: true,
      appToken: "secret:slack_app_token",
      botToken: "secret:slack_bot_token",
      ownerUserId: "U123",
    });

    const github = buildConnectorConfig({
      kind: "github",
      base: {},
      slack: { socketMode: true, appToken: "", botToken: "", signingSecret: "", ownerUserId: "", botUserId: "" },
      github: { webhookSecret: "secret:github_webhook_secret", reviewerLogin: "codex[bot]" },
      webhook: { secret: "" },
    });
    expect(github).toEqual({ webhookSecret: "secret:github_webhook_secret", reviewerLogin: "codex[bot]" });
    expect(sanitizeSecretSlug("Team Slack!")).toBe("team_slack");
  });
});

test("only the originating chat announces requested work once, and only when away", () => {
  const origin = run();
  const main: Thread = {
    id: origin.threadId, roleId: origin.agentId, title: "Chat", kind: "role_main", status: "active",
    autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
  };
  const away: HelmState = { ...initial, section: "board", defaultRoleId: main.roleId, threads: [main], runs: [origin],
    messages: { [main.id]: [{ ...message(main.id, 1), authorType: "owner" }] } };
  const finish = (state: HelmState, job = origin) => receive(state, { type: "run.finished", run: { ...job, status: "completed" } });
  expect(finish(away).notices.map((item) => item.text)).toEqual(["Your reply is ready in Chat"]);
  expect(finish(away).notices[0]!.at).toEqual({ place: "chat", id: main.id });
  expect(finish(away, { ...origin, triggerEventId: newId("event") }).notices).toEqual([]);
  const hour = new Date().getUTCHours();
  expect(finish({ ...away, quiet: { ...initial.quiet, enabled: true, timezone: "UTC", startHour: hour, endHour: (hour + 2) % 24 } }).notices).toEqual([]);

  const worker = run({ agentId: origin.agentId });
  const child: Thread = { ...main, id: worker.threadId, kind: "side_chat", parentThreadId: main.id,
    handoff: { originRunId: origin.id, skill: "builder", effort: "high" } };
  const delegated = finish({ ...away, threads: [main, child], runs: [origin, worker] });
  expect(delegated.notices).toEqual([]);
  expect(receive(delegated, { type: "run.finished", run: { ...worker, status: "failed" } }).notices).toEqual([]);
  const done = finish(delegated, worker);
  expect(done.notices).toEqual([]);
  const result = { type: "message.created" as const, message: { ...message(main.id, 2), runId: worker.id } };
  expect(receive(receive(done, result), result).notices.map((item) => item.text)).toEqual(["Your reply is ready in Chat"]);
});

test("a run that answers while a background command keeps going notifies once now, and not again when it ends with nothing new", () => {
  const active = run();
  const main: Thread = {
    id: active.threadId, roleId: active.agentId, title: "Chat", kind: "role_main", status: "active",
    autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
  };
  const ownerMsg = { ...message(main.id, 1), authorType: "owner" as const, content: "start the dev server" };
  let state: HelmState = {
    ...initial, section: "board", defaultRoleId: main.roleId, threads: [main], runs: [active],
    messages: { [main.id]: [ownerMsg] },
  };
  const answer = { ...message(main.id, 2), runId: active.id, content: "Dev server is running." };
  state = receive(state, {
    type: "message.tool_call", threadId: main.id, runId: active.id, messageId: answer.id,
    toolCall: { id: "bg_1", tool: "acp.execute", input: { command: "bun dev" }, status: "running", background: true },
  });
  // Answer lands while the background command keeps the run open: notify right away.
  state = receive(state, { type: "message.created", message: answer });
  expect(state.notices.map((item) => item.text)).toEqual(["Your reply is ready in Chat"]);
  expect(state.notices[0]!.at).toEqual({ place: "chat", id: main.id });
  // Replayed message.created does not notify again.
  state = receive(state, { type: "message.created", message: answer });
  expect(state.notices).toHaveLength(1);
  // Background command ends and the run finishes with no new answer: no second notice.
  state = receive(state, {
    type: "message.tool_call", threadId: main.id, runId: active.id, messageId: message(main.id, 3).id,
    toolCall: { id: "bg_1", tool: "acp.execute", input: { command: "bun dev" }, status: "succeeded" },
  });
  state = receive(state, { type: "message.created", message: { ...message(main.id, 3), runId: active.id, content: "" } });
  state = receive(state, { type: "run.finished", run: { ...active, status: "completed" } });
  expect(state.notices).toHaveLength(1);
  expect(state.replyNotified).toEqual({});

  // If a new answer does arrive after the background command ends, finishing notifies for it.
  const second = run({ threadId: main.id, agentId: main.roleId });
  const q2 = { ...message(main.id, 10), authorType: "owner" as const, content: "run build in background" };
  const a2 = { ...message(main.id, 11), runId: second.id, content: "Build started." };
  const a3 = { ...message(main.id, 12), runId: second.id, content: "Build finished." };
  let next: HelmState = {
    ...initial, section: "board", defaultRoleId: main.roleId, threads: [main], runs: [second],
    messages: { [main.id]: [q2] },
  };
  next = receive(next, {
    type: "message.tool_call", threadId: main.id, runId: second.id, messageId: a2.id,
    toolCall: { id: "bg_2", tool: "acp.execute", input: { command: "bun build" }, status: "running", background: true },
  });
  next = receive(next, { type: "message.created", message: a2 });
  expect(next.notices).toHaveLength(1);
  next = receive(next, { type: "message.created", message: a3 });
  next = receive(next, { type: "run.finished", run: { ...second, status: "completed" } });
  expect(next.notices).toHaveLength(2);

  // A foreground tool call or a pre-steer cut before the owner's latest message does not trigger an early notice.
  const third = run({ threadId: main.id, agentId: main.roleId });
  const fg: HelmState = {
    ...initial, section: "board", defaultRoleId: main.roleId, threads: [main], runs: [third],
    messages: { [main.id]: [q2] },
  };
  const fgWithTool = receive(fg, {
    type: "message.tool_call", threadId: main.id, runId: third.id, messageId: a2.id,
    toolCall: { id: "fg_1", tool: "acp.execute", input: { command: "bun test" }, status: "running" },
  });
  expect(receive(fgWithTool, { type: "message.created", message: { ...a2, runId: third.id } }).notices).toEqual([]);
  const bgWithCut = receive(fg, {
    type: "message.tool_call", threadId: main.id, runId: third.id, messageId: message(main.id, 9).id,
    toolCall: { id: "bg_3", tool: "acp.execute", input: { command: "bun dev" }, status: "running", background: true },
  });
  expect(receive(bgWithCut, { type: "message.created", message: { ...message(main.id, 9), runId: third.id, content: "Part before steer" } }).notices).toEqual([]);
});
