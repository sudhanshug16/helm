import "./helpers/local-storage";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  APP_SCHEMA_VERSION,
  canonicalAppDoc,
  newId,
  type AgentId,
  type AgentRun,
  type AppDoc,
  type AppId,
  type AppsPageResult,
  type AppSummary,
  type AppVersionId,
  type ChatUi,
  type ChatUiId,
  type ComponentId,
  type MessageId,
  type PageId,
  type QueryId,
  type RunId,
  type Thread,
  type ThreadId,
  type ThreadMessage,
} from "@helm/protocol";
import { act } from "react";
import { AppSandboxFrame } from "../components/AppSandboxFrame";
import { AppUiRenderer } from "../components/AppUiRenderer";
import { Transcript } from "../components/chat/Transcript";
import { UiPart } from "../components/chat/UiPart";
import { clearAllDrafts } from "../lib/drafts";
import type { AppsApi } from "../lib/helm-client";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { AppPageView } from "../views/apps/AppPageView";
import { AppShell } from "../views/apps/AppShell";
import { click, installDom, type as domType, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

storeHarness();

const initialStore: HelmState = { ...useHelmStore.getInitialState() };
let dom: TestDom;
beforeAll(async () => {
  dom = await installDom();
});
afterEach(async () => {
  await dom.cleanup();
  clearAllDrafts();
  sessionStorage.clear();
  useHelmStore.setState(initialStore, true);
});
afterAll(async () => {
  await dom.restore();
});

function makeFormApp(opts: { revision: number; editRecord?: boolean; extraBanner?: string }): {
  doc: AppDoc;
  summary: AppSummary;
  pageId: PageId;
  queryId: QueryId;
} {
  const appId = "app_01FORMUPDATETEST1" as AppId;
  const pageId = "pg_form0001" as PageId;
  const queryId = "qry_rec0001" as QueryId;
  const formId = "cmp_form001" as ComponentId;
  const bannerId = "cmp_bann001" as ComponentId;

  const components: AppDoc["components"] = {
    [formId]: {
      type: "form",
      title: opts.editRecord ? "Edit Order" : "New Order",
      connection: "laundry",
      tool: "order_save",
      ...(opts.editRecord ? { record: queryId } : {}),
      fields: [
        { id: "fld_cust01", name: "customer", label: "Customer", input: "text", required: true },
        { id: "fld_note01", name: "notes", label: "Special instructions", input: "textarea", required: false },
      ],
      submitLabel: "Save order",
    },
  };
  const pageComponents: ComponentId[] = [formId];
  if (opts.extraBanner) {
    components[bannerId] = {
      type: "widget",
      kind: "markdown",
      label: "Announcement",
      text: opts.extraBanner,
    };
    pageComponents.unshift(bannerId);
  }

  const doc = canonicalAppDoc({
    schemaVersion: APP_SCHEMA_VERSION,
    id: appId,
    name: "Intake Form",
    description: "Drop-off intake",
    revision: opts.revision,
    homePageId: pageId,
    connections: {
      laundry: { name: "Suds & Fold", why: "Save laundry orders" },
    },
    pages: {
      [pageId]: {
        name: "Intake",
        components: pageComponents,
      },
    },
    queries: opts.editRecord
      ? {
          [queryId]: {
            pageId,
            kind: "get",
            connection: "laundry",
            resource: "orders",
            id: { const: "ord_31" },
          },
        }
      : {},
    components,
  });

  const summary: AppSummary = {
    id: appId,
    name: doc.name,
    icon: "clipboard",
    about: doc.description ?? "",
    headVersionId: `ver_rev_${opts.revision}` as AppVersionId,
    origin: { hubAppId: "intake-form", release: opts.revision, baseHash: "a".repeat(64) },
    conflictCount: 0,
    conflicts: [],
    slotBindings: {},
    hasNews: opts.revision > 1,
    news: opts.revision > 1 ? { release: opts.revision, words: "Added announcement banner.", at: "2027-01-02T09:46:00.000Z" } : null,
    pageCount: 1,
    updatedAt: "2027-01-02T09:45:00.000Z",
    createdAt: "2027-01-01T09:00:00.000Z",
  };

  return { doc, summary, pageId, queryId };
}

function makeFakeApi(opts: {
  getLatest: () => { summary: AppSummary; doc: AppDoc };
  getPageData: () => AppsPageResult;
}): AppsApi {
  return {
    list: async () => ({ items: [opts.getLatest().summary] }),
    get: async () => {
      const l = opts.getLatest();
      return { summary: l.summary, doc: l.doc, version: null };
    },
    create: async () => { throw new Error("unused"); },
    edit: async () => { throw new Error("unused"); },
    saveDoc: async () => { throw new Error("unused"); },
    delete: async () => ({ deleted: true }),
    history: async () => ({ items: [] }),
    version: async () => { throw new Error("unused"); },
    undo: async () => { throw new Error("unused"); },
    goBack: async () => { throw new Error("unused"); },
    bindSlot: async () => ({ slotBindings: {} }),
    dismissNews: async () => ({ summary: opts.getLatest().summary }),
    dismissNotice: async () => ({ ok: true as const }),
    keep: async () => { throw new Error("unused"); },
    page: async () => opts.getPageData(),
    action: async () => ({ ok: true, status: "done", requestId: "req_1", message: "Saved." }),
    autoPage: async () => { throw new Error("unused"); },
    promoteAutoPage: async () => { throw new Error("unused"); },
    check: async () => ({ ok: true, releaseReady: true, issues: [], oneLineIssues: [], liveChecked: false }),
    connections: async () => ({ connections: [], available: [] }),
    recordHistory: async () => ({ items: [] }),
    recordComments: async () => ({ items: [] }),
    flagIssue: async () => ({ issueId: "iss_1", queuedForHub: false }),
    catalogue: async () => ({ items: [], role: "person" }),
    install: async () => { throw new Error("unused"); },
    share: async () => { throw new Error("unused"); },
    sharePreview: async () => ({ preview: null, synthetic: true as const }),
    updateCheck: async () => ({ checked: 1, updated: [opts.getLatest().summary.id], conflicts: [] }),
    resolveConflict: async () => { throw new Error("unused"); },
  };
}

describe("typed text in forms is never overwritten and survives leaving and reloading", () => {
  test("edit-record form keeps typed fields, refreshes untouched fields, and offers Use it when a touched field changes elsewhere", async () => {
    const v1 = makeFormApp({ revision: 1, editRecord: true });
    const v2 = makeFormApp({ revision: 2, editRecord: true, extraBanner: "New holiday pickup hours!" });
    let current = v1;
    let record = { id: "ord_31", customer: "Maya Lin", notes: "Original note", updated_at: "2027-01-02T09:45:00.000Z" };

    const makePageData = (): AppsPageResult => ({
      appId: current.doc.id,
      pageId: current.pageId,
      docHash: "h" + current.doc.revision,
      fetchedAt: record.updated_at,
      offline: false,
      sources: {
        [v1.queryId]: {
          queryId: v1.queryId,
          status: "ok",
          rows: [{ ...record }],
          fetchedAt: record.updated_at,
        },
      },
      connections: [{ slot: "laundry", name: "Suds & Fold", why: "Save", state: "matched", boundConnectionId: "laundry", candidates: [] }],
      warnings: [],
    });

    const api = makeFakeApi({
      getLatest: () => ({ summary: current.summary, doc: current.doc }),
      getPageData: makePageData,
    });

    const { container: el, unmount } = await dom.mount(
      <AppShell
        api={api}
        initialSummary={v1.summary}
        initialDoc={v1.doc}
        initialVersionId={v1.summary.headVersionId}
        initialPageData={makePageData()}
        onBack={() => {}}
        onDeleted={() => {}}
        onChanged={() => {}}
      />,
    );

    const notesInput = el.querySelector<HTMLTextAreaElement>('[data-form-field="notes"]')!;
    expect(notesInput.value).toBe("Original note");
    await domType(notesInput, "Do not tumble dry the cashmere sweater!");

    // Background update arrives: app updates to v2, untouched `customer` changes to "Maya Chen",
    // while `notes` stays "Original note" (only updated_at bumped).
    current = v2;
    record = { id: "ord_31", customer: "Maya Chen", notes: "Original note", updated_at: "2027-01-02T09:46:01.000Z" };
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    const origNow = Date.now;
    Date.now = () => origNow() + 20_000;
    try {
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Bun.sleep(40);
      });
    } finally {
      Date.now = origNow;
    }

    // Untouched field refreshed; touched field stayed intact; no false remote-change line yet.
    expect(el.querySelector<HTMLInputElement>('[data-form-field="customer"]')?.value).toBe("Maya Chen");
    expect(el.querySelector<HTMLTextAreaElement>('[data-form-field="notes"]')?.value).toBe("Do not tumble dry the cashmere sweater!");
    expect(el.querySelector('[data-field-remote-change="notes"]')).toBeNull();
    expect(el.textContent).toContain("New holiday pickup hours!");

    // Now the touched field itself changes elsewhere; user's text stays and one quiet line with "Use it" appears.
    record = { id: "ord_31", customer: "Maya Chen", notes: "Cold wash only - confirmed by phone", updated_at: "2027-01-02T09:47:00.000Z" };
    const refreshBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
    await click(refreshBtn);
    await act(async () => { await Bun.sleep(30); });

    expect(el.querySelector<HTMLTextAreaElement>('[data-form-field="notes"]')?.value).toBe("Do not tumble dry the cashmere sweater!");
    const remoteLine = el.querySelector('[data-field-remote-change="notes"]');
    expect(remoteLine?.textContent).toContain("Cold wash only - confirmed by phone");
    expect(remoteLine?.textContent).toContain("Use it");

    // Closing and reopening the app page preserves the typed text and the remote-change line.
    await unmount();
    const reopened = await dom.mount(
      <AppShell
        api={api}
        initialSummary={current.summary}
        initialDoc={current.doc}
        initialVersionId={current.summary.headVersionId}
        initialPageData={makePageData()}
        onBack={() => {}}
        onDeleted={() => {}}
        onChanged={() => {}}
      />,
    );
    expect(reopened.container.querySelector<HTMLTextAreaElement>('[data-form-field="notes"]')?.value).toBe("Do not tumble dry the cashmere sweater!");
    expect(reopened.container.querySelector('[data-field-remote-change="notes"]')?.textContent).toContain("Use it");

    // Clicking "Use it" adopts the new remote value and clears the quiet line.
    await click(reopened.container.querySelector<HTMLButtonElement>('[data-use-remote-value="notes"]')!);
    expect(reopened.container.querySelector<HTMLTextAreaElement>('[data-form-field="notes"]')?.value).toBe("Cold wash only - confirmed by phone");
    expect(reopened.container.querySelector('[data-field-remote-change="notes"]')).toBeNull();
  });

  test("inline chat form block preserves typed text across switching chats and reloading, and offers Use it on default updates", async () => {
    const specV1 = {
      title: "Quick Note",
      blocks: [
        {
          type: "form" as const,
          title: "Driver Note",
          action: "save_note",
          fields: [
            { name: "driver", label: "Driver", type: "text" as const, defaultValue: "Alex" },
            { name: "note", label: "Note", type: "textarea" as const, defaultValue: "Leave at porch" },
          ],
        },
      ],
    };
    const specV2 = {
      ...specV1,
      blocks: [
        {
          ...specV1.blocks[0]!,
          fields: [
            { name: "driver", label: "Driver", type: "text" as const, defaultValue: "Jordan" },
            { name: "note", label: "Note", type: "textarea" as const, defaultValue: "Ring bell twice" },
          ],
        },
      ],
    };

    const view = await dom.mount(
      <AppUiRenderer spec={specV1} draftKeyPrefix="chat.ui.ui_form_1" onAction={() => {}} onParamsChange={() => {}} />,
    );
    await domType(view.container.querySelector<HTMLTextAreaElement>('textarea[name="note"]')!, "Call on arrival");

    // Simulate switching chats (unmount) and coming back (remount) with updated defaults.
    await view.unmount();
    const back = await dom.mount(
      <AppUiRenderer spec={specV2} draftKeyPrefix="chat.ui.ui_form_1" onAction={() => {}} onParamsChange={() => {}} />,
    );
    // Untouched field refreshed; touched field preserved with quiet "Use it" line.
    expect(back.container.querySelector<HTMLInputElement>('input[name="driver"]')?.value).toBe("Jordan");
    expect(back.container.querySelector<HTMLTextAreaElement>('textarea[name="note"]')?.value).toBe("Call on arrival");
    expect(back.container.querySelector('[data-field-remote-change="note"]')?.textContent).toContain("Ring bell twice");
    await click(back.container.querySelector<HTMLButtonElement>('[data-use-remote-value="note"]')!);
    expect(back.container.querySelector<HTMLTextAreaElement>('textarea[name="note"]')?.value).toBe("Ring bell twice");
  });
});

