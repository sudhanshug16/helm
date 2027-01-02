import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { isTerminalRunStatus, type ThreadId } from "@helm/protocol";
import type { Subprocess } from "bun";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act } from "react";
import { ChatSurface } from "../components/chat";
import { useHelmStore } from "../store/useHelmStore";
import { sendChatMessage } from "../views/AgentsView";
import { button, field, installDom, press, type, type TestDom } from "./helpers/dom";

/**
 * A question while the agent downloads something in the background, all the way: the real chat on a real helmd, with an
 * agent process whose turn stays open and whose command writes a line to a file every 0.1 s.
 */
const DAEMON = join(import.meta.dir, "../../../../packages/daemon/src/__tests__/fixtures/chat-daemon.ts");

let dom: TestDom;
let daemon: Subprocess<"pipe", "pipe", "inherit"> | undefined;
let work: string;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => {
  await dom.cleanup();
  useHelmStore.getState().stop();
  daemon?.stdin.end();
  await daemon?.exited;
  daemon = undefined;
  rmSync(work, { recursive: true, force: true });
});
afterAll(() => dom.restore());

function Chat({ threadId }: { threadId: ThreadId }) {
  const call = useHelmStore((state) => state.call);
  const running = useHelmStore((state) => state.runs.some((run) => run.threadId === threadId && !isTerminalRunStatus(run.status)));
  return <ChatSurface threadId={threadId} composerKey={threadId} running={running} send={(content, opts) => sendChatMessage(call, threadId, content, opts)} />;
}

/** A chat in which the download runs, with an agent that takes messages during its turn (`prompt`, as Antigravity does) or none. */
async function downloading(steer?: "prompt") {
  work = mkdtempSync(join(tmpdir(), "helm-background-chat-"));
  const file = join(work, "model.bin");
  daemon = Bun.spawn([process.execPath, DAEMON, work, ...(steer ? [steer] : [])], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const { value } = await daemon.stdout.getReader().read();
  const [url, token] = new TextDecoder().decode(value).trim().split(/\s+/);
  useHelmStore.getState().connect(url!, token);
  await eventually(() => useHelmStore.getState().mode === "live");
  const { thread } = await useHelmStore.getState().call("threads.create", { kind: "side_chat", title: "Model" });
  const { container } = await dom.mount(<Chat threadId={thread.id} />);
  /** What the transcript says, in its order. */
  const transcript = () => container.querySelector("[data-transcript-list]")?.textContent ?? "";
  const send = async (text: string) => { const box = field(container, "Message Helm…"); await type(box, text); await press(box, "Enter"); };
  const parts = () => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;
  await send(`Download the model. FETCH:${file}`);
  await eventually(() => transcript().includes("Download started.") && parts() > 2 && container.querySelector("[data-running-commands]"));
  return {
    container, transcript, send, parts,
    inOrder: (...texts: string[]) => {
      const at = texts.map((text) => transcript().indexOf(text));
      expect(at).not.toContain(-1);
      expect(at).toEqual([...at].sort((a, b) => a - b));
    },
    goesOn: async () => { const before = parts(); await eventually(() => parts() > before + 2); },
    isOver: async () => { await Bun.sleep(300); const before = parts(); await Bun.sleep(500); expect(parts()).toBe(before); },
  };
}

async function eventually(check: () => unknown, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out: ${check}\n${document.body.textContent}`);
    await act(() => Bun.sleep(20));
  }
}
const click = (node: Element) => act(async () => { (node as HTMLElement).click(); });

test("the question is answered below it while the download goes on; Stop ends it and says so", async () => {
  const { container, transcript, send, parts, inOrder, goesOn, isOver } = await downloading("prompt");
  expect(field(container, "Message Helm…").getAttribute("placeholder")).toBe("Message Helm… the running command goes on");
  await send("how much is left?");
  await eventually(() => /It has \d+ of 600 parts/.test(transcript()));
  await goesOn();
  inOrder("Download started.", "how much is left?", "It has ", "1 command running", "Download the big model");
  expect(container.querySelector("[data-stopped-note]")).toBeNull();
  expect(container.querySelector("[data-message-waits]")).toBeNull();

  await click(button(container, "Stop"));
  await eventually(() => container.querySelector("[data-stopped-note]"));
  await isOver();
  expect(parts()).toBeLessThan(600);
  inOrder("Download started.", "how much is left?", "It has ", "Stopped before it was finished. Stopped with it: Download the big model.");
  expect(container.querySelector("[data-running-commands]")).toBeNull();
}, 30_000);

test("a question that the agent took in does not wait, also when a message before it does", async () => {
  const { container, transcript, send, inOrder, goesOn } = await downloading("prompt");
  const state = useHelmStore.getState();
  await state.call("threads.send", { threadId: state.threads.find((thread) => thread.title === "Model")!.id, content: "then write it down", delivery: "followup" });
  await eventually(() => container.querySelector("[data-waiting-messages]"));
  await send("how much is left?");
  await eventually(() => /It has \d+ of 600 parts/.test(transcript()));
  await goesOn();
  inOrder("Download started.", "how much is left?", "It has ", "1 command running", "then write it down", "Waits while a command runs");
  expect(container.querySelector("[data-waiting-messages]")!.textContent).not.toContain("how much is left?");
}, 30_000);

test("an agent that takes no message in its turn: the question waits, and \"Stop and send now\" ends the download and says so", async () => {
  const { container, transcript, send, inOrder, goesOn, isOver } = await downloading();
  await send("how much is left?");
  await eventually(() => container.querySelector("[data-message-waits]"));
  await goesOn();
  expect(container.querySelector("[data-message-waits]")!.textContent).toContain("Your message waits for: Download the big model");
  inOrder("Download started.", "1 command running", "how much is left?", "Waits while a command runs");

  await click(button(container, "Stop and send now"));
  await eventually(() => transcript().includes("mock ACP"));
  await isOver();
  inOrder("Download started.", "Stopped with it: Download the big model.", "how much is left?", "Hello from mock ACP");
  expect(container.querySelector("[data-message-waits]")).toBeNull();
  const prompts = readFileSync(join(work, "acp.log"), "utf8").split("\n").filter((line) => line.includes('"session/prompt"'));
  expect(prompts.at(-1)).toContain("how much is left?");
  expect(prompts.at(-1)).toContain("None of it is running any more");
}, 30_000);
