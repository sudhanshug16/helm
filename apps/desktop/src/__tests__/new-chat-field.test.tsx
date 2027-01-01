/** New Chat's field is there before helmd answers, and a message sent in it waits for the connection. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type Attachment } from "@helm/protocol";
import { loadSection, PopoutShell } from "../components/PopoutShell";
import { addPendingAttachments, clearAllPendingAttachments, getPendingAttachments } from "../lib/attachments";
import { clearAllDrafts, getDraft, isSending } from "../lib/drafts";
import { HelmRpcError } from "../lib/helm-client";
import { parsePopoutKey } from "../lib/popout";
import { uploadWhenLive, useWaiting } from "../lib/when-live";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { button, click, field, installDom, press, type, type TestDom } from "./helpers/dom";

const initial: HelmState = { ...useHelmStore.getInitialState() };
const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const target = parsePopoutKey("section:agents")!, DRAFT = "composer:draft";

let sent: any[], calls: string[], uploads: string[], refuse: string | undefined;
async function helmd(method: string, params: any): Promise<any> {
  calls.push(method);
  if (method === "threads.create") return { thread: { id: params.id, roleId: role.id, title: params.title, kind: "side_chat", status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso() } };
  if (method === "threads.send") {
    if (refuse) throw new HelmRpcError("conflict", refuse);
    sent.push(params);
    return { message: { id: params.messageId, threadId: params.threadId, authorType: "owner", authorId: "owner", authorName: "Owner", content: params.content, attachments: params.attachments ?? [], toolCalls: [], createdAt: nowIso() } };
  }
  if (method === "threads.messages" || method === "runs.list" || method === "threads.list") return { items: [] };
  return new Promise(() => {});
}

let dom: TestDom, observer: PropertyDescriptor | undefined;
beforeAll(async () => {
  dom = await installDom();
  observer = Object.getOwnPropertyDescriptor(globalThis, "MutationObserver");
  Object.defineProperty(globalThis, "MutationObserver", { configurable: true, value: (window as any).MutationObserver });
  (window as any).happyDOM.setURL("http://localhost/app/?popout=section:agents&bare=1#new");
  await loadSection(target);
});
beforeEach(() => {
  [sent, calls, uploads, refuse] = [[], [], [], undefined];
  window.history.replaceState(null, "", "#new");
  useHelmStore.setState({
    mode: "connecting", section: "agents", popoutTarget: target, chatDraft: true, roles: [], threads: [], messages: {}, start: async () => {}, stop: () => {},
    call: helmd as unknown as HelmState["call"], callSystem: helmd as unknown as HelmState["callSystem"],
    uploadAttachment: async (file) => { uploads.push(file.name); return { id: "att_1", kind: "file", name: file.name, url: "/api/attachments/att_1" } as Attachment; },
  });
});
afterEach(async () => {
  await act(async () => useWaiting.getState().takeBack?.());
  await dom.cleanup();
  clearAllPendingAttachments();
  clearAllDrafts();
  useHelmStore.setState(initial, true);
});
afterAll(async () => {
  if (observer) Object.defineProperty(globalThis, "MutationObserver", observer); else delete (globalThis as any).MutationObserver;
  await dom.restore();
});

/** As the store does it: everything helmd knows arrives in one step, with a new session. */
const goLive = (roles = [role]) => act(async () => {
  useHelmStore.setState((state) => ({ mode: "live", session: state.session + 1, roles, issueCode: undefined, streamOnline: true }));
  await Bun.sleep(0);
});
async function until(what: string, check: () => unknown) {
  for (const end = Date.now() + 4000; !check();) { if (Date.now() > end) throw new Error(`never happened: ${what}`); await act(async () => { await Bun.sleep(10); }); }
}
const page = async () => (await dom.mount(<PopoutShell target={target} />)).container;
const box = (root: ParentNode) => field(root, "Message Helm…") as HTMLTextAreaElement;
const line = (root: ParentNode) => root.querySelector("[data-new-chat-line]")?.textContent;
const status = (root: ParentNode) => root.querySelector("[data-chat-pane] > [role=status]");
const send = async (root: ParentNode, text: string) => { await type(box(root), text); await press(box(root), "Enter"); };

test("the field is there before helmd answers, and stays the same field with its words, caret and focus", async () => {
  const root = await page(), before = box(root);
  expect(document.activeElement).toBe(before);
  expect(root.querySelector("[data-model-switcher]")).toBeNull();
  expect(document.title).toBe("New Chat");
  await type(before, "half a thought");
  before.setSelectionRange(4, 6);
  await goLive();
  expect(box(root)).toBe(before);
  expect([before.value, before.selectionStart, before.selectionEnd]).toEqual(["half a thought", 4, 6]);
  expect(document.activeElement).toBe(before);
  expect(root.querySelector("[data-model-switcher]")).not.toBeNull();
  expect(line(root)).toBeUndefined();
});

test("with helmd away: one line with Retry; a page that must sign in asks for the token", async () => {
  let tried = 0;
  const root = await page(), words = status(root)!;
  expect(words.textContent).toBe("");
  await act(async () => useHelmStore.setState({ mode: "offline", retryNow: () => { tried++; } }));
  expect(line(root)).toBe("Helm isn’t running.Retry");
  // Read out from an element that was there before its words, without the button.
  expect([status(root), words.textContent]).toEqual([words, "Helm isn’t running."]);
  expect(box(root).disabled).toBe(false);
  await click(button(root, "Retry"));
  expect(tried).toBe(1);
  for (const issueCode of ["unauthorized", "forbidden"]) {
    await act(async () => useHelmStore.setState({ issueCode }));
    expect(root.querySelector("textarea")).toBeNull();
    expect(root.textContent).toContain(issueCode === "unauthorized" ? "Sign in to this computer" : "Helm isn’t running on this computer");
  }
});

