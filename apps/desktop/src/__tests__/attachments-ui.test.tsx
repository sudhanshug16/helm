import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type Attachment, type Task, type TaskId, type Thread, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { sendToAgent } from "../components/AgentDrawer";
import { ChatPane } from "../components/ChatPane";
import { MessageRow, ThreadMessages } from "../components/ThreadMessages";
import { Composer } from "../components/ui";
import {
  addPendingAttachments, clearAllPendingAttachments, filesFromClipboard, formatBytes, getPendingAttachments, isImageAttachment, MAX_ATTACHMENT_BYTES, movePendingAttachments, resolveAttachmentUrl,
} from "../lib/attachments";
import { draftChatTitle } from "../lib/chat-list";
import { clearAllDrafts, getDraft } from "../lib/drafts";
import { HelmClient } from "../lib/helm-client";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { AgentsView, sendChatMessage, startDraftChat } from "../views/AgentsView";
import { button, click, field, installDom, press, type, type TestDom } from "./helpers/dom";

const initial: HelmState = { ...useHelmStore.getInitialState() };
let dom: TestDom;
let calls: { method: string; params: any }[] = [];
let uploads: File[] = [];
/** Upload result by file name; the default stores the file. */
let onUpload: (file: File) => Promise<Attachment>;

const attachment = (name: string, mimeType: string, extra: Partial<Attachment> = {}): Attachment =>
  ({ id: `att_${name}`, kind: mimeType.startsWith("image/") ? "image" : "file", name, mimeType, url: `/api/attachments/att_${name.replace(/\W/g, "_")}`, sizeBytes: 2048, ...extra });
const png = (name = "shot.png") => new File(["png"], name, { type: "image/png" });
const pdf = (name = "report.pdf") => new File(["pdf!"], name, { type: "application/pdf" });

const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const thread: Thread = {
  id: newId("thread") as ThreadId, roleId: role.id, title: "Chat", kind: "side_chat", status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
};
const message = (extra: Partial<ThreadMessage> = {}): ThreadMessage => ({
  id: newId("message") as ThreadMessage["id"], threadId: thread.id, authorType: "owner", authorId: "owner", authorName: "Owner", content: "", attachments: [], toolCalls: [], createdAt: nowIso(), ...extra,
});

beforeAll(async () => { dom = await installDom(); });
beforeEach(() => {
  calls = [];
  uploads = [];
  onUpload = async (file) => attachment(file.name, file.type);
  const call = async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === "threads.send") return { message: message({ threadId: params.threadId, content: params.content, attachments: params.attachments ?? [] }) };
    if (method === "threads.create") return { thread: { ...thread, id: newId("thread"), title: params.title } };
    if (method === "threads.list") return { items: [thread] };
    if (method === "run.dispatch") return { runId: newId("run"), threadId: thread.id };
    return new Promise(() => {});
  };
  useHelmStore.setState({
    call: call as unknown as HelmState["call"], callSystem: call as unknown as HelmState["callSystem"],
    uploadAttachment: async (file: File) => { uploads.push(file); return onUpload(file); },
    origin: "http://pod.test:4242", roles: [role], threads: [thread], messages: { [thread.id]: [] },
  });
});
afterEach(async () => {
  await dom.cleanup();
  clearAllPendingAttachments();
  clearAllDrafts();
  sessionStorage.clear();
  useHelmStore.setState(initial, true);
});
afterAll(() => dom.restore());

const sent = () => calls.filter((c) => c.method === "threads.send").map((c) => c.params);
const pane = (extra: Partial<Parameters<typeof ChatPane>[0]> = {}) => <ChatPane threadId={thread.id} role={role}
  send={(content, opts) => sendChatMessage(useHelmStore.getState().call, thread.id, content, opts)} {...extra} />;
const pendingOf = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>("[data-pending-attachment]")].map((node) => node.dataset.pendingAttachment);
const sendButton = (root: ParentNode) => root.querySelector<HTMLButtonElement>("button[type=submit]")!;

/** Dispatch an event carrying `data` the way browsers do (`clipboardData` / `dataTransfer`). */
async function fire(node: Element, name: string, data: Record<string, unknown>) {
  const event = new Event(name, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries(data)) Object.defineProperty(event, key, { value });
  await act(async () => { node.dispatchEvent(event); });
  return event;
}
const clipboard = (files: File[], text = "") => ({
  clipboardData: { items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })), files, getData: (kind: string) => (kind === "text/plain" ? text : "") },
});
const dragged = (files: File[], types = ["Files"]) => ({ dataTransfer: { types, files, dropEffect: "none" } });
async function pick(root: ParentNode, files: File[]) {
  const input = root.querySelector<HTMLInputElement>("[data-attach-input]")!;
  Object.defineProperty(input, "files", { configurable: true, value: files });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
}

