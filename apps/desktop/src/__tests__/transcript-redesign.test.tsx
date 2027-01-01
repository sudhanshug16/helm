import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  collapseToolSteps, groupMessageParts, helmAgentTemplate, isRoutineToolGroup, newId, nowIso,
  type AgentId, type AgentRole, type AgentRun, type MessageId, type Project, type ProjectId,
  type SecretRequest, type T3CodeWatch, type Thread, type ThreadId, type ThreadMessage, type ToolCall,
} from "@helm/protocol";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { BackgroundWork } from "../components/BackgroundWork";
import {
  LIVE_TOOL_STEP_WINDOW, ToolGroup, Transcript,
} from "../components/chat";
import { minimapExcerpt, minimapPreview } from "../components/TimelineMinimap";
import type { ComposerQuote } from "../lib/composer-quotes";
import { useDeveloperMode } from "../lib/dev-mode";
import { isMac } from "../lib/presentation";
import { useHelmStore } from "../store/useHelmStore";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => {
  await dom.cleanup();
  window.getSelection()?.removeAllRanges();
  useDeveloperMode.getState().resetForTests();
});
afterAll(() => dom.restore());

const { renderState } = storeHarness();

const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const threadId = "thr_01TRANSCRIPTREDESIGN00000" as ThreadId;
const mainThread: Thread = {
  id: threadId, roleId: role.id, kind: "role_main", title: "Main", status: "active",
  autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
};

function toolCall(id: string, overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id,
    tool: overrides.tool ?? "read_file",
    input: overrides.input ?? { path: `src/${id}.ts` },
    status: overrides.status ?? "succeeded",
    startedAt: overrides.startedAt ?? "2026-12-25T10:00:00.000Z",
    finishedAt: overrides.finishedAt ?? (overrides.status === "running" || overrides.status === "pending" ? undefined : "2026-12-25T10:00:01.000Z"),
    ...overrides,
  };
}

function msg(index: number, overrides: Partial<ThreadMessage> = {}): ThreadMessage {
  return {
    id: `msg_01TRANSCRIPT000000000000${String(index).padStart(2, "0")}` as MessageId,
    threadId,
    authorType: overrides.authorType ?? (index % 2 === 1 ? "owner" : "agent"),
    authorId: overrides.authorId ?? (index % 2 === 1 ? "owner" : role.id),
    authorName: overrides.authorName ?? (index % 2 === 1 ? "Owner" : "Helm"),
    content: overrides.content ?? `Message number ${index}`,
    attachments: overrides.attachments ?? [],
    toolCalls: overrides.toolCalls ?? [],
    createdAt: overrides.createdAt ?? new Date(Date.UTC(2026, 11, 25, 10, 0, index)).toISOString(),
    ...overrides,
  };
}

const fire = (node: EventTarget, event: Event) => act(async () => { node.dispatchEvent(event); });

async function selectText(node: Node, start: number, end: number) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  await act(async () => {
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
  });
  await fire(document, new Event("selectionchange"));
}

