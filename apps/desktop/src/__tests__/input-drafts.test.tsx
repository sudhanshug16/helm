import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AutomationManifestSchema, DictationConfig, helmAgentTemplate, newId, T3CodeConfig, nowIso, type AgentId, type AgentRole, type AutomationSource, type T3CodeStatus, type Task, type TaskId, type Thread, type ThreadId, type UserHabit } from "@helm/protocol";
import { ChatPane, composerDraftKey } from "../components/ChatPane";
import { T3CodeIntegrationPanel } from "../components/T3CodeIntegrationPanel";
import { TaskDetailDrawer } from "../components/TaskDetailDrawer";
import { Composer } from "../components/ui";
import {
  clearAllDrafts, clearDraft, clearSentDraft, DRAFT_STORAGE_PREFIX, getDraft, MAX_DRAFTS, MAX_STORED_DRAFT_LENGTH, moveDraft, setDraft, useDraft, useFormDraft,
} from "../lib/drafts";
import type { HubAutomationsApi } from "../lib/helm-client";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { AgentsView } from "../views/AgentsView";
import { AutomationsWorkspace } from "../views/AutomationsView";
import { BoardView } from "../views/BoardView";
import { DictationSettings } from "../views/DictationSettings";
import { HabitsSettings } from "../views/HabitsSettings";
import { MemoryView } from "../views/MemoryView";
import { SkillsSettings } from "../views/SkillsSettings";
import { button, click, field, installDom, press, type, type TestDom } from "./helpers/dom";

const initial: HelmState = { ...useHelmStore.getInitialState() };
let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => {
  await dom.cleanup();
  clearAllDrafts();
  sessionStorage.clear();
  localStorage.clear();
  useHelmStore.setState(initial, true);
});
afterAll(() => dom.restore());

const stored = (key: string) => sessionStorage.getItem(DRAFT_STORAGE_PREFIX + key);

/** A promise settled by hand, for requests that are still running when something else happens. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

/** Answers the store's RPC calls by method; anything unlisted never settles. */
function fakeCall(handlers: Record<string, (params: any) => unknown> = {}) {
  const calls: { method: string; params: any }[] = [];
  const call = (method: string, params: unknown) => {
    calls.push({ method, params });
    const handler = handlers[method];
    return handler ? Promise.resolve().then(() => handler(params)) : new Promise(() => {});
  };
  return { calls, call: call as unknown as HelmState["call"] };
}

const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const chat = (title: string, extra: Partial<Thread> = {}): Thread => ({
  id: newId("thread") as ThreadId, roleId: role.id, title, kind: "side_chat", status: "active", autoArchiveOnTaskLand: false,
  unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(), ...extra,
});
const makeTask = (extra: Partial<Task> = {}): Task => ({
  id: newId("task") as TaskId, key: "T-531", title: "Fix payroll", description: "Original brief", status: "working", priority: "high",
  labels: [], ownerRoleId: role.id, createdBy: "owner", createdAt: nowIso(), updatedAt: nowIso(), ...extra,
} as unknown as Task);

