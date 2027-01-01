import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { ACP_DEFAULT_ALLOWED_TOOLS, type HelmStreamEvent } from "@helm/protocol";
import { ClaudeCliRunner } from "../acp/claude-cli";
import { CodexAppServerRunner } from "../acp/codex-app-server";
import { AcpRunner, type AcpRunnerOptions } from "../acp/runner";
import { silentLogger } from "../util/log";

type ToolStart = (runner: any, turn: any, id: string, title: string) => void;

/** Each harness's own "a tool call started" event, fed to the real handler (no child process). */
const harnesses: [string, new (opts: AcpRunnerOptions) => object, ToolStart][] = [
  ["claude", ClaudeCliRunner, (r, turn, id, title) => r.onEvent(turn, { kind: "tool_use", id, name: title })],
  ["codex", CodexAppServerRunner, (r, turn, id, title) => r.onItem(turn, { type: "commandExecution", id, command: title, status: "inProgress" }, false)],
  ["acp", AcpRunner, (r, turn, id, title) =>
    r.onSessionUpdate({ turns: new Map([["s1", turn]]) }, { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: id, title, kind: "execute", status: "in_progress" } })],
];

describe.each(harnesses)("run summary writes (%s)", (name, Runner, toolStart) => {
  // Claude names a tool here, the others a command.
  const ls = name === "claude" ? "Ls" : "Running ls", pwd = name === "claude" ? "Pwd" : "Running pwd";
  let core: HelmCore;
  let updates: string[];
  let runId: string;
  let start: (title: string) => void;

  const rows = () => core.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM op_log WHERE entity_id = ?", runId)!.n;
  /** op_log rows and run.updated events produced by `fn`. */
  const cost = (fn: () => void) => {
    const before = { rows: rows(), events: updates.length };
    fn();
    return { rows: rows() - before.rows, events: updates.length - before.events };
  };

  beforeEach(() => {
    core = new HelmCore();
    updates = [];
    const { role } = core.upsertRole({
      role: {
        slug: "coder",
        name: "Coder",
        description: "test",
        kind: "permanent",
        defaultDomain: "engineering",
        systemInstructions: "test",
        modelConfig: { provider: "acp", model: "mock", acpPreset: "codex-acp" },
        allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS],
        allowedMcpServers: [],
        autoArchiveSideChats: true,
        isDefaultPack: false,
      },
    });
    const thread = core.createThread({ roleId: role.id, title: "t" });
    runId = core.startRun({ agentId: role.id, threadId: thread.id, targetPodId: core.podId }).id;
    core.updateRunStatus(runId, "running");
    core.subscribe((e: HelmStreamEvent) => {
      if (e.type === "run.updated" && e.run.id === runId) updates.push(e.run.summary ?? "");
    });
    const runner = new Runner({ core, hub: { publish: () => {} }, logger: silentLogger, mcpUrl: () => "", ownerToken: "", clientVersion: "test", env: {} } as unknown as AcpRunnerOptions);
    const turn = { runId, thread, messageId: "msg_1", text: "", toolCalls: new Map(), toolMeta: new Map(), itemMeta: new Map(), sent: new Map(), lastSummaryAt: 0, thinking: false };
    let n = 0;
    start = (title) => toolStart(runner, turn, `call_${++n}`, title);
  });

  afterEach(() => core.close());

  test("unchanged text: no write, no event", () => {
    expect(cost(() => start("ls"))).toEqual({ rows: 1, events: 1 });
    expect(cost(() => start("ls"))).toEqual({ rows: 0, events: 0 });
    expect(core.runs.get(runId)!.summary).toBe(ls);
  });

  test("changed text: one write", () => {
    start("ls");
    expect(cost(() => start("pwd"))).toEqual({ rows: 1, events: 1 });
    // Going back to an earlier text is a change too.
    expect(cost(() => start("ls"))).toEqual({ rows: 1, events: 1 });
    expect(updates).toEqual([ls, pwd, ls]);
  });

  test("a title over 280 characters is compared as stored", () => {
    const long = "x".repeat(400);
    expect(cost(() => start(long))).toEqual({ rows: 1, events: 1 });
    // A command is cut to one line already.
    expect(core.runs.get(runId)!.summary).toHaveLength(name === "claude" ? 280 : 72);
    expect(cost(() => start(long))).toEqual({ rows: 0, events: 0 });
  });

  test("a run that is no longer running is left alone", () => {
    start("ls");
    core.updateRunStatus(runId, "completed", { summary: "done" });
    expect(cost(() => (start("ls"), start("pwd")))).toEqual({ rows: 0, events: 0 });
    expect(core.runs.get(runId)).toMatchObject({ status: "completed", summary: "done" });
  });

  test("a mixed sequence writes once per change", () => {
    const long = "x".repeat(400);
    // 20 tool calls, 8 changes of text.
    const titles = [..."aaaabbbccccd", long, long, long, ..."aabbc"];
    const c = cost(() => titles.forEach(start));
    expect(c).toEqual({ rows: 8, events: 8 });
  });
});
