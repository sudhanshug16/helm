import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, type AgentRole, type AgentRun, type Task, type Thread, type ThreadMessage } from "@helm/protocol";
import { Composer, composerDelivery, composerKeyAction, FOLLOWUP_SHORTCUT } from "../components/ui";
import { useHelmStore } from "../store/useHelmStore";
import { AgentsView, sendChatMessage } from "../views/AgentsView";

/**
 * Sending while Helm is running: Enter / Steer steers the active run (`delivery: "steer"`); the split
 * Steer / Queue CTA or ⌘⇧↵ (Ctrl+Shift+↵) queues the message after it (`delivery: "followup"`).
 */

const key = (k: string, mods: Partial<{ shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }> = {}) =>
  composerKeyAction({ key: k, shiftKey: false, metaKey: false, ctrlKey: false, ...mods });

test("keyboard: Enter sends, ⇧↵ is a newline, ⌘↵ / Ctrl+↵ send, ⌘⇧↵ / Ctrl+Shift+↵ queue a follow-up", () => {
  expect(key("Enter")).toBe("send");
  expect(key("Enter", { shiftKey: true })).toBeUndefined();
  expect(key("Enter", { metaKey: true })).toBe("send");
  expect(key("Enter", { ctrlKey: true })).toBe("send");
  expect(key("Enter", { shiftKey: true, metaKey: true })).toBe("followup");
  expect(key("Enter", { shiftKey: true, ctrlKey: true })).toBe("followup");
  expect(key("Escape")).toBe("blur");
  expect(key("a")).toBeUndefined();
});

test("delivery: idle sends plainly; running steers by default, follows up with the toggle or the shortcut", () => {
  expect(composerDelivery(false, false)).toBeUndefined();
  // ⌘⇧↵ while idle is just a normal send.
  expect(composerDelivery(false, true, true)).toBeUndefined();
  expect(composerDelivery(true, false)).toBe("steer");
  expect(composerDelivery(true, true)).toBe("followup");
  // ⌘⇧↵ always queues while running, whatever the toggle says.
  expect(composerDelivery(true, false, true)).toBe("followup");
});

test("idle composer stays clean: no split send toggle, plain Send", () => {
  const html = renderToStaticMarkup(<Composer placeholder="Message Helm…" send={async () => {}} />);
  expect(html).toContain('aria-label="Send"');
  expect(html).toContain('placeholder="Message Helm…"');
  expect(html).not.toContain("data-send-split-toggle");
  expect(html).not.toContain("data-delivery");
});

