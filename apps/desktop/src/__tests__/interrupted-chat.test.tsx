import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { groupMessageParts, helmAgentTemplate, isRoutineToolGroup, liveParts, newId, nowIso, RUN_INTERRUPTED_SUMMARY, toolGroupSummary, ulidTime, type AgentId, type AgentRun, type MessageId, type RunId, type Thread, type ThreadId, type ThreadMessage, type ToolCall } from "@helm/protocol";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { backgroundCommands, ToolCallRow, Transcript } from "../components/chat";
import { toLiveMessage, type StreamingMessage } from "../store/useHelmStore";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();
const role = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const threadId = newId("thread") as ThreadId;
const start = ulidTime(threadId) + 1_000;
const at = (s: number) => new Date(start + s * 1000).toISOString();
const thread = { id: threadId, roleId: role.id, kind: "side_chat", title: "Search", status: "active", unreadCount: 0, createdAt: at(0), updatedAt: at(0) } as unknown as Thread;

const command = (id: string, label: string, over: Partial<ToolCall> = {}): ToolCall => ({
  id, tool: "acp.execute", status: "succeeded", startedAt: at(1), finishedAt: at(2), input: { title: `/opt/x/bin/${id} --all`, input: { CommandLine: `/opt/x/bin/${id} --all`, toolSummary: label } }, ...over,
});
const exit = (id: string, code: number, line: string): ToolCall => ({ ...command(id, id), input: { title: line, input: { CommandLine: line } }, output: { output: `Command exited with code ${code}.`, exit_code: code } });
const message = (id: string, authorType: "owner" | "agent", content: string, s: number, over: Partial<ThreadMessage> = {}) => ({
  id, threadId, authorType, authorId: authorType === "agent" ? role.id : "owner", authorName: authorType, content, attachments: [], toolCalls: [], createdAt: at(s), ...over,
}) as unknown as ThreadMessage;
const run = (id: string, status: AgentRun["status"], over: Partial<AgentRun> = {}) => ({ id, threadId, agentId: role.id, status, startedAt: at(0), model: "x", podId: "pod_1", inputTokens: 0, outputTokens: 0, cachedTokens: 0, ...over }) as unknown as AgentRun;
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

const show = (messages: ThreadMessage[], runs: AgentRun[], streaming: Record<string, StreamingMessage> = {}) => {
  renderState({ roles: [role], threads: [thread], runs, messages: { [threadId]: messages }, messageCursors: {}, streaming });
  return renderToStaticMarkup(<Transcript threadId={threadId} showMinimap={false} />);
};

describe("a turn that was cut short", () => {
  const stopped = [command("fetch", "Download model", { status: "stopped" }), command("setup", "Install runtime", { status: "stopped" })];
  const chat = [
    message("msg_1", "owner", "set up search", 0),
    message("msg_2", "agent", "Downloading.", 9, { runId: "run_1" as RunId, toolCalls: [command("ls", "Look around"), ...stopped] }),
    message("msg_3", "owner", "how big is it?", 10),
  ];

  test("says under its reply that a message interrupted it, and what was stopped", () => {
    const html = show(chat, [run("run_1", "cancelled", { summary: RUN_INTERRUPTED_SUMMARY })]);
    expect(text(html)).toContain("Interrupted by your next message. Stopped with it: Download model, Install runtime.");
    expect(html.indexOf("data-stopped-note")).toBeGreaterThan(html.indexOf("Downloading."));
    expect(html.indexOf("data-stopped-note")).toBeLessThan(html.indexOf("how big is it?"));
    expect(text(html)).toContain("3 steps · 2 stopped");
    expect(html).not.toContain("text-bad");
  });

  test("a turn ended with Stop does not blame a message; one that finished says nothing", () => {
    expect(text(show(chat, [run("run_1", "cancelled", { summary: "Running fetch" })]))).toContain("Stopped before it was finished. Stopped with it: Download model, Install runtime.");
    // The run may be older than what is loaded: its stopped calls still tell.
    expect(show(chat, [])).toContain("data-stopped-note");
    const done = [chat[0]!, { ...chat[1]!, toolCalls: [] }, chat[2]!];
    expect(show(done, [run("run_1", "completed")])).not.toContain("data-stopped-note");
  });

  test("a partial reply of calls only is marked too, also when routine calls are hidden", () => {
    const html = show([chat[0]!, { ...chat[1]!, content: "" }, chat[2]!], [run("run_1", "cancelled", { summary: RUN_INTERRUPTED_SUMMARY })]);
    expect(html).toContain("data-stopped-note");
    expect(isRoutineToolGroup(stopped)).toBe(false);
  });
});

describe("how a command ended", () => {
  const row = (call: ToolCall) => renderToStaticMarkup(<ToolCallRow call={call} />);
  test("a code other than 0 is on its row: amber, or quiet when it only says that nothing was found", () => {
    expect(row(exit("a", 128, "git clone x"))).toContain("exit 128");
    expect(row(exit("a", 128, "git clone x"))).toContain("pill-warn");
    expect(row(exit("b", 1, "grep -rn x src"))).toContain("exit 1");
    expect(row(exit("b", 1, "grep -rn x src"))).not.toContain("pill-warn");
    expect(row(exit("c", 0, "ls"))).not.toContain("exit");
  });

  test("a harness that calls it failed does not turn a command that ran red", () => {
    const html = row({ ...exit("a", 1, "bun test"), status: "failed" });
    expect(html).toContain("exit 1");
    expect(html).not.toContain("bad");
  });

  test("the group counts errors, not searches without a result", () => {
    const calls = [exit("a", 6, "curl x"), exit("b", 1, "grep x y"), exit("c", 0, "ls")];
    expect(toolGroupSummary(calls)).toBe("3 steps · 1 exited with an error");
    expect(toolGroupSummary([calls[1]!])).toBe("1 step");
    expect(toolGroupSummary([calls[0]!])).toBe("1 step · exit 6");
    expect(isRoutineToolGroup(calls)).toBe(false);
    expect(isRoutineToolGroup(calls.slice(1))).toBe(true);
  });
});