describe("attachment helpers", () => {
  test("formatBytes and isImageAttachment", () => {
    expect([formatBytes(), formatBytes(0), formatBytes(812), formatBytes(48 * 1024), formatBytes(3.25 * 1024 * 1024)]).toEqual(["", "0 B", "812 B", "48 KB", "3.3 MB"]);
    expect(isImageAttachment({ kind: "file", name: "a.png", mimeType: "image/png" })).toBe(true);
    expect(isImageAttachment({ kind: "image", name: "a", mimeType: "application/pdf" })).toBe(false);
    expect(isImageAttachment({ kind: "screenshot", name: "a" })).toBe(true);
    expect(isImageAttachment({ kind: "file", name: "photo.JPG" })).toBe(true);
    expect(isImageAttachment({ kind: "file", name: "a.pdf" })).toBe(false);
  });

  test("resolveAttachmentUrl adds the pod and its token to pod paths only", () => {
    const origin = "http://100.64.0.1:4242";
    expect(resolveAttachmentUrl("/api/attachments/att_1", origin)).toBe(`${origin}/api/attachments/att_1`);
    expect(resolveAttachmentUrl("/api/attachments/att_1", origin, "a b&c")).toBe(`${origin}/api/attachments/att_1?token=a%20b%26c`);
    expect(resolveAttachmentUrl("https://example.com/a.png", origin, "secret")).toBe("https://example.com/a.png");
    expect(resolveAttachmentUrl("data:image/png;base64,AAAA", origin, "secret")).toBe("data:image/png;base64,AAAA");
    for (const url of [undefined, "", "javascript:alert(1)", "file:///etc/passwd", "//evil.example/x", "/api/attachments/../rpc", "/api/rpc", "http://"]) {
      expect(resolveAttachmentUrl(url, origin, "secret")).toBeUndefined();
    }
  });

  test("pasted screenshots get a name; real file names stay", () => {
    const at = new Date(2026, 11, 22, 9, 5, 7);
    const names = (files: File[]) => filesFromClipboard(clipboard(files).clipboardData as never, at).map((file) => file.name);
    expect(names([png("image.png")])).toEqual(["pasted-image-090507.png"]);
    expect(names([png(""), new File(["j"], "", { type: "image/jpeg" })])).toEqual(["pasted-image-090507.png", "pasted-image-090507-2.jpg"]);
    expect(names([png("diagram.png"), pdf()])).toEqual(["diagram.png", "report.pdf"]);
    expect(filesFromClipboard({ items: [] as never, files: [pdf()] as never }).map((file) => file.name)).toEqual(["report.pdf"]);
    expect(filesFromClipboard(null)).toEqual([]);
  });

  test("a chat started from files alone is named after the first", () => {
    expect(draftChatTitle("", undefined, [{ name: "screenshot.png" }])).toBe("screenshot.png");
    expect(draftChatTitle("Look at this", undefined, [{ name: "screenshot.png" }])).toBe("Look at this");
    expect(draftChatTitle("", undefined, [{ name: " " }])).toBe("New chat");
  });

  test("HelmClient.uploadAttachment posts the file with the token and explains failures", async () => {
    let request: { url: string; init: RequestInit } | undefined;
    const client = (response: Response) => new HelmClient("http://pod.test:4242", async (url, init) => { request = { url, init }; return response; }, "tok");
    const stored = attachment("shot.png", "image/png");
    expect(await client(Response.json({ attachment: stored }, { status: 201 })).uploadAttachment(png())).toEqual(stored);
    expect(request!.url).toBe("http://pod.test:4242/api/attachments/upload");
    expect(request!.init.headers).toEqual({ authorization: "Bearer tok" });
    expect(((request!.init.body as FormData).get("file") as File).name).toBe("shot.png");
    await expect(client(Response.json({ error: "File is too large" }, { status: 413 })).uploadAttachment(png())).rejects.toThrow("File is too large");
    await expect(client(new Response("nope", { status: 404 })).uploadAttachment(png())).rejects.toThrow(/Update Helm/);
    await expect(client(Response.json({ error: "unauthorized" }, { status: 401 })).uploadAttachment(png())).rejects.toThrow(/token was rejected/);
  });
});