describe("views that do not report ready within timeout fall back to plain text with Show again", () => {
  test("a view whose sandbox shell never sends ready falls back within the timeout and offers Show again", async () => {
    let err: string | undefined;
    const { container } = await dom.mount(
      <AppSandboxFrame
        automationId="ui_never_ready"
        html="<div>Hello</div>"
        bootTimeoutMs={60}
        pingIntervalMs={50}
        hangTimeoutMs={50}
        onError={(m) => { err = m; }}
      />,
    );
    expect(container.querySelector("iframe")).toBeTruthy();
    await act(async () => { await Bun.sleep(130); });
    expect(err).toBe("The view stopped responding while loading.");
    expect(container.querySelector("iframe")).toBeNull();
  });

  test("a view whose code loops forever falls back to its plain text with a Show again button that retries", async () => {
    const ui: ChatUi = {
      id: "ui_01INFINITELOOP01" as ChatUiId,
      threadId: "thr_01TESTTHREAD00001" as ThreadId,
      title: "Live Laundry Chart",
      fallback: "Orders summary: 12 washing, 5 ready.",
      kind: "html",
      payload: { html: "<div>Chart</div><script>while(true){}</script>" },
      createdAt: "2027-01-02T09:45:00.000Z",
    };

    const { container } = await dom.mount(<UiPart ui={ui} />);
    const iframe = container.querySelector("iframe")!;
    expect(iframe).toBeTruthy();
    const fakeWin = { postMessage: () => {} };
    Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true });
    await act(async () => {
      window.dispatchEvent(new (window as unknown as { MessageEvent: typeof MessageEvent }).MessageEvent("message", {
        source: fakeWin as unknown as Window,
        data: { __helmAppShell: "ready" },
      }));
      await Bun.sleep(5_200);
    });

    const fallback = container.querySelector("[data-ui-fallback]");
    expect(fallback?.textContent).toContain("Something in this view broke");
    expect(fallback?.textContent).toContain("Orders summary: 12 washing, 5 ready.");
    expect(fallback?.textContent).toContain("Show again");

    // Clicking "Show again" remounts the sandbox iframe.
    const showAgainBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Show again"))!;
    expect(showAgainBtn).toBeTruthy();
    await click(showAgainBtn);
    expect(container.querySelector("iframe")).toBeTruthy();
  }, 10_000);

  test("CodePart shows fallback with Show again when sandbox errors", async () => {
    const appId = "app_01CODETIMEOUT01" as AppId;
    const pageId = "pg_code0001" as PageId;
    const codeId = "cmp_code001" as ComponentId;
    const doc = canonicalAppDoc({
      schemaVersion: APP_SCHEMA_VERSION,
      id: appId,
      name: "Dashboard",
      revision: 1,
      homePageId: pageId,
      connections: {},
      pages: { [pageId]: { name: "Home", components: [codeId] } },
      queries: {},
      components: {
        [codeId]: {
          type: "code",
          title: "Custom Chart",
          html: `<div>${"x".repeat(2_200_000)}</div>`,
          fallback: "Plain fallback data: 42 orders.",
        },
      },
    });
    const { container } = await dom.mount(<AppPageView doc={doc} pageId={pageId} />);
    await act(async () => { await Bun.sleep(30); });
    const fb = container.querySelector(`[data-code-fallback="${codeId}"]`);
    expect(fb?.textContent).toContain("Plain fallback data: 42 orders.");
    expect(fb?.textContent).toContain("Show again");
  });
});

