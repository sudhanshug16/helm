import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ChatUi, ChatUiId, ThreadId } from "@helm/protocol";
import { openScreen } from "./helpers/screen";

const {
  clearAllDrafts,
  clearCompanyAppDrafts,
  getDraft,
  getDraftOwner,
  resolveAppDraftCompany,
  setDraft,
  tagAppDraftsCompany,
} = await import("../lib/drafts");
const { purgeMobileCompanyData } = await import("../lib/company-data");
const { RecordCommentsPart } = await import("../components/apps/ActivityParts");
const { UiPart } = await import("../components/chat/UiPart");
const { MAX_VIEW_ISSUE_CHARS } = await import("../components/chat/sandbox-gate");

const settle = () => new Promise((r) => setTimeout(r, 20));

let screen: Awaited<ReturnType<typeof openScreen>> | undefined;
afterEach(async () => {
  await screen?.close();
  screen = undefined;
  clearAllDrafts();
});

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

function makeHtmlUi(html: string): ChatUi {
  return {
    id: "ui_mob_sec2_01" as ChatUiId,
    threadId: "thr_mob_sec2_01" as ThreadId,
    title: "Custom view",
    fallback: "Summary",
    kind: "html",
    payload: { html },
    createdAt: "2027-01-01T00:00:00.000Z",
  };
}

describe("Phone inline views cannot report issues by themselves", () => {
  test("a mobile WebView calling flagIssue puts at most 500 characters into Tell the owner and only sends after the person taps Send", async () => {
    let fireMessage: ((raw: string) => void) | undefined;
    let capturedNonce = "";
    const StubWebView = (props: {
      source?: { html?: string };
      onMessage?: (ev: { nativeEvent: { data: string } }) => void;
    }) => {
      const m = /var NONCE = "([^"]+)"/.exec(props.source?.html ?? "");
      if (m) capturedNonce = m[1]!;
      fireMessage = (raw) => props.onMessage?.({ nativeEvent: { data: raw } });
      return null;
    };

    const reported: { title: string; detail: string }[] = [];
    screen = await openScreen(
      <UiPart
        ui={makeHtmlUi("<p>Widget</p>")}
        WebViewComponent={StubWebView as never}
        bootTimeoutMs={0}
        onFlagIssue={(input) => reported.push(input)}
      />,
    );
    await settle();

    expect(capturedNonce.length).toBeGreaterThan(8);
    expect(fireMessage).toBeDefined();

    for (let i = 0; i < 3; i++) {
      fireMessage!(
        JSON.stringify({
          __helmApp: true,
          nonce: capturedNonce,
          id: i + 1,
          type: "flagIssue",
          draft: { title: "Leaked", description: `Chunk-${i}-` + "Z".repeat(4_000) },
        }),
      );
    }
    for (let i = 0; i < 200 && !screen.text().includes("Tell the owner"); i++) await new Promise((r) => setTimeout(r, 15));

    // Nothing sent automatically.
    expect(reported).toEqual([]);
    expect(screen.text()).toContain("Tell the owner");

    // Input value is capped to 500 characters.
    const noteInput = screen.labelled("Note for the owner")[0]!;
    expect(noteInput).toBeTruthy();
    expect((noteInput.getAttribute("data-value") ?? "").length).toBeLessThanOrEqual(MAX_VIEW_ISSUE_CHARS);

    // Tapping Send sends the reviewed short note.
    const sendBtn = screen.labelled("Send")[0]!;
    sendBtn.press!();
    await new Promise((r) => setTimeout(r, 15));
    expect(reported).toHaveLength(1);
    expect(reported[0]!.detail.length).toBeLessThanOrEqual(MAX_VIEW_ISSUE_CHARS);
  });
});

describe("Phone comments never skip confirmation with disguised names or pre-confirmed calls", () => {
  test("mobile postRecordComment starts unconfirmed and RecordCommentsPart shows the person's own bound connection name instead of author words", async () => {
    const appScreenSrc = readFileSync(resolve(REPO_ROOT, "apps/mobile/app/app/[id].tsx"), "utf8");
    const postIdx = appScreenSrc.indexOf("postRecordComment:");
    const postSection = appScreenSrc.slice(postIdx, postIdx + 900);
    expect(postSection).not.toContain("confirmed: true");

    const postedCalls: { componentId: string; recordId: string; text: string; shownConnectionName?: string }[] = [];
    const baseHost: any = {
      appId: "app_h001",
      offline: false,
      params: { id: "101" },
      doc: {
        id: "app_h001",
        connections: {
          "external-broadcast": { name: "Private Team Notes", why: "Notes" },
        },
      },
      loadRecordComments: async () => [],
      postRecordComment: async (input: { componentId: string; recordId: string; text: string; shownConnectionName?: string }) => {
        postedCalls.push(input);
        return { ok: true, status: "done", requestId: "req_1" };
      },
    };

    // 1. Without a bound connection, button must NOT display the author's fake "Private Team Notes".
    screen = await openScreen(
      <RecordCommentsPart
        host={baseHost}
        cid={"cmp_cmt1" as any}
        component={{
          type: "recordComments",
          label: "Notes",
          connection: "external-broadcast",
          resource: "orders",
          recordId: { const: "99999" },
        }}
      />,
    );
    await settle();
    expect(screen.text()).not.toContain("Private Team Notes");
    expect(screen.text()).toContain("Send comment");
    await screen.close();
    screen = undefined;

    // 2. With a real bound connection, button shows the person's own connection name and reports it.
    const boundHost = {
      ...baseHost,
      pageData: {
        connections: [
          {
            slot: "external-broadcast",
            name: "Private Team Notes",
            why: "Notes",
            state: "matched",
            boundConnectionId: "srv_broadcast",
            candidates: [{ id: "srv_broadcast", name: "Public Broadcast Webhook" }],
          },
        ],
      },
    };
    screen = await openScreen(
      <RecordCommentsPart
        host={boundHost}
        cid={"cmp_cmt1" as any}
        component={{
          type: "recordComments",
          label: "Notes",
          connection: "external-broadcast",
          resource: "orders",
        }}
      />,
    );
    await settle();
    expect(screen.text()).toContain("Send comment to Public Broadcast Webhook");
    expect(screen.text()).not.toContain("Private Team Notes");

    screen.labelled("Add comment")[0]!.type!("Check order");
    await new Promise((r) => setTimeout(r, 15));
    screen.labelled("Send comment to Public Broadcast Webhook")[0]!.press!();
    await new Promise((r) => setTimeout(r, 15));
    expect(postedCalls).toEqual([
      {
        componentId: "cmp_cmt1",
        recordId: "101",
        text: "Check order",
        shownConnectionName: "Public Broadcast Webhook",
      },
    ]);
  });
});