describe("composer attachments", () => {
  test("picking files shows them, uploads them and sends them with the text", async () => {
    const { container } = await dom.mount(pane());
    let opened = 0;
    container.querySelector<HTMLInputElement>("[data-attach-input]")!.click = () => { opened++; };
    await click(button(container, "Attach files"));
    expect(opened).toBe(1);
    await pick(container, [png(), pdf()]);
    expect(uploads.map((file) => file.name)).toEqual(["shot.png", "report.pdf"]);
    expect(pendingOf(container)).toEqual(["ready", "ready"]);
    expect(container.querySelector<HTMLImageElement>("[data-pending-attachments] img")!.src).toStartWith("blob:");
    expect(container.querySelector("[data-pending-attachments]")!.textContent).toContain("report.pdf4 B");

    await type(field(container, "Message Helm…"), "compare these");
    await press(field(container, "Message Helm…"), "Enter");
    expect(sent()).toEqual([{ threadId: thread.id, content: "compare these", wake: true, attachments: [attachment("shot.png", "image/png"), attachment("report.pdf", "application/pdf")] }]);
    expect(pendingOf(container)).toEqual([]);
    expect(field(container, "Message Helm…").value).toBe("");
  });

  test("pasting a screenshot attaches it; the message can be sent without text", async () => {
    const { container } = await dom.mount(pane());
    expect(sendButton(container).disabled).toBe(true);
    const event = await fire(field(container, "Message Helm…"), "paste", clipboard([png("image.png")]));
    expect(event.defaultPrevented).toBe(true);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.name).toMatch(/^pasted-image-\d{6}\.png$/);
    expect(sendButton(container).disabled).toBe(false);
    await click(sendButton(container));
    expect(sent()).toMatchObject([{ content: "", attachments: [{ mimeType: "image/png" }] }]);
  });

  test("plain text pastes normally, also next to an image", async () => {
    const { container } = await dom.mount(pane());
    const input = field(container, "Message Helm…");
    expect((await fire(input, "paste", clipboard([], "hello"))).defaultPrevented).toBe(false);
    expect(uploads).toHaveLength(0);
    expect((await fire(input, "paste", clipboard([png()], "hello"))).defaultPrevented).toBe(false);
    expect(uploads).toHaveLength(1);
  });

  test("dropping files anywhere on the chat attaches them once", async () => {
    const { container } = await dom.mount(pane());
    const root = container.querySelector("[data-chat-pane]")!;
    await fire(root, "dragover", dragged([], ["text/plain"]));
    expect(container.querySelector("[data-drop-overlay]")).toBeNull();
    expect((await fire(root, "dragover", dragged([]))).defaultPrevented).toBe(true);
    expect(container.querySelector("[data-drop-overlay]")?.textContent).toContain("Drop files to attach");
    await fire(root, "dragleave", { relatedTarget: field(container, "Message Helm…") });
    expect(container.querySelector("[data-drop-overlay]")).not.toBeNull();
    await fire(root, "dragleave", { relatedTarget: null });
    expect(container.querySelector("[data-drop-overlay]")).toBeNull();

    await fire(root, "dragover", dragged([]));
    expect((await fire(field(container, "Message Helm…"), "drop", dragged([pdf()]))).defaultPrevented).toBe(true);
    expect(uploads.map((file) => file.name)).toEqual(["report.pdf"]);
    expect(container.querySelector("[data-drop-overlay]")).toBeNull();
    // Beside the chat the file must not replace the app.
    expect((await fire(document.body, "drop", dragged([pdf()]))).defaultPrevented).toBe(true);
    expect(uploads).toHaveLength(1);
  });

  test("an archived chat takes no files", async () => {
    const { container } = await dom.mount(pane({ archived: true }));
    expect(button(container, "Attach files").disabled).toBe(true);
    await fire(container.querySelector("[data-chat-pane]")!, "drop", dragged([pdf()]));
    await fire(container.querySelector("form")!, "paste", clipboard([png()]));
    expect(uploads).toHaveLength(0);
  });

  test("sending waits for uploads; a failed one can be retried or removed, and is never sent", async () => {
    let finish!: (value: Attachment) => void;
    onUpload = (file) => file.name === "bad.png" ? Promise.reject(new Error("disk full")) : new Promise((resolve) => { finish = resolve; });
    const { container } = await dom.mount(pane());
    await type(field(container, "Message Helm…"), "hi");
    await pick(container, [png(), png("bad.png")]);
    expect(pendingOf(container)).toEqual(["uploading", "error"]);
    expect(container.querySelector('[aria-label="Uploading shot.png"]')).not.toBeNull();
    expect(sendButton(container).disabled).toBe(true);
    await press(field(container, "Message Helm…"), "Enter");
    expect(sent()).toHaveLength(0);
    await act(async () => finish(attachment("shot.png", "image/png")));
    expect(sendButton(container).disabled).toBe(false);

    expect(button(container, "Retry bad.png").title).toContain("disk full");
    onUpload = async (file) => attachment(file.name, file.type);
    await click(button(container, "Retry bad.png"));
    expect(pendingOf(container)).toEqual(["ready", "ready"]);
    await click(button(container, "Remove shot.png"));
    await click(sendButton(container));
    expect(sent()[0].attachments.map((item: Attachment) => item.name)).toEqual(["bad.png"]);
  });

  test("a file over the limit fails without an upload", () => {
    addPendingAttachments("k", [{ name: "huge.zip", type: "application/zip", size: MAX_ATTACHMENT_BYTES + 1 } as File], async (file) => { uploads.push(file); return attachment("x", "y/z"); });
    expect(getPendingAttachments("k")[0]).toMatchObject({ status: "error", error: "Too large: files can be at most 25.0 MB" });
    expect(uploads).toHaveLength(0);
  });

  test("text and files stay when sending fails", async () => {
    const { container } = await dom.mount(pane({ send: () => Promise.reject(new Error("offline")) }));
    await type(field(container, "Message Helm…"), "hi");
    await pick(container, [png()]);
    await click(sendButton(container));
    expect(pendingOf(container)).toEqual(["ready"]);
    expect(field(container, "Message Helm…").value).toBe("hi");
  });

  test("files survive leaving the chat, finish uploading meanwhile, and stay with their chat", async () => {
    let finish!: (value: Attachment) => void;
    onUpload = () => new Promise((resolve) => { finish = resolve; });
    const view = await dom.mount(pane());
    await pick(view.container, [png()]);
    await view.unmount();
    await act(async () => finish(attachment("shot.png", "image/png")));
    const other = await dom.mount(pane({ threadId: newId("thread") as ThreadId }));
    expect(pendingOf(other.container)).toEqual([]);
    await other.unmount();
    const back = await dom.mount(pane());
    expect(pendingOf(back.container)).toEqual(["ready"]);
    await click(sendButton(back.container));
    expect(sent()[0].attachments).toHaveLength(1);
  });

  test("an upload finds its draft after it moved to another key", async () => {
    let finish!: (value: Attachment) => void;
    addPendingAttachments("from", [png()], () => new Promise((resolve) => { finish = resolve; }));
    await Promise.resolve();
    movePendingAttachments("from", "to");
    finish(attachment("shot.png", "image/png"));
    await Bun.sleep(0);
    expect(getPendingAttachments("from")).toEqual([]);
    expect(getPendingAttachments("to")[0]).toMatchObject({ status: "ready" });
  });

  test("while Helm runs, files steer or queue with the message; plain sends keep their exact shape", async () => {
    const got: unknown[][] = [];
    const { container, rerender } = await dom.mount(<Composer placeholder="Say" running uploadFile={(file) => useHelmStore.getState().uploadAttachment(file)} send={async (...args) => { got.push(args); }} />);
    await fire(container.querySelector("form")!, "drop", dragged([png()]));
    await click(sendButton(container));
    expect(got[0]).toEqual(["", { delivery: "steer", attachments: [attachment("shot.png", "image/png")] }]);
    expect(pendingOf(container)).toEqual([]);
    await rerender(<Composer placeholder="Say" send={async (...args) => { got.push(args); }} />);
    expect(container.querySelector("[data-attach-input]")).toBeNull();
    await type(field(container, "Say"), "hi");
    await click(sendButton(container));
    expect(got[1]).toEqual(["hi"]);
  });
});

