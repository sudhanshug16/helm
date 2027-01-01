import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { chatPreview, draftChatTitle, earliestOwnerMessage, newId, type AgentRole, type Thread, type ThreadMessage } from "@helm/protocol";
import { applyEvent, useHelmStore } from "../store/useHelmStore";
import { AgentsView, chatPeriod, startDraftChat } from "../views/AgentsView";

const roleId = newId("agent");
const chat = (title: string, overrides: Partial<Thread> = {}): Thread => ({
  id: newId("thread"), roleId, title, kind: "side_chat", status: "active", autoArchiveOnTaskLand: false,
  unreadCount: 0, createdAt: "2026-12-08T09:00:00.000Z", updatedAt: "2026-12-08T09:00:00.000Z", ...overrides,
});

test("question labels distinguish repeated sources without exposing attached context", () => {
  expect(chatPreview({ thread: chat("Ask · Slack"), firstOwnerMessage: "Who replied?\n<helm_point_context>\nprivate\n</helm_point_context>" })).toMatchObject({ title: "Who replied?", source: "Slack" });
  expect(chatPreview({ thread: chat("Ask · Slack"), firstOwnerMessage: "Who replied?\n<helm_point_context>\nprivate" }).title).not.toContain("<helm_point_context>");
  expect(chatPreview({ thread: chat("Point & Ask · Slack", { firstQuestion: "Where is the invoice?" }), firstOwnerMessage: "Follow up" }).title).toBe("Where is the invoice?");
  expect(chatPreview({ thread: chat("Payroll"), firstOwnerMessage: "Original request" }).title).toBe("Payroll");
  expect(chatPeriod("2026-12-08T23:59:00", new Date("2026-12-09T00:01:00"))).toBe("Yesterday");
});

