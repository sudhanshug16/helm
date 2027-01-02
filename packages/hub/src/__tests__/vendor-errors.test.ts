import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { issueApiKey } from "../auth";
import { buildSafeVendorErrorResponse, filterVendorErrorJson, mentionsAccountBehindHub } from "../providers/access";
import { isRequestDependentLimitError } from "../providers/pool";
import { createHubServer, type HubServer, type HubServerOptions } from "../server";
import { call, createUser } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function makeTempDir(prefix = "helm-vendor-err-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHub(opts: Partial<HubServerOptions> & { dataDir?: string } = {}): HubServer {
  const dataDir = opts.dataDir ?? makeTempDir();
  const hub = createHubServer({
    dataDir,
    publicUrl: "https://hub.test",
    env: {},
    log: () => {},
    finishAnswersMs: 500,
    ...opts,
  });
  cleanups.push(() => hub.close());
  return hub;
}

describe("Vendor error allow-list, admin/member split, unified stream/array filter, and ReDoS guard", () => {
  test("HTTP table (admin vs member): allow-listed request errors pass cleanly for members; surrounding text stripped; unknown/account 4xx redacted for members (keeping known type/code) while admins get raw 4xx", async () => {
    interface Case {
      name: string;
      vendor: "claude" | "codex" | "antigravity";
      status: number;
      body: Record<string, unknown> | Record<string, unknown>[];
      /** What an admin (Hub owner) receives: "raw" (exact vendor body) or "plain" (401/403/5xx). */
      admin: "raw" | "plain";
      /** What an ordinary member receives: "exact" (same JSON), "sentence" (matched allow-list sentence only), or "plain" (plain Hub text). */
      member: "exact" | "sentence" | "plain";
      /** For member="sentence", the exact allowed sentence expected. */
      expectedMemberMessage?: string;
      /** For member="plain", known safe type/code expected to be preserved. */
      expectedMemberType?: string;
      expectedMemberCode?: string;
      /** Needles that must NEVER appear in the member response. */
      forbiddenForMember?: string[];
    }

    const cases: Case[] = [
      // --- Claude 2.1 allow-listed request errors ---
      {
        name: "claude: prompt is too long (215432 > 200000)",
        vendor: "claude",
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 215432 tokens > 200000 maximum" } },
        admin: "raw",
        member: "exact",
      },
      {
        name: "claude: input length and max_tokens exceed context limit (even with account labeled Max)",
        vendor: "claude",
        status: 400,
        body: {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "input length and `max_tokens` exceed context limit: 195000 + 8192 > 200000, decrease input length or `max_tokens` and try again",
          },
        },
        admin: "raw",
        member: "exact",
      },
      {
        name: "claude: Could not process image",
        vendor: "claude",
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "messages.0.content.1.image.source.base64.data: Could not process image" } },
        admin: "raw",
        member: "exact",
      },
      {
        name: "claude: Could not process PDF",
        vendor: "claude",
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "messages.0.content.0.document: Could not process PDF" } },
        admin: "raw",
        member: "exact",
      },
      {
        name: "claude: thinking blocks cannot be modified",
        vendor: "claude",
        status: 400,
        body: {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "messages.1.content.0: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified.",
          },
        },
        admin: "raw",
        member: "exact",
      },
      {
        name: "claude: tool_use without tool_result pair",
        vendor: "claude",
        status: 400,
        body: {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "messages.3.content.0: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_01abc",
          },
        },
        admin: "raw",
        member: "exact",
      },
      {
        name: "claude: schema/field error messages.3.content.0",
        vendor: "claude",
        status: 400,
        body: {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "messages.3.content.0.text: Field required",
          },
        },
        admin: "raw",
        member: "exact",
      },
      {
        name: "claude: 404 not_found_error for unknown model",
        vendor: "claude",
        status: 404,
        body: { type: "error", error: { type: "not_found_error", message: "model: claude-nonexistent-99" } },
        admin: "raw",
        member: "exact",
      },
      {
        name: "claude: 413 request_too_large",
        vendor: "claude",
        status: 413,
        body: { type: "error", error: { type: "request_too_large", message: "Request exceeds the maximum size." } },
        admin: "raw",
        member: "exact",
      },
      {
        name: "claude: request-dependent 429 prompt too long",
        vendor: "claude",
        status: 429,
        body: { type: "error", error: { type: "rate_limit_error", message: "Prompt is too long: 250000 tokens > 200000 maximum" } },
        admin: "raw",
        member: "exact",
      },
      {
        name: "claude: anchored extraction strips surrounding org/email text and extra fields for member, keeps raw for admin",
        vendor: "claude",
        status: 400,
        body: {
          type: "error",
          org_id: "org_known_991",
          error: {
            type: "invalid_request_error",
            message: "For exec-seat@corp.example.test (org_known_991): prompt is too long: 215432 tokens > 200000 maximum. See billing.",
          },
        },
        admin: "raw",
        member: "sentence",
        expectedMemberMessage: "prompt is too long: 215432 tokens > 200000 maximum",
        forbiddenForMember: ["exec-seat@corp.example.test", "org_known_991", "billing"],
      },

      // --- Codex 0.180 allow-listed request errors ---
      {
        name: "codex: context_length_exceeded with param",
        vendor: "codex",
        status: 400,
        body: {
          error: {
            type: "invalid_request_error",
            code: "context_length_exceeded",
            message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
            param: "input",
          },
        },
        admin: "raw",
        member: "exact",
      },
      {
        name: "codex: previous_response_not_found",
        vendor: "codex",
        status: 400,
        body: {
          error: {
            type: "invalid_request_error",
            code: "previous_response_not_found",
            message: "Previous response with id 'resp_12345' not found.",
            param: "previous_response_id",
          },
        },
        admin: "raw",
        member: "exact",
      },
      {
        name: "codex: invalid_image_request",
        vendor: "codex",
        status: 400,
        body: { error: { type: "invalid_request_error", code: "invalid_image_request", message: "Invalid image data." } },
        admin: "raw",
        member: "exact",
      },
      {
        name: "codex: 404 model_not_found",
        vendor: "codex",
        status: 404,
        body: { error: { type: "invalid_request_error", code: "model_not_found", message: "The model `gpt-99` does not exist." } },
        admin: "raw",
        member: "exact",
      },

      // --- Antigravity / Gemini allow-listed request errors ---
      {
        name: "antigravity: input token count exceeds maximum with Google BadRequest details (even with account labeled Pro)",
        vendor: "antigravity",
        status: 400,
        body: {
          error: {
            code: 400,
            status: "INVALID_ARGUMENT",
            message: "The input token count (1100000) exceeds the maximum number of tokens allowed (1048576) for model gemini-2.5-pro.",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.BadRequest",
                fieldViolations: [{ field: "contents", description: "input token count exceeds maximum" }],
              },
            ],
          },
        },
        admin: "raw",
        member: "exact",
      },
      {
        name: "antigravity: Google JSON array [{ error }] passes cleanly on allow-listed error",
        vendor: "antigravity",
        status: 400,
        body: [
          {
            error: {
              code: 400,
              status: "INVALID_ARGUMENT",
              message: "The input token count exceeds the maximum number of tokens allowed (1048576).",
            },
          },
        ],
        admin: "raw",
        member: "exact",
      },
      {
        name: "antigravity: missing thought_signature",
        vendor: "antigravity",
        status: 400,
        body: {
          error: {
            code: 400,
            status: "INVALID_ARGUMENT",
            message: "Function call is missing a thought_signature in functionCall parts.",
          },
        },
        admin: "raw",
        member: "exact",
      },
      {
        name: "antigravity: 422 unsupported schema construct",
        vendor: "antigravity",
        status: 422,
        body: { error: { code: 422, status: "INVALID_ARGUMENT", message: "Unsupported schema construct in responseSchema." } },
        admin: "raw",
        member: "exact",
      },

      // --- Un-allow-listed / account-disclosing 400/404: RAW for admin, PLAIN (with known type/code) for member ---
      {
        name: "claude 400: credit balance / billing wording",
        vendor: "claude",
        status: 400,
        body: {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing.",
          },
        },
        admin: "raw",
        member: "plain",
        expectedMemberType: "invalid_request_error",
        forbiddenForMember: ["credit balance", "Plans & Billing"],
      },
      {
        name: "claude 400: novel unknown error not on allow-list (default-deny for members!)",
        vendor: "claude",
        status: 400,
        body: {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "Internal entitlement flag alpha-preview-92 is off for seat delta.",
          },
        },
        admin: "raw",
        member: "plain",
        expectedMemberType: "invalid_request_error",
        forbiddenForMember: ["alpha-preview-92", "seat delta"],
      },
      {
        name: "claude 400: mentions email address",
        vendor: "claude",
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "Feature disabled for exec-seat@corp.example.test" } },
        admin: "raw",
        member: "plain",
        expectedMemberType: "invalid_request_error",
        forbiddenForMember: ["exec-seat@corp.example.test"],
      },
      {
        name: "codex 400: workspace inference hook blocked (unknown code NOT preserved)",
        vendor: "codex",
        status: 400,
        body: { error: { type: "invalid_request_error", code: "inference_hook_denied", message: "Your workspace inference hook blocked this request." } },
        admin: "raw",
        member: "plain",
        expectedMemberType: "invalid_request_error",
        expectedMemberCode: "invalid_request_error",
        forbiddenForMember: ["workspace inference hook", "inference_hook_denied"],
      },
      {
        name: "codex 404: Usage Tier 3 + Codex metadata.organizations title (keeps known model_not_found code)",
        vendor: "codex",
        status: 404,
        body: {
          error: {
            type: "invalid_request_error",
            code: "model_not_found",
            message: "This model requires Usage Tier 3 for Acme Codex Corp. See https://platform.openai.com/settings/organization/limits",
          },
        },
        admin: "raw",
        member: "plain",
        expectedMemberType: "invalid_request_error",
        expectedMemberCode: "model_not_found",
        forbiddenForMember: ["Usage Tier 3", "Acme Codex Corp", "settings/organization"],
      },
      {
        name: "antigravity 400: numeric GCP project number & ErrorInfo details stripped for member, raw for admin",
        vendor: "antigravity",
        status: 400,
        body: {
          error: {
            code: 400,
            status: "INVALID_ARGUMENT",
            message: "API has not been used in project 849201938472 before or it is disabled.",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                reason: "SERVICE_DISABLED",
                metadata: { consumer: "projects/849201938472" },
              },
            ],
          },
        },
        admin: "raw",
        member: "plain",
        forbiddenForMember: ["849201938472", "SERVICE_DISABLED", "ErrorInfo"],
      },
      {
        name: "antigravity 400: BadRequest fieldViolation carrying Codex org title or GCP project number is scrubbed by second belt",
        vendor: "antigravity",
        status: 400,
        body: {
          error: {
            code: 400,
            status: "INVALID_ARGUMENT",
            message: "The input token count exceeds the maximum number of tokens allowed (1048576).",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.BadRequest",
                fieldViolations: [{ field: "contents", description: "Exceeded on Acme Codex Corp project 849201938472" }],
              },
              {
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                reason: "BILLING_DISABLED",
              },
            ],
          },
        },
        admin: "raw",
        member: "sentence",
        expectedMemberMessage: "The input token count exceeds the maximum number of tokens allowed (1048576).",
        forbiddenForMember: ["Acme Codex Corp", "849201938472", "BILLING_DISABLED"],
      },

      // --- 403 / 500 ALWAYS plain text for both admin and member ---
      {
        name: "claude 403: plain text for both admin and member",
        vendor: "claude",
        status: 403,
        body: { type: "error", error: { type: "permission_error", message: "Forbidden raw text" } },
        admin: "plain",
        member: "plain",
        forbiddenForMember: ["Forbidden raw text"],
      },
      {
        name: "codex 500: plain text for both admin and member",
        vendor: "codex",
        status: 500,
        body: { error: { type: "server_error", message: "Internal backend trace 9912" } },
        admin: "plain",
        member: "plain",
        forbiddenForMember: ["Internal backend trace 9912"],
      },
    ];

    let activeCase!: Case;
    const hub = makeHub({
      fetch: async () => Response.json(activeCase.body, { status: activeCase.status }),
    });

    // Include accounts labeled "Max" and "Pro" (R12-F2) + Codex metadata.organizations + numeric projectId.
    const clProv = hub.store.ensurePooledProvider("claude").provider;
    const clAcc = hub.store.createProviderAccount({
      providerId: clProv.id,
      kind: "subscription",
      label: "Max",
      email: "exec-seat@corp.example.test",
      accountId: "org_known_991",
      metadata: { organizationName: "Acme Secret Org", organizationUuid: "org-uuid-5511" },
      accessToken: "at_cl",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    const cxProv = hub.store.ensurePooledProvider("codex").provider;
    hub.store.createProviderAccount({
      providerId: cxProv.id,
      kind: "subscription",
      label: "Codex",
      email: "codex-seat@corp.example.test",
      accountId: "ws_corp_991",
      metadata: { organizations: [{ id: "org-codex-77", title: "Acme Codex Corp" }] },
      accessToken: "at_cx",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    const agProv = hub.store.ensurePooledProvider("antigravity").provider;
    hub.store.createProviderAccount({
      providerId: agProv.id,
      kind: "subscription",
      label: "Pro",
      email: "agy-seat@corp.example.test",
      projectId: "849201938472",
      accessToken: "at_ag",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });

    // Confirm listAllAccountIdentityTokens includes real vendor IDs & Codex orgs, NEVER local labels.
    const tokens = hub.store.listAllAccountIdentityTokens();
    expect(tokens).toContain("exec-seat@corp.example.test");
    expect(tokens).toContain("org-codex-77");
    expect(tokens).toContain("Acme Codex Corp");
    expect(tokens).toContain("849201938472");
    expect(tokens).not.toContain("Max");
    expect(tokens).not.toContain("Pro");
    expect(tokens).not.toContain("Codex");

    const member = await createUser(hub, "member@example.com");
    const adminUser = await createUser(hub, "owner@example.com", { role: "admin" });

    for (const tc of cases) {
      activeCase = tc;
      const reqPath =
        tc.vendor === "claude"
          ? "/p/claude/v1/messages"
          : tc.vendor === "codex"
            ? "/p/codex/v1/responses"
            : "/p/antigravity/v1beta/models/gemini-2.5-pro:generateContent";
      const reqBody =
        tc.vendor === "claude"
          ? { model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }
          : tc.vendor === "codex"
            ? { model: "gpt-5.3-codex", input: "hi" }
            : { contents: [{ role: "user", parts: [{ text: "hi" }] }] };

      // --- Member check ---
      const mRes = await call(hub, "POST", reqPath, { key: member.key, body: reqBody });
      if (tc.member === "exact") {
        expect([`member ${tc.name}`, mRes.status, mRes.json]).toEqual([`member ${tc.name}`, tc.status, tc.body]);
      } else if (tc.member === "sentence") {
        expect(mRes.status, `member ${tc.name}`).toBe(tc.status);
        expect(mRes.json?.error?.message, `member ${tc.name}`).toBe(tc.expectedMemberMessage);
      } else {
        expect(mRes.json?.error?.message, `member ${tc.name}: missing plain message`).toBeTruthy();
        if (tc.expectedMemberType) expect(mRes.json?.error?.type, `member ${tc.name}: type`).toBe(tc.expectedMemberType);
        if (tc.expectedMemberCode) expect(mRes.json?.error?.code, `member ${tc.name}: code`).toBe(tc.expectedMemberCode);
      }
      for (const needle of tc.forbiddenForMember ?? []) {
        expect(mRes.text.includes(needle), `member ${tc.name}: leaked "${needle}" in ${mRes.text}`).toBe(false);
      }

      // --- Admin check ---
      const aRes = await call(hub, "POST", reqPath, { key: adminUser.key, body: reqBody });
      if (tc.admin === "raw") {
        expect([`admin ${tc.name}`, aRes.status, aRes.json]).toEqual([`admin ${tc.name}`, tc.status, tc.body]);
      } else {
        for (const needle of tc.forbiddenForMember ?? []) {
          expect(aRes.text.includes(needle), `admin ${tc.name}: leaked "${needle}" in ${aRes.text}`).toBe(false);
        }
      }
    }

    // Admin page keeps lastError from redacted account-disclosing 400.
    activeCase = {
      name: "admin-page-last-error",
      vendor: "claude",
      status: 400,
      body: { type: "error", error: { type: "invalid_request_error", message: "Feature disabled for exec-seat@corp.example.test" } },
      admin: "raw",
      member: "plain",
    };
    await call(hub, "POST", "/p/claude/v1/messages", {
      key: member.key,
      body: { model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
    });
    const adminPageRes = await call(hub, "GET", "/api/admin/providers", { key: hub.adminKey });
    expect(adminPageRes.status).toBe(200);
    const clAccountOnAdmin = (adminPageRes.json.items as any[]).find((p) => p.type === "claude")?.accounts?.find((a: any) => a.id === clAcc.id);
    expect(clAccountOnAdmin?.lastError).toContain("exec-seat@corp.example.test");
  });

  test("Unified stream & HTTP 200 error filter (admin vs member): SSE events, buffered Codex, and Google JSON arrays share one rule", async () => {
    let streamPayload = "";
    let contentType = "text/event-stream";
    const hub = makeHub({
      fetch: async () =>
        new Response(streamPayload, {
          status: 200,
          headers: { "content-type": contentType },
        }),
    });
    const clProv = hub.store.ensurePooledProvider("claude").provider;
    const clAcc = hub.store.createProviderAccount({
      providerId: clProv.id,
      kind: "subscription",
      label: "Max",
      email: "private-exec@corp.example.test",
      accessToken: "at_cl",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    const cxProv = hub.store.ensurePooledProvider("codex").provider;
    hub.store.createProviderAccount({
      providerId: cxProv.id,
      kind: "subscription",
      label: "Codex",
      accountId: "ws_stream_secret_77",
      accessToken: "at_cx",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    const agProv = hub.store.ensurePooledProvider("antigravity").provider;
    hub.store.createProviderAccount({
      providerId: agProv.id,
      kind: "subscription",
      label: "Pro",
      projectId: "proj-stream-secret-88",
      accessToken: "at_ag",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    const member = await createUser(hub, "stream@example.com");
    const adminUser = await createUser(hub, "stream-admin@example.com", { role: "admin" });

    // 1. Claude SSE safe request error -> UNCHANGED for both
    contentType = "text/event-stream";
    const claudeSafe = 'event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}\n\n';
    streamPayload = claudeSafe;
    expect(
      (await call(hub, "POST", "/p/claude/v1/messages", { key: member.key, body: { model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hi" }] } })).text,
    ).toBe(claudeSafe);
    expect(
      (await call(hub, "POST", "/p/claude/v1/messages", { key: adminUser.key, body: { model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hi" }] } })).text,
    ).toBe(claudeSafe);

    // 2. Claude SSE account/billing invalid_request_error -> REDACTED for member, RAW for admin!
    const claudeAcctSse =
      'event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"Billing suspended for private-exec@corp.example.test"}}\n\n';
    streamPayload = claudeAcctSse;
    const clMemberRes = await call(hub, "POST", "/p/claude/v1/messages", {
      key: member.key,
      body: { model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    expect(clMemberRes.text).toContain("event: error");
    expect(clMemberRes.text).toContain('"type":"invalid_request_error"');
    expect(clMemberRes.text).not.toContain("private-exec@corp.example.test");
    expect(clMemberRes.text).not.toContain("Billing suspended");
    expect(hub.store.getProviderAccount(clAcc.id)?.lastError).toContain("private-exec@corp.example.test");

    const clAdminRes = await call(hub, "POST", "/p/claude/v1/messages", {
      key: adminUser.key,
      body: { model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    expect(clAdminRes.text).toBe(claudeAcctSse);

    // 3. Codex SSE `response.failed` safe `context_length_exceeded` -> UNCHANGED (streaming & buffered)
    const codexSafeEv =
      'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_1","status":"failed","error":{"code":"context_length_exceeded","message":"Your input exceeds the context window of this model."}}}\n\n';
    streamPayload = codexSafeEv;
    expect(
      (await call(hub, "POST", "/p/codex/v1/responses", { key: member.key, body: { model: "gpt-5.3-codex", stream: true, input: "hi" } })).text,
    ).toBe(codexSafeEv);
    expect(
      (await call(hub, "POST", "/p/codex/v1/responses", { key: member.key, body: { model: "gpt-5.3-codex", stream: false, input: "hi" } })).json?.error?.code,
    ).toBe("context_length_exceeded");

    // 4. Codex SSE `response.failed` with workspace/credit details -> REDACTED for member (streaming & buffered)
    streamPayload =
      'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_2","status":"failed","error":{"code":"workspace_owner_credits_depleted","message":"Workspace ws_stream_secret_77 credits depleted"}}}\n\n';
    const cxStreamMember = await call(hub, "POST", "/p/codex/v1/responses", {
      key: member.key,
      body: { model: "gpt-5.3-codex", stream: true, input: "hi" },
    });
    expect(cxStreamMember.text).toContain("event: response.failed");
    expect(cxStreamMember.text).not.toContain("ws_stream_secret_77");
    expect(cxStreamMember.text).not.toContain("credits depleted");
    const cxBufMember = await call(hub, "POST", "/p/codex/v1/responses", {
      key: member.key,
      body: { model: "gpt-5.3-codex", stream: false, input: "hi" },
    });
    expect(cxBufMember.text).not.toContain("ws_stream_secret_77");

    // 5. Antigravity SSE safe INVALID_ARGUMENT + BadRequest details -> UNCHANGED
    streamPayload =
      'data: {"error":{"code":400,"status":"INVALID_ARGUMENT","message":"The input token count exceeds the maximum number of tokens allowed (1048576).","details":[{"@type":"type.googleapis.com/google.rpc.BadRequest"}]}}\n\n';
    const agSafeRes = await call(hub, "POST", "/p/antigravity/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse", {
      key: member.key,
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    });
    expect(agSafeRes.text).toContain("The input token count exceeds the maximum number of tokens allowed (1048576).");
    expect(agSafeRes.text).toContain("type.googleapis.com/google.rpc.BadRequest");

    // 6. Antigravity HTTP 200 JSON array `[{ error: ... }]` mentioning projectId -> REDACTED for member, RAW for admin (when 400)
    contentType = "application/json";
    const agArray400 = JSON.stringify([
      {
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message: "Permission denied on projects/proj-stream-secret-88",
          details: [{ reason: "BILLING_DISABLED" }],
        },
      },
    ]);
    streamPayload = agArray400;
    const agArrMember = await call(hub, "POST", "/p/antigravity/v1beta/models/gemini-2.5-pro:generateContent", {
      key: member.key,
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    });
    expect(agArrMember.text).not.toContain("proj-stream-secret-88");
    expect(agArrMember.text).not.toContain("BILLING_DISABLED");
    expect(agArrMember.text).toContain('"status":"INVALID_ARGUMENT"');

    const agArrAdmin = await call(hub, "POST", "/p/antigravity/v1beta/models/gemini-2.5-pro:generateContent", {
      key: adminUser.key,
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    });
    expect(agArrAdmin.text).toBe(agArray400);
  });

  test("ReDoS & 64 KB cap: 5 MB of every adversarial shape takes under 50 ms across mentionsAccountBehindHub, isRequestDependentLimitError, filterVendorErrorJson, and buildSafeVendorErrorResponse", () => {
    const FIVE_MB = 5 * 1024 * 1024;
    const shapes: Array<{ name: string; text: string }> = [
      { name: "5MB hyphenated non-email (a-a-a-...)", text: "a-".repeat(FIVE_MB / 2) },
      { name: "5MB dotted @ spam (a.b@a.b@...)", text: "a.b@".repeat(FIVE_MB / 4) },
      { name: "5MB organization + long spaces", text: `organization ${"a ".repeat(FIVE_MB / 2 - 20)}` },
      { name: "5MB projects/ + path chars", text: `projects/${"a".repeat(FIVE_MB - 10)}` },
      { name: "5MB project + digits", text: `project ${"9".repeat(FIVE_MB - 10)}` },
      { name: "5MB messages.0. dotted segments", text: `messages.0.${"content.".repeat(FIVE_MB / 8 - 10)}` },
      { name: "5MB model + spaces", text: `model ${"x".repeat(FIVE_MB - 10)}` },
      {
        name: "5MB JSON 400 error body",
        text: `{"type":"error","error":{"type":"invalid_request_error","message":"${"a-".repeat(FIVE_MB / 2 - 100)}"}}`,
      },
    ];
    const tokens = ["exec@corp.example.test", "org_known_991", "849201938472", "Acme Codex Corp"];

    for (const shape of shapes) {
      const t0 = performance.now();
      mentionsAccountBehindHub(shape.text, tokens);
      isRequestDependentLimitError(shape.text);
      const filtered = filterVendorErrorJson(shape.text, {
        providerType: "claude",
        providerLabel: "Claude",
        knownAccountTokens: tokens,
        viewerIsAdmin: false,
        httpStatus: 400,
      });
      const res = buildSafeVendorErrorResponse({
        providerType: "claude",
        providerLabel: "Claude",
        upstreamStatus: 400,
        rawBody: shape.text,
        knownAccountTokens: tokens,
        viewerIsAdmin: false,
      });
      const elapsedMs = performance.now() - t0;

      expect(elapsedMs, `${shape.name} took ${elapsedMs.toFixed(1)} ms`).toBeLessThan(50);
      expect(filtered.text.length, `${shape.name} member output must be bounded plain error`).toBeLessThan(1024);
      expect(res.status).toBe(400);
    }
  });
});

// ---------------------------------------------------------------------------
// Real CLI end-to-end tests against a local stub (direct vs via Hub as BOTH admin and member)
// Automatically skipped on clean CI machines without the local CLI binaries.
// ---------------------------------------------------------------------------

function resolveNativeCodexBin(): string | null {
  const shim = Bun.which("codex");
  if (!shim) return null;
  try {
    const real = realpathSync(shim);
    const nmOpenai = dirname(dirname(dirname(real)));
    const candidate = join(nmOpenai, `codex-${process.platform}-${process.arch}`, "vendor", "aarch64-apple-darwin", "bin", "codex");
    if (existsSync(candidate)) return candidate;
  } catch {
    // ignore
  }
  return null;
}

const CLAUDE_BIN = Bun.which("claude");
const CODEX_NATIVE_BIN = resolveNativeCodexBin();
const AGY_BIN = Bun.which("agy");

async function spawnCli(cmd: string[], env: Record<string, string>, homeDir: string) {
  const proc = Bun.spawn(cmd, {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      HELM_DATA_DIR: join(homeDir, ".helm"),
      TMPDIR: "/private/tmp",
      HELM_TAILSCALE: "0",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 15_000);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { code, out: out.trim(), err: err.trim() };
}

describe("Real CLI too-long E2E (direct stub vs via real Hub as admin and as member, throwaway HOME)", () => {
  test.skipIf(!CLAUDE_BIN)(
    "Claude Code via Hub matches direct stub on 'prompt is too long' as both admin and member",
    async () => {
      const home = makeTempDir("helm-e2e-claude-");
      const tooLong = () =>
        Response.json(
          { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 215432 tokens > 200000 maximum" } },
          { status: 400 },
        );
      const stub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => tooLong() });
      cleanups.push(() => { stub.stop(true); });

      const hub = createHubServer({ dataDir: join(home, "hub"), env: {}, fetch: async () => tooLong(), log: () => {} });
      cleanups.push(() => hub.close());
      hub.listen(0, "127.0.0.1");
      const clProv = hub.store.ensurePooledProvider("claude").provider;
      hub.store.createProviderAccount({ providerId: clProv.id, kind: "subscription", label: "Max", accessToken: "at_cl", expiresAt: "2028-01-01T00:00:00.000Z" });
      const memberKey = issueApiKey(hub.store, hub.store.createUser({ email: "cl-m@example.com", name: "CLM", role: "person", allowedProviders: [], monthlyTokenLimit: null }).id, "dev").key;
      const adminKey = issueApiKey(hub.store, hub.store.createUser({ email: "cl-a@example.com", name: "CLA", role: "admin", allowedProviders: [], monthlyTokenLimit: null }).id, "dev").key;

      const direct = await spawnCli(
        [CLAUDE_BIN!, "-p", "hi", "--output-format", "json", "--no-session-persistence"],
        { ANTHROPIC_BASE_URL: `http://127.0.0.1:${stub.port}`, ANTHROPIC_API_KEY: "sk-ant-api03-dummy", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
        home,
      );
      const directJson = JSON.parse(direct.out) as { result: string; is_error: boolean };

      for (const [role, key] of [["admin", adminKey], ["member", memberKey]] as const) {
        const viaHub = await spawnCli(
          [CLAUDE_BIN!, "-p", "hi", "--output-format", "json", "--no-session-persistence"],
          { ANTHROPIC_BASE_URL: `${hub.ctx.publicUrl}/p/claude`, ANTHROPIC_API_KEY: key, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
          home,
        );
        const hubJson = JSON.parse(viaHub.out) as { result: string; is_error: boolean };
        expect(hubJson.is_error, `claude ${role}`).toBe(true);
        expect(hubJson.result, `claude ${role}`).toBe(directJson.result);
        expect(hubJson.result, `claude ${role}`).toContain("215432");
        expect(hubJson.result, `claude ${role}`).toContain("200000");
      }
    },
    30_000,
  );

  test.skipIf(!CODEX_NATIVE_BIN)(
    "Codex via Hub matches direct stub on 'context_length_exceeded' as both admin and member",
    async () => {
      const home = makeTempDir("helm-e2e-codex-");
      const codexDirectHome = join(home, "codex-direct");
      const codexAdminHome = join(home, "codex-admin");
      const codexMemberHome = join(home, "codex-member");
      mkdirSync(codexDirectHome, { recursive: true });
      mkdirSync(codexAdminHome, { recursive: true });
      mkdirSync(codexMemberHome, { recursive: true });

      const tooLong = () =>
        Response.json(
          { error: { type: "invalid_request_error", code: "context_length_exceeded", message: "Your input exceeds the context window of this model.", param: "input" } },
          { status: 400 },
        );
      const stub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => tooLong() });
      cleanups.push(() => { stub.stop(true); });

      const hub = createHubServer({ dataDir: join(home, "hub"), env: {}, fetch: async () => tooLong(), log: () => {} });
      cleanups.push(() => hub.close());
      hub.listen(0, "127.0.0.1");
      const cxProv = hub.store.ensurePooledProvider("codex").provider;
      hub.store.createProviderAccount({ providerId: cxProv.id, kind: "subscription", label: "Codex", accessToken: "at_cx", expiresAt: "2028-01-01T00:00:00.000Z" });
      const memberKey = issueApiKey(hub.store, hub.store.createUser({ email: "cx-m@example.com", name: "CXM", role: "person", allowedProviders: [], monthlyTokenLimit: null }).id, "dev").key;
      const adminKey = issueApiKey(hub.store, hub.store.createUser({ email: "cx-a@example.com", name: "CXA", role: "admin", allowedProviders: [], monthlyTokenLimit: null }).id, "dev").key;

      const errLine = (out: string) =>
        out
          .split("\n")
          .map((l) => {
            try {
              return JSON.parse(l) as { type?: string; message?: string };
            } catch {
              return null;
            }
          })
          .find((e) => e?.type === "error")?.message;

      const direct = await spawnCli(
        [
          CODEX_NATIVE_BIN!,
          "exec",
          "--json",
          "--skip-git-repo-check",
          "-c", 'model_provider="stub"',
          "-c", 'model_providers.stub.name="Stub"',
          "-c", `model_providers.stub.base_url="http://127.0.0.1:${stub.port}/v1"`,
          "-c", 'model_providers.stub.wire_api="responses"',
          "-c", 'model_providers.stub.env_key="OPENAI_API_KEY"',
          "hi",
        ],
        { OPENAI_API_KEY: "sk-dummy", CODEX_HOME: codexDirectHome },
        home,
      );

      for (const [role, key, codexHome] of [
        ["admin", adminKey, codexAdminHome],
        ["member", memberKey, codexMemberHome],
      ] as const) {
        const viaHub = await spawnCli(
          [
            CODEX_NATIVE_BIN!,
            "exec",
            "--json",
            "--skip-git-repo-check",
            "-c", 'model_provider="helm_hub"',
            "-c", 'model_providers.helm_hub.name="Hub"',
            "-c", `model_providers.helm_hub.base_url="${hub.ctx.publicUrl}/p/codex/v1"`,
            "-c", 'model_providers.helm_hub.wire_api="responses"',
            "-c", 'model_providers.helm_hub.env_key="HELM_HUB_KEY"',
            "hi",
          ],
          { HELM_HUB_KEY: key, CODEX_HOME: codexHome },
          home,
        );
        expect(errLine(viaHub.out), `codex ${role}`).toBe(errLine(direct.out));
        expect(errLine(viaHub.out), `codex ${role}`).toContain("context window");
      }
    },
    30_000,
  );

  test.skipIf(!AGY_BIN)(
    "Antigravity (agy) via Hub matches direct stub on Google INVALID_ARGUMENT token-limit error with details as both admin and member",
    async () => {
      const home = makeTempDir("helm-e2e-agy-");
      const tooLong = () =>
        Response.json(
          {
            error: {
              code: 400,
              status: "INVALID_ARGUMENT",
              message: "The input token count exceeds the maximum number of tokens allowed (1048576).",
              details: [
                {
                  "@type": "type.googleapis.com/google.rpc.BadRequest",
                  fieldViolations: [{ field: "contents", description: "input token count exceeds maximum" }],
                },
              ],
            },
          },
          { status: 400 },
        );
      const stub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => tooLong() });
      cleanups.push(() => { stub.stop(true); });

      const hub = createHubServer({ dataDir: join(home, "hub"), env: {}, fetch: async () => tooLong(), log: () => {} });
      cleanups.push(() => hub.close());
      hub.listen(0, "127.0.0.1");
      const agProv = hub.store.ensurePooledProvider("antigravity").provider;
      hub.store.createProviderAccount({
        providerId: agProv.id,
        kind: "subscription",
        label: "Pro",
        projectId: "proj_1",
        accessToken: "at_ag",
        expiresAt: "2028-01-01T00:00:00.000Z",
      });
      const memberKey = issueApiKey(hub.store, hub.store.createUser({ email: "ag-m@example.com", name: "AGM", role: "person", allowedProviders: [], monthlyTokenLimit: null }).id, "dev").key;
      const adminKey = issueApiKey(hub.store, hub.store.createUser({ email: "ag-a@example.com", name: "AGA", role: "admin", allowedProviders: [], monthlyTokenLimit: null }).id, "dev").key;

      const args = ["--no-server", "--settings", JSON.stringify({ modelProvider: "gemini" }), "--model", "Gemini 3.1 Pro (Low)", "-p", "hi", "--output-format", "json"];
      const direct = await spawnCli([AGY_BIN!, ...args], { GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${stub.port}`, GEMINI_API_KEY: "dummy-key" }, home);
      const directJson = JSON.parse(direct.out) as { status: string; error: string };

      for (const [role, key] of [["admin", adminKey], ["member", memberKey]] as const) {
        const viaHub = await spawnCli([AGY_BIN!, ...args], { GOOGLE_GEMINI_BASE_URL: `${hub.ctx.publicUrl}/p/antigravity`, GEMINI_API_KEY: key }, home);
        const hubJson = JSON.parse(viaHub.out) as { status: string; error: string };
        expect(hubJson.status, `agy ${role}`).toBe("ERROR");
        expect(hubJson.error, `agy ${role}`).toBe(directJson.error);
        expect(hubJson.error, `agy ${role}`).toContain("1048576");
        expect(hubJson.error, `agy ${role}`).toContain("INVALID_ARGUMENT");
        expect(hubJson.error, `agy ${role}`).toContain("google.rpc.BadRequest");
      }
    },
    30_000,
  );
});
