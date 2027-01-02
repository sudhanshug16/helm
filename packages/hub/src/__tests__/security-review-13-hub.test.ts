import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueApiKey } from "../auth";
import { buildSafeVendorErrorResponse } from "../providers/access";
import { createHubServer, type HubServer } from "../server";

/**
 * Security & Resilience Review — Round 13 (Final attack on inverted allow-list,
 * CLI context-overflow wordings, admin key classification, and 2000-chunk / 5MB performance).
 *
 * Tests prefixed with `R13-F*` assert the required property and FAIL on `xd/pools` @ 2190519d.
 * Tests prefixed with `R13-Sound*` verify admin classification and normal-answer integrity/speed.
 */

const servers: HubServer[] = [];
const bunServers: Array<{ stop: (force?: boolean) => void }> = [];
const dirs: string[] = [];

function makeDir(prefix = "helm-r13-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeHub(opts: {
  fetch?: (req: Request) => Promise<Response>;
  upstreamKeys?: Record<string, string>;
} = {}): HubServer {
  const dataDir = makeDir();
  const srv = createHubServer({
    dataDir,
    dbPath: join(dataDir, "hub.db"),
    publicUrl: "https://hub.example.test",
    adminKey: "hka_r13-bootstrap-admin-secret",
    upstreamKeys: opts.upstreamKeys,
    finishAnswersMs: 200,
    fetch: opts.fetch ?? (async () => new Response("unexpected fetch", { status: 500 })),
    log: () => {},
  });
  servers.push(srv);
  return srv;
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!;
    await s.close().catch(() => {});
  }
  while (bunServers.length) {
    bunServers.pop()!.stop(true);
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// ===========================================================================
// FAILING PROOFS — R13-F1 & R13-F2
// ===========================================================================

describe("Round 13 Attack — Member Allow-List Gaps & Smuggling", () => {
  test("R13-F1a [HIGH]: Anthropic's real multi-image dimension 400 must preserve 'base64.data: At least one of the ...' so Claude Code's auto-resize regex matches", async () => {
    // Exact regex in installed Claude Code 2.1.358:
    //   /base64\.data: (At least one of the image dimensions exceed max allowed size[^:]*: (\d+) pixels)$/
    const claudeCodeImageRegex =
      /base64\.data: (At least one of the image dimensions exceed max allowed size[^:]*: (\d+) pixels)$/;

    const realAnthropicMsg =
      "messages.0.content.0.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels";

    const res = buildSafeVendorErrorResponse({
      providerType: "claude",
      providerLabel: "Claude",
      upstreamStatus: 400,
      rawBody: JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: realAnthropicMsg },
      }),
      knownAccountTokens: [],
      viewerIsAdmin: false,
    });
    const parsed = (await res.json()) as { error?: { message?: string } };
    expect(claudeCodeImageRegex.test(parsed.error?.message ?? "")).toBe(true);
  });

  test("R13-F1b [HIGH]: Real 'too long' wordings matched by installed Claude Code 2.1.358 and agy must pass through the member allow-list", async () => {
    // Claude Code 2.1.358 matches `^input is too long\.?$` and `context window exceeds limit`;
    // agy matches `request payload exceeds maximum size`.
    const claudeInputTooLong = buildSafeVendorErrorResponse({
      providerType: "claude",
      providerLabel: "Claude",
      upstreamStatus: 400,
      rawBody: JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: "input is too long." },
      }),
      knownAccountTokens: [],
      viewerIsAdmin: false,
    });
    const msg1 = ((await claudeInputTooLong.json()) as { error?: { message?: string } }).error?.message ?? "";
    expect(/^input is too long\.?$/i.test(msg1)).toBe(true);

    const claudeCtxLimit = buildSafeVendorErrorResponse({
      providerType: "claude",
      providerLabel: "Claude",
      upstreamStatus: 400,
      rawBody: JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: "context window exceeds limit" },
      }),
      knownAccountTokens: [],
      viewerIsAdmin: false,
    });
    const msg2 = ((await claudeCtxLimit.json()) as { error?: { message?: string } }).error?.message ?? "";
    expect(msg2.toLowerCase()).toContain("context window exceeds limit");

    const agyPayloadMax = buildSafeVendorErrorResponse({
      providerType: "antigravity",
      providerLabel: "Antigravity",
      upstreamStatus: 400,
      rawBody: JSON.stringify({
        error: { code: 400, status: "INVALID_ARGUMENT", message: "request payload exceeds maximum size" },
      }),
      knownAccountTokens: [],
      viewerIsAdmin: false,
    });
    const msg3 = ((await agyPayloadMax.json()) as { error?: { message?: string } }).error?.message ?? "";
    expect(msg3.toLowerCase()).toContain("request payload exceeds maximum size");
  });

  test("R13-F2 [MEDIUM]: Account keys/projects/UUIDs smuggled inside matched allow-list wildcards or BadRequest fieldViolations[].description must NOT reach members", async () => {
    // 1. OpenAI service-account API key prefix `sk-svcacct-` inside matched `Invalid value for '...'`
    const svcKeyRes = buildSafeVendorErrorResponse({
      providerType: "codex",
      providerLabel: "Codex",
      upstreamStatus: 400,
      rawBody: JSON.stringify({
        error: {
          type: "invalid_request_error",
          message: "Invalid value for 'model': key sk-svcacct-secret999888777666 rejected",
        },
      }),
      knownAccountTokens: [],
      viewerIsAdmin: false,
    });
    expect(await svcKeyRes.text()).not.toContain("sk-svcacct-secret999888777666");

    // 2. Non-numeric GCP project slug & account UUID inside BadRequest fieldViolations[].description (e.g. /proxy/llm/gemini)
    const badReqRes = buildSafeVendorErrorResponse({
      providerType: "antigravity",
      providerLabel: "Antigravity",
      upstreamStatus: 400,
      rawBody: JSON.stringify({
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message: "Invalid value at 'model' (STRING), not enabled for project acme-internal-prod",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.BadRequest",
              fieldViolations: [
                {
                  field: "model",
                  description: "Not enabled for project acme-internal-prod (account 9a8b7c6d-1234-4567-89ab-cdef01234567)",
                },
              ],
            },
          ],
        },
      }),
      knownAccountTokens: [],
      viewerIsAdmin: false,
    });
    const badReqText = await badReqRes.text();
    expect(badReqText).not.toContain("acme-internal-prod");
    expect(badReqText).not.toContain("9a8b7c6d-1234-4567-89ab-cdef01234567");
  });
});