describe("Capped Auto-Open Live WorkLog + ×N dedup", () => {
  const liveGroup = (calls: ToolCall[]) => {
    const blocks = groupMessageParts("live", calls.map((c) => ({ kind: "tool" as const, call: c })), { live: true });
    return (blocks[0] as Extract<(typeof blocks)[number], { kind: "tools" }>).group;
  };
  test("LIVE_TOOL_STEP_WINDOW is 6 and collapseToolSteps only merges consecutive succeeded identical calls", () => {
    expect(LIVE_TOOL_STEP_WINDOW).toBe(6);
    expect(collapseToolSteps([])).toEqual([]);

    const c1 = toolCall("c1", { tool: "grep", input: { query: "TODO", path: "src/" } });
    const c2 = toolCall("c2", { tool: "grep", input: { query: "TODO", path: "src/" } });
    const c3 = toolCall("c3", { tool: "grep", input: { query: "TODO", path: "src/" } });
    const c4 = toolCall("c4", { tool: "grep", input: { query: "FIXME", path: "src/" } });
    const c5 = toolCall("c5", { tool: "grep", input: { query: "TODO", path: "src/" } });
    const collapsed = collapseToolSteps([c1, c2, c3, c4, c5]);
    expect(collapsed).toMatchObject([
      { call: c3, calls: [c1, c2, c3], count: 3 },
      { call: c4, calls: [c4], count: 1 },
      { call: c5, calls: [c5], count: 1 },
    ]);

    // Different files sharing a >60-char prefix MUST NEVER be falsely collapsed into ×N!
    const longPrefix = "/Users/sudhanshug16/.gemini/antigravity-cli/mcp/helm/";
    const r1 = toolCall("r1", { tool: "acp.read", input: { title: `File ${longPrefix}helm_task_get.json`, input: { Path: `${longPrefix}helm_task_get.json` } } });
    const r2 = toolCall("r2", { tool: "acp.read", input: { title: `File ${longPrefix}helm_task_list.json`, input: { Path: `${longPrefix}helm_task_list.json` } } });
    const r3 = toolCall("r3", { tool: "acp.read", input: { title: `File ${longPrefix}helm_project_list.json`, input: { Path: `${longPrefix}helm_project_list.json` } } });
    expect(collapseToolSteps([r1, r2, r3])).toMatchObject([
      { call: r1, calls: [r1], count: 1 },
      { call: r2, calls: [r2], count: 1 },
      { call: r3, calls: [r3], count: 1 },
    ]);

    // Truncated inputLine (omitted input ending with "…") is never collapsed either.
    const t1 = toolCall("t1", { tool: "acp.read", input: null, omitted: ["input"], inputLine: "title: File Users/sudhanshug16/.gemini/antigravity-cli/mcp/…" });
    const t2 = toolCall("t2", { tool: "acp.read", input: null, omitted: ["input"], inputLine: "title: File Users/sudhanshug16/.gemini/antigravity-cli/mcp/…" });
    expect(collapseToolSteps([t1, t2])).toMatchObject([
      { call: t1, calls: [t1], count: 1 },
      { call: t2, calls: [t2], count: 1 },
    ]);

    // Never collapse running, pending, blocked, or failed calls even when identical.
    for (const status of ["running", "pending", "blocked", "failed"] as const) {
      const a = toolCall("a", { tool: "run", input: { cmd: "test" }, status });
      const b = toolCall("b", { tool: "run", input: { cmd: "test" }, status });
      expect(collapseToolSteps([a, b])).toMatchObject([{ call: a, calls: [a], count: 1 }, { call: b, calls: [b], count: 1 }]);
    }

    // Succeeded followed by running of the same call stay separate.
    const ok = toolCall("ok", { tool: "run", input: { cmd: "test" }, status: "succeeded" });
    const live = toolCall("live", { tool: "run", input: { cmd: "test" }, status: "running" });
    expect(collapseToolSteps([ok, live])).toMatchObject([{ call: ok, calls: [ok], count: 1 }, { call: live, calls: [live], count: 1 }]);
  });

  test("expanding a genuinely repeated ×N step shows every individual call (#1..#N) with its own output", async () => {
    const calls: ToolCall[] = [
      toolCall("p1", { tool: "bash", input: { command: "git status" }, output: "first output", startedAt: "2026-12-25T11:18:01.000Z" }),
      toolCall("p2", { tool: "bash", input: { command: "git status" }, output: "second output", startedAt: "2026-12-25T11:18:03.000Z" }),
      toolCall("p3", { tool: "bash", input: { command: "git status" }, output: "third output", startedAt: "2026-12-25T11:18:05.000Z" }),
    ];
    const { container } = await dom.mount(<ToolGroup group={liveGroup(calls)} />);
    const rowBtn = container.querySelector<HTMLButtonElement>('[data-live-tool-call="p3"] > button')!;
    expect(rowBtn.querySelector('[data-tool-repeat="3"]')?.textContent).toBe("×3");
    await click(rowBtn);
    const list = container.querySelector('[data-tool-repeat-list="3"]')!;
    expect(list).not.toBeNull();
    expect(list.querySelectorAll("[data-tool-repeat-item]")).toHaveLength(3);
    // Latest (#3) is expanded immediately; clicking #1 reveals call #1's distinct output.
    expect(list.textContent).toContain("third output");
    expect(list.textContent).not.toContain("first output");
    const firstItemBtn = list.querySelector<HTMLButtonElement>('[data-tool-repeat-item="1"] > button')!;
    await click(firstItemBtn);
    expect(list.textContent).toContain("first output");
  });

  test("LiveToolFeed renders on crisp left track, shows ×N badges, tints running row, and caps to 6 steps with toggle", async () => {
    const calls: ToolCall[] = [
      toolCall("s1", { tool: "read_file", inputLine: "a.ts" }),
      toolCall("s2", { tool: "read_file", inputLine: "b.ts" }),
      toolCall("s3", { tool: "read_file", inputLine: "c.ts" }),
      toolCall("s4", { tool: "read_file", inputLine: "d.ts" }),
      toolCall("s5", { tool: "read_file", inputLine: "e.ts" }),
      toolCall("s6", { tool: "grep", input: { query: "foo" } }),
      toolCall("s7", { tool: "grep", input: { query: "foo" } }),
      toolCall("s8", { tool: "grep", input: { query: "foo" } }),
      toolCall("s9", { tool: "edit_file", inputLine: "z.ts" }),
      toolCall("s10", { tool: "run_tests", inputLine: "bun test", status: "running" }),
    ];
    // 10 raw calls -> 8 collapsed steps (s6+s7+s8 -> ×3) -> 2 earlier steps hidden behind toggle.
    const { container } = await dom.mount(<ToolGroup group={liveGroup(calls)} />);
    const feed = container.querySelector<HTMLElement>("[data-live-tool-feed]")!;
    expect(feed.dataset.liveToolFeed).toBe("10");
    expect(feed.className).toContain("border-l-2");
    expect(feed.className).toContain("border-line-2");

    // Only latest 6 collapsed steps visible initially (s3..s10).
    expect(container.querySelectorAll("[data-live-tool-call]")).toHaveLength(6);
    expect(container.querySelector('[data-live-tool-call="s1"]')).toBeNull();
    expect(container.querySelector('[data-live-tool-call="s2"]')).toBeNull();
    expect(container.querySelector('[data-live-tool-call="s8"]')).not.toBeNull();

    // ×3 dedup badge on s8.
    const repeat = container.querySelector('[data-live-tool-call="s8"] [data-tool-repeat="3"]');
    expect(repeat?.textContent).toBe("×3");

    // Active running row gets subtle info highlight tint.
    const runningBtn = container.querySelector<HTMLButtonElement>('[data-live-tool-call="s10"] button')!;
    expect(runningBtn.className).toContain("bg-info-soft/50");
    expect(runningBtn.className).toContain("border-info/20");

    // Toggle earlier steps open and back closed.
    const earlierBtn = container.querySelector<HTMLButtonElement>("[data-worklog-earlier]")!;
    expect(earlierBtn.textContent?.trim()).toBe("+2 earlier steps");
    await click(earlierBtn);
    expect(container.querySelectorAll("[data-live-tool-call]")).toHaveLength(8);
    expect(container.querySelector('[data-live-tool-call="s1"]')).not.toBeNull();
    await click(earlierBtn);
    expect(container.querySelectorAll("[data-live-tool-call]")).toHaveLength(6);
  });
});