test("a chat's own page still waits for helmd", async () => {
  window.history.replaceState(null, "", "#thread=thr_1");
  const root = await page();
  expect(root.querySelector("textarea")).toBeNull();
  expect(root.querySelector("[data-popout-connecting]")).not.toBeNull();
});

test("a message sent early waits in the field, goes out once when the page is live, and its chat opens", async () => {
  const root = await page();
  await send(root, "plan the harvest");
  expect(line(root)).toBe("Waiting for Helm… Keep this page open.Take back");
  expect([box(root).value, box(root).disabled, calls]).toEqual(["plan the harvest", true, []]);
  await act(async () => useHelmStore.setState({ mode: "offline" }));
  expect(line(root)).toEndWith("Take backRetry");
  await act(async () => useHelmStore.setState({ mode: "connecting" }));
  await goLive();
  await until("the chat", () => useHelmStore.getState().threadId);
  expect(sent.map((message) => [message.content, message.threadId])).toEqual([["plan the harvest", useHelmStore.getState().threadId]]);
  expect([getDraft(DRAFT), isSending(DRAFT), useWaiting.getState().takeBack]).toEqual([undefined, false, undefined]);
});

test("taken back it is in the field with the cursor, and not sent when the page is live; changed, it goes out as it is then", async () => {
  const root = await page();
  await send(root, "never mind");
  await click(button(root, "Take back"));
  await until("the cursor", () => document.activeElement === box(root));
  expect([box(root).value, box(root).disabled, line(root), isSending(DRAFT)]).toEqual(["never mind", false, undefined, false]);
  expect(root.querySelector("[data-failed-send]")).toBeNull();
  await goLive();
  expect(calls).not.toContain("threads.create");
  await send(root, "do mind");
  await until("the message", () => sent.length);
  expect(sent.map((message) => message.content)).toEqual(["do mind"]);
});

test("a message whose field goes away is taken back: not sent unseen, nor beside a changed one", async () => {
  const root = await page();
  const go = (hash: string) => act(async () => { window.history.replaceState(null, "", hash); window.dispatchEvent(new Event("hashchange")); });
  await send(root, "first words");
  await go("#history");
  expect(useWaiting.getState().takeBack).toBeUndefined();
  await go("#new");
  expect([box(root).value, box(root).disabled, line(root)]).toEqual(["first words", false, undefined]);
  await press(box(root), "Enter");
  // Signing in with a token takes the page's place for a while.
  await act(async () => useHelmStore.setState({ mode: "offline", issueCode: "unauthorized" }));
  await act(async () => useHelmStore.setState({ mode: "connecting", issueCode: undefined }));
  expect([box(root).value, box(root).disabled, line(root)]).toEqual(["first words", false, undefined]);
  await send(root, "first words, better");
  await goLive();
  await until("the message", () => sent.length);
  expect(sent.map((message) => message.content)).toEqual(["first words, better"]);
});

test("words from the address bar wait as before, without a field that would ask for them again", async () => {
  window.history.replaceState(null, "", "#new&ask=buy%20milk");
  useHelmStore.setState({ chatDraft: false });
  const root = await page();
  expect(root.querySelector("textarea")).toBeNull();
  expect(root.querySelector("[data-popout-connecting]")).not.toBeNull();
  await goLive();
  await until("the words", () => root.querySelector("textarea")?.value === "buy milk");
  expect(sent).toEqual([]);
});

test("nothing is set up yet: the page asks for a model as before, and the words stay unsent", async () => {
  const root = await page();
  await send(root, "hello");
  await goLive([]);
  expect(root.textContent).toContain("Connect a model");
  expect([calls.includes("threads.create"), getDraft(DRAFT)]).toEqual([false, "hello"]);
  await act(async () => useHelmStore.setState({ roles: [role] }));
  expect([box(root).value, box(root).disabled]).toEqual(["hello", false]);
});

test("while it waits a starter prompt leaves the words alone; dictating is off until helmd can write it down", async () => {
  const root = await page(), mic = () => button(root, "Dictate message") as HTMLButtonElement;
  expect(mic().disabled).toBe(true);
  await send(root, "mine");
  await click(button(root, "Plan my week"));
  expect(box(root).value).toBe("mine");
  await click(button(root, "Take back"));
  await goLive();
  expect(mic().disabled).toBe(false);
});

test("a file added early is uploaded once the page is live, and goes with the message", async () => {
  const root = await page();
  await act(async () => addPendingAttachments(DRAFT, [new File(["x"], "notes.txt")], uploadWhenLive));
  expect([uploads, getPendingAttachments(DRAFT)[0]!.status]).toEqual([[], "uploading"]);
  await goLive();
  await until("the upload", () => getPendingAttachments(DRAFT)[0]!.status === "ready");
  await send(root, "read it");
  await until("the message", () => sent.length);
  expect([uploads, sent[0].attachments.map((item: Attachment) => item.name)]).toEqual([["notes.txt"], ["notes.txt"]]);
});

test("a refusal shows as before, with the words in the field", async () => {
  refuse = "This chat is closed.";
  const root = await page();
  await send(root, "hello");
  await goLive();
  await until("the error", () => root.querySelector("[data-failed-send]"));
  expect([root.querySelector("[data-failed-send]")!.textContent, getDraft(DRAFT) ?? box(root).value]).toEqual([expect.stringContaining(refuse), "hello"]);
});
