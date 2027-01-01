import { describe, expect, test } from "bun:test";
import {
  formatToolCall, lastOutputLine, nonZeroExit, previewToolCall, runningCallsText, toolCallText, toolExitCode, toolRowBudget, waitingMessages,
  type AgentRun, type ThreadId, type ToolCall,
} from "../index";

const SCRIPT = `/Users/sam/Code/search/venv/bin/python3 -c 'import sys; sys.path.insert(0, "/Users/sam/Code/search/scripts"); import embed; print(embed.install())'`;
/** A command as a generic ACP agent sends it. */
const command = (line: string, over: Partial<ToolCall> = {}, toolSummary?: string): ToolCall => ({
  id: "c1", tool: "acp.execute", status: "succeeded", input: { title: line, input: { CommandLine: line, WaitMsBeforeAsync: 5000, ...(toolSummary && { toolSummary }) } }, ...over,
});
const exited = (code: number, line = "brew install ffmpeg") => command(line, { output: { output: `Command exited with code ${code}.\n\nCommand output:\nx`, exit_code: code } });

describe("what a row calls a tool call", () => {
  test("the agent's own words, and the command from its program on", () => {
    expect(formatToolCall(command(SCRIPT, {}, "Install embedding runtime"))).toMatchObject({ label: "Install embedding runtime", kind: "run" });
    expect(toolCallText(command(SCRIPT, {}, "Install embedding runtime"))).toBe("Install embedding runtime");
    expect(formatToolCall(command(SCRIPT)).detail).toStartWith("python3 -c 'import sys;");
    expect(formatToolCall({ tool: "Bash", status: "succeeded", input: { command: "git status", description: "Show changes" } }).label).toBe("Show changes");
    // A description that is an argument, not a note about the call.
    expect(formatToolCall({ tool: "task_create", status: "succeeded", input: { title: "Fix it", description: "Long text" } }).label).toBeUndefined();
  });

  test.each([
    ["/bin/zsh -lc 'bun test src'", "bun test src"],
    ["cd /Users/sam/Code/search && ls -la /tmp/a/b/c", "ls -la /tmp/a/b/c"],
    ["/opt/tools/bin/hf download acme/notes", "hf download acme/notes"],
    ["grep -rn x /Users/sam/a/b/c", "grep -rn x /Users/sam/a/b/c"],
    ["./run.sh now", "./run.sh now"],
    ["ls", "ls"],
  ])("%s → %s", (line, detail) => {
    expect(formatToolCall(command(line))).toMatchObject({ verb: "Ran", detail });
  });

  test("a call whose values were left out or cut keeps its words and its exit code", () => {
    const call = { ...exited(128, SCRIPT), input: command(SCRIPT, {}, "Install runtime").input };
    for (const copy of [toolRowBudget(0)(call), previewToolCall(call, 20)]) {
      expect(formatToolCall(copy).label).toBe("Install runtime");
      expect(toolExitCode(copy)).toBe(128);
    }
  });
});

describe("how a command ended", () => {
  test("its exit code comes from every harness's output", () => {
    expect(toolExitCode(exited(6))).toBe(6);
    expect(toolExitCode({ output: { exitCode: 2, output: "" } })).toBe(2);
    expect(toolExitCode({ output: undefined, error: "Exit code 1\nno such file" })).toBe(1);
    expect(toolExitCode({ output: { truncated: '{"output":"Duration: 17s\\nCommand exited with code 1.\\n\\nCommand' } })).toBe(1);
    expect(toolExitCode({ output: "The docs say: command exited with code 1" })).toBeUndefined();
    expect(toolExitCode({ output: null })).toBeUndefined();
  });

  test("code 1 of a search is an answer, other codes are errors, 0 is nothing to say", () => {
    expect(nonZeroExit(exited(1, "grep -rn ranker src"))).toEqual({ code: 1, harmless: true });
    expect(nonZeroExit(exited(1, "df -h /; which hf"))).toEqual({ code: 1, harmless: true });
    expect(nonZeroExit(exited(1, "cat a | rg b"))).toEqual({ code: 1, harmless: true });
    expect(nonZeroExit(exited(2, "grep -rn ranker src"))).toEqual({ code: 2, harmless: false });
    expect(nonZeroExit(exited(1))).toEqual({ code: 1, harmless: false });
    expect(nonZeroExit(exited(1, "grep x y; brew install ffmpeg"))).toEqual({ code: 1, harmless: false });
    expect(nonZeroExit(exited(0))).toBeUndefined();
    expect(nonZeroExit({ ...exited(1), status: "stopped" })).toBeUndefined();
  });
});

describe("what a run does now", () => {
  const running = (line: string, startedAt: string, label?: string) => command(line, { status: "running", startedAt }, label);
  test("says how many commands run, one of them by name, and since when", () => {
    const calls = [running(SCRIPT, "2026-12-30T10:02:00.000Z", "Install runtime"), exited(0), running("hf download x", "2026-12-30T10:01:00.000Z", "Download model")];
    expect(runningCallsText(calls)).toEqual({ text: "2 commands running · Install runtime", since: "2026-12-30T10:01:00.000Z" });
    expect(runningCallsText([calls[2]!])).toEqual({ text: "Download model", since: "2026-12-30T10:01:00.000Z" });
    expect(runningCallsText([command("bun test", { status: "running" })])).toEqual({ text: "Running bun test" });
    expect(runningCallsText([exited(0)])).toBeUndefined();
  });

  test("the newest line a command wrote", () => {
    expect(lastOutputLine({ output: "Fetching\r 10%\r\u001b[32m 20%\u001b[0m\r\n" })).toBe("20%");
    expect(lastOutputLine({ output: { output: "a\nb\n", exitCode: null } })).toBe("b");
    expect(lastOutputLine({})).toBeUndefined();
  });
});

test("the messages that wait are those its thread's queued runs were given", () => {
  const run = (threadId: string, status: AgentRun["status"], ...waiting: string[]) => ({ threadId, status, waiting }) as Pick<AgentRun, "threadId" | "status" | "waiting">;
  const runs = [run("thr_x", "running", "msg_1"), run("thr_x", "queued", "msg_2", "msg_4"), run("thr_x", "queued", "msg_5"), run("thr_y", "queued", "msg_6")];
  // msg_3 came after msg_2, but the run that goes on took it up.
  expect([...waitingMessages(runs, "thr_x")]).toEqual(["msg_2", "msg_4", "msg_5"]);
  expect(waitingMessages([{ threadId: "thr_x" as ThreadId, status: "queued" }], "thr_x").size).toBe(0);
});