describe("every chat surface forwards attachments", () => {
  const files = [attachment("shot.png", "image/png")];
  test("open chat, ⌘J, tasks and first messages; the key is left out without files", async () => {
    const { call } = useHelmStore.getState();
    await sendChatMessage(call, thread.id, "", { attachments: files });
    await sendChatMessage(call, thread.id, "hi", { attachments: [] });
    await sendToAgent(role.id, thread.id, "", { attachments: files, delivery: "followup" });
    await useHelmStore.getState().sendTaskMessage({ id: newId("task") as TaskId, threadId: thread.id, title: "T" } as Task, "", { attachments: files });
    await startDraftChat(call, "", "", files);
    expect(sent().map(({ threadId: _id, ...rest }) => rest)).toEqual([
      { content: "", wake: true, attachments: files },
      { content: "hi", wake: true },
      { content: "", wake: true, delivery: "followup", attachments: files },
      { content: "", wake: true, attachments: files },
      { content: "", wake: true, attachments: files },
    ]);
    expect(calls.find((c) => c.method === "threads.create")!.params.title).toBe("shot.png");
    await sendToAgent(role.id, undefined, "", { attachments: files });
    expect(calls.find((c) => c.method === "run.dispatch")!.params).toEqual({ agent: role.id, content: "", attachments: files });
  });

  test("a new chat starts from a dropped file", async () => {
    const view = await dom.mount(<AgentsView />);
    await click(button(view.container, "New chat"));
    await fire(view.container.querySelector("[data-chat-pane]")!, "drop", dragged([png()]));
    await click(sendButton(view.container));
    expect(calls.find((c) => c.method === "threads.create")!.params).toEqual({ kind: "side_chat", title: "shot.png" });
    expect(sent()[0]).toMatchObject({ content: "", attachments: files });
    expect(pendingOf(view.container)).toEqual([]);
    expect(getDraft("composer:draft")).toBeUndefined();
  });
});

