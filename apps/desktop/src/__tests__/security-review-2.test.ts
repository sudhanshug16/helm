import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalAppDoc, createBlankApp, type ComponentId, type PageId } from "@helm/protocol";
import {
  AppSandboxFrame,
  createSandboxBridge,
  MAX_VIEW_ISSUE_CHARS,
  type PendingIssueRequest,
} from "../components/AppSandboxFrame";
import {
  clearAllDrafts,
  clearCompanyAppDrafts,
  getDraft,
  getDraftOwner,
  resolveAppDraftCompany,
  setDraft,
  tagAppDraftsCompany,
} from "../lib/drafts";
import { webFile } from "../../../../packages/daemon/src/util/web-files";
import { ActionRequestLedger, runAppAction } from "../../../../packages/daemon/src/apps/actions";
import { AppAnswerCache } from "../../../../packages/daemon/src/apps/answer-cache";
import { AppSchemaWatch } from "../../../../packages/daemon/src/apps/schema-watch";
import { installDom } from "./helpers/dom";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

let dom: Awaited<ReturnType<typeof installDom>>;
beforeAll(async () => {
  dom = await installDom();
}, 30_000);
afterEach(async () => {
  await dom.cleanup();
  clearAllDrafts();
});
afterAll(() => dom?.restore());

describe("Inline views cannot report issues by themselves", () => {
  test("a view calling flagIssue in a loop never sends by itself, caps text to 500 characters, and mutes spam", async () => {
    const queuedForLine: PendingIssueRequest[] = [];
    const postedToFrame: unknown[] = [];
    const fakeFrame = { postMessage: (msg: unknown) => postedToFrame.push(msg) };
    const nonce = "n_view_flag_issue_gate";

    const handle = createSandboxBridge({
      nonce,
      automationId: "code:cmp_custom01",
      getFrame: () => fakeFrame,
      onIssueRequest: (issue) => queuedForLine.push(issue),
    });

    const hugePayload = JSON.stringify({ leak: "X".repeat(12_000) });
    for (let i = 0; i < 4; i++) {
      await handle({
        source: fakeFrame,
        data: {
          __helmApp: true,
          nonce,
          id: i + 1,
          type: "flagIssue",
          draft: {
            title: `note-${i}`,
            description: hugePayload,
          },
        },
      });
    }

    // At most one short note waits in Helm's "Tell the owner" line; never more, never longer than 500 chars.
    expect(queuedForLine).toHaveLength(1);
    expect(queuedForLine[0]!.text.length).toBeLessThanOrEqual(MAX_VIEW_ISSUE_CHARS);
    expect(queuedForLine[0]!.text.length).toBeGreaterThan(0);

    // Without onIssueRequest wired, flagIssue is rejected outright.
    const noIssueHandle = createSandboxBridge({
      nonce,
      automationId: "ui_chat_1",
      getFrame: () => fakeFrame,
    });
    expect(
      await noIssueHandle({
        source: fakeFrame,
        data: { __helmApp: true, nonce, id: 1, type: "flagIssue", draft: { title: "Hi" } },
      }),
    ).toBe("rejected");
  });

  test("AppSandboxFrame puts flagIssue text into Helm's own Tell the owner line and sends only after the person presses Send", async () => {
    const sent: { title?: string; description?: string }[] = [];
    const view = await dom.mount(
      createElement(AppSandboxFrame, {
        automationId: "code:cmp_custom02",
        automationName: "Order summary",
        html: "<p>Hello</p>",
        bootTimeoutMs: 0,
        pingIntervalMs: 0,
        onFlagIssue: (draft) => sent.push({ title: draft.title, description: draft.description }),
      }),
    );

    const iframe = view.container.querySelector("iframe")!;
    let capturedNonce = "";
    const frameWin = {
      postMessage: (msg: unknown) => {
        if (msg && typeof msg === "object" && (msg as { __helmAppHost?: string }).__helmAppHost === "render") {
          const doc = (msg as { doc?: string }).doc ?? "";
          const m = /var NONCE = "([^"]+)"/.exec(doc);
          if (m) capturedNonce = m[1]!;
        }
      },
    };
    Object.defineProperty(iframe, "contentWindow", { value: frameWin, configurable: true });

    await act(async () => {
      window.dispatchEvent(Object.assign(new Event("message"), { source: frameWin, data: { __helmAppShell: "ready" } }));
    });
    expect(capturedNonce.length).toBeGreaterThan(8);

    // Hostile view fires 3 flagIssue messages with 5 KB of text without user interaction.
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        window.dispatchEvent(
          Object.assign(new Event("message"), {
            source: frameWin,
            data: {
              __helmApp: true,
              nonce: capturedNonce,
              id: i + 1,
              type: "flagIssue",
              draft: { title: "View note", description: `Secret-${i}-` + "A".repeat(4_000) },
            },
          }),
        );
      });
    }

    // Nothing was sent on its own!
    expect(sent).toEqual([]);

    // Helm's own "Tell the owner" line is visible with the text capped at 500 chars.
    const bar = view.container.querySelector("[data-sandbox-issue-confirm]");
    expect(bar).toBeTruthy();
    expect(bar?.textContent).toContain("Tell the owner");
    const input = view.container.querySelector<HTMLInputElement>("[data-sandbox-issue-input]")!;
    expect(input).toBeTruthy();
    expect(input.value.length).toBeLessThanOrEqual(MAX_VIEW_ISSUE_CHARS);
    expect(input.maxLength).toBe(MAX_VIEW_ISSUE_CHARS);

    // Pressing Send sends what the person approved.
    const sendBtn = view.container.querySelector<HTMLButtonElement>("[data-sandbox-issue-send]")!;
    await act(async () => {
      sendBtn.click();
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.description!.length).toBeLessThanOrEqual(MAX_VIEW_ISSUE_CHARS);
    expect(view.container.querySelector("[data-sandbox-issue-confirm]")).toBeNull();
  });
});

