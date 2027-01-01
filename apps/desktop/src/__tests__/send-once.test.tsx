/** A send whose outcome is unknown: the same draft goes out again under the same id, everything else under a new one. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type Attachment, type Task, type TaskId, type Thread, type ThreadId } from "@helm/protocol";
import { askAgentToFix } from "../components/DiagnosticsPanel";
import { addPendingAttachments, clearAllPendingAttachments, getPendingAttachments } from "../lib/attachments";
import { clearAllDrafts, clearDraft, clearSendId, getDraft, moveDraft, sendIdFor, setDraft } from "../lib/drafts";
import { HelmRpcError } from "../lib/helm-client";
import { submitPointAsk } from "../lib/point-ask";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { AgentsView } from "../views/AgentsView";
import { BoardView } from "../views/BoardView";
import { ChatSurface, composerDraftKey } from "../components/chat";
import { button, click, field, installDom, press, type, type TestDom } from "./helpers/dom";

const initial: HelmState = { ...useHelmStore.getInitialState() };
const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const chat = (title: string): Thread => ({
  id: newId("thread") as ThreadId, roleId: role.id, title, kind: "side_chat", status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
});
const PLACEHOLDER = "Message Helm…";
const box = (root: ParentNode) => field(root, PLACEHOLDER) as HTMLTextAreaElement;

let dom: TestDom;
/** A pod that stores by id. `lose`: which half of the next exchanges gets lost. */
let lose: "request" | "reply" | "reply, then the check" | undefined;
let store: Map<string, any>;
let sends: any[];
let calls: string[];
/** An old pod ignores the ids. */
let old: boolean;
async function pod(method: string, params: any): Promise<any> {
  calls.push(method);
  const lost = () => new Error("Daemon request timed out.");
  const keep = (id: string | undefined, make: (id: string) => any, kind: "message" | "thread" | "task") => {
    const actual = !old && id ? id : newId(kind);
    if (!store.has(actual)) store.set(actual, make(actual));
    return store.get(actual);
  };
  const write = <T,>(work: () => T): T => {
    if (lose === "request") throw lost();
    const result = work();
    if (lose) throw lost();
    return result;
  };
  if (method === "threads.create") return { thread: keep(params.id, (id) => ({ ...chat(params.title), id }), "thread") };
  if (method === "threads.send") {
    sends.push(params);
    return write(() => ({ message: keep(params.messageId, (id) => ({
      id, threadId: params.threadId, authorType: "owner", authorId: "owner", authorName: "Owner", content: params.content, attachments: params.attachments ?? [], toolCalls: [], createdAt: nowIso(),
    }), "message") }));
  }
  if (method === "threads.message") {
    if (lose !== "reply") throw lost();
    const message = store.get(params.messageId);
    if (!message) throw new HelmRpcError("not_found", "message not found");
    return { message };
  }
  if (method === "tasks.create") {
    sends.push(params);
    return write(() => ({ task: keep(params.id, (id) => ({ id, key: "T-1", title: params.title, status: "backlog", priority: "normal", labels: [], assigneeRoleIds: [], updatedAt: nowIso(), createdAt: nowIso() }), "task") }));
  }
  if (method === "threads.list") return { items: [] };
  return new Promise(() => {});
}
const posted = () => [...store.values()].filter((item) => "content" in item);

beforeAll(async () => { dom = await installDom(); });
beforeEach(() => {
  [lose, old, store, sends, calls] = [undefined, false, new Map(), [], []];
  useHelmStore.setState({ mode: "live", call: pod as unknown as HelmState["call"], callSystem: pod as unknown as HelmState["callSystem"], roles: [role], defaultRoleId: role.id, threads: [], messages: {} });
});
afterEach(async () => {
  await dom.cleanup();
  clearAllPendingAttachments();
  clearAllDrafts();
  sessionStorage.clear();
  useHelmStore.setState(initial, true);
});
afterAll(() => dom.restore());