describe("commands that run on", () => {
  const live = (segments: StreamingMessage["segments"], calls: ToolCall[], runId = "run_1") => ({
    threadId, runId, text: segments.map((segment) => segment.kind === "text" ? segment.text : "").join(""), segments, toolCalls: Object.fromEntries(calls.map((call) => [call.id, call])),
  }) as unknown as StreamingMessage;
  const fetching = command("fetch", "Download model", { status: "running", finishedAt: undefined, output: "10%\r42% of 7 GB" });
  const setup = command("setup", "Install runtime", { status: "running", finishedAt: undefined, startedAt: at(5) });
  const tool = (toolCallId: string) => ({ kind: "tool" as const, toolCallId });

  test("stand in one list under the text, with their newest output", () => {
    const html = show([message("msg_1", "owner", "go on", 0)], [run("run_1", "running")],
      { msg_9: live([tool("fetch"), tool("ls"), tool("setup"), { kind: "text", text: "All started." }], [fetching, command("ls", "Look around"), setup]) });
    expect(html).toContain('data-running-commands="2"');
    expect(html.indexOf("Look around")).toBeLessThan(html.indexOf("All started."));
    expect(html.indexOf("All started.")).toBeLessThan(html.indexOf("Download model"));
    expect(html).toContain("42% of 7 GB");
    expect(html.split("Download model")).toHaveLength(2);
  });

  test("a Claude background command shows its command instead of Claude's receipt", () => {
    const claudeBg: ToolCall = {
      id: "toolu_bg", tool: "acp.execute", status: "running", background: true, startedAt: at(1),
      input: { title: "Bash", input: { command: "fetch-model big", description: "Download model", run_in_background: true } },
      output: "Command running in background with ID: b1. Output is being written to: /tmp/b1.output",
    };
    const html = renderToStaticMarkup(<ToolCallRow call={claudeBg} live background />);
    expect(text(html)).toContain("Download model");
    expect(text(html)).toContain("fetch-model big");
    expect(text(html)).not.toContain("Command running in background");
  });

  test("the one command the agent waits for stays in its place", () => {
    const blocks = (...args: Parameters<typeof live>) => backgroundCommands(groupMessageParts("msg_9", liveParts(toLiveMessage("msg_9" as MessageId, live(...args))), { live: true })).map((call) => call.id);
    expect(blocks([{ kind: "text", text: "Let me look." }, tool("fetch")], [fetching])).toEqual([]);
    expect(blocks([tool("fetch"), { kind: "text", text: "Meanwhile" }], [fetching])).toEqual(["fetch"]);
    expect(blocks([tool("fetch"), tool("setup")], [fetching, setup])).toEqual(["fetch", "setup"]);
  });

  test("the run bar names them in words and says since when", () => {
    const bar = (over: Partial<AgentRun>, calls: ToolCall[]) => {
      renderState({ roles: [role], threads: [thread], runs: [run("run_1", "running", over)], streaming: { msg_9: live(calls.map((call) => tool(call.id)), calls) } });
      return text(renderToStaticMarkup(<ActiveRunBar threadId={threadId} docked />));
    };
    expect(bar({ summary: "Install runtime" }, [fetching, setup])).toMatch(/2 commands running · Download model · since \d/);
    expect(bar({ summary: "Plan 2/5: Test" }, [command("ls", "Look around")])).toContain("Plan 2/5: Test");
    // The summary still names the last call that started, which is over.
    expect(bar({ summary: "Look around" }, [command("ls", "Look around")])).toContain("Thinking…");
  });

  test("a message that waits for its own run stands below the reply that goes on", () => {
    const going = newId("run", start), queued = newId("run", start + 60_500);
    const messages = [message("msg_1", "owner", "set it up", -1), message("msg_2", "owner", "how long will it take?", 60)];
    const streaming = { msg_9: live([{ kind: "text", text: "Setting up." }], [], going) };
    const waits = run(queued, "queued", { startedAt: undefined, waiting: ["msg_2" as never] });
    const html = show(messages, [run(going, "running"), waits], streaming);
    expect(html.indexOf("Setting up.")).toBeLessThan(html.indexOf("how long will it take?"));
    expect(html).toContain("Waits until Helm is done");
    const busy = show(messages, [run(going, "running"), waits], { msg_9: live([tool("fetch"), tool("setup")], [fetching, setup], going) });
    expect(busy).toContain("Waits while 2 commands run");
    // One that came later still, and went into the reply that is being written, does not wait.
    const taken = show([...messages, message("msg_3", "owner", "and how big?", 70)], [run(going, "running"), waits], streaming);
    expect(taken.indexOf("and how big?")).toBeLessThan(taken.indexOf("Setting up."));
    expect(taken.indexOf("Setting up.")).toBeLessThan(taken.indexOf("how long will it take?"));
    // Without a queued run, the message went into the reply that is being written.
    const steered = show(messages, [run(going, "running")], streaming);
    expect(steered.indexOf("how long will it take?")).toBeLessThan(steered.indexOf("Setting up."));
    expect(steered).not.toContain("data-waiting-note");
  });
});
