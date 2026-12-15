import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, nowIso, PodBrowserTab, type AgentId, type AgentRole, type AgentRun, type MessageId, type Thread, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { ORCHESTRATOR_ROLE } from "@helm/protocol/role-fixtures";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { codeLanguage, Composer, Markdown } from "../components/ui";
import { ChatWelcome, MessageRow, ThreadMessages } from "../components/ThreadMessages";
import { AgentDrawer, drawerStarterPrompts } from "../components/AgentDrawer";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { agentStarterPrompts } from "../views/AgentsView";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };

afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

/** SSR renders read zustand's server snapshot, so patch that too. */
function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

const orchestrator: AgentRole = { ...ORCHESTRATOR_ROLE, id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const threadId = "thr_01CHATPOLISH000000000000000" as ThreadId;

function message(index: number, overrides: Partial<ThreadMessage> = {}): ThreadMessage {
  return {
    id: `msg_01CHATPOLISH0000000000000${String(index).padStart(2, "0")}` as MessageId,
    threadId,
    authorType: "agent",
    authorId: orchestrator.id,
    authorName: orchestrator.name,
    content: `Message ${index}`,
    attachments: [],
    toolCalls: [],
    createdAt: new Date(Date.UTC(2026, 11, 12, 10, 0, index)).toISOString(),
    ...overrides,
  };
}

const mainThread = {
  id: threadId, roleId: orchestrator.id, kind: "role_main", title: "Main", status: "active", unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
} as unknown as Thread;

describe("Markdown code blocks", () => {
  test("codeLanguage reads the fence language and falls back to `code`", () => {
    expect(codeLanguage("language-TypeScript")).toBe("typescript");
    expect(codeLanguage("hljs language-c++")).toBe("c++");
    expect(codeLanguage(undefined)).toBe("code");
    expect(codeLanguage("hljs")).toBe("code");
  });

  test("fenced code renders as a card with a language label and a Copy button; inline code stays inline", () => {
    const html = renderToStaticMarkup(<Markdown content={"Run `bun test` first.\n\n```ts\nconst a = 1;\n```\n\n```\nplain\n```"} />);
    expect(html).toContain('data-code-block="ts"');
    expect(html).toContain('<span class="code-card-lang">ts</span>');
    expect(html).toContain('data-code-block="code"');
    expect(html.match(/aria-label="Copy code"/g)).toHaveLength(2);
    expect(html).toContain("const a = 1;");
    // Inline code is not wrapped in a card.
    expect(html).toContain("<code>bun test</code>");
    expect(html.match(/class="code-card"/g)).toHaveLength(2);
  });
});

describe("transcript messages", () => {
  test("owner turns are right-aligned bubbles with hover Copy / Branch actions and no author header", () => {
    const owner = message(1, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Ship the **refund** fix" });
    const html = renderToStaticMarkup(<MessageRow message={owner} focused={false} chat onFork={async () => {}} />);
    expect(html).toContain('data-message-role="owner"');
    expect(html).toContain("data-owner-bubble");
    expect(html).toContain("items-end");
    expect(html).toContain("max-w-[82%]");
    expect(html).toContain("rounded-2xl rounded-br-[5px]");
    expect(html).toContain('aria-label="Copy message"');
    expect(html).toContain('aria-label="Branch from this message"');
    expect(html).toContain("group-hover/msg:opacity-100");
    expect(html).not.toContain(">Owner<");

    const drawer = renderToStaticMarkup(<MessageRow message={owner} focused={false} variant="drawer" />);
    expect(drawer).toContain("max-w-[88%]");
    expect(drawer).not.toContain('aria-label="Branch from this message"');
  });

  test("agent turns are editorial prose (no bubble) with a quiet identity line and Copy action", () => {
    const html = renderToStaticMarkup(<MessageRow message={message(2, { content: "## Plan\n\n- one" })} focused={false} chat />);
    expect(html).toContain('data-message-role="agent"');
    expect(html).not.toContain("data-owner-bubble");
    expect(html).toContain("markdown-chat");
    expect(html).toContain(`>Helm</span>`);
    expect(html).toContain('aria-label="Copy message"');

    const continued = renderToStaticMarkup(<MessageRow message={message(3)} focused={false} chat continued />);
    expect(continued).not.toContain(`>Helm</span>`);
  });

  test("document variant (Task Inspector) stays compact and left-aligned", () => {
    const owner = message(4, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Brief" });
    const html = renderToStaticMarkup(<MessageRow message={owner} focused={false} chat={false} />);
    expect(html).not.toContain("data-owner-bubble");
    expect(html).toContain(">Owner</strong>");
    expect(html).not.toContain("data-message-actions");
  });

  test("ThreadMessages: identity once per run of turns, Thinking… before tokens, caret while streaming", () => {
    renderState({
      roles: [orchestrator], threads: [mainThread], runs: [], messageCursors: {},
      messages: { [threadId]: [message(1, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Hi" }), message(2), message(3)] },
      streaming: { pending_a: { threadId, runId: "run_1", text: "" } as never },
    });
    const html = renderToStaticMarkup(<ThreadMessages threadId={threadId} />);
    expect(html.split(`>Helm</span>`)).toHaveLength(2); // one identity line for two consecutive agent turns (+ continuing stream)
    expect(html).toContain("data-thinking");
    expect(html).toContain("Thinking…");
    expect(html).toContain("max-w-[788px]");

    renderState({ streaming: { pending_a: { threadId, runId: "run_1", text: "Partial **answer**" } as never } });
    const live = renderToStaticMarkup(<ThreadMessages threadId={threadId} />);
    expect(live).toContain("streaming-caret");
    expect(live).not.toContain("data-thinking");
  });
});

describe("composer, run pill, and welcome", () => {
  test("Composer is a floating card with a round Send that is disabled while empty", () => {
    const html = renderToStaticMarkup(<Composer placeholder="Message Orchestrator…" send={async () => {}} actions={<span>model</span>} />);
    expect(html).toContain("data-composer");
    expect(html).toContain("rounded-2xl");
    expect(html).toContain("shadow-composer");
    expect(html).toMatch(/aria-label="Send"[^>]*disabled=""[^>]*class="[^"]*rounded-full/);
    expect(html.indexOf("model")).toBeLessThan(html.indexOf('aria-label="Send"'));
  });

  test("ActiveRunBar is a compact pill with status, elapsed time, and Stop", () => {
    const run = {
      id: "run_1", threadId, status: "running", summary: "⚙ github.create_pr", startedAt: new Date(Date.now() - 65_000).toISOString(), model: "x",
    } as unknown as AgentRun;
    renderState({ runs: [run], secretRequests: [] });
    const html = renderToStaticMarkup(<ActiveRunBar threadId={threadId} />);
    expect(html).toContain('data-run-bar="running"');
    expect(html).toContain("rounded-full");
    expect(html).toContain("⚙ github.create_pr");
    expect(html).toContain('aria-label="Stop this run"');
  });

  test("starter prompts: page-aware in the drawer when a tab is attached, generic otherwise", () => {
    expect(drawerStarterPrompts(true).map((item) => item.label)).toEqual(["Summarize this page", "Find key action items", "Explain what I’m looking at"]);
    expect(drawerStarterPrompts(false).map((item) => item.label)).toEqual(["What needs my attention?", "Review my open tasks"]);
    expect(agentStarterPrompts.length).toBeGreaterThanOrEqual(2);

    const html = renderToStaticMarkup(<ChatWelcome title="Ask Orchestrator" prompts={agentStarterPrompts} onPrompt={() => {}} />);
    expect(html.match(/data-starter-prompt/g)).toHaveLength(agentStarterPrompts.length);
    expect(renderToStaticMarkup(<ChatWelcome title="Ask Orchestrator" prompts={agentStarterPrompts} />)).not.toContain("data-starter-prompt");
  });

  test("AgentDrawer greets with page prompts when a tab is attached, and check-in prompts when not", () => {
    const tab = PodBrowserTab.parse({ tabId: 7, url: "https://admin.example.com/orders", title: "Orders" });
    renderState({ mode: "live", roles: [orchestrator], defaultRoleId: orchestrator.id, threads: [], browserTabs: [tab] });
    const withTab = renderToStaticMarkup(<AgentDrawer contextTabId={7} />);
    expect(withTab).toContain("Ask Helm");
    expect(withTab).toContain("Summarize this page");
    expect(withTab).toContain("data-helm-title");
    expect(withTab).not.toContain("data-agent-switcher");

    renderState({ browserTabs: [] });
    const noTab = renderToStaticMarkup(<AgentDrawer />);
    expect(noTab).toContain("What needs my attention?");
    expect(noTab).not.toContain("Summarize this page");
  });
});