describe("the id of a draft", () => {
  test("stays while the same content is sent again, and follows the draft to another chat key", () => {
    setDraft("a", "yes");
    const id = sendIdFor("a", "message", ["yes", [], false]);
    expect(sendIdFor("a", "message", ["yes", [], false])).toBe(id);
    moveDraft("a", "b");
    expect(sendIdFor("b", "message", ["yes", [], false])).toBe(id);
    // A draft of just files has no text to move.
    const files = sendIdFor("c", "message", ["", ["att_1"], false]);
    moveDraft("c", "d");
    expect(sendIdFor("d", "message", ["", ["att_1"], false])).toBe(files);
  });

  test("changes with the text, files, options and chat, after a success and when the draft is emptied", () => {
    const content = ["yes", ["att_1"], false];
    const id = () => sendIdFor("a", "message", content);
    const first = id();
    const other = [sendIdFor("b", "message", content), sendIdFor("a", "message", ["yes!", ["att_1"], false]),
      sendIdFor("a", "message", ["yes", ["att_2"], false]), sendIdFor("a", "message", ["yes", ["att_1"], true])];
    expect(new Set([first, ...other]).size).toBe(5);

    const before = id();
    clearSendId("a", first);
    expect(id()).toBe(before);
    clearSendId("a", before);
    const after = id();
    expect(after).not.toBe(before);
    clearDraft("a");
    expect(id()).not.toBe(after);
  });
});

