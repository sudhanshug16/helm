import { describe, expect, test } from "bun:test";
import {
  firstWaitingMessage, formatToolCall, lastOutputLine, newId, nonZeroExit, previewToolCall, runningCallsText, toolCallText, toolExitCode, toolRowBudget, ulidTime,
  type ThreadId, type ToolCall,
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

test("the message that waits is the one its queued run was started for", () => {
  const threadId = "thr_x" as ThreadId;
  // Ids never go back in time, so these start after the ones made so far.
  const at = ulidTime(newId("thread")) + 1_000;
  const run = (ms: number, status: "running" | "queued" | "completed") => ({ id: newId("run", at + ms), threadId, status });
  const message = (ms: number, runId?: string) => ({ id: newId("message"), createdAt: new Date(at + ms).toISOString(), ...(runId && { runId: runId as never }) });
  const live = run(10, "running"), next = run(5_003, "queued"), last = run(9_003, "queued");
  const first = message(0), steered = message(3_000), waits = message(5_000), waitsToo = message(9_000);
  const messages = [first, steered, waits, waitsToo];
  for (const any of [messages, [...messages].reverse()]) expect(firstWaitingMessage(any, [live, last, next], live)?.id).toBe(waits.id);
  // Without a run behind the live one, the live one took the messages in.
  expect(firstWaitingMessage(messages, [live, run(20, "completed")], live)).toBeUndefined();
  expect(firstWaitingMessage([first], [live, next], live)).toBeUndefined();
});