describe("Transcript keeps shown views after failed turns and shows stopped calls as stopped", () => {
  test("renders standalone shown view above FailedRunBanner when turn fails before saving message", async () => {
    const threadId = newId("thread") as ThreadId;
    const runId = newId("run") as RunId;
    const uiId = newId("chatUi") as ChatUiId;
    const agentId = "agt_01HAAAAAAAAAAAAAAAAAAAAAAA" as AgentId;

    const thread = {
      id: threadId,
      roleId: agentId,
      title: "Orders Chat",
      kind: "side_chat",
      status: "active",
      autoArchiveOnTaskLand: false,
      unreadCount: 0,
      createdAt: "2027-01-02T09:00:00.000Z",
      updatedAt: "2027-01-02T09:00:05.000Z",
    } as Thread;
    const run = {
      id: runId,
      threadId,
      agentId,
      status: "failed",
      error: "Upstream model stream reset",
      startedAt: "2027-01-02T09:00:00.000Z",
      finishedAt: "2027-01-02T09:00:05.000Z",
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
    } as AgentRun;
    const ui: ChatUi = {
      id: uiId,
      threadId,
      runId,
      toolCallId: "tc_fail_1",
      title: "Orders Shown Before Failure",
      fallback: "Orders: 99",
      kind: "blocks",
      payload: { blocks: [{ type: "metrics", items: [{ label: "Orders", value: "99" }] }] },
      createdAt: "2027-01-02T09:00:02.000Z",
    };

    useHelmStore.setState({
      threads: [thread],
      messages: { [threadId]: [] },
      chatUis: { [threadId]: [ui] },
      runs: [run],
      streaming: {},
    });

    const { container } = await dom.mount(<Transcript threadId={threadId} showMinimap={false} />);
    expect(container.querySelector(`[data-ui-part="${uiId}"]`)).toBeTruthy();
    expect(container.textContent).toContain("Orders Shown Before Failure");
    expect(container.querySelector(`[data-failed-run="${runId}"]`)).toBeTruthy();
  });

  test("renders unfinished tool call on a cancelled turn as stopped instead of working", async () => {
    const threadId = newId("thread") as ThreadId;
    const runId = newId("run") as RunId;
    const msgId = newId("message") as MessageId;
    const agentId = "agt_01HAAAAAAAAAAAAAAAAAAAAAAA" as AgentId;

    const thread = {
      id: threadId,
      roleId: agentId,
      title: "Cancelled Chat",
      kind: "side_chat",
      status: "active",
      autoArchiveOnTaskLand: false,
      unreadCount: 0,
      createdAt: "2027-01-02T09:00:00.000Z",
      updatedAt: "2027-01-02T09:00:05.000Z",
    } as Thread;
    const run = {
      id: runId,
      threadId,
      agentId,
      status: "cancelled",
      startedAt: "2027-01-02T09:00:00.000Z",
      finishedAt: "2027-01-02T09:00:05.000Z",
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
    } as AgentRun;
    const msg: ThreadMessage = {
      id: msgId,
      threadId,
      runId,
      authorType: "agent",
      authorId: agentId,
      authorName: "Helm",
      content: "Starting summary.",
      attachments: [],
      toolCalls: [{ id: "tc_stop_1", tool: "helm_show", input: { title: "Drivers Table" }, status: "running" }],
      order: [{ text: 17 }, { tool: "tc_stop_1" }],
      createdAt: "2027-01-02T09:00:03.000Z",
    };

    useHelmStore.setState({
      threads: [thread],
      messages: { [threadId]: [msg] },
      chatUis: { [threadId]: [] },
      runs: [run],
      streaming: {},
    });

    const { container } = await dom.mount(<Transcript threadId={threadId} showMinimap={false} />);
    expect(container.textContent).toContain("1 step · stopped");
    expect(container.textContent).not.toContain("working");
    expect(container.querySelector("[data-stopped-note]")?.textContent).toContain("Drivers Table");
  });
});
