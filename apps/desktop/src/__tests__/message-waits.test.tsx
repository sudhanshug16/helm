import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { newId, type AgentRun, type ThreadId, type ToolCall } from "@helm/protocol";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { useHelmStore } from "../store/useHelmStore";
import { click, installDom, type TestDom } from "./helpers/dom";

let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => { await dom.cleanup(); });
afterAll(() => dom.restore());

const threadId = newId("thread") as ThreadId;
const run = (status: AgentRun["status"]) => ({ id: newId("run"), threadId, status, ...(status === "running" && { startedAt: "2026-12-20T10:00:00.000Z" }) }) as unknown as AgentRun;
const command = (status: ToolCall["status"]): ToolCall =>
  ({ id: "c1", tool: "acp.execute", input: { title: "fetch-model big", input: { CommandLine: "fetch-model big", toolSummary: "Download the big model" } }, status });

test("a message that waits for a command names it, and can be sent by stopping the run", async () => {
  const running = run("running");
  const calls: unknown[] = [];
  const show = (runs: AgentRun[], call: ToolCall) => useHelmStore.setState({
    runs, streaming: { m1: { threadId, runId: running.id, text: "", segments: [], toolCalls: { c1: call } } },
    call: (async (...args: unknown[]) => { calls.push(args); return { run: { ...running, status: "cancelled" } }; }) as never,
  });
  show([running, run("queued")], command("running"));
  const { container } = await dom.mount(<ActiveRunBar threadId={threadId} docked />);
  const row = container.querySelector("[data-message-waits]")!;
  expect(row.textContent).toContain("Your message waits for: Download the big model");
  await click([...row.querySelectorAll("button")].find((b) => b.textContent === "Stop and send now")!);
  expect(calls).toEqual([["runs.cancel", { runId: running.id }]]);
});

test("no message waits, or nothing is going: no row", async () => {
  const running = run("running");
  for (const [runs, call] of [[[running], command("running")], [[running, run("queued")], command("succeeded")]] as const) {
    useHelmStore.setState({ runs: [...runs], streaming: { m1: { threadId, runId: running.id, text: "", segments: [], toolCalls: { c1: call } } } });
    const { container } = await dom.mount(<ActiveRunBar threadId={threadId} docked />);
    expect(container.querySelector("[data-run-bar=running]")).not.toBeNull();
    expect(container.querySelector("[data-message-waits]")).toBeNull();
  }
});
