import { afterEach, describe, expect, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { resetNative } from "./helpers/native-mocks";
import {
  APP_SCHEMA_VERSION,
  canonicalAppDoc,
  newId,
  type AppDoc,
  type AppFormComponent,
  type AppId,
  type ChatUi,
  type ChatUiId,
  type ComponentId,
  type PageId,
  type QueryId,
  type ThreadId,
} from "@helm/protocol";

const { FormPart } = await import("../components/apps/FormPart");
const { UiPart } = await import("../components/chat/UiPart");
const { TranscriptRowView } = await import("../components/chat/Transcript");
const { clearAllDrafts } = await import("../lib/drafts");
const { Text } = await import("react-native");

let screen: Awaited<ReturnType<typeof openScreen>> | undefined;

const settle = () => new Promise((r) => setTimeout(r, 20));

afterEach(async () => {
  await screen?.close();
  screen = undefined;
  clearAllDrafts();
  resetNative();
});

function makeMobileHost(record: Record<string, unknown>) {
  const appId = "app_01MOBILEFORM0001" as AppId;
  const pageId = "pg_mform001" as PageId;
  const queryId = "qry_mrec01" as QueryId;
  const formId = "cmp_mform1" as ComponentId;

  const form: AppFormComponent = {
    type: "form",
    title: "Edit Order",
    connection: "laundry",
    tool: "order_save",
    record: queryId,
    fields: [
      { id: "fld_mcust", name: "customer", label: "Customer", input: "text", required: true },
      { id: "fld_mnote", name: "notes", label: "Special instructions", input: "textarea", required: false },
    ],
    submitLabel: "Save order",
  };
  const doc: AppDoc = canonicalAppDoc({
    schemaVersion: APP_SCHEMA_VERSION,
    id: appId,
    name: "Intake",
    revision: 1,
    homePageId: pageId,
    connections: { laundry: { name: "Suds & Fold", why: "Orders" } },
    pages: { [pageId]: { name: "Edit", components: [formId] } },
    queries: { [queryId]: { pageId, kind: "get", connection: "laundry", resource: "orders", id: { const: "ord_31" } } },
    components: { [formId]: form },
  });

  const host = {
    appId,
    doc,
    isCompanyApp: false,
    loading: false,
    offline: false,
    entry: { pageId, params: { id: "ord_31" }, state: {} },
    params: { id: "ord_31" },
    pageData: {
      appId,
      pageId,
      docHash: "h1",
      fetchedAt: "2027-01-02T09:45:00.000Z",
      offline: false,
      sources: {
        [queryId]: { queryId, status: "ok" as const, rows: [record], fetchedAt: "2027-01-02T09:45:00.000Z" },
      },
      connections: [],
      warnings: [],
    },
    inputs: () => undefined,
    setInputs: () => {},
    setPage: () => {},
    setSort: () => {},
    resolve: () => ({ kind: "disabled" as const, reason: "" }),
    follow: () => {},
    selected: () => [],
    toggleSelected: () => {},
    clearSelected: () => {},
    runAction: () => {},
    refresh: () => {},
    reset: () => {},
    lookupRecords: async () => [],
    loadRecordHistory: async () => [],
    loadRecordComments: async () => [],
    flagIssue: () => {},
    openChange: () => {},
    openConnections: () => {},
  };

  return { host, formId, form };
}

describe("Mobile forms keep typed text across refreshes and reloads, and offer Use it", () => {
  test("mobile FormPart refreshes untouched fields, preserves touched fields, survives unmount, and offers Use it", async () => {
    const first = makeMobileHost({ id: "ord_31", customer: "Maya Lin", notes: "Original note" });
    screen = await openScreen(<FormPart host={first.host as any} cid={first.formId} component={first.form} />);
    await settle();

    const notesEl = screen.labelled("Special instructions")[0]!;
    expect(notesEl.getAttribute("data-value")).toBe("Original note");

    notesEl.type?.("Keep cashmere flat");
    await settle();
    expect(screen.labelled("Special instructions")[0]?.getAttribute("data-value")).toBe("Keep cashmere flat");

    // Close and reopen with updated server record: untouched `customer` changed, touched `notes` also changed elsewhere.
    await screen.close();
    const second = makeMobileHost({ id: "ord_31", customer: "Maya Chen", notes: "Cold wash only" });
    screen = await openScreen(<FormPart host={second.host as any} cid={second.formId} component={second.form} />);
    await settle();

    expect(screen.labelled("Customer")[0]?.getAttribute("data-value")).toBe("Maya Chen");
    expect(screen.labelled("Special instructions")[0]?.getAttribute("data-value")).toBe("Keep cashmere flat");
    expect(screen.text()).toContain("Cold wash only");
    expect(screen.text()).toContain("Use it");

    // Tap "Use it" to adopt the remote value
    const useIt = screen.labelled("Use updated Special instructions")[0]!;
    expect(useIt).toBeTruthy();
    useIt.press?.();
    await settle();
    expect(screen.labelled("Special instructions")[0]?.getAttribute("data-value")).toBe("Cold wash only");
    expect(screen.text()).not.toContain("Use it");
  });

  test("mobile inline chat form block survives switching chats and never overwrites typed text", async () => {
    const uiId = newId("chatUi") as ChatUiId;
    const threadId = newId("thread") as ThreadId;
    const makeChatFormUi = (defaultNote: string): ChatUi => ({
      id: uiId,
      threadId,
      title: "Quick Driver Note",
      fallback: "Driver note form",
      kind: "blocks",
      payload: {
        blocks: [
          {
            type: "form",
            title: "Driver Note",
            action: "save_note",
            fields: [
              { name: "driver", label: "Driver", type: "text", defaultValue: "Alex" },
              { name: "note", label: "Note", type: "textarea", defaultValue: defaultNote },
            ],
          },
        ],
      },
      createdAt: "2027-01-02T09:45:00.000Z",
    });

    screen = await openScreen(<UiPart ui={makeChatFormUi("Leave at porch")} />);
    await settle();
    screen.labelled("Note")[0]?.type?.("Call on arrival");
    await settle();
    expect(screen.labelled("Note")[0]?.getAttribute("data-value")).toBe("Call on arrival");

    await screen.close();
    screen = await openScreen(<UiPart ui={makeChatFormUi("Ring bell twice")} />);
    await settle();
    expect(screen.labelled("Note")[0]?.getAttribute("data-value")).toBe("Call on arrival");
    expect(screen.text()).toContain("Ring bell twice");
    expect(screen.text()).toContain("Use it");
  });
});

describe("Mobile UiPart timeout shows plain text with Show again and Transcript keeps standalone shown views", () => {
  test("WebView that never reports ready falls back to plain text with Show again and retries on tap", async () => {
    let mountCount = 0;
    const NeverReadyWebView = () => {
      mountCount += 1;
      return <Text>WEBVIEW_LOADING_{mountCount}</Text>;
    };

    const ui: ChatUi = {
      id: newId("chatUi") as ChatUiId,
      threadId: newId("thread") as ThreadId,
      title: "Slow Phone View",
      fallback: "Fallback phone summary: 7 ready.",
      kind: "html",
      payload: { html: "<div>never boots</div>" },
      createdAt: "2027-01-02T09:45:00.000Z",
    };

    screen = await openScreen(<UiPart ui={ui} WebViewComponent={NeverReadyWebView as any} bootTimeoutMs={60} />);
    await settle();
    expect(screen.text()).toContain("WEBVIEW_LOADING_1");

    await new Promise((r) => setTimeout(r, 120));
    expect(screen.text()).toContain("Something in this view broke");
    expect(screen.text()).toContain("Fallback phone summary: 7 ready.");
    expect(screen.text()).toContain("Show again");

    const showAgainBtn = screen.labelled("Show again")[0]!;
    expect(showAgainBtn).toBeTruthy();
    showAgainBtn.press?.();
    await settle();
    expect(screen.text()).toContain("WEBVIEW_LOADING_2");
  });

  test("TranscriptRowView renders standalone shown view row with stopped note", async () => {
    const ui: ChatUi = {
      id: newId("chatUi") as ChatUiId,
      threadId: newId("thread") as ThreadId,
      title: "Kept Phone View",
      fallback: "Summary stays visible",
      kind: "blocks",
      payload: { blocks: [{ type: "metrics", items: [{ label: "Ready", value: "5" }] }] },
      createdAt: "2027-01-02T09:45:00.000Z",
    };
    const callbacks = {
      roleName: "Helm",
      commandsRunning: false,
      retrying: false,
      machineLabelFor: () => undefined,
      retryLabelFor: () => undefined,
      onLoadDetails: async () => {},
      onRetryRun: () => {},
      onRunMissed: () => {},
      onDismissRun: () => {},
      onRetryOutbox: () => {},
      onDiscardOutbox: () => {},
      onOpenThread: () => {},
      onJumpToMessage: () => {},
    };
    screen = await openScreen(
      <TranscriptRowView
        item={{ kind: "ui", key: `ui:${ui.id}`, ui, continued: false, createdAt: ui.createdAt, cutShort: "Stopped before it was finished." }}
        callbacks={callbacks}
      />,
    );
    await settle();
    expect(screen.text()).toContain("Kept Phone View");
    expect(screen.text()).toContain("Stopped before it was finished.");
  });
});
