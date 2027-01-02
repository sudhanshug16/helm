import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { issueApiKey } from "../auth";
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

describe("Vendor error passthrough vs account-detail redaction (HTTP + SSE streams + admin parity)", () => {
  test("HTTP table: real Claude, Codex, and Antigravity request errors pass through UNCHANGED while account/org/billing/email/project errors are redacted", async () => {
    interface Case {
      name: string;
      vendor: "claude" | "codex" | "antigravity";
      status: number;
      body: Record<string, unknown>;
      expectUnchanged: boolean;
      forbiddenNeedle?: string;
    }

    const cases: Case[] = [
      // --- Claude 2.1 real request errors (MUST pass through unchanged) ---
      {
        name: "claude: prompt is too long (215432 > 200000)",
        vendor: "claude",
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 215432 tokens > 200000 maximum" } },
        expectUnchanged: true,
      },
      {
        name: "claude: input length and max_tokens exceed context limit",
        vendor: "claude",
        status: 400,
        body: {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "input length and `max_tokens` exceed context limit: 195000 + 8192 > 200000, decrease input length or `max_tokens` and try again",
          },
        },
        expectUnchanged: true,
      },
      {
        name: "claude: Could not process image",
        vendor: "claude",
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "messages.0.content.1.image.source.base64.data: Could not process image" } },
        expectUnchanged: true,
      },
      {
        name: "claude: Could not process PDF",
        vendor: "claude",
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "messages.0.content.0.document: Could not process PDF" } },
        expectUnchanged: true,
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
        expectUnchanged: true,
      },
      {
        name: "claude: 404 not_found_error for unknown model",
        vendor: "claude",
        status: 404,
        body: { type: "error", error: { type: "not_found_error", message: "model: claude-nonexistent-99" } },
        expectUnchanged: true,
      },
      {
        name: "claude: 413 request_too_large",
        vendor: "claude",
        status: 413,
        body: { type: "error", error: { type: "request_too_large", message: "Request exceeds the maximum size." } },
        expectUnchanged: true,
      },
      {
        name: "claude: request-dependent 429 prompt too long",
        vendor: "claude",
        status: 429,
        body: { type: "error", error: { type: "rate_limit_error", message: "Prompt is too long: 250000 tokens > 200000 maximum" } },
        expectUnchanged: true,
      },

      // --- Codex 0.180 real request errors (MUST pass through unchanged) ---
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
        expectUnchanged: true,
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
        expectUnchanged: true,
      },
      {
        name: "codex: invalid_image_request",
        vendor: "codex",
        status: 400,
        body: { error: { type: "invalid_request_error", code: "invalid_image_request", message: "Invalid image data." } },
        expectUnchanged: true,
      },
      {
        name: "codex: 404 model_not_found",
        vendor: "codex",
        status: 404,
        body: { error: { type: "invalid_request_error", code: "model_not_found", message: "The model `gpt-99` does not exist." } },
        expectUnchanged: true,
      },

      // --- Antigravity / Gemini real request errors (MUST pass through unchanged with details) ---
      {
        name: "antigravity: input token count exceeds maximum with Google details",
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
                fieldViolations: [{ field: "contents", description: "input token count exceeds maximum" }],
              },
            ],
          },
        },
        expectUnchanged: true,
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
        expectUnchanged: true,
      },
      {
        name: "antigravity: 422 unprocessable entity",
        vendor: "antigravity",
        status: 422,
        body: { error: { code: 422, status: "INVALID_ARGUMENT", message: "Unsupported schema construct in responseSchema." } },
        expectUnchanged: true,
      },

      // --- Account-disclosing 400/404/422 errors (MUST be redacted to plain Hub text!) ---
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
        expectUnchanged: false,
        forbiddenNeedle: "credit balance",
      },
      {
        name: "claude 400: mentions known account label",
        vendor: "claude",
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "Request rejected for Executive Max Seat" } },
        expectUnchanged: false,
        forbiddenNeedle: "Executive Max Seat",
      },
      {
        name: "claude 400: mentions email address",
        vendor: "claude",
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "Feature disabled for exec-seat@corp.example.test" } },
        expectUnchanged: false,
        forbiddenNeedle: "exec-seat@corp.example.test",
      },
      {
        name: "claude 400: mentions known organization name",
        vendor: "claude",
        status: 400,
        body: { type: "error", error: { type: "invalid_request_error", message: "Acme Secret Org has disabled this beta." } },
        expectUnchanged: false,
        forbiddenNeedle: "Acme Secret Org",
      },
      {
        name: "codex 400: workspace inference hook blocked",
        vendor: "codex",
        status: 400,
        body: { error: { type: "invalid_request_error", code: "inference_hook_denied", message: "Your workspace inference hook blocked this request." } },
        expectUnchanged: false,
        forbiddenNeedle: "workspace inference hook",
      },
      {
        name: "codex 404: model access denied in org id",
        vendor: "codex",
        status: 404,
        body: { error: { type: "invalid_request_error", code: "model_not_found", message: "Model not enabled in org_secret_771" } },
        expectUnchanged: false,
        forbiddenNeedle: "org_secret_771",
      },
      {
        name: "antigravity 400: GCP project path and service account",
        vendor: "antigravity",
        status: 400,
        body: {
          error: {
            code: 400,
            status: "INVALID_ARGUMENT",
            message: "Quota check failed for projects/gcp-billing-4421 (svc@corp.iam.gserviceaccount.com)",
          },
        },
        expectUnchanged: false,
        forbiddenNeedle: "gcp-billing-4421",
      },
      {
        name: "antigravity 400: organization compliance mode / personal plan",
        vendor: "antigravity",
        status: 400,
        body: {
          error: {
            code: 400,
            status: "INVALID_ARGUMENT",
            message: "The organization's Antigravity compliance mode no longer allows the personal plan; plan selection required",
          },
        },
        expectUnchanged: false,
        forbiddenNeedle: "compliance mode",
      },

      // --- 401/403/429-busy/500 ALWAYS redacted to plain Hub text ---
      {
        name: "claude 403: always plain text",
        vendor: "claude",
        status: 403,
        body: { type: "error", error: { type: "permission_error", message: "Forbidden raw text" } },
        expectUnchanged: false,
        forbiddenNeedle: "Forbidden raw text",
      },
      {
        name: "codex 500: always plain text",
        vendor: "codex",
        status: 500,
        body: { error: { type: "server_error", message: "Internal backend trace 9912" } },
        expectUnchanged: false,
        forbiddenNeedle: "Internal backend trace 9912",
      },
    ];

    let activeCase!: Case;
    const hub = makeHub({
      fetch: async () => Response.json(activeCase.body, { status: activeCase.status }),
    });

    const clProv = hub.store.ensurePooledProvider("claude").provider;
    const clAcc = hub.store.createProviderAccount({
      providerId: clProv.id,
      kind: "subscription",
      label: "Executive Max Seat",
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
      label: "Codex Seat",
      email: "codex-seat@corp.example.test",
      accountId: "ws_corp_991",
      accessToken: "at_cx",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    const agProv = hub.store.ensurePooledProvider("antigravity").provider;
    hub.store.createProviderAccount({
      providerId: agProv.id,
      kind: "subscription",
      label: "AGY Seat",
      email: "agy-seat@corp.example.test",
      projectId: "gcp-billing-4421",
      accessToken: "at_ag",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });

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

      const res = await call(hub, "POST", reqPath, { key: member.key, body: reqBody });
      if (tc.expectUnchanged) {
        expect([tc.name, res.status, res.json]).toEqual([tc.name, tc.status, tc.body]);
      } else {
        if (tc.forbiddenNeedle) {
          expect(res.text.includes(tc.forbiddenNeedle), `${tc.name}: leaked "${tc.forbiddenNeedle}" in ${res.text}`).toBe(false);
        }
        expect(res.json?.error?.message, `${tc.name}: missing plain message`).toBeTruthy();
      }
    }

    // Admin in chat gets the EXACT same redacted response as an ordinary member; original stands on the admin page.
    activeCase = {
      name: "admin-chat-parity",
      vendor: "claude",
      status: 400,
      body: { type: "error", error: { type: "invalid_request_error", message: "Feature disabled for exec-seat@corp.example.test" } },
      expectUnchanged: false,
    };
    const adminChatRes = await call(hub, "POST", "/p/claude/v1/messages", {
      key: adminUser.key,
      body: { model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
    });
    expect(adminChatRes.status).toBe(400);
    expect(adminChatRes.text).not.toContain("exec-seat@corp.example.test");
    const adminPageRes = await call(hub, "GET", "/api/admin/providers", { key: hub.adminKey });
    expect(adminPageRes.status).toBe(200);
    const clAccountOnAdmin = (adminPageRes.json.items as any[]).find((p) => p.type === "claude")?.accounts?.find((a: any) => a.id === clAcc.id);
    expect(clAccountOnAdmin?.lastError).toContain("exec-seat@corp.example.test");
  });

  test("SSE stream errors: safe request errors pass through unchanged; account/billing/org/busy/server errors inside streams are redacted", async () => {
    let streamPayload = "";
    const hub = makeHub({
      fetch: async () =>
        new Response(streamPayload, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const clProv = hub.store.ensurePooledProvider("claude").provider;
    const clAcc = hub.store.createProviderAccount({
      providerId: clProv.id,
      kind: "subscription",
      label: "Private Exec Seat",
      email: "private-exec@corp.example.test",
      accessToken: "at_cl",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    const cxProv = hub.store.ensurePooledProvider("codex").provider;
    hub.store.createProviderAccount({
      providerId: cxProv.id,
      kind: "subscription",
      label: "Codex Seat",
      accountId: "ws_stream_secret_77",
      accessToken: "at_cx",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    const agProv = hub.store.ensurePooledProvider("antigravity").provider;
    hub.store.createProviderAccount({
      providerId: agProv.id,
      kind: "subscription",
      label: "AGY Seat",
      projectId: "proj-stream-secret-88",
      accessToken: "at_ag",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    const member = await createUser(hub, "stream@example.com");

    // 1a. Claude SSE safe request error -> UNCHANGED
    const claudeSafe = 'event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}\n\n';
    streamPayload = claudeSafe;
    const clSafeRes = await call(hub, "POST", "/p/claude/v1/messages", {
      key: member.key,
      body: { model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    expect(clSafeRes.text).toBe(claudeSafe);

    // 1b. Claude SSE account/billing error -> REDACTED, original saved on admin page
    streamPayload =
      'event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"Billing suspended for private-exec@corp.example.test"}}\n\n';
    const clRedactedRes = await call(hub, "POST", "/p/claude/v1/messages", {
      key: member.key,
      body: { model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    expect(clRedactedRes.text).toContain("event: error");
    expect(clRedactedRes.text).not.toContain("private-exec@corp.example.test");
    expect(clRedactedRes.text).not.toContain("Billing suspended");
    expect(hub.store.getProviderAccount(clAcc.id)?.lastError).toContain("private-exec@corp.example.test");

    // 2a. Codex SSE `response.failed` safe `context_length_exceeded` -> UNCHANGED (both streaming and buffered!)
    const codexSafeEv =
      'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_1","status":"failed","error":{"code":"context_length_exceeded","message":"Your input exceeds the context window of this model."}}}\n\n';
    streamPayload = codexSafeEv;
    const cxStreamSafe = await call(hub, "POST", "/p/codex/v1/responses", {
      key: member.key,
      body: { model: "gpt-5.3-codex", stream: true, input: "hi" },
    });
    expect(cxStreamSafe.text).toBe(codexSafeEv);
    const cxBufSafe = await call(hub, "POST", "/p/codex/v1/responses", {
      key: member.key,
      body: { model: "gpt-5.3-codex", stream: false, input: "hi" },
    });
    expect(cxBufSafe.json?.error?.code).toBe("context_length_exceeded");

    // 2b. Codex SSE `response.failed` with workspace/credit details -> REDACTED (both streaming and buffered!)
    streamPayload =
      'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_2","status":"failed","error":{"code":"workspace_owner_credits_depleted","message":"Workspace ws_stream_secret_77 credits depleted"}}}\n\n';
    const cxStreamRedacted = await call(hub, "POST", "/p/codex/v1/responses", {
      key: member.key,
      body: { model: "gpt-5.3-codex", stream: true, input: "hi" },
    });
    expect(cxStreamRedacted.text).toContain("event: response.failed");
    expect(cxStreamRedacted.text).not.toContain("ws_stream_secret_77");
    expect(cxStreamRedacted.text).not.toContain("credits depleted");
    const cxBufRedacted = await call(hub, "POST", "/p/codex/v1/responses", {
      key: member.key,
      body: { model: "gpt-5.3-codex", stream: false, input: "hi" },
    });
    expect(cxBufRedacted.text).not.toContain("ws_stream_secret_77");

    // 3a. Antigravity SSE safe INVALID_ARGUMENT -> UNCHANGED (including details)
    streamPayload =
      'data: {"error":{"code":400,"status":"INVALID_ARGUMENT","message":"The input token count exceeds the maximum number of tokens allowed (1048576).","details":[{"@type":"type.googleapis.com/google.rpc.BadRequest"}]}}\n\n';
    const agSafeRes = await call(hub, "POST", "/p/antigravity/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse", {
      key: member.key,
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    });
    expect(agSafeRes.text).toContain("The input token count exceeds the maximum number of tokens allowed (1048576).");
    expect(agSafeRes.text).toContain("type.googleapis.com/google.rpc.BadRequest");

    // 3b. Antigravity SSE error mentioning projectId -> REDACTED
    streamPayload =
      'data: {"error":{"code":400,"status":"INVALID_ARGUMENT","message":"Permission denied on projects/proj-stream-secret-88","details":[{"reason":"BILLING_DISABLED"}]}}\n\n';
    const agRedactedRes = await call(hub, "POST", "/p/antigravity/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse", {
      key: member.key,
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    });
    expect(agRedactedRes.text).not.toContain("proj-stream-secret-88");
    expect(agRedactedRes.text).not.toContain("BILLING_DISABLED");
    expect(agRedactedRes.text).toContain('"status":"INVALID_ARGUMENT"');
  });
});

// ---------------------------------------------------------------------------
// Real CLI end-to-end tests against a local stub (direct vs via Hub)
// Automatically skipped on clean CI machines without the local CLI binaries.
// ---------------------------------------------------------------------------

function resolveNativeCodexBin(): string | null {
  const shim = Bun.which("codex");
  if (!shim) return null;
  try {
    const real = realpathSync(shim);
    // Walk up from `@openai/codex/bin/codex.js` to `node_modules/@openai/codex-darwin-arm64/.../codex`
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

describe("Real CLI too-long E2E (direct stub vs via real Hub, throwaway HOME)", () => {
  test.skipIf(!CLAUDE_BIN)(
    "Claude Code via Hub matches direct stub on 'prompt is too long' and prints its native compaction guidance",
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
      hub.store.createProviderAccount({ providerId: clProv.id, kind: "subscription", label: "Sub1", accessToken: "at_cl", expiresAt: "2028-01-01T00:00:00.000Z" });
      const user = hub.store.createUser({ email: "cl@example.com", name: "CL", role: "person", allowedProviders: [], monthlyTokenLimit: null });
      const key = issueApiKey(hub.store, user.id, "dev").key;

      const direct = await spawnCli(
        [CLAUDE_BIN!, "-p", "hi", "--output-format", "json", "--no-session-persistence"],
        { ANTHROPIC_BASE_URL: `http://127.0.0.1:${stub.port}`, ANTHROPIC_API_KEY: "sk-ant-api03-dummy", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
        home,
      );
      const viaHub = await spawnCli(
        [CLAUDE_BIN!, "-p", "hi", "--output-format", "json", "--no-session-persistence"],
        { ANTHROPIC_BASE_URL: `${hub.ctx.publicUrl}/p/claude`, ANTHROPIC_API_KEY: key, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
        home,
      );

      const directJson = JSON.parse(direct.out) as { result: string; is_error: boolean };
      const hubJson = JSON.parse(viaHub.out) as { result: string; is_error: boolean };
      expect(hubJson.is_error).toBe(true);
      expect(hubJson.result).toBe(directJson.result);
      expect(hubJson.result).toContain("215432");
      expect(hubJson.result).toContain("200000");
    },
    20_000,
  );

  test.skipIf(!CODEX_NATIVE_BIN)(
    "Codex via Hub matches direct stub on 'context_length_exceeded' and prints its native context-window message",
    async () => {
      const home = makeTempDir("helm-e2e-codex-");
      const codexDirectHome = join(home, "codex-direct");
      const codexHubHome = join(home, "codex-hub");
      mkdirSync(codexDirectHome, { recursive: true });
      mkdirSync(codexHubHome, { recursive: true });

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
      hub.store.createProviderAccount({ providerId: cxProv.id, kind: "subscription", label: "Sub1", accessToken: "at_cx", expiresAt: "2028-01-01T00:00:00.000Z" });
      const user = hub.store.createUser({ email: "cx@example.com", name: "CX", role: "person", allowedProviders: [], monthlyTokenLimit: null });
      const key = issueApiKey(hub.store, user.id, "dev").key;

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
        { HELM_HUB_KEY: key, CODEX_HOME: codexHubHome },
        home,
      );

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

      expect(errLine(viaHub.out)).toBe(errLine(direct.out));
      expect(errLine(viaHub.out)).toContain("context window");
    },
    20_000,
  );

  test.skipIf(!AGY_BIN)(
    "Antigravity (agy) via Hub matches direct stub on Google INVALID_ARGUMENT token-limit error with details",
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
        label: "Sub1",
        projectId: "proj_1",
        accessToken: "at_ag",
        expiresAt: "2028-01-01T00:00:00.000Z",
      });
      const user = hub.store.createUser({ email: "ag@example.com", name: "AG", role: "person", allowedProviders: [], monthlyTokenLimit: null });
      const key = issueApiKey(hub.store, user.id, "dev").key;

      const args = ["--no-server", "--settings", JSON.stringify({ modelProvider: "gemini" }), "--model", "Gemini 3.1 Pro (Low)", "-p", "hi", "--output-format", "json"];
      const direct = await spawnCli([AGY_BIN!, ...args], { GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${stub.port}`, GEMINI_API_KEY: "dummy-key" }, home);
      const viaHub = await spawnCli([AGY_BIN!, ...args], { GOOGLE_GEMINI_BASE_URL: `${hub.ctx.publicUrl}/p/antigravity`, GEMINI_API_KEY: key }, home);

      const directJson = JSON.parse(direct.out) as { status: string; error: string };
      const hubJson = JSON.parse(viaHub.out) as { status: string; error: string };
      expect(hubJson.status).toBe("ERROR");
      expect(hubJson.error).toBe(directJson.error);
      expect(hubJson.error).toContain("1048576");
      expect(hubJson.error).toContain("INVALID_ARGUMENT");
      expect(hubJson.error).toContain("google.rpc.BadRequest");
    },
    20_000,
  );
});