describe("Selection Cite toolbar and ⌘⇧Q shortcut", () => {
  test("SelectionCiteToolbar shows 'Cite' in a portal, focuses on Tab, triggers on ⌘⇧Q / Ctrl+Shift+Q, and disables overly long selections", async () => {
    const quoted: Omit<ComposerQuote, "id">[] = [];
    const messages = [
      msg(1, { authorType: "agent", content: "Check staging before shipping." }),
      msg(2, { authorType: "agent", content: "x".repeat(8_100) }),
    ];
    useHelmStore.setState({ roles: [role], threads: [mainThread], messages: { [threadId]: messages } });

    const view = await dom.mount(
      <Transcript threadId={threadId} onQuote={(q) => quoted.push(q)} />,
    );
    const textNode = view.container.querySelector(`#${messages[0]!.id} .markdown p`)!.firstChild!;
    await selectText(textNode, 0, 13);
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    const pop = () => document.body.querySelector<HTMLElement>("[data-quote-popover]");
    expect(pop()?.textContent?.trim()).toBe("Cite");
    expect(pop()?.querySelector<HTMLButtonElement>('[data-cite-action="enabled"]')).not.toBeNull();

    // Tab moves focus onto the Cite button.
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await fire(window, tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(pop()?.querySelector("button") ?? null);

    // Trigger platform ⌘⇧Q / Ctrl+Shift+Q while popover is open.
    const shortcut = new KeyboardEvent("keydown", {
      key: "Q",
      code: "KeyQ",
      shiftKey: true,
      [isMac ? "metaKey" : "ctrlKey"]: true,
      bubbles: true,
      cancelable: true,
    });
    await fire(window, shortcut);
    expect(shortcut.defaultPrevented).toBe(true);
    expect(quoted).toEqual([{
      text: "Check staging",
      author: "Helm",
      messageId: messages[0]!.id,
      start: 0,
      end: 13,
      prefix: "",
      suffix: " before shipping.",
    }]);
    expect(pop()).toBeNull();
    expect(window.getSelection()?.toString()).toBe("");

    // Selection > 8,000 chars disables Cite with "Shorten selection".
    const longNode = view.container.querySelector(`#${messages[1]!.id} .markdown p`)!.firstChild!;
    await selectText(longNode, 0, 8_050);
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(pop()?.textContent?.trim()).toBe("Shorten selection");
    expect(pop()?.querySelector<HTMLButtonElement>('[data-cite-action="disabled"]')?.disabled).toBe(true);
  });
});

describe("ChatActivity routine-tool filter", () => {
  test("isRoutineToolGroup is true iff every call succeeded", () => {
    expect(isRoutineToolGroup([])).toBe(false);
    expect(isRoutineToolGroup([toolCall("1"), toolCall("2")])).toBe(true);
    expect(isRoutineToolGroup([toolCall("1"), toolCall("2", { status: "failed" })])).toBe(false);
    expect(isRoutineToolGroup([toolCall("1", { status: "running" })])).toBe(false);
    expect(isRoutineToolGroup([toolCall("1", { status: "blocked" })])).toBe(false);
    expect(isRoutineToolGroup([toolCall("1", { status: "pending" })])).toBe(false);
  });

  test("hideRoutineTools hides succeeded tool groups and routine T3/handoff rows while preserving errors, active tools, and messages", () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const failedRun = {
      id: "run_fail", threadId, status: "failed", error: "Upstream timeout",
      startedAt: "2026-12-25T10:05:00.000Z", finishedAt: "2026-12-25T10:05:10.000Z",
    } as unknown as AgentRun;

    const items: ThreadMessage[] = [
      msg(1, { authorType: "owner", content: "Deploy build" }),
      msg(2, { authorType: "agent", content: "", toolCalls: [toolCall("ok1"), toolCall("ok2")] }),
      msg(3, { authorType: "system", authorId: "t3-mcp-watcher", authorName: "T3 Code", content: "T3 Code thread https://t3.test/1 (s) settled: **completed**." }),
      msg(4, { authorType: "system", authorId: "helm-handoff", authorName: "Background chat", content: 'Background chat "Audit" (thr_1) finished.' }),
      msg(5, { authorType: "agent", content: "", toolCalls: [toolCall("bad1", { status: "failed", error: "boom" })] }),
      msg(6, { authorType: "system", authorId: "t3-mcp-watcher", authorName: "T3 Code", content: "T3 Code thread https://t3.test/2 (s) settled: **waiting_input**." }),
      msg(7, { authorType: "system", authorId: "t3-mcp-watcher", authorName: "T3 Code", content: "T3 Code thread https://t3.test/3 (s) settled: **failed**." }),
      msg(8, { authorType: "agent", content: "Done with caveat." }),
    ];

    renderState({
      roles: [role], threads: [mainThread], runs: [failedRun], streaming: {}, messageCursors: {},
      messages: { [threadId]: items },
    });

    const allHtml = renderToStaticMarkup(<Transcript threadId={threadId} hideRoutineTools={false} />);
    expect(allHtml).toContain("2 steps");
    expect(allHtml).toContain("T3 Code completed");
    expect(allHtml).toContain("Audit finished");
    expect(allHtml).toContain("1 step · failed");
    expect(allHtml).toContain("T3 Code waiting for input");
    expect(allHtml).toContain("T3 Code failed");
    expect(allHtml).toContain("Turn failed");

    const cleanHtml = renderToStaticMarkup(<Transcript threadId={threadId} hideRoutineTools />);
    expect(cleanHtml).not.toContain("2 steps");
    expect(cleanHtml).not.toContain("T3 Code completed");
    expect(cleanHtml).not.toContain("Audit finished");
    // Must NEVER hide failed/running/blocked tools, waiting/failed T3 events, failed run banner, or chat messages.
    expect(cleanHtml).toContain("1 step · failed");
    expect(cleanHtml).toContain("T3 Code waiting for input");
    expect(cleanHtml).toContain("T3 Code failed");
    expect(cleanHtml).toContain("Turn failed");
    expect(cleanHtml).toContain("Deploy build");
    expect(cleanHtml).toContain("Done with caveat.");
  });
});