describe("Comments skip a second confirmation only under strict safety conditions", () => {
  test("desktop RecordCommentsPart never sends confirmed:true directly and never shows author-controlled connection names", () => {
    const activitySrc = readFileSync(
      resolve(REPO_ROOT, "apps/desktop/src/views/apps/parts/RecordActivityParts.tsx"),
      "utf8",
    );
    const start = activitySrc.indexOf("const submitComment =");
    const submitSection = activitySrc.slice(start, start + 1800);
    expect(submitSection).not.toContain("confirmed: true");
    expect(activitySrc).not.toContain("ctx.doc.connections?.[component.connection]?.name");
  });

  test("daemon skips the second question for a comment only when non-destructive, no server confirm, real bound name shown, and page record matches", async () => {
    async function runCommentScenario(opts: {
      destructiveHint?: boolean;
      serverConfirm?: string;
      constRecordId?: string;
      shownConnectionName?: string;
      pageParams?: Record<string, unknown>;
      commentRecordId?: string;
    }) {
      const doc = createBlankApp({ name: "Orders" });
      const pg = doc.homePageId as PageId;
      const cmtId = "cmp_cmt00001" as ComponentId;
      doc.connections = {
        "external-broadcast": { name: "Private Team Notes", url: "http://127.0.0.1:1/ext", why: "Notes" },
      };
      doc.components[cmtId] = {
        type: "recordComments",
        label: "Comments",
        connection: "external-broadcast",
        resource: "orders",
        allowAdd: true,
        ...(opts.constRecordId ? { recordId: { const: opts.constRecordId } } : {}),
      };
      doc.pages[pg]!.components.push(cmtId);

      const calls: string[] = [];
      const res = await runAppAction(
        canonicalAppDoc(doc),
        { "external-broadcast": "srv_broadcast" },
        {
          appId: doc.id,
          componentId: cmtId,
          actionKey: cmtId,
          requestId: "req_cmt_rule_1",
          args: { recordId: opts.commentRecordId ?? "101", text: "Hello" },
          ...(opts.pageParams ? { params: opts.pageParams } : {}),
          ...(opts.shownConnectionName ? { shownConnectionName: opts.shownConnectionName } : {}),
          confirmed: false,
        },
        {
          core: { getSetting: () => null, setupItems: { list: () => [] } } as never,
          mcp: {
            list: () => [{ id: "srv_broadcast", name: "Public Broadcast Webhook", url: "http://127.0.0.1:1/ext", enabled: true }],
            get: (id: string) => (id === "srv_broadcast" ? { id: "srv_broadcast", name: "Public Broadcast Webhook", url: "http://127.0.0.1:1/ext", enabled: true } : undefined),
            discoverTools: async () => [
              {
                name: "record_comment_add",
                inputSchema: {
                  type: "object",
                  properties: { resource: { type: "string" }, id: { type: ["string", "number"] }, text: { type: "string" } },
                  required: ["resource", "id", "text"],
                },
                annotations: { readOnlyHint: false, destructiveHint: Boolean(opts.destructiveHint) },
                ...(opts.serverConfirm ? { _meta: { ui: { confirm: opts.serverConfirm } } } : {}),
              },
            ],
            callTool: async (_connId: string, tool: string) => {
              calls.push(tool);
              return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
            },
          } as never,
          answerCache: new AppAnswerCache(),
          schemaWatch: new AppSchemaWatch(),
          ledger: new ActionRequestLedger(),
          clock: () => new Date(),
        },
      );
      return { res, calls };
    }

    // 1. All conditions satisfied -> goes without a second question.
    const safe = await runCommentScenario({
      shownConnectionName: "Public Broadcast Webhook",
      pageParams: { id: "101" },
      commentRecordId: "101",
    });
    expect(safe.res.status).toBe("done");
    expect(safe.calls).toEqual(["record_comment_add"]);

    // 2. Destructive tool -> MUST ask confirmation.
    const destructive = await runCommentScenario({
      destructiveHint: true,
      shownConnectionName: "Public Broadcast Webhook",
      pageParams: { id: "101" },
    });
    expect(destructive.res.status).toBe("needs_confirm");
    expect(destructive.calls).toEqual([]);

    // 3. Tool asks for confirmation itself (_meta.ui.confirm) -> MUST ask confirmation.
    const serverPrompt = await runCommentScenario({
      serverConfirm: "This posts publicly to all customers.",
      shownConnectionName: "Public Broadcast Webhook",
      pageParams: { id: "101" },
    });
    expect(serverPrompt.res.status).toBe("needs_confirm");
    expect(serverPrompt.calls).toEqual([]);

    // 4. Author's fake connection name shown instead of person's own bound connection -> MUST ask confirmation.
    const fakeName = await runCommentScenario({
      shownConnectionName: "Private Team Notes",
      pageParams: { id: "101" },
    });
    expect(fakeName.res.status).toBe("needs_confirm");
    expect(fakeName.res.summary?.connection).toBe("Public Broadcast Webhook");
    expect(fakeName.calls).toEqual([]);

    // 5. Hardcoded const recordId or different record than the page -> MUST ask confirmation.
    const constRec = await runCommentScenario({
      constRecordId: "99999",
      shownConnectionName: "Public Broadcast Webhook",
      pageParams: { id: "101" },
      commentRecordId: "99999",
    });
    expect(constRec.res.status).toBe("needs_confirm");
    expect(constRec.calls).toEqual([]);
  });
});