describe("draft store", () => {
  test("set / get / clear, mirrored to sessionStorage; an empty draft leaves nothing behind", () => {
    expect(getDraft("a")).toBeUndefined();
    setDraft("a", "hello");
    expect(getDraft("a")).toBe("hello");
    expect(stored("a")).toBe("hello");
    setDraft("a", "");
    expect(getDraft("a")).toBeUndefined();
    expect(stored("a")).toBeNull();

    setDraft("a", "one");
    setDraft("b", "two");
    clearDraft("a");
    expect([getDraft("a"), getDraft("b")]).toEqual([undefined, "two"]);
    clearAllDrafts();
    expect(getDraft("b")).toBeUndefined();
    expect(sessionStorage.length).toBe(0);
  });

  test("a reload brings back mirrored drafts, and only those", async () => {
    setDraft("composer:thread:x", "half a message");
    sessionStorage.setItem("someone.else", "not a draft");
    // A second copy of the module starts with empty memory, like a reloaded window.
    const reloaded = await import(`../lib/drafts?reload=${Date.now()}`) as typeof import("../lib/drafts");
    expect(reloaded.getDraft("composer:thread:x")).toBe("half a message");
    expect(reloaded.getDraft("someone.else")).toBeUndefined();
    reloaded.clearAllDrafts();
    expect(sessionStorage.getItem("someone.else")).toBe("not a draft");
  });

  test("an oversized draft is kept in memory but not mirrored", () => {
    setDraft("big", "small");
    const huge = "x".repeat(MAX_STORED_DRAFT_LENGTH + 1);
    setDraft("big", huge);
    expect(getDraft("big")).toBe(huge);
    expect(stored("big")).toBeNull();
  });

  test("the oldest drafts are dropped beyond the cap, never one that is on screen", async () => {
    setDraft("on-screen", "keep me");
    const Shown = () => <p>{useDraft("on-screen")[0]}</p>;
    const view = await dom.mount(<Shown />);
    for (let i = 0; i < MAX_DRAFTS + 5; i++) setDraft(`k${i}`, "v");
    expect(getDraft("k0")).toBeUndefined();
    expect(stored("k0")).toBeNull();
    expect(getDraft(`k${MAX_DRAFTS + 4}`)).toBe("v");
    expect(view.container.textContent).toBe("keep me");
  });

  test("works without storage, and when storage throws", () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage")!;
    try {
      Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: undefined });
      setDraft("a", "no storage");
      expect(getDraft("a")).toBe("no storage");
      Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new Error("denied"); } });
      setDraft("a", "denied");
      expect(getDraft("a")).toBe("denied");
      clearDraft("a");
    } finally {
      Object.defineProperty(globalThis, "sessionStorage", real);
    }
  });

  test("clearSentDraft keeps text edited since; moveDraft never overwrites", () => {
    setDraft("a", "sent, then edited");
    clearSentDraft("a", "sent");
    expect(getDraft("a")).toBe("sent, then edited");
    clearSentDraft("a", "sent, then edited");
    expect(getDraft("a")).toBeUndefined();

    setDraft("from", "text");
    moveDraft("from", "to");
    expect([getDraft("from"), getDraft("to")]).toEqual([undefined, "text"]);
    setDraft("from", "other");
    moveDraft("from", "to");
    expect([getDraft("from"), getDraft("to")]).toEqual(["other", "text"]);
  });
});

describe("useDraft / useFormDraft", () => {
  function Input({ draftKey, initial }: { draftKey?: string; initial?: string }) {
    const [value, setValue, clear] = useDraft(draftKey, initial);
    return <><input aria-label="Input" value={value} onChange={(e) => setValue(e.target.value)} />
      <button onClick={clear}>Clear</button><button onClick={() => setValue((prev) => `${prev}!`)}>Append</button></>;
  }

  test("server rendering shows the draft, without warnings", () => {
    setDraft("ssr", "typed earlier");
    expect(renderToStaticMarkup(<Input draftKey="ssr" />)).toContain('value="typed earlier"');
    expect(renderToStaticMarkup(<Input />)).toContain('value=""');
  });

  test("without a key it is local state, gone on unmount", async () => {
    let view = await dom.mount(<Input initial="start" />);
    await type(field(view.container, "Input"), "typed");
    await click(button(view.container, "Append"));
    expect(field(view.container, "Input").value).toBe("typed!");
    expect(sessionStorage.length).toBe(0);
    await view.unmount();
    view = await dom.mount(<Input initial="start" />);
    expect(field(view.container, "Input").value).toBe("start");
  });

  test("over a saved value: emptying the field sticks, typing it back drops the draft, and the saved value stays live", async () => {
    const view = await dom.mount(<Input draftKey="title" initial="Saved" />);
    const input = field(view.container, "Input");
    expect(input.value).toBe("Saved");
    await type(input, "");
    expect(input.value).toBe("");
    expect(getDraft("title")).toBe("");
    await type(input, "Saved");
    expect(getDraft("title")).toBeUndefined();
    await view.rerender(<Input draftKey="title" initial="Renamed elsewhere" />);
    expect(input.value).toBe("Renamed elsewhere");
    await click(button(view.container, "Append"));
    expect(input.value).toBe("Renamed elsewhere!");
    await click(button(view.container, "Clear"));
    expect(input.value).toBe("Renamed elsewhere");
  });

  test("a form draft survives unmounting, and no longer applies once the saved value changed", async () => {
    type Config = { name: string; tags: string[] };
    const Form = ({ saved }: { saved: Config }) => {
      const [value, setValue] = useFormDraft("form", saved);
      return <><input aria-label="Name" value={value.name} onChange={(e) => setValue((prev) => ({ ...prev, name: e.target.value }))} /><p>{value.tags.join()}</p></>;
    };
    let view = await dom.mount(<Form saved={{ name: "a", tags: ["x"] }} />);
    await type(field(view.container, "Name"), "ab");
    await view.unmount();
    view = await dom.mount(<Form saved={{ name: "a", tags: ["x"] }} />);
    expect(field(view.container, "Name").value).toBe("ab");
    expect(view.container.textContent).toBe("x");
    await view.rerender(<Form saved={{ name: "agent edit", tags: [] }} />);
    expect(field(view.container, "Name").value).toBe("agent edit");
    await view.rerender(<Form saved={{ name: "a", tags: ["x"] }} />);
    await type(field(view.container, "Name"), "a");
    expect(getDraft("form")).toBeUndefined();
  });
});