test("running composer: Steer is the default split CTA, with Send mode toggle and shortcut hint", () => {
  const html = renderToStaticMarkup(<Composer placeholder="Message Helm…" running send={async () => {}} />);
  expect(html).toContain('aria-label="Steer"');
  expect(html).toContain('data-delivery="steer"');
  expect(html).toContain("data-send-split-toggle");
  expect(html).toContain('aria-label="Send mode"');
  expect(html).toContain('aria-haspopup="menu"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain(`placeholder="Steer Helm… (${FOLLOWUP_SHORTCUT} to queue follow-up)"`);
  // The field keeps its accessible name.
  expect(html).toContain('aria-label="Message Helm…"');
  // Archived / disabled threads never offer steering.
  const disabled = renderToStaticMarkup(<Composer placeholder="Archived" running disabled send={async () => {}} />);
  expect(disabled).not.toContain("data-send-split-toggle");
  expect(disabled).toContain('aria-label="Send"');
});

test("while commands run, the composer says that a message leaves them alone", () => {
  const html = renderToStaticMarkup(<Composer placeholder="Message Helm…" running commandsRunning={3} send={async () => {}} />);
  expect(html).toContain('placeholder="Message Helm… the 3 running commands go on"');
  expect(html).toContain("send, commands go on");
  expect(html).toContain("the 3 running commands go on ·");
  expect(renderToStaticMarkup(<Composer placeholder="Message Helm…" running commandsRunning={1} send={async () => {}} />)).toContain("the running command goes on");
});

const roleId = newId("agent");
const chat = (overrides: Partial<Thread> = {}): Thread => ({
  id: newId("thread"), roleId, title: "Payroll", kind: "side_chat", status: "active", autoArchiveOnTaskLand: false,
  unreadCount: 0, createdAt: "2026-12-08T09:00:00.000Z", updatedAt: "2026-12-08T09:00:00.000Z", ...overrides,
});
const runOn = (thread: Thread, status: AgentRun["status"]): AgentRun => ({ id: newId("run"), threadId: thread.id, agentId: roleId, status } as unknown as AgentRun);

test("AgentsView: the open chat's composer shows Split Steer/Queue CTA only while its run is active", () => {
  const state = useHelmStore.getInitialState();
  const original = { ...state };
  const thread = chat();
  try {
    Object.assign(state, { roles: [{ id: roleId, name: "Helm", slug: "helm", kind: "permanent", modelConfig: { provider: "acp", model: "codex-5" } } as AgentRole], defaultRoleId: roleId,
      threads: [thread], threadId: thread.id, runs: [] });
    const idle = renderToStaticMarkup(<AgentsView />);
    expect(idle).toContain('aria-label="Send"');
    expect(idle).not.toContain("data-send-split-toggle");

    Object.assign(state, { runs: [runOn(thread, "running")] });
    const running = renderToStaticMarkup(<AgentsView />);
    expect(running).toContain('aria-label="Steer"');
    expect(running).toContain("data-send-split-toggle");

    Object.assign(state, { runs: [runOn(thread, "completed")] });
    expect(renderToStaticMarkup(<AgentsView />)).not.toContain("data-send-split-toggle");
  } finally { Object.assign(state, original); }
});

/** A fake `call` that records `threads.send` params and echoes the message. */
function recordingCall() {
  const sent: Record<string, unknown>[] = [];
  const call = (async (method: string, params: Record<string, unknown>) => {
    if (method !== "threads.send") throw new Error(`unexpected ${method}`);
    sent.push(params);
    const message = { id: newId("message"), threadId: params.threadId, authorType: "owner", authorId: "owner", authorName: "Owner",
      content: params.content, createdAt: "2026-12-08T09:00:01.000Z", attachments: [], toolCalls: [] } as unknown as ThreadMessage;
    return { message };
  }) as unknown as ReturnType<typeof useHelmStore.getState>["call"];
  return { sent, call };
}

test("chat and task sends pass delivery to threads.send (steer vs followup), and omit it when idle", async () => {
  const state = useHelmStore.getInitialState();
  const original = { ...state };
  const thread = chat();
  const { sent, call } = recordingCall();
  try {
    useHelmStore.setState({ messages: {}, threads: [thread], call });
    await sendChatMessage(call, thread.id, "use the staging db", { delivery: "steer" });
    await sendChatMessage(call, thread.id, "then translate it", { delivery: "followup" });
    await sendChatMessage(call, thread.id, "hello");
    const task = { id: newId("task"), key: "T-1", title: "Ship", threadId: thread.id } as unknown as Task;
    await useHelmStore.getState().sendTaskMessage(task, "task follow-up", { delivery: "followup" });
    await useHelmStore.getState().sendTaskMessage(task, "task idle");
    expect(sent).toEqual([
      { threadId: thread.id, content: "use the staging db", wake: true, delivery: "steer", timezone: expect.any(String) },
      { threadId: thread.id, content: "then translate it", wake: true, delivery: "followup", timezone: expect.any(String) },
      { threadId: thread.id, content: "hello", wake: true, timezone: expect.any(String) },
      { threadId: thread.id, content: "task follow-up", wake: true, delivery: "followup", timezone: expect.any(String) },
      { threadId: thread.id, content: "task idle", wake: true, timezone: expect.any(String) },
    ]);
    // Every message lands in the chat right away.
    expect(useHelmStore.getState().messages[thread.id]?.map((m) => m.content)).toContain("then translate it");
  } finally {
    Object.assign(state, original);
    useHelmStore.setState({ call: original.call, threads: original.threads, messages: original.messages });
  }
});