test("large chat histories start with 60 recent chats and hide archived and automatic work", () => {
  const state = useHelmStore.getInitialState();
  const original = { ...state };
  const main = chat("Main", { kind: "role_main" });
  const threads = Array.from({ length: 323 }, (_, i) => chat("Point & Ask · Slack", { firstQuestion: `Question number ${i}?` }));
  try {
    Object.assign(state, { roles: [{ id: roleId, name: "Builder", slug: "builder", kind: "permanent", modelConfig: { provider: "acp", model: "codex-5" } } as AgentRole], defaultRoleId: roleId,
      threads: [main, chat("Archived work", { status: "archived" }), chat("Hidden work", { handoff: { originRunId: newId("run"), skill: "general", effort: "high" } }), ...threads], chatHistoryOpen: true });
    const html = renderToStaticMarkup(<AgentsView />);
    for (const text of ["Search chats and messages", "Main chat", "Unread", "Archived", "Question number 0?", "Show more chats"]) expect(html).toContain(text);
    expect(html.match(/data-chat-row="/g)).toHaveLength(60);
    for (const text of ["Hidden work", "Archived work", "Question number 60?", "Point &amp; Ask · Slack"]) expect(html).not.toContain(text);
  } finally { Object.assign(state, original); }
});

test("opening a task thread without a matching roleId selects that thread instead of falling back to main", () => {
  const state = useHelmStore.getInitialState();
  const original = { ...state };
  const main = chat("Main", { kind: "role_main" });
  const unownedTask = chat("T-440: Live chat fix", { kind: "task_thread", roleId: undefined });
  const legacyRoleTask = chat("T-444: Legacy role task", { kind: "task_thread", roleId: newId("agent") });
  try {
    for (const target of [unownedTask, legacyRoleTask]) {
      Object.assign(state, {
        roles: [{ id: roleId, name: "Helm", slug: "helm", kind: "permanent", modelConfig: { provider: "acp", model: "codex-5" } } as AgentRole],
        defaultRoleId: roleId,
        threadId: target.id,
        threads: [main, unownedTask, legacyRoleTask],
      });
      const html = renderToStaticMarkup(<AgentsView />);
      expect(html).toContain(`<span class="truncate">${target.title}</span>`);
    }
  } finally { Object.assign(state, original); }
});

test("+ New chat opens a blank draft with the composer ready, never a title modal", () => {
  const state = useHelmStore.getInitialState();
  const original = { ...state };
  const main = chat("Main", { kind: "role_main" });
  const existing = chat("Payroll");
  try {
    Object.assign(state, { roles: [{ id: roleId, name: "Helm", slug: "helm", kind: "permanent", modelConfig: { provider: "acp", model: "codex-5" } } as AgentRole], defaultRoleId: roleId,
      threads: [main, existing], threadId: existing.id, openChatTabs: [existing.id], chatDraft: false });
    const before = renderToStaticMarkup(<AgentsView />);
    expect(before).toContain(`<span class="truncate">Payroll</span>`);

    // `+ New chat` flips the store into a blank draft.
    state.startNewChat();
    expect(useHelmStore.getState().chatDraft).toBe(true);
    Object.assign(state, { chatDraft: true, section: "agents" });
    const html = renderToStaticMarkup(<AgentsView />);
    expect(html).toContain("data-draft-chat");
    expect(html).toContain("Message Helm…");
    for (const text of ["Linked task", "role=\"dialog\"", "<dialog"]) expect(html).not.toContain(text);

    // Clicking any existing chat leaves the draft.
    state.openThread(existing.id);
    expect(useHelmStore.getState().chatDraft).toBe(false);
    state.startNewChat();
    state.openChat();
    expect(useHelmStore.getState().chatDraft).toBe(false);
  } finally {
    Object.assign(state, original);
    useHelmStore.setState({ chatDraft: false });
  }
});

test("the draft's first message creates the side chat titled from it and sends it right away", async () => {
  const state = useHelmStore.getInitialState();
  const original = { ...state };
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const created = chat("Why did the March payroll run fail?");
  const fake = (async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === "threads.create") return { thread: created };
    if (method === "threads.send") {
      const message: ThreadMessage = {
        id: newId("message"), threadId: created.id, authorType: "owner", authorId: "owner", authorName: "Owner",
        content: params.content as string, createdAt: "2026-12-08T09:00:01.000Z",
      } as ThreadMessage;
      return { message };
    }
    throw new Error(`unexpected ${method}`);
  }) as unknown as Parameters<typeof startDraftChat>[0];
  try {
    useHelmStore.setState({ threads: [], messages: {} });
    const typed = "  \nWhy did the March payroll run fail?\nSee the logs.";
    const withContext = `${typed}\n<helm_point_context>\ntab: payroll\n</helm_point_context>`;
    const thread = await startDraftChat(fake, typed, withContext);
    expect(thread.id).toBe(created.id);
    expect(calls.map((c) => c.method)).toEqual(["threads.create", "threads.send"]);
    expect(calls[0]!.params).toEqual({ kind: "side_chat", title: "Why did the March payroll run fail?" });
    expect(calls[1]!.params).toEqual({ threadId: created.id, content: withContext, wake: true, timezone: expect.any(String) });
    expect(useHelmStore.getState().threads.some((t) => t.id === created.id)).toBe(true);
    expect(useHelmStore.getState().messages[created.id]?.[0]?.content).toBe(withContext);
  } finally {
    Object.assign(state, original);
    useHelmStore.setState({ threads: original.threads, messages: original.messages });
  }
});

test("draft chat titles use the first line, drop attached context, and stay short", () => {
  expect(draftChatTitle("\n  Fix the login bug  \nmore detail")).toBe("Fix the login bug");
  expect(draftChatTitle("<helm_point_context>\nsecret\n</helm_point_context>")).toBe("New chat");
  expect(draftChatTitle("   ")).toBe("New chat");
  const long = draftChatTitle("Please investigate why the nightly export to the analytics warehouse keeps timing out on Tuesdays");
  expect(long.length).toBeLessThanOrEqual(60);
  expect(long.endsWith("…")).toBe(true);
});

const msg = (threadId: Thread["id"], content: string, createdAt: string, authorType: ThreadMessage["authorType"] = "owner"): ThreadMessage => ({
  id: newId("message") as ThreadMessage["id"], threadId, authorType, authorId: authorType, authorName: authorType, content,
  attachments: [], toolCalls: [], createdAt,
});