// ===========================================================================
// SOUNDNESS PROOFS — ADMIN KEY MATRIX & 2000-CHUNK SSE / 5 MB JSON PERF
// ===========================================================================

describe("Round 13 Soundness — Admin Key Classification & Normal-Answer Performance", () => {
  test("R13-Sound 1 (Who counts as admin): Admin's own devices (computer, phone, device-made key) get raw 400; admin's cloud container, person, editor get member-filtered; bootstrap key gets 403", async () => {
    const rawVendor400 = JSON.stringify({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "Internal vendor detail for org_owner_debug_42: custom parameter mismatch",
      },
    });
    const hub = makeHub({
      fetch: async () =>
        new Response(rawVendor400, {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    });
    const { provider } = hub.store.ensurePooledProvider("claude");
    hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Main",
      email: "owner@corp.example.test",
      accessToken: "at_1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const owner = hub.store.createUser({ email: "owner@example.com", name: "Owner", role: "admin", allowedProviders: [], monthlyTokenLimit: null });
    const person = hub.store.createUser({ email: "person@example.com", name: "Person", role: "person", allowedProviders: [], monthlyTokenLimit: null });
    const editor = hub.store.createUser({ email: "editor@example.com", name: "Editor", role: "editor", allowedProviders: [], monthlyTokenLimit: null });

    const ownerComputer = issueApiKey(hub.store, owner.id, "MacBook", "device", { deviceKind: "computer" });
    const ownerPhone = issueApiKey(hub.store, owner.id, "iPhone", "device", { deviceKind: "phone" });
    const ownerCloud = issueApiKey(hub.store, owner.id, "cloud-pod-us", "cloud");
    const personComputer = issueApiKey(hub.store, person.id, "Laptop", "device", { deviceKind: "computer" });
    const editorComputer = issueApiKey(hub.store, editor.id, "Desktop", "device", { deviceKind: "computer" });

    // Admin's computer creates another device key via POST /api/me/keys (no `kind: "computer"` pre-stamp).
    const madeKeyRes = await hub.fetch(
      new Request("https://hub.example.test/api/me/keys", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerComputer.key}`, "content-type": "application/json" },
        body: JSON.stringify({ label: "Second Laptop" }),
      }),
    );
    expect(madeKeyRes.status).toBe(201);
    const ownerDeviceMadeKey = ((await madeKeyRes.json()) as { apiKey: { key: string } }).apiKey.key;

    // Admin's phone and cloud container MUST be blocked from creating device keys (403).
    const phoneMakeRes = await hub.fetch(
      new Request("https://hub.example.test/api/me/keys", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerPhone.key}`, "content-type": "application/json" },
        body: JSON.stringify({ label: "From Phone", kind: "computer" }),
      }),
    );
    expect(phoneMakeRes.status).toBe(403);
    const cloudMakeRes = await hub.fetch(
      new Request("https://hub.example.test/api/me/keys", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerCloud.key}`, "content-type": "application/json" },
        body: JSON.stringify({ label: "From Cloud", kind: "computer" }),
      }),
    );
    expect(cloudMakeRes.status).toBe(403);

    const ask = (apiKey: string) =>
      hub.fetch(
        new Request("https://hub.example.test/p/claude/v1/messages", {
          method: "POST",
          headers: { "x-api-key": apiKey, "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
        }),
      );

    // Owner on every device of their own -> gets exact original 400.
    for (const k of [ownerComputer.key, ownerPhone.key, ownerDeviceMadeKey]) {
      const r = await ask(k);
      expect(r.status).toBe(400);
      expect(await r.text()).toBe(rawVendor400);
    }

    // Cloud container (even of admin!), person, editor -> NEVER get raw vendor 400.
    for (const k of [ownerCloud.key, personComputer.key, editorComputer.key]) {
      const r = await ask(k);
      expect(r.status).toBe(400);
      const t = await r.text();
      expect(t).not.toContain("org_owner_debug_42");
      expect(t).not.toContain("custom parameter mismatch");
    }

    // Bootstrap / service admin key -> rejected on /p/:slug (403, belongs to no user).
    const bootstrapRes = await ask("hka_r13-bootstrap-admin-secret");
    expect(bootstrapRes.status).toBe(403);
  });

  test("R13-Sound 2 (Normal 200 answers): 2,000 SSE chunks and 5 MB JSON pass through unchanged with minimal overhead", async () => {
    const chunks2000 = Array.from(
      { length: 2000 },
      (_, i) =>
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: `tok${i} ` },
        })}\n\n`,
    );
    const expectedSse = chunks2000.join("");
    const bigJson = JSON.stringify({
      id: "msg_5mb",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text: `note about "error" handling: ${"hello world ".repeat(440_000)}` }],
      usage: { input_tokens: 10, output_tokens: 5000 },
    });
    expect(bigJson.length).toBeGreaterThan(5_000_000);

    const fakeAi = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const mode = req.headers.get("x-bench");
        if (mode === "sse2000") {
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              for (const chunk of chunks2000) c.enqueue(enc.encode(chunk));
              c.close();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return new Response(bigJson, { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    bunServers.push(fakeAi);

    const hub = makeHub({
      fetch: (req) => {
        const u = new URL(req.url);
        return fetch(new Request(`http://127.0.0.1:${fakeAi.port}${u.pathname}`, { method: req.method, headers: req.headers, body: req.body }));
      },
    });
    const { provider } = hub.store.ensurePooledProvider("claude");
    hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "S1",
      email: "s1@corp.example.test",
      accessToken: "at_1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const user = hub.store.createUser({ email: "ana@example.com", name: "Ana", role: "person", allowedProviders: [], monthlyTokenLimit: null });
    const { key } = issueApiKey(hub.store, user.id, "laptop");

    const tSse = performance.now();
    const sseRes = await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "content-type": "application/json", "x-bench": "sse2000" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    const sseText = await sseRes.text();
    const sseMs = performance.now() - tSse;
    expect(sseRes.status).toBe(200);
    expect(sseText).toBe(expectedSse);
    expect(sseMs).toBeLessThan(200);

    const tJson = performance.now();
    const jsonRes = await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "content-type": "application/json", "x-bench": "json5m" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    const jsonText = await jsonRes.text();
    const jsonMs = performance.now() - tJson;
    expect(jsonRes.status).toBe(200);
    expect(jsonText).toBe(bigJson);
    expect(jsonMs).toBeLessThan(300);
  });
});