describe("Right-edge TimelineMinimap", () => {
  test("minimapPreview and minimapExcerpt strip Helm context blocks, tab refs, and Markdown symbols", () => {
    expect(minimapPreview({ content: "Hello\n  world", attachments: [] }, 1)).toBe("Turn 1 · Hello world");
    const long = "a".repeat(80);
    expect(minimapPreview({ content: long, attachments: [] }, 3)).toBe(`Turn 3 · ${"a".repeat(60)}…`);
    expect(minimapExcerpt({
      content: "[Browser Tab #4 (Slack): #eng — https://app.slack.com]\n\n## **Ship** `v2` *now*\n\n<helm_point_context>\nPointed at: Slack\n</helm_point_context>",
      attachments: [],
    })).toBe("Ship v2 now");
    expect(minimapExcerpt({
      content: "Check this view\n\n<helm_view_context>\nViewing in Helm: Work\n</helm_view_context>",
      attachments: [],
    })).toBe("Check this view");
    // Citation-only message (sent via Send ⌘↵ from comment editor) shows comment/text, never raw JSON.
    expect(minimapExcerpt({
      content: '<helm_citations>\nThe following citations...\n[{"id":"quote-1","text":"Deploy staging","comment":"Check migrations first"}]\n</helm_citations>',
      attachments: [],
    })).toBe("Check migrations first");
    expect(minimapExcerpt({
      content: 'Looks good\n\n<helm_citations>\nThe following citations...\n[{"id":"quote-1","text":"Deploy staging"}]\n</helm_citations>',
      attachments: [],
    })).toBe("Looks good");
  });

  test("renders only when >=4 conversational turns and showMinimap !== false; hover shows instant preview card and click scrolls into view", async () => {
    // 3 conversational messages + 2 T3 events -> should NOT render minimap.
    const shortList = [
      msg(1, { authorType: "owner", content: "First" }),
      msg(2, { authorType: "agent", content: "Second" }),
      msg(3, { authorType: "owner", content: "Third" }),
      msg(4, { authorType: "system", authorId: "t3-mcp-watcher", authorName: "T3 Code", content: "T3 Code thread x (s) settled: **completed**." }),
    ];
    renderState({ roles: [role], threads: [mainThread], runs: [], streaming: {}, messageCursors: {}, messages: { [threadId]: shortList } });
    expect(renderToStaticMarkup(<Transcript threadId={threadId} />)).not.toContain("data-timeline-minimap");

    // 4 conversational messages -> renders minimap unless showMinimap={false}.
    const four = [
      msg(1, { authorType: "owner", content: "## **First** `owner` turn\n\n<helm_point_context>\nPointed at: Slack\n</helm_point_context>" }),
      msg(2, { authorType: "agent", content: "Second agent reply" }),
      msg(3, { authorType: "team_member", authorName: "Priya", content: "Third teammate turn" }),
      msg(4, { authorType: "agent", content: "Fourth agent reply" }),
    ];
    useHelmStore.setState({ roles: [role], threads: [mainThread], runs: [], streaming: {}, messageCursors: {}, messages: { [threadId]: four } });
    expect(renderToStaticMarkup(<Transcript threadId={threadId} showMinimap={false} />)).not.toContain("data-timeline-minimap");

    const { container } = await dom.mount(<Transcript threadId={threadId} />);
    const nav = container.querySelector<HTMLElement>("[data-timeline-minimap]")!;
    const ticks = container.querySelectorAll<HTMLButtonElement>("[data-minimap-tick]");
    expect(ticks).toHaveLength(4);
    expect(ticks[0]!.getAttribute("aria-label")).toBe("Turn 1 · First owner turn");
    expect(ticks[3]!.dataset.minimapActive).toBe("true");
    expect(ticks[3]!.innerHTML).toContain("bg-info");

    // Subtle width differentiation between owner and agent ticks.
    expect(ticks[0]!.innerHTML).toContain("w-2");
    expect(ticks[1]!.innerHTML).toContain("w-3.5");

    // No preview card at rest; hovering/focusing a tick shows the instant floating preview card.
    expect(container.querySelector("[data-minimap-preview]")).toBeNull();
    await fire(ticks[0]!, new MouseEvent("mouseover", { bubbles: true }));
    const ownerCard = container.querySelector<HTMLElement>("[data-minimap-preview]")!;
    expect(ownerCard).not.toBeNull();
    expect(ownerCard.textContent).toContain("You");
    expect(ownerCard.textContent).toContain("Turn 1");
    expect(ownerCard.textContent).toContain("First owner turn");
    expect(ownerCard.textContent).not.toContain("helm_point_context");
    expect(ownerCard.textContent).not.toContain("**");

    // Focus teammate tick updates card header to teammate name + Turn 3.
    await fire(ticks[2]!, new Event("focusin", { bubbles: true }));
    const teamCard = container.querySelector<HTMLElement>("[data-minimap-preview]")!;
    expect(teamCard.textContent).toContain("Priya");
    expect(teamCard.textContent).toContain("Turn 3");
    expect(teamCard.textContent).toContain("Third teammate turn");

    // Leaving nav / blurring tick hides the preview card.
    await fire(ticks[2]!, new Event("focusout", { bubbles: true }));
    expect(container.querySelector("[data-minimap-preview]")).toBeNull();
    await fire(ticks[1]!, new MouseEvent("mouseover", { bubbles: true }));
    expect(container.querySelector("[data-minimap-preview]")?.textContent).toContain("Helm");
    await fire(nav, new MouseEvent("mouseout", { bubbles: true }));
    expect(container.querySelector("[data-minimap-preview]")).toBeNull();

    // Clicking first tick scrolls #msg_... smoothly into view and highlights it.
    let scrolledOpts: ScrollIntoViewOptions | boolean | undefined;
    const firstEl = container.querySelector<HTMLElement>(`#${four[0]!.id}`)!;
    firstEl.scrollIntoView = (arg?: boolean | ScrollIntoViewOptions) => { scrolledOpts = arg; };
    await click(ticks[0]!);
    expect(scrolledOpts).toEqual({ behavior: "smooth", block: "center" });
    expect(ticks[0]!.dataset.minimapActive).toBe("true");
    expect(ticks[0]!.innerHTML).toContain("bg-info");
  });
});