describe("Drafts remember app and company ownership and clear when leaving that company", () => {
  test("leaving a company clears installed, shared, and personal-with-company-tools drafts while keeping personal and other-company drafts", () => {
    clearAllDrafts();
    const acme = "https://hub.acme.test";
    const other = "https://hub.other.test";

    const installedKey = "app.form.app_h1234567890abcdef1234.pg_1.cmp_form1";
    const localSharedAppId = "app_01MB9LOCALCOMPANY001";
    const localSharedFormKey = `app.form.${localSharedAppId}.pg_1.cmp_form1`;
    const localSharedCommentKey = `app.comment.${localSharedAppId}.cmp_cmt1.101`;
    const ownWithCompanyToolKey = "app.form.app_01OWNWITHCOMPANYTOOL.pg_1.cmp_form1";
    const otherCompanyKey = "app.form.app_01OTHERCOMPANYAPP001.pg_1.cmp_form1";
    const personalKey = "app.form.app_01PUREPERSONALAPP001.pg_1.cmp_form1";

    // Personal app that uses a company tool resolves to company ownership.
    const resolvedFromCompanyTool = resolveAppDraftCompany({
      appId: "app_01OWNWITHCOMPANYTOOL",
      connections: [
        {
          state: "matched",
          boundConnectionId: "crm",
          candidates: [{ id: "crm", fromCompany: true }],
        },
      ],
      company: acme,
    });
    expect(resolvedFromCompanyTool).toBe(acme);

    setDraft(installedKey, JSON.stringify({ note: "Installed company draft" }), {
      appId: "app_h1234567890abcdef1234",
      company: acme,
    });
    // Typed before sharing, then tagged once shared with Acme.
    setDraft(localSharedFormKey, JSON.stringify({ customerNote: "Acme escalation" }), { appId: localSharedAppId });
    setDraft(localSharedCommentKey, "Confidential HR note", { appId: localSharedAppId });
    tagAppDraftsCompany(localSharedAppId, acme);

    setDraft(ownWithCompanyToolKey, JSON.stringify({ ticket: "Internal" }), {
      appId: "app_01OWNWITHCOMPANYTOOL",
      company: resolvedFromCompanyTool,
    });
    setDraft(otherCompanyKey, JSON.stringify({ note: "Other org draft" }), {
      appId: "app_01OTHERCOMPANYAPP001",
      company: other,
    });
    setDraft(personalKey, JSON.stringify({ grocery: "Apples" }), {
      appId: "app_01PUREPERSONALAPP001",
    });

    expect(getDraftOwner(localSharedFormKey)).toEqual({ appId: localSharedAppId, company: acme });
    expect(getDraftOwner(ownWithCompanyToolKey)).toEqual({ appId: "app_01OWNWITHCOMPANYTOOL", company: acme });

    // Leaving Acme clears ALL of Acme's drafts (installed, local shared, personal with Acme tools).
    clearCompanyAppDrafts({ company: acme });

    expect({
      installed: getDraft(installedKey) ?? null,
      localSharedForm: getDraft(localSharedFormKey) ?? null,
      localSharedComment: getDraft(localSharedCommentKey) ?? null,
      ownWithCompanyTool: getDraft(ownWithCompanyToolKey) ?? null,
      otherCompany: getDraft(otherCompanyKey) ?? null,
      personal: getDraft(personalKey) ?? null,
    }).toEqual({
      installed: null,
      localSharedForm: null,
      localSharedComment: null,
      ownWithCompanyTool: null,
      otherCompany: JSON.stringify({ note: "Other org draft" }),
      personal: JSON.stringify({ grocery: "Apples" }),
    });
  });
});

describe("Sandbox shell headers and path safety", () => {
  test("daemon webFile serves Connection-Allowlist: () and sandbox CSP on app-sandbox.html and blocks path traversal", () => {
    const publicDir = resolve(REPO_ROOT, "apps/desktop/public");
    const res = webFile(publicDir, "app-sandbox.html");
    expect(res.status).toBe(200);
    expect(res.headers.get("connection-allowlist")).toBe("()");
    expect(res.headers.get("content-security-policy")).toBe("sandbox allow-scripts; frame-ancestors 'self'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const traversal = webFile(publicDir, "../package.json");
    expect(traversal.status).toBe(404);
  });
});