test("earliestOwnerMessage: the first question, whatever the order, never shifting as follow-ups arrive", () => {
  const thread = chat("Ask · pecker.skate-liberty.ts.net");
  const first = msg(thread.id, "Why is the build red?", "2026-12-08T09:00:00.000Z");
  const reply = msg(thread.id, "Looking…", "2026-12-08T09:00:05.000Z", "agent");
  // The store keeps messages newest-first (`upsert` prepends).
  let messages: ThreadMessage[] = [reply, first];
  expect(earliestOwnerMessage(messages)).toBe("Why is the build red?");
  for (const [i, text] of ["Can you fix it?", "Ship it", "Thanks"].entries()) {
    messages = [msg(thread.id, text, `2026-12-08T09:0${i + 1}:00.000Z`), ...messages];
    expect(earliestOwnerMessage(messages)).toBe("Why is the build red?");
    expect(chatPreview({ thread, firstOwnerMessage: earliestOwnerMessage(messages) }).title).toBe("Why is the build red?");
  }
  expect(earliestOwnerMessage([...messages].reverse())).toBe("Why is the build red?");
  expect(earliestOwnerMessage([reply])).toBeUndefined();
  expect(earliestOwnerMessage(undefined)).toBeUndefined();
});

test("chatPreview: a summarized title wins; generic titles use the first question without attached context", () => {
  const thread = chat("Ask · host");
  expect(chatPreview({ thread, firstOwnerMessage: "What changed?\n<helm_view_context>\nsecret page\n</helm_view_context>" })).toMatchObject({ title: "What changed?", source: "host" });
  expect(chatPreview({ thread, firstOwnerMessage: "<helm_view_context>\nx\n</helm_view_context>\nAfter the block <helm_point_context>pointed</helm_point_context>" }).title).toBe("After the block");
  // `thread.updated` with a real summary title replaces the question at once.
  const summarized = chatPreview({ thread: { ...thread, title: "Build failure triage" }, firstOwnerMessage: "What changed?" });
  expect(summarized.title).toBe("Build failure triage");
  expect(summarized.source).toBeUndefined();
});

test("store: thread.updated with a summarized title shows it immediately (firstQuestion kept)", () => {
  const thread = chat("Ask · host", { firstQuestion: "What changed?" });
  const state = { ...useHelmStore.getInitialState(), threads: [thread] };
  expect(chatPreview({ thread: state.threads[0]! }).title).toBe("What changed?");
  const { threads } = applyEvent(state, { type: "thread.updated", thread: { ...thread, title: "Build failure triage", firstQuestion: undefined } });
  expect(threads?.[0]?.firstQuestion).toBe("What changed?");
  expect(chatPreview({ thread: threads![0]! }).title).toBe("Build failure triage");
});

test("chatPreview: task_thread uses the live task title even when thread.title is stale", () => {
  const thread = chat("T-527: https://noscrubsgroup.slack.com/archives/C123/p999", { kind: "task_thread" });
  const taskPreview = chatPreview({ thread, task: { id: "tsk_1" as never, key: "T-527", title: "Fold L4: fix L4 ticket assignment" } });
  expect(taskPreview.title).toBe("T-527: Fold L4: fix L4 ticket assignment");
  expect(taskPreview.source).toBeUndefined();
  // Side chats linked to a task keep their own deliberate title, but generic placeholders adopt the task title.
  const side = chat("Link the user's PostHog profile", { kind: "side_chat" });
  const sidePreview = chatPreview({ thread: side, task: { id: "tsk_2" as never, key: "T-522", title: "Add market & PostHog link" } });
  expect(sidePreview.title).toBe("Link the user's PostHog profile");
  expect(sidePreview.source).toBeUndefined();
  const genericSide = chat("Point & Ask · Slack", { kind: "side_chat" });
  const genericPreview = chatPreview({ thread: genericSide, firstOwnerMessage: "check this out https://slack.example/p1", task: { id: "tsk_3" as never, key: "T-531", title: "Fix scrubber pay bug" } });
  expect(genericPreview.title).toBe("T-531: Fix scrubber pay bug");
  expect(genericPreview.source).toBeUndefined();
});