describe("Docked ComposerBannerStack (ActiveRunBar + BackgroundWork)", () => {
  test("ActiveRunBar with docked renders flush pinned secrets, tinted live run strip, and stacked T3 strip", () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const run = {
      id: "run_dock", threadId, status: "running", summary: "Running test suite",
      startedAt: new Date(Date.now() - 12_000).toISOString(),
    } as unknown as AgentRun;
    const secret: SecretRequest = {
      id: "sreq_dock", roleId: role.id, threadId, title: "API Token", reason: "Need deploy token",
      delivery: "secretRef", status: "pending", createdAt: nowIso(),
      fields: [{ name: "token", label: "Token", secret: true, required: true }],
    };
    const watch: T3CodeWatch = {
      id: "t3w_dock", serverName: "t3code", t3ThreadId: "t3-1", helmThreadId: threadId,
      title: "Refactor composer", link: "https://t3.test/1", status: "watching", t3Status: "running",
      createdAt: nowIso(), updatedAt: nowIso(),
    };
    renderState({ roles: [role], threads: [mainThread], runs: [run], secretRequests: [secret], t3Watches: [watch] });

    const dockedHtml = renderToStaticMarkup(<ActiveRunBar threadId={threadId} docked />);
    expect(dockedHtml).toContain('data-active-run-stack="docked"');
    expect(dockedHtml).toContain("data-pinned-secrets");
    expect(dockedHtml).toContain("max-h-[46vh]");
    expect(dockedHtml).toContain("Pinned");
    expect(dockedHtml).toContain('data-run-bar="running"');
    expect(dockedHtml).toContain("bg-info-soft/45");
    expect(dockedHtml).toContain("Running test suite");
    expect(dockedHtml).toContain('data-t3-run-bar="running"');
    expect(dockedHtml).toContain("Refactor composer");
    expect(dockedHtml).toContain("Open in T3");
    // Flush strips instead of floating pills.
    expect(dockedHtml).not.toContain("mx-2 rounded-full");

    // Ordering: secrets -> Helm run -> T3 strip.
    expect(dockedHtml.indexOf("data-pinned-secrets")).toBeLessThan(dockedHtml.indexOf('data-run-bar="running"'));
    expect(dockedHtml.indexOf('data-run-bar="running"')).toBeLessThan(dockedHtml.indexOf('data-t3-run-bar="running"'));

    // Standalone (undocked) keeps pill chrome.
    const standaloneHtml = renderToStaticMarkup(<ActiveRunBar threadId={threadId} />);
    expect(standaloneHtml).not.toContain('data-active-run-stack="docked"');
    expect(standaloneHtml).toContain("rounded-full");
  });

  test("BackgroundWork with docked renders a sleek flush strip with project/title, live summary, status, expand, and Open", async () => {
    const projectId = newId("project") as ProjectId;
    const childId = "thr_01HANDOFFCHILD00000000000" as ThreadId;
    const project = { id: projectId, name: "Chunnu" } as Project;
    const child: Thread = {
      id: childId, roleId: role.id, parentThreadId: threadId, kind: "side_chat", title: "Audit logs",
      status: "active", autoArchiveOnTaskLand: false, unreadCount: 0,
      handoff: { projectId } as Thread["handoff"], createdAt: nowIso(), updatedAt: nowIso(),
    };
    const childRun = {
      id: "run_child", threadId: childId, status: "running", summary: "Scanning 4 files",
      startedAt: nowIso(),
    } as unknown as AgentRun;
    let opened: ThreadId | undefined;
    renderState({
      roles: [role], projects: [project], threads: [mainThread, child], runs: [childRun],
      messages: { [childId]: [] },
      openThread: (id) => { opened = id; },
    });

    const dockedHtml = renderToStaticMarkup(<BackgroundWork parent={threadId} docked />);
    expect(dockedHtml).toContain('data-background-work="docked"');
    expect(dockedHtml).toContain("border-b border-line");
    expect(dockedHtml).not.toContain("rounded-xl");
    expect(dockedHtml).toContain("Chunnu · ");
    expect(dockedHtml).toContain("Audit logs");
    expect(dockedHtml).toContain("Scanning 4 files");
    expect(dockedHtml).toContain("Working");
    expect(dockedHtml).toContain("Open");

    // Standalone keeps rounded-xl container.
    const standaloneHtml = renderToStaticMarkup(<BackgroundWork parent={threadId} />);
    expect(standaloneHtml).not.toContain('data-background-work="docked"');
    expect(standaloneHtml).toContain("rounded-xl border border-line");

    // Interactive expand & Open in DOM.
    const { container } = await dom.mount(<BackgroundWork parent={threadId} docked />);
    const expandBtn = container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
    await click(expandBtn);
    expect(expandBtn.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[data-transcript="chat"]')).not.toBeNull();
    const openBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Open background chat"]')!;
    await click(openBtn);
    expect(opened).toBe(childId);
  });

  test("completed subagents and completed T3 watches are NOT pinned at the bottom and appear chronologically in chat history", () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const doneChildId = "thr_01DONEHANDOFF000000000000" as ThreadId;
    const liveChildId = "thr_01LIVEHANDOFF000000000000" as ThreadId;
    const doneChild: Thread = {
      id: doneChildId, roleId: role.id, parentThreadId: threadId, kind: "side_chat", title: "T-546: PickupOffer nudges",
      status: "active", autoArchiveOnTaskLand: false, unreadCount: 0,
      handoff: { skill: "general", effort: "high", originRunId: "run_o1" } as Thread["handoff"],
      createdAt: "2026-12-26T10:01:00.000Z", updatedAt: "2026-12-26T10:02:00.000Z",
    };
    const liveChild: Thread = {
      id: liveChildId, roleId: role.id, parentThreadId: threadId, kind: "side_chat", title: "T-547: Live audit",
      status: "active", autoArchiveOnTaskLand: false, unreadCount: 0,
      handoff: { skill: "general", effort: "high", originRunId: "run_o2" } as Thread["handoff"],
      createdAt: "2026-12-26T10:04:00.000Z", updatedAt: "2026-12-26T10:04:00.000Z",
    };
    const doneRun = {
      id: "run_done_child", threadId: doneChildId, status: "completed",
      startedAt: "2026-12-26T10:01:00.000Z", finishedAt: "2026-12-26T10:02:00.000Z",
    } as unknown as AgentRun;
    const liveRun = {
      id: "run_live_child", threadId: liveChildId, status: "running", summary: "Checking diff",
      startedAt: "2026-12-26T10:04:00.000Z",
    } as unknown as AgentRun;
    const doneWatch: T3CodeWatch = {
      id: "t3w_done", serverName: "t3code", t3ThreadId: "t3-done-1", helmThreadId: threadId,
      title: "Prod deploy audit", link: "https://t3.test/done-1", status: "completed", t3Status: "completed",
      createdAt: "2026-12-26T10:02:30.000Z", updatedAt: "2026-12-26T10:03:00.000Z",
    };
    const liveWatch: T3CodeWatch = {
      id: "t3w_live", serverName: "t3code", t3ThreadId: "t3-live-2", helmThreadId: threadId,
      title: "Live T3 task", link: "https://t3.test/live-2", status: "watching", t3Status: "running",
      createdAt: "2026-12-26T10:04:30.000Z", updatedAt: "2026-12-26T10:04:30.000Z",
    };
    const earlierMsg: ThreadMessage = {
      id: newId("message"), threadId, authorType: "owner", authorId: "owner", authorName: "Owner",
      content: "Kick off the audit", toolCalls: [], attachments: [], createdAt: "2026-12-26T10:00:00.000Z",
    };
    const laterMsg: ThreadMessage = {
      id: newId("message"), threadId, authorType: "agent", authorId: role.id, authorName: "Helm",
      content: "Everything wrapped up cleanly.", toolCalls: [], attachments: [], createdAt: "2026-12-26T10:05:00.000Z",
    };
    renderState({
      roles: [role],
      threads: [mainThread, doneChild, liveChild],
      runs: [doneRun, liveRun],
      t3Watches: [doneWatch, liveWatch],
      messages: { [threadId]: [earlierMsg, laterMsg] },
    });

    // Pinned bottom bars show ONLY the running subagent and running T3 watch.
    const pinnedHandoffs = renderToStaticMarkup(<BackgroundWork parent={threadId} docked />);
    expect(pinnedHandoffs).toContain("T-547: Live audit");
    expect(pinnedHandoffs).not.toContain("T-546: PickupOffer nudges");

    const pinnedT3 = renderToStaticMarkup(<ActiveRunBar threadId={threadId} docked />);
    expect(pinnedT3).toContain("Live T3 task");
    expect(pinnedT3).not.toContain("Prod deploy audit");

    // Chronological chat history places done subagent (10:02) and done T3 watch (10:03) between 10:00 and 10:05!
    const transcriptHtml = renderToStaticMarkup(<Transcript threadId={threadId} />);
    const iEarlier = transcriptHtml.indexOf("Kick off the audit");
    const iDoneHandoff = transcriptHtml.indexOf(`data-settled-handoff="${doneChildId}"`);
    const iDoneT3 = transcriptHtml.indexOf('data-settled-t3-watch="t3w_done"');
    const iLater = transcriptHtml.indexOf("Everything wrapped up cleanly.");
    expect(iEarlier).toBeGreaterThan(-1);
    expect(iDoneHandoff).toBeGreaterThan(iEarlier);
    expect(iDoneT3).toBeGreaterThan(iDoneHandoff);
    expect(iLater).toBeGreaterThan(iDoneT3);
    // Live ones are NOT duplicated as settled rows in history.
    expect(transcriptHtml).not.toContain(`data-settled-handoff="${liveChildId}"`);
    expect(transcriptHtml).not.toContain('data-settled-t3-watch="t3w_live"');
  });
});