describe("attachments in the transcript", () => {
  test("images are thumbnails that open full size, other files are chips, and there is no empty bubble", async () => {
    useHelmStore.setState({
      podConfig: { ...initial.podConfig, meshToken: "mesh tok" },
      messages: { [thread.id]: [message({ attachments: [attachment("shot.png", "image/png"), attachment("report.pdf", "application/pdf")] })] },
    });
    const { container } = await dom.mount(<ThreadMessages threadId={thread.id} />);
    expect(container.querySelector("[data-owner-bubble]")).toBeNull();
    expect(container.querySelector('[aria-label="Copy message"]')).toBeNull();
    const image = container.querySelector<HTMLImageElement>("[data-attachment-image] img")!;
    expect(image.getAttribute("src")).toBe("http://pod.test:4242/api/attachments/att_shot_png?token=mesh%20tok");
    expect(container.querySelector("[data-attachment-file]")!.textContent).toBe("report.pdf2 KB");

    await click(button(container, "Open shot.png"));
    const dialog = container.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector("h2")!.textContent).toBe("shot.png");
    expect(dialog.querySelector("img")!.getAttribute("src")).toBe(image.getAttribute("src"));
    await act(async () => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(container.querySelector("dialog")).toBeNull();
  });

  test("a chip downloads with the bearer token; an image that fails to load becomes a chip", async () => {
    useHelmStore.setState({ podConfig: { ...initial.podConfig, meshToken: "tok" } });
    const { container } = await dom.mount(<MessageRow focused={false} message={message({ content: "see", attachments: [attachment("shot.png", "image/png")] })} />);
    expect(container.querySelector("[data-owner-bubble]")).not.toBeNull();
    await act(async () => { container.querySelector("[data-attachment-image] img")!.dispatchEvent(new Event("error")); });
    expect(container.querySelector("[data-attachment-image]")).toBeNull();

    const realFetch = globalThis.fetch;
    const fetched: unknown[][] = [];
    const saved: string[] = [];
    const onClick = (event: globalThis.Event) => { const link = (event.target as Element).closest("a"); if (link) { event.preventDefault(); saved.push(link.download); } };
    document.addEventListener("click", onClick);
    globalThis.fetch = (async (...args: unknown[]) => { fetched.push(args); return new Response("png"); }) as unknown as typeof fetch;
    try {
      await click(button(container, "Download shot.png"));
      await act(async () => { await Bun.sleep(5); });
    } finally {
      globalThis.fetch = realFetch;
      document.removeEventListener("click", onClick);
    }
    expect(fetched).toEqual([["http://pod.test:4242/api/attachments/att_shot_png", { headers: { authorization: "Bearer tok" } }]]);
    expect(saved).toEqual(["shot.png"]);
  });

  test("a local screenshot path is listed but never loaded", async () => {
    const { container } = await dom.mount(<MessageRow focused={false} message={message({ attachments: [attachment("a.png", "image/png", { kind: "screenshot", url: "file:///tmp/a.png" })] })} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector<HTMLButtonElement>("[data-attachment-file]")!.disabled).toBe(true);
  });
});