describe("Composer", () => {
  const PLACEHOLDER = "Message Helm…";
  const box = (root: ParentNode) => field(root, PLACEHOLDER);

  test("keeps its text across leaving and coming back, and per chat", async () => {
    const send = async () => {};
    let view = await dom.mount(<Composer placeholder={PLACEHOLDER} send={send} draftKey="chat-a" />);
    await type(box(view.container), "for A");
    await view.unmount();
    view = await dom.mount(<Composer placeholder={PLACEHOLDER} send={send} draftKey="chat-a" />);
    expect(box(view.container).value).toBe("for A");

    await view.rerender(<Composer placeholder={PLACEHOLDER} send={send} draftKey="chat-b" />);
    expect(box(view.container).value).toBe("");
    await type(box(view.container), "for B");
    await view.rerender(<Composer placeholder={PLACEHOLDER} send={send} draftKey="chat-a" />);
    expect(box(view.container).value).toBe("for A");
    await view.rerender(<Composer placeholder={PLACEHOLDER} send={send} draftKey="chat-b" />);
    expect(box(view.container).value).toBe("for B");
  });

  test("a starter prompt that arrives after mount becomes the draft", async () => {
    const view = await dom.mount(<Composer placeholder={PLACEHOLDER} send={async () => {}} draftKey="chat" seed={{ text: "stale", nonce: 1 }} />);
    expect(box(view.container).value).toBe("");
    await view.rerender(<Composer placeholder={PLACEHOLDER} send={async () => {}} draftKey="chat" seed={{ text: "What needs my attention?", nonce: 2 }} />);
    expect(box(view.container).value).toBe("What needs my attention?");
    expect(getDraft("chat")).toBe("What needs my attention?");
  });

  test("sending clears the draft; a failed send keeps it", async () => {
    let fail = true;
    const sent: string[] = [];
    const view = await dom.mount(<Composer placeholder={PLACEHOLDER} draftKey="chat" send={async (text) => { if (fail) throw new Error("offline"); sent.push(text); }} />);
    await type(box(view.container), " hello ");
    await press(box(view.container), "Enter");
    expect(box(view.container).value).toBe(" hello ");
    expect(getDraft("chat")).toBe(" hello ");
    fail = false;
    await press(box(view.container), "Enter");
    expect(sent).toEqual(["hello"]);
    expect(box(view.container).value).toBe("");
    expect(getDraft("chat")).toBeUndefined();
    expect(stored("chat")).toBeNull();
  });

  test("the draft that was sent is cleared even when the key changes, or the composer unmounts, mid-send", async () => {
    for (const leave of ["rekey", "unmount"] as const) {
      const request = deferred();
      const send = () => request.promise;
      const view = await dom.mount(<Composer placeholder={PLACEHOLDER} send={send} draftKey="composer:draft" />);
      await type(box(view.container), "first message");
      await press(box(view.container), "Enter");
      setDraft("composer:thread:new", "next thought");
      if (leave === "rekey") await view.rerender(<Composer placeholder={PLACEHOLDER} send={send} draftKey="composer:thread:new" />);
      else await view.unmount();
      await act(async () => request.resolve());
      expect(getDraft("composer:draft")).toBeUndefined();
      expect(getDraft("composer:thread:new")).toBe("next thought");
      await dom.cleanup();
    }
  });

  test("text typed after coming back during a slow send is not cleared with it", async () => {
    const request = deferred();
    let view = await dom.mount(<Composer placeholder={PLACEHOLDER} send={() => request.promise} draftKey="chat" />);
    await type(box(view.container), "slow one");
    await press(box(view.container), "Enter");
    await view.unmount();
    view = await dom.mount(<Composer placeholder={PLACEHOLDER} send={async () => {}} draftKey="chat" />);
    await type(box(view.container), "something new");
    await act(async () => request.resolve());
    expect(box(view.container).value).toBe("something new");
  });
});