describe("the chat composer", () => {
  const thread = chat("Chat");
  const pane = (props: Partial<Parameters<typeof ChatSurface>[0]> = {}) => <ChatSurface threadId={thread.id} composerKey={thread.id} role={role} body={<div />}
    send={(content, { raw: _raw, ...opts }) => pod("threads.send", { threadId: thread.id, content, ...opts })} {...props} />;
  const submit = async (root: ParentNode, text?: string) => {
    if (text !== undefined) await type(box(root), text);
    await press(box(root), "Enter");
  };

  test("reply lost, chat left and reopened, sent again as a steer: one message", async () => {
    lose = "reply, then the check";
    let view = await dom.mount(pane());
    await submit(view.container, "hello");
    expect(box(view.container).value).toBe("hello");
    await view.unmount();
    lose = undefined;
    // The first attempt did arrive, so its run is going by now and Enter means steer.
    view = await dom.mount(pane({ running: true }));
    await submit(view.container);
    expect(sends.map((s) => s.delivery)).toEqual([undefined, "steer"]);
    expect(sends[1].messageId).toBe(sends[0].messageId);
    expect(posted()).toHaveLength(1);
    expect(box(view.container).value).toBe("");
  });

  test("request lost: the second attempt delivers it, and the same words afterwards are a new message", async () => {
    lose = "request";
    const { container } = await dom.mount(pane());
    await submit(container, "yes");
    expect(posted()).toHaveLength(0);
    lose = undefined;
    await submit(container);
    expect(posted()).toHaveLength(1);
    await submit(container, "yes");
    expect(posted()).toHaveLength(2);
  });

  test("changed text after a failure is a new message; words typed again after clearing the field too", async () => {
    lose = "reply, then the check";
    const { container } = await dom.mount(pane());
    await submit(container, "yes");
    await submit(container, "yes please");
    await type(box(container), "");
    await submit(container, "yes please");
    expect(new Set(sends.map((s) => s.messageId)).size).toBe(3);
  });

  test("a second Enter while the first is on its way sends nothing", async () => {
    const { container } = await dom.mount(pane());
    await type(box(container), "hello");
    await act(async () => {
      for (let i = 0; i < 2; i++) box(container).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(sends).toHaveLength(1);
  });

  test("files are not uploaded again with the resend", async () => {
    let uploads = 0;
    const key = composerDraftKey(thread.id)!;
    addPendingAttachments(key, [new File(["x"], "a.txt")], async () => { uploads++; return { id: "att_1", kind: "file", name: "a.txt", url: "/api/attachments/att_1" } as Attachment; });
    lose = "reply, then the check";
    const { container } = await dom.mount(pane());
    await submit(container, "see this");
    lose = undefined;
    await submit(container);
    expect(uploads).toBe(1);
    expect(sends[1]).toEqual(sends[0]);
    expect(posted()).toHaveLength(1);
    expect(getPendingAttachments(key)).toHaveLength(0);
  });
});

describe("every sender", () => {
  test("a new chat: one chat and one message, although the first reply was lost", async () => {
    lose = "reply, then the check";
    const { container } = await dom.mount(<AgentsView />);
    await click(button(container, "New chat"));
    await type(box(container), "Plan the trip");
    await press(box(container), "Enter");
    expect(getDraft("composer:draft")).toBe("Plan the trip");
    lose = undefined;
    await press(box(container), "Enter");
    expect(posted()).toHaveLength(1);
    expect([...store.keys()].filter((id) => id.startsWith("thr_"))).toHaveLength(1);
  });

  test("a message that did arrive is not reported as failed", async () => {
    lose = "reply";
    const thread = chat("Chat");
    const task = { id: newId("task") as TaskId, threadId: thread.id, title: "Ship" } as Task;
    const messageId = newId("message");
    expect(await useHelmStore.getState().sendTaskMessage(task, "hi", { messageId })).toMatchObject({ id: messageId, content: "hi" });
    expect(sends).toHaveLength(1);
  });

  test("an old pod: the failure stands, and nothing is sent again behind the owner's back", async () => {
    [lose, old] = ["reply", true];
    const task = { id: newId("task") as TaskId, threadId: chat("Chat").id, title: "Ship" } as Task;
    await expect(useHelmStore.getState().sendTaskMessage(task, "hi", { messageId: newId("message") })).rejects.toThrow("timed out");
    expect(sends).toHaveLength(1);
  });

  test("a refusal is not checked", async () => {
    const task = { id: newId("task") as TaskId, threadId: chat("Chat").id, title: "Ship" } as Task;
    const call = async (method: string) => { calls.push(method); throw new HelmRpcError("conflict", "thread is archived"); };
    useHelmStore.setState({ call: call as unknown as HelmState["call"] });
    await expect(useHelmStore.getState().sendTaskMessage(task, "hi", { messageId: newId("message") })).rejects.toThrow("archived");
    expect(calls).toEqual(["threads.send"]);
  });

  test("Board quick add: one task and one dispatch", async () => {
    const dispatches: any[] = [];
    let dropped = false;
    useHelmStore.setState({ callSystem: (async (method: string, params: any) => {
      if (method !== "board.dispatch") return new Promise(() => {});
      dispatches.push(params);
      if (!dropped) { dropped = true; throw new Error("Daemon request timed out."); }
      return { task: store.get(params.taskId), threadId: newId("thread"), runId: newId("run") };
    }) as unknown as HelmState["callSystem"] });
    lose = "reply";
    const { container } = await dom.mount(<BoardView addFocus={0} />);
    await type(field(container, "New task"), "Fix login");
    await press(field(container, "New task"), "Enter");
    lose = undefined;
    await press(field(container, "New task"), "Enter");
    expect(sends[1].id).toBe(sends[0].id);
    expect(store.size).toBe(1);
    // The dispatch's own reply was lost too: asked again under the same request, not reported as failed.
    expect(dispatches).toHaveLength(2);
    expect(dispatches[1]).toEqual(dispatches[0]);
    expect(dispatches[0].requestId).toBe(sends[0].id);
    expect(JSON.stringify(useHelmStore.getState().notices)).not.toContain("failed");
  });

  test("Point & Ask: asking again posts once, with the pointed-at context", async () => {
    lose = "reply, then the check";
    const ask = { sessionId: "s1", text: "What is this?", target: { source: "screen", kind: "element", appName: "Notes", contextText: "Budget", bounds: { x: 0, y: 0, width: 10, height: 10 } } } as never;
    await submitPointAsk(ask);
    lose = undefined;
    await submitPointAsk(ask);
    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual(sends[0]);
    expect(sends[0].content).toContain("<helm_point_context>");
    expect(posted()).toHaveLength(1);
    // The same words once more are a new question.
    await submitPointAsk(ask);
    expect(posted()).toHaveLength(2);
    expect(sends[2].content).toBe("What is this?");
  });

  test("Ask agent to fix: one chat, one message", async () => {
    const issues = [{ kind: "missing_secret", message: "No key" }] as never;
    const id = newId("message");
    lose = "reply, then the check";
    await expect(askAgentToFix(issues, id)).rejects.toThrow("timed out");
    lose = undefined;
    await askAgentToFix(issues, id);
    expect(posted()).toHaveLength(1);
    expect(store.size).toBe(2);
  });
});
