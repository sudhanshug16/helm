import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { newId, ulidTime, type AgentRun, type ThreadId, type ThreadMessage, type ToolCall } from "@helm/protocol";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { useHelmStore } from "../store/useHelmStore";
import { click, installDom, type TestDom } from "./helpers/dom";

let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => { await dom.cleanup(); });
afterAll(() => dom.restore());

const threadId = newId("thread") as ThreadId;
const began = ulidTime(threadId) + 1_000;
const ids = { running: newId("run", began), queued: newId("run", began + 2_000) };
const run = (status: "running" | "queued") =>
  ({ id: ids[status], threadId, status, ...(status === "running" ? { startedAt: new Date(began).toISOString() } : { waiting: ["msg_2"] }) }) as unknown as AgentRun;
const message = (id: string, authorType: ThreadMessage["authorType"], content: string, at: number) =>
  ({ id, threadId, authorType, content, toolCalls: [], attachments: [], createdAt: new Date(began + at).toISOString() }) as unknown as ThreadMessage;
/** The store has new messages first. */
const sent = (authorType: ThreadMessage["authorType"]) => ({
  messages: { [threadId]: [message("msg_2", authorType, "how much is left?", 1_999), message("msg_1", "owner", "download it", -1)] },
});
const command = (status: ToolCall["status"]): ToolCall =>
  ({ id: "c1", tool: "acp.execute", input: { title: "fetch-model big", input: { CommandLine: "fetch-model big", toolSummary: "Download the big model" } }, status });

test("a message that waits for a command names it, and can be sent by stopping the run", async () => {
  const running = run("running");
  const calls: unknown[] = [];
  const show = (runs: AgentRun[], call: ToolCall) => useHelmStore.setState({
    runs, ...sent("owner"), streaming: { m1: { threadId, runId: running.id, text: "", segments: [], toolCalls: { c1: call } } },
    call: (async (...args: unknown[]) => { calls.push(args); return { run: { ...running, status: "cancelled" } }; }) as never,
  });
  show([running, run("queued")], command("running"));
  const { container } = await dom.mount(<ActiveRunBar threadId={threadId} docked />);
  const row = container.querySelector("[data-message-waits]")!;
  expect(row.textContent).toContain("Your message waits for: Download the big model");
  await click([...row.querySelectorAll("button")].find((b) => b.textContent === "Stop and send now")!);
  expect(calls).toEqual([["runs.cancel", { runId: running.id }]]);
});

test("a waiting background report also names what it waits for", async () => {
  const running = run("running");
  const report = { ...message("msg_2", "system", 'Background chat "Audit" (thr_1) finished.', 1_999), authorId: "helm-handoff", authorName: "Background chat" } as unknown as ThreadMessage;
  useHelmStore.setState({
    runs: [running, run("queued")],
    messages: { [threadId]: [report, message("msg_1", "owner", "download it", -1)] },
    streaming: { m1: { threadId, runId: running.id, text: "", segments: [], toolCalls: { c1: command("running") } } },
  });
  const { container } = await dom.mount(<ActiveRunBar threadId={threadId} docked />);
  const row = container.querySelector("[data-message-waits]")!;
  expect(row.textContent).toContain("Background report waits for: Download the big model");
  expect(row.textContent).toContain("Stop and run now");
});

test("no message of the owner waits, or nothing is going that holds it up: no row", async () => {
  const running = run("running");
  const cases = [[[running, run("queued")], { ...command("running"), background: true }, "owner"], [[running], command("running"), "owner"], [[running, run("queued")], command("succeeded"), "owner"], [[running, run("queued")], command("running"), "system"]] as const;
  for (const [runs, call, by] of cases) {
    useHelmStore.setState({ runs: [...runs], ...sent(by), streaming: { m1: { threadId, runId: running.id, text: "", segments: [], toolCalls: { c1: call } } } });
    const { container } = await dom.mount(<ActiveRunBar threadId={threadId} docked />);
    expect(container.querySelector("[data-run-bar=running]")).not.toBeNull();
    expect(container.querySelector("[data-message-waits]")).toBeNull();
  }
});