describe("ChatPane", () => {
  const pane = (props: Partial<Parameters<typeof ChatPane>[0]>) => <ChatPane placeholder="Message" send={async () => {}} body={<div />} {...props} />;

  test("the Board task sheet and Chat share one draft for the same thread", async () => {
    const threadId = newId("thread") as ThreadId;
    const sheet = await dom.mount(pane({ threadId, composerKey: "task_1" }));
    await type(field(sheet.container, "Message"), "typed on the Board");
    await sheet.unmount();
    const chatView = await dom.mount(pane({ threadId, composerKey: threadId }));
    expect(field(chatView.container, "Message").value).toBe("typed on the Board");
  });

  test("keys: by thread, else by surface, else local", () => {
    expect(composerDraftKey("thr_1" as ThreadId, "task_1")).toBe("composer:thread:thr_1");
    expect(composerDraftKey(undefined, "draft")).toBe("composer:draft");
    expect(composerDraftKey(undefined, undefined)).toBeUndefined();
  });

  test("a first message that fails after its thread was created stays in the composer, under the thread", async () => {
    const threadId = newId("thread") as ThreadId;
    const request = deferred();
    const send = () => request.promise;
    const view = await dom.mount(pane({ composerKey: "task_1", send }));
    await type(field(view.container, "Message"), "brief");
    await press(field(view.container, "Message"), "Enter");
    await view.rerender(pane({ threadId, composerKey: "task_1", send }));
    expect(field(view.container, "Message").value).toBe("");
    await act(async () => request.reject(new Error("offline")));
    expect(field(view.container, "Message").value).toBe("brief");
    expect(getDraft("composer:task_1")).toBeUndefined();
    expect(getDraft(`composer:thread:${threadId}`)).toBe("brief");
  });
});