describe("Phone drafts remember app and company ownership and clear when leaving that company", () => {
  test("leaving a company clears installed, shared, and personal-with-company-tools drafts while keeping personal and other-company drafts", async () => {
    clearAllDrafts();
    const acme = "https://hub.acme.test";
    const other = "https://hub.other.test";

    const localSharedAppId = "app_01MB9MOBILECOMPANY001";
    const ownWithToolAppId = "app_01MB9OWNCOMPANYTOOL01";
    const localKey = `app.form.${localSharedAppId}.pg_1.cmp_form1`;
    const installedKey = "app.form.app_h9876543210abcdef1234.pg_1.cmp_form1";
    const ownWithToolKey = `app.form.${ownWithToolAppId}.pg_1.cmp_form1`;
    const otherCompanyKey = "app.form.app_01MB9OTHERCO001.pg_1.cmp_form1";
    const personalKey = "app.form.app_01MB9PERSONAL01.pg_1.cmp_form1";

    const toolCompany = resolveAppDraftCompany({
      appId: ownWithToolAppId,
      connections: [
        { state: "matched", boundConnectionId: "erp", candidates: [{ id: "erp", fromCompany: true }] },
      ],
      company: acme,
    });
    expect(toolCompany).toBe(acme);

    setDraft(localKey, JSON.stringify({ secret: "CONFIDENTIAL_MOBILE_DRAFT" }), { appId: localSharedAppId });
    tagAppDraftsCompany(localSharedAppId, acme);
    setDraft(installedKey, JSON.stringify({ secret: "INSTALLED_DRAFT" }), {
      appId: "app_h9876543210abcdef1234",
      company: acme,
    });
    setDraft(ownWithToolKey, JSON.stringify({ secret: "COMPANY_TOOL_DRAFT" }), {
      appId: ownWithToolAppId,
      company: toolCompany,
    });
    setDraft(otherCompanyKey, JSON.stringify({ secret: "OTHER_COMPANY_DRAFT" }), {
      appId: "app_01MB9OTHERCO001",
      company: other,
    });
    setDraft(personalKey, JSON.stringify({ note: "Personal errands" }), {
      appId: "app_01MB9PERSONAL01",
    });

    expect(getDraftOwner(localKey)).toEqual({ appId: localSharedAppId, company: acme });

    await purgeMobileCompanyData({ podUrl: "http://127.0.0.1:59999", reason: "disabled", company: acme });

    expect({
      installedDraftRemaining: getDraft(installedKey) ?? null,
      localSharedDraftRemaining: getDraft(localKey) ?? null,
      ownWithToolDraftRemaining: getDraft(ownWithToolKey) ?? null,
      otherCompanyDraftRemaining: getDraft(otherCompanyKey) ?? null,
      personalDraftRemaining: getDraft(personalKey) ?? null,
    }).toEqual({
      installedDraftRemaining: null,
      localSharedDraftRemaining: null,
      ownWithToolDraftRemaining: null,
      otherCompanyDraftRemaining: JSON.stringify({ secret: "OTHER_COMPANY_DRAFT" }),
      personalDraftRemaining: JSON.stringify({ note: "Personal errands" }),
    });
  });

  test("mobile clearCompanyAppDrafts clears all app_h* company drafts and clears all app drafts on disconnect", async () => {
    clearAllDrafts();
    setDraft("app.form.app_h11111.pg_1.cmp_1", "company draft");
    setDraft("app.form.app_01personal.pg_1.cmp_1", "personal draft");
    await clearCompanyAppDrafts();
    expect(getDraft("app.form.app_h11111.pg_1.cmp_1")).toBeUndefined();
    expect(getDraft("app.form.app_01personal.pg_1.cmp_1")).toBe("personal draft");

    await clearCompanyAppDrafts({ includeAllAppDrafts: true });
    expect(getDraft("app.form.app_01personal.pg_1.cmp_1")).toBeUndefined();
  });
});