describe("views", () => {
  test("Board: Quick Add and the filter survive leaving; Quick Add clears once the task is created", async () => {
    const added: string[] = [];
    let fail = true;
    useHelmStore.setState({ roles: [role], ...fakeCall(), quickAdd: (async (text: string) => { if (fail) throw new Error("offline"); added.push(text); }) as unknown as HelmState["quickAdd"] });
    let view = await dom.mount(<BoardView addFocus={0} />);
    await type(field(view.container, "New task"), "Ship the thing");
    await type(field(view.container, "Filter tasks"), "payroll");
    await view.unmount();
    view = await dom.mount(<BoardView addFocus={0} />);
    expect(field(view.container, "New task").value).toBe("Ship the thing");
    expect(field(view.container, "Filter tasks").value).toBe("payroll");

    await press(field(view.container, "New task"), "Enter");
    expect(field(view.container, "New task").value).toBe("Ship the thing");
    fail = false;
    await press(field(view.container, "New task"), "Enter");
    expect(added).toEqual(["Ship the thing"]);
    expect(field(view.container, "New task").value).toBe("");
    expect(field(view.container, "Filter tasks").value).toBe("payroll");
  });

  test("Chat: the search box and each chat's message survive leaving and switching", async () => {
    const [a, b] = [chat("Alpha"), chat("Beta")];
    useHelmStore.setState({ roles: [role], threads: [a, b], threadId: a.id, section: "agents", ...fakeCall() });
    let view = await dom.mount(<AgentsView />);
    await click(view.container.querySelector<HTMLElement>("[data-all-chats-trigger]")!);
    await type(field(view.container, "Search chats and messages"), "a");
    await type(field(view.container, "Message Helm…"), "to Alpha");
    await act(async () => useHelmStore.getState().openThread(b.id));
    expect(field(view.container, "Message Helm…").value).toBe("");
    await type(field(view.container, "Message Helm…"), "to Beta");
    await view.unmount();
    view = await dom.mount(<AgentsView />);
    await click(view.container.querySelector<HTMLElement>("[data-all-chats-trigger]")!);
    expect(field(view.container, "Search chats and messages").value).toBe("a");
    expect(field(view.container, "Message Helm…").value).toBe("to Beta");
    await act(async () => useHelmStore.getState().openThread(a.id));
    expect(field(view.container, "Message Helm…").value).toBe("to Alpha");
    await view.unmount();
    // Asked for the unread list from another section: an old search must not hide it.
    useHelmStore.setState({ section: "board" });
    useHelmStore.getState().openChatList("unread");
    expect(getDraft("chats.search")).toBeUndefined();
  });

  test("Chat: starting a new chat clears its blank draft for the next one", async () => {
    const created = chat("New one");
    const { call, calls } = fakeCall({
      "threads.create": () => ({ thread: created }),
      "threads.send": ({ threadId, content }) => ({ message: { id: newId("message"), threadId, authorType: "user", authorId: "owner", content, toolCalls: [], attachments: [], createdAt: nowIso() } }),
    });
    useHelmStore.setState({ roles: [role], threads: [], section: "agents", chatDraft: true, call });
    const view = await dom.mount(<AgentsView />);
    await type(field(view.container, "Message Helm…"), "Plan the offsite");
    expect(getDraft("composer:draft")).toBe("Plan the offsite");
    await press(field(view.container, "Message Helm…"), "Enter");
    expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(1);
    expect(useHelmStore.getState().threadId).toBe(created.id);
    expect(field(view.container, "Message Helm…").value).toBe("");
    expect(getDraft("composer:draft")).toBeUndefined();
  });

  test("Memory: search and a new memory's text survive leaving; Cancel discards, Create clears", async () => {
    const matter = { id: "mtr_1", title: "Vendors", summary: "", events: [], associations: [], eventCount: 1, lockVersion: 0, firstOccurredAt: nowIso(), lastOccurredAt: nowIso(), createdAt: nowIso(), updatedAt: nowIso() };
    const { call } = fakeCall({ "memory.matters.create": () => ({ matter }) });
    useHelmStore.setState({ matters: [], call, loadMatters: async () => {} });
    let view = await dom.mount(<MemoryView />);
    await type(field(view.container, "Search memory"), "refunds");
    await click(button(view.container, "New memory"));
    await type(field(view.container, "Title"), "Vendors");
    await type(field(view.container, "Note"), "Paid on Fridays");
    await view.unmount();
    view = await dom.mount(<MemoryView />);
    expect(field(view.container, "Search memory").value).toBe("refunds");
    await click(button(view.container, "New memory"));
    expect([field(view.container, "Title").value, field(view.container, "Note").value]).toEqual(["Vendors", "Paid on Fridays"]);
    await click(button(view.container, "Create"));
    expect([getDraft("memory.title"), getDraft("memory.note")]).toEqual([undefined, undefined]);

    await click(button(view.container, "New memory"));
    expect(field(view.container, "Note").value).toBe("");
    await type(field(view.container, "Note"), "never mind");
    await click(button(view.container, "Cancel"));
    expect(getDraft("memory.note")).toBeUndefined();
  });

  test("Task sheet: an unsaved description reopens for its task; Cancel and Save clear it", async () => {
    const task = makeTask();
    const other = makeTask({ key: "T-532", description: "Another brief" });
    const { call, calls } = fakeCall({ "tasks.update": ({ patch }) => ({ task: { ...task, ...patch } }) });
    useHelmStore.setState({ roles: [role], tasks: [task, other], call, loadTask: async () => {} });
    const sheet = (id: TaskId) => <TaskDetailDrawer key={id} id={id} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />;
    const editor = (root: ParentNode) => root.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown description"]');
    const edit = (root: ParentNode) => click(button(root.querySelector("[data-task-description]")!, "Edit"));

    let view = await dom.mount(sheet(task.id));
    expect(editor(view.container)).toBeNull();
    await edit(view.container);
    await type(editor(view.container)!, "Better brief");
    await view.unmount();
    view = await dom.mount(sheet(other.id));
    expect(editor(view.container)).toBeNull();
    await view.unmount();
    view = await dom.mount(sheet(task.id));
    expect(editor(view.container)!.value).toBe("Better brief");
    await click(button(view.container, "Cancel"));
    expect(editor(view.container)).toBeNull();
    expect(getDraft(`task.desc.${task.id}`)).toBeUndefined();

    await edit(view.container);
    expect(editor(view.container)!.value).toBe("Original brief");
    await type(editor(view.container)!, "Final brief");
    await click(button(view.container, "Save"));
    expect(calls.find((c) => c.method === "tasks.update")?.params.patch).toEqual({ description: "Final brief" });
    expect(editor(view.container)).toBeNull();
    expect(getDraft(`task.desc.${task.id}`)).toBeUndefined();
  });

  test("Task sheet: an unsaved title reopens; Escape drops it", async () => {
    const task = makeTask();
    useHelmStore.setState({ roles: [role], tasks: [task], ...fakeCall() });
    const sheet = <TaskDetailDrawer id={task.id} onClose={() => {}} onNavigate={() => {}} canPrev={false} canNext={false} />;
    setDraft(`task.title.${task.id}`, "Fix payroll exports");
    const view = await dom.mount(sheet);
    expect(field(view.container, "Task title").value).toBe("Fix payroll exports");
    await press(field(view.container, "Task title"), "Escape");
    expect(view.container.querySelector('textarea[aria-label="Task title"]')).toBeNull();
    expect(getDraft(`task.title.${task.id}`)).toBeUndefined();
  });

  test("Habits: a half-written habit reopens its form; saving clears it", async () => {
    const habit = { id: newId("habit"), contextSummary: "Always include test output", createdAt: nowIso(), updatedAt: nowIso() } as unknown as UserHabit;
    const { call } = fakeCall({ "habits.list": () => ({ habits: [] }), "habits.upsert": () => ({ habit }) });
    useHelmStore.setState({ habits: [], call });
    let view = await dom.mount(<HabitsSettings />);
    await click(button(view.container, "New habit"));
    await type(field(view.container, "Habit"), "Always include test output");
    await view.unmount();
    view = await dom.mount(<HabitsSettings />);
    expect(field(view.container, "Habit").value).toBe("Always include test output");
    await click(button(view.container, "Add habit"));
    expect(view.container.querySelector("textarea")).toBeNull();
    expect(getDraft("settings.habits.new")).toBeUndefined();
  });
});

describe("settings and app editors", () => {
  const byPlaceholder = (root: ParentNode, text: string) => root.querySelector<HTMLInputElement>(`[placeholder^="${text}"]`)!;
  const everythingStored = () => Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.getItem(sessionStorage.key(i)!)).join("\n");

  test("T3 Code: unsaved guidance and connection fields survive leaving, the bearer token is never stored", async () => {
    const config = T3CodeConfig.parse({ delegationGuidance: "Old guidance" });
    const status = { connected: false, detectedServers: [], projects: [], environments: [] } as unknown as T3CodeStatus;
    let saved = config;
    const { call } = fakeCall({
      "integrations.t3_code.get": () => ({ config: saved, status }),
      "integrations.t3_code.set": ({ config: patch }) => ({ config: saved = { ...saved, ...patch }, status }),
    });
    useHelmStore.setState({ callSystem: call as unknown as HelmState["callSystem"] });
    const guidance = (root: ParentNode) => byPlaceholder(root, "e.g. Delegate anything");
    let view = await dom.mount(<T3CodeIntegrationPanel />);
    await type(guidance(view.container), "New guidance");
    await type(byPlaceholder(view.container, "http://100"), "https://t3.example.com/mcp");
    const auth = [...view.container.querySelectorAll("select")].find((node) => node.value === "oauth")!;
    await act(async () => { auth.value = "bearer"; auth.dispatchEvent(new Event("change", { bubbles: true })); });
    await type(byPlaceholder(view.container, "Stored in this pod"), "sekret-token");
    // Turning delegation on saves by itself; it must not drop the unsaved guidance.
    await click(view.container.querySelector<HTMLInputElement>('input[name="t3-enabled"]')!);
    expect(saved.enabled).toBe(true);
    expect(guidance(view.container).value).toBe("New guidance");
    expect(everythingStored()).toContain("t3.example.com");
    expect(everythingStored()).not.toContain("sekret-token");
    await view.unmount();

    view = await dom.mount(<T3CodeIntegrationPanel />);
    expect(guidance(view.container).value).toBe("New guidance");
    expect(byPlaceholder(view.container, "http://100").value).toBe("https://t3.example.com/mcp");
    expect(byPlaceholder(view.container, "Stored in this pod").value).toBe("");
    await click(button(view.container, "Save changes"));
    expect(saved.delegationGuidance).toBe("New guidance");
    expect(getDraft("settings.t3code")).toBeUndefined();
  });

  test("Skills: a new skill keeps its text and hand-typed slug; saving sends every field and clears them", async () => {
    let sent: unknown;
    useHelmStore.setState({ skills: [], loadSkills: async () => [], upsertSkill: (async (input: unknown) => { sent = input; }) as unknown as HelmState["upsertSkill"] });
    const named = (root: ParentNode, name: string) => root.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
    let view = await dom.mount(<SkillsSettings />);
    await click(button(view.container, "New skill"));
    await type(named(view.container, "title"), "Vendor payments");
    expect(named(view.container, "slug").value).toBe("vendor-payments");
    await type(named(view.container, "slug"), "pay");
    await type(named(view.container, "body"), "# Pay vendors");
    await view.unmount();
    view = await dom.mount(<SkillsSettings />);
    await click(button(view.container, "New skill"));
    expect(["title", "slug", "body"].map((name) => named(view.container, name).value)).toEqual(["Vendor payments", "pay", "# Pay vendors"]);
    await type(named(view.container, "description"), "When paying vendors");
    await click(button(view.container, "Create skill"));
    expect(sent).toEqual({ slug: "pay", title: "Vendor payments", description: "When paying vendors", body: "# Pay vendors", defaultEffort: null, scopeTools: null });
    expect(sessionStorage.length).toBe(0);
  });

  test("Dictation: a config refresh no longer wipes unsaved edits; saving clears them", async () => {
    let config = DictationConfig.parse({ model: "whisper-1" });
    const { call } = fakeCall({
      "dictation.get": () => ({ config, status: { providers: [] }, history: [] }),
      "dictation.set": ({ config: patch }) => ({ config: config = { ...config, ...patch }, status: { providers: [] } }),
    });
    useHelmStore.setState({ callSystem: call as unknown as HelmState["callSystem"] });
    const model = (root: ParentNode) => byPlaceholder(root, "Model override");
    let view = await dom.mount(<DictationSettings />);
    expect(model(view.container).value).toBe("whisper-1");
    await type(model(view.container), "whisper-2");
    await type(byPlaceholder(view.container, "Add names"), "Helm, Sarvam");
    await view.unmount();
    view = await dom.mount(<DictationSettings />);
    expect(model(view.container).value).toBe("whisper-2");
    expect(byPlaceholder(view.container, "Add names").value).toBe("Helm, Sarvam");
    await press(byPlaceholder(view.container, "Add names"), "Enter");
    expect(config.dictionary).toEqual(["Helm", "Sarvam"]);
    expect(byPlaceholder(view.container, "Add names").value).toBe("");
    await click(button(model(view.container).parentElement!, "Save"));
    expect(config.model).toBe("whisper-2");
    expect(sessionStorage.length).toBe(0);
  });

  test("Automations: unsaved code and test input survive leaving, until the source itself changes", async () => {
    const source = (code: string): AutomationSource => ({
      manifest: AutomationManifestSchema.parse({ id: "nightly", name: "Nightly", kind: "headless", triggers: [{ kind: "manual" }] }), code, repoPath: "",
    } as unknown as AutomationSource);
    const view = (tab: "code" | "overview", code = "export const run = 1;") => {
      const detail = { source: source(code), summary: { manifest: source(code).manifest, lastRunAt: null, lastRunStatus: null, recentNPlusOneCount: 0, recentErrorCount: 0 } };
      return dom.mount(<AutomationsWorkspace kind="headless" api={{} as HubAutomationsApi} initial={{ automations: [detail.summary], detail, tab } as never} />);
    };
    let page = await view("code");
    await type(field(page.container, "Code (run)"), "export const run = 2;");
    await page.unmount();
    page = await view("overview");
    await type(page.container.querySelector("textarea")!, '{"day":1}');
    await page.unmount();
    page = await view("overview");
    expect(page.container.querySelector("textarea")!.value).toBe('{"day":1}');
    await page.unmount();
    page = await view("code");
    expect(field(page.container, "Code (run)").value).toBe("export const run = 2;");
    await page.unmount();
    page = await view("code", "export const run = 'by an agent';");
    expect(field(page.container, "Code (run)").value).toBe("export const run = 'by an agent';");
  });
});
