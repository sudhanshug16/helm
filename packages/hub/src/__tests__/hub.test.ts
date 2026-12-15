import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  getHubMasterTemplateJsonSchema,
  HubEventClaimResponseSchema,
  HubIdentitySchema,
  HubMasterTemplateSchema,
  HubQueuedEventSchema,
  IssueReportSchema,
  type HubAutomationRunReport,
} from "@helm/protocol";
import { createHubServer, type HubServer, type HubServerOptions } from "../server";
import { sha256Hex } from "../auth";
import { MASTER_TEMPLATE_SETTING_KEY, STARTER_MASTER_TEMPLATE } from "../routes/template";
import { loadTemplateSchemaForm } from "../template-schema-form";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function makeHub(opts: Partial<HubServerOptions> = {}): { hub: HubServer; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-test-"));
  const hub = createHubServer({ dataDir: dir, publicUrl: "https://hub.test", env: {}, log: () => {}, ...opts });
  cleanups.push(async () => {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { hub, dir };
}

type Json = Record<string, any>;

async function call(hub: HubServer, method: string, path: string, init: { key?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.key) headers.authorization = `Bearer ${init.key}`;
  let body: RequestInit["body"];
  if (init.body !== undefined) {
    if (typeof init.body === "string" || init.body instanceof FormData || init.body instanceof Uint8Array) body = init.body as RequestInit["body"];
    else {
      body = JSON.stringify(init.body);
      headers["content-type"] ??= "application/json";
    }
  }
  const res = await hub.fetch(new Request(`http://hub.local${path}`, { method, headers, body }));
  const text = await res.text();
  let json: Json = {};
  try {
    json = JSON.parse(text) as Json;
  } catch {
    // not JSON
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function createUser(hub: HubServer, email: string, extra: Json = {}) {
  const res = await call(hub, "POST", "/api/admin/users", { key: hub.adminKey, body: { email, ...extra } });
  expect(res.status).toBe(201);
  return { userId: res.json.user.id as string, key: res.json.apiKey.key as string, webhookToken: res.json.user.webhookToken as string, res };
}

describe("bootstrap + users + keys", () => {
  test("generates a 0600 admin key and org hook token on first boot and reuses them", async () => {
    const { hub, dir } = makeHub();
    expect(hub.adminKeyGenerated).toBe(true);
    const path = join(dir, "admin-key.txt");
    expect(readFileSync(path, "utf8").trim()).toBe(hub.adminKey);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "org-hook-token.txt")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, "repos", "org", "shared.git", "HEAD"))).toBe(true);
    const adminKey = hub.adminKey;
    const orgToken = hub.orgHookToken;
    await hub.close();
    const again = createHubServer({ dataDir: dir, env: {}, log: () => {} });
    cleanups.push(() => again.close());
    expect(again.adminKeyGenerated).toBe(false);
    expect(again.adminKey).toBe(adminKey);
    expect(again.orgHookToken).toBe(orgToken);
  });

  test("explicit admin key is used and never written to disk", () => {
    const { hub, dir } = makeHub({ adminKey: "explicit-admin-key" });
    expect(hub.adminKey).toBe("explicit-admin-key");
    expect(hub.adminKeyPath).toBeNull();
    expect(existsSync(join(dir, "admin-key.txt"))).toBe(false);
  });

  test("user + key lifecycle, /api/me, admin gating", async () => {
    const { hub, dir } = makeHub();
    expect((await call(hub, "GET", "/api/admin/users")).status).toBe(401);
    expect((await call(hub, "GET", "/api/admin/users", { key: "hk_bogus" })).status).toBe(401);

    const alice = await createUser(hub, "Alice@Example.com", { name: "Alice", allowedProviders: ["anthropic"], monthlyTokenLimit: 5000 });
    expect(alice.key.startsWith("hk_")).toBe(true);
    expect(alice.userId.startsWith("usr_")).toBe(true);
    expect(alice.res.json.webhookBaseUrl).toBe(`https://hub.test/hooks/${alice.webhookToken}`);
    expect(alice.res.json.gitUserRepoUrl).toBe(`https://hub.test/git/users/${alice.userId}.git`);
    expect(existsSync(join(dir, "repos", "users", `${alice.userId}.git`, "HEAD"))).toBe(true);

    // Raw key never stored — only its SHA-256.
    const rows = hub.store.raw.query("SELECT key_hash, key_prefix FROM hub_api_keys").all() as { key_hash: string; key_prefix: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key_hash).toBe(sha256Hex(alice.key));
    expect(alice.key.startsWith(rows[0]?.key_prefix ?? "x")).toBe(true);
    const dbBytes = readFileSync(join(dir, "hub.db"));
    expect(dbBytes.includes(Buffer.from(alice.key))).toBe(false);

    expect((await call(hub, "POST", "/api/admin/users", { key: hub.adminKey, body: { email: "alice@example.com" } })).status).toBe(409);
    expect((await call(hub, "POST", "/api/admin/users", { key: hub.adminKey, body: { email: "nope" } })).status).toBe(400);

    const me = await call(hub, "GET", "/api/me", { key: alice.key });
    expect(me.status).toBe(200);
    const identity = HubIdentitySchema.parse(me.json);
    expect(identity).toMatchObject({
      userId: alice.userId,
      email: "alice@example.com",
      name: "Alice",
      role: "member",
      webhookBaseUrl: `https://hub.test/hooks/${alice.webhookToken}`,
      gitUserRepoUrl: `https://hub.test/git/users/${alice.userId}.git`,
      gitOrgRepoUrl: "https://hub.test/git/org/shared.git",
      allowedProviders: ["anthropic"],
      monthlyTokenLimit: 5000,
    });
    // Other key headers work too.
    expect((await call(hub, "GET", "/api/me", { headers: { "x-api-key": alice.key } })).status).toBe(200);
    // Bootstrap admin key has no user identity.
    expect((await call(hub, "GET", "/api/me", { key: hub.adminKey })).status).toBe(403);

    // Members cannot use admin endpoints.
    expect((await call(hub, "GET", "/api/admin/users", { key: alice.key })).status).toBe(403);

    const list = await call(hub, "GET", "/api/admin/users", { key: hub.adminKey });
    expect(list.status).toBe(200);
    expect(list.json.users).toHaveLength(1);
    expect(list.json.users[0].keys[0].prefix).toBe(rows[0]?.key_prefix);
    expect(list.json.users[0].usage.requests).toBe(0);
    expect(JSON.stringify(list.json)).not.toContain(alice.key);

    // Second key, then revoke the first.
    const k2 = await call(hub, "POST", `/api/admin/users/${alice.userId}/keys`, { key: hub.adminKey, body: { label: "laptop" } });
    expect(k2.status).toBe(201);
    const key2 = k2.json.apiKey.key as string;
    expect((await call(hub, "GET", "/api/me", { key: key2 })).status).toBe(200);
    const firstKeyId = list.json.users[0].keys[0].id as string;
    expect((await call(hub, "DELETE", `/api/admin/keys/${firstKeyId}`, { key: hub.adminKey })).status).toBe(200);
    expect((await call(hub, "GET", "/api/me", { key: alice.key })).status).toBe(401);
    expect((await call(hub, "GET", "/api/me", { key: key2 })).status).toBe(200);

    // Promote to admin → can use admin endpoints with a user key.
    const patched = await call(hub, "PATCH", `/api/admin/users/${alice.userId}`, {
      key: hub.adminKey,
      body: { role: "admin", monthlyTokenLimit: null, allowedProviders: [] },
    });
    expect(patched.json.user).toMatchObject({ role: "admin", monthlyTokenLimit: null, allowedProviders: [] });
    expect((await call(hub, "GET", "/api/admin/overview", { key: key2 })).status).toBe(200);

    // Disable → key stops working.
    await call(hub, "PATCH", `/api/admin/users/${alice.userId}`, { key: hub.adminKey, body: { disabled: true } });
    expect((await call(hub, "GET", "/api/me", { key: key2 })).status).toBe(401);

    const session = await call(hub, "GET", "/api/session", { key: hub.adminKey });
    expect(session.json).toMatchObject({ kind: "admin", isAdmin: true, user: null });
  });
});

describe("webhook ingress + durable event queue", () => {
  test("personal + shared events, dedupe, poll, ack, and atomic claims across devices", async () => {
    const { hub } = makeHub();
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");

    const hook = await call(hub, "POST", `/hooks/${alice.webhookToken}/noscrubs/scrubber.deactivated`, {
      body: { scrubberId: "scr_1", reason: "idle" },
      headers: { "x-helm-dedupe-key": "delivery-1", "x-github-event": "ping", authorization: "Bearer should-not-be-stored" },
    });
    expect(hook.status).toBe(202);
    expect(hook.json).toMatchObject({ ok: true, topic: "noscrubs.scrubber.deactivated", scope: "personal", duplicate: false });

    // Duplicate delivery collapses.
    const dup = await call(hub, "POST", `/hooks/${alice.webhookToken}/noscrubs/scrubber.deactivated`, {
      body: { scrubberId: "scr_1" },
      headers: { "x-helm-dedupe-key": "delivery-1" },
    });
    expect(dup.status).toBe(200);
    expect(dup.json).toMatchObject({ duplicate: true, id: hook.json.id });

    // Topic via ?topic= and default.
    expect((await call(hub, "POST", `/hooks/${alice.webhookToken}?topic=github.push`, { body: { a: 1 } })).json.topic).toBe("github.push");
    expect((await call(hub, "POST", `/hooks/${bob.webhookToken}`, { body: "plain text", headers: { "content-type": "text/plain" } })).json.topic).toBe(
      "default",
    );

    // Org-wide event.
    const org = await call(hub, "POST", `/hooks/org/${hub.orgHookToken}/github/pull_request.opened`, { body: { number: 7 } });
    expect(org.status).toBe(202);
    expect(org.json).toMatchObject({ scope: "shared", topic: "github.pull_request.opened" });
    expect((await call(hub, "POST", "/hooks/org/wrong-token/x", { body: {} })).status).toBe(404);
    expect((await call(hub, "POST", "/hooks/wh_unknown/x", { body: {} })).status).toBe(404);

    // Poll requires a user key + deviceId.
    expect((await call(hub, "GET", "/api/events/poll?deviceId=d1")).status).toBe(401);
    expect((await call(hub, "GET", "/api/events/poll", { key: alice.key })).status).toBe(400);

    const pollA = await call(hub, "GET", "/api/events/poll?deviceId=alice-laptop&afterSeq=0&limit=2", { key: alice.key });
    expect(pollA.status).toBe(200);
    const eventsA = pollA.json.events.map((e: unknown) => HubQueuedEventSchema.parse(e));
    expect(eventsA.map((e: { topic: string }) => e.topic)).toEqual(["noscrubs.scrubber.deactivated", "github.push"]);
    expect(eventsA[0].payload).toEqual({ scrubberId: "scr_1", reason: "idle" });
    expect(eventsA[0].headers["x-github-event"]).toBe("ping");
    expect(eventsA[0].headers.authorization).toBeUndefined();
    expect(eventsA[0].dedupeKey).toBe("delivery-1");
    expect(pollA.json.remainingCount).toBe(1); // the shared org event (bob's personal one is invisible)
    expect(pollA.json.nextSeq).toBe(eventsA[1].seq);

    const pollA2 = await call(hub, "GET", `/api/events/poll?deviceId=alice-laptop&afterSeq=${pollA.json.nextSeq}`, { key: alice.key });
    expect(pollA2.json.events.map((e: { topic: string }) => e.topic)).toEqual(["github.pull_request.opened"]);
    expect(pollA2.json.remainingCount).toBe(0);

    // Ack advances the cursor: a poll with afterSeq=0 now resumes after it.
    const ack = await call(hub, "POST", "/api/events/ack", { key: alice.key, body: { deviceId: "alice-laptop", lastSeq: pollA2.json.nextSeq } });
    expect(ack.json).toMatchObject({ ok: true, lastAckSeq: pollA2.json.nextSeq });
    expect((await call(hub, "GET", "/api/events/poll?deviceId=alice-laptop&afterSeq=0", { key: alice.key })).json.events).toHaveLength(0);
    // Ack never rewinds.
    await call(hub, "POST", "/api/events/ack", { key: alice.key, body: { deviceId: "alice-laptop", lastSeq: 1 } });
    expect((await call(hub, "GET", "/api/events/poll?deviceId=alice-laptop", { key: alice.key })).json.cursor).toBe(pollA2.json.nextSeq);
    // A different device has its own cursor.
    expect((await call(hub, "GET", "/api/events/poll?deviceId=alice-desktop", { key: alice.key })).json.events).toHaveLength(3);

    // Bob sees his personal + the shared event, never Alice's.
    const pollB = await call(hub, "GET", "/api/events/poll?deviceId=bob-laptop", { key: bob.key });
    expect(pollB.json.events.map((e: { topic: string }) => e.topic)).toEqual(["default", "github.pull_request.opened"]);
    expect(pollB.json.events[0].payload).toEqual({ raw: "plain text" });

    // Limit is capped at 100.
    expect((await call(hub, "GET", "/api/events/poll?deviceId=x&limit=5000", { key: bob.key })).status).toBe(200);

    // Atomic claim: two devices race for the same shared event + automation; exactly one wins.
    const sharedId = org.json.id as string;
    const [c1, c2] = await Promise.all([
      call(hub, "POST", `/api/events/${sharedId}/claim`, { key: alice.key, body: { automationId: "pr-triage", deviceId: "alice-laptop" } }),
      call(hub, "POST", `/api/events/${sharedId}/claim`, { key: bob.key, body: { automationId: "pr-triage", deviceId: "bob-laptop" } }),
    ]);
    const r1 = HubEventClaimResponseSchema.parse(c1.json);
    const r2 = HubEventClaimResponseSchema.parse(c2.json);
    expect([r1.claimed, r2.claimed].filter(Boolean)).toHaveLength(1);
    const winner = r1.claimed ? "alice-laptop" : "bob-laptop";
    expect(r1.claimedBy).toBe(winner);
    expect(r2.claimedBy).toBe(winner);
    // Re-claim by the winner is idempotent; a different automation can claim independently.
    const again = await call(hub, "POST", `/api/events/${sharedId}/claim`, {
      key: winner === "alice-laptop" ? alice.key : bob.key,
      body: { automationId: "pr-triage", deviceId: winner },
    });
    expect(again.json.claimed).toBe(true);
    expect(
      (await call(hub, "POST", `/api/events/${sharedId}/claim`, { key: bob.key, body: { automationId: "other-automation", deviceId: "bob-laptop" } })).json.claimed,
    ).toBe(true);
    // Bob cannot claim Alice's personal event.
    expect((await call(hub, "POST", `/api/events/${hook.json.id}/claim`, { key: bob.key, body: { automationId: "m1", deviceId: "b" } })).status).toBe(404);

    const recent = await call(hub, "GET", "/api/events/recent", { key: hub.adminKey });
    expect(recent.json.events).toHaveLength(4);
  });

  test("oversized webhook bodies are rejected", async () => {
    const { hub } = makeHub({ maxWebhookBytes: 64 });
    const alice = await createUser(hub, "alice@example.com");
    expect((await call(hub, "POST", `/hooks/${alice.webhookToken}/x`, { body: { big: "x".repeat(200) } })).status).toBe(413);
  });
});

describe("provider proxy + metering", () => {
  interface Captured {
    url: string;
    method: string;
    headers: Headers;
    body: string;
  }

  function fakeUpstream() {
    const captured: Captured[] = [];
    const fetchImpl = async (req: Request): Promise<Response> => {
      captured.push({ url: req.url, method: req.method, headers: req.headers, body: await req.text() });
      const url = new URL(req.url);
      if (url.host === "anthropic.fake" && url.pathname === "/v1/messages") {
        if (captured.at(-1)?.body.includes('"stream":true')) {
          const sse = [
            'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":120,"output_tokens":1}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ];
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              for (const chunk of sse) {
                // split mid-line to exercise the incremental parser
                const mid = Math.floor(chunk.length / 2);
                controller.enqueue(enc.encode(chunk.slice(0, mid)));
                controller.enqueue(enc.encode(chunk.slice(mid)));
              }
              controller.close();
            },
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({ id: "msg_1", model: "claude-sonnet-4-5", usage: { input_tokens: 1000, output_tokens: 500 } });
      }
      if (url.host === "openai.fake" && url.pathname === "/v1/chat/completions") {
        const sse =
          'data: {"id":"c1","model":"gpt-4o-mini","choices":[{"delta":{"content":"hi"}}]}\n\n' +
          'data: {"id":"c1","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":30,"completion_tokens":7}}\n\n' +
          "data: [DONE]\n\n";
        return new Response(sse, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
      }
      if (url.host === "gemini.fake") {
        return Response.json({ candidates: [], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 9 }, modelVersion: "gemini-2.5-flash" });
      }
      if (url.host === "groq.fake" && url.pathname === "/openai/v1/audio/transcriptions") {
        return Response.json({ text: "hello world", duration: 12.5, x_groq: { id: "req_1" } });
      }
      if (url.host === "sarvam.fake") {
        return Response.json({ transcript: "namaste" });
      }
      return new Response("not found", { status: 404 });
    };
    return { captured, fetchImpl };
  }

  const BASES = {
    anthropic: "http://anthropic.fake",
    openai: "http://openai.fake",
    gemini: "http://gemini.fake",
    groq: "http://groq.fake/openai",
    sarvam: "http://sarvam.fake",
  };
  const KEYS = { anthropic: "sk-ant-real", openai: "sk-openai-real", gemini: "gm-real", groq: "gsk-real", sarvam: "sv-real" };

  test("forwards LLM + dictation calls with upstream keys, streams SSE, and meters tokens", async () => {
    const { captured, fetchImpl } = fakeUpstream();
    const { hub } = makeHub({ fetch: fetchImpl, upstreamBases: BASES, upstreamKeys: KEYS });
    const alice = await createUser(hub, "alice@example.com");

    // Anthropic JSON (client authenticates with x-api-key like the SDK does).
    const a = await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", {
      headers: { "x-api-key": alice.key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 10, messages: [] }),
    });
    expect(a.status).toBe(200);
    expect(a.json.usage.input_tokens).toBe(1000);
    const upA = captured.at(-1) as Captured;
    expect(upA.url).toBe("http://anthropic.fake/v1/messages");
    expect(upA.headers.get("x-api-key")).toBe("sk-ant-real");
    expect(upA.headers.get("authorization")).toBeNull();
    expect(upA.body).toContain("claude-sonnet-4-5");

    // Anthropic SSE: passthrough byte-for-byte while extracting cumulative usage.
    const s = await hub.fetch(
      new Request("http://hub.local/proxy/llm/anthropic/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${alice.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, messages: [] }),
      }),
    );
    expect(s.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await s.text();
    expect(sseText).toContain('"text":"Hel"');
    expect(sseText).toContain("message_stop");

    // OpenAI SSE with a final usage chunk.
    const o = await call(hub, "POST", "/proxy/llm/openai/v1/chat/completions?foo=bar", {
      key: alice.key,
      body: { model: "gpt-4o-mini", stream: true, stream_options: { include_usage: true }, messages: [] },
    });
    expect(o.text).toContain("[DONE]");
    const upO = captured.at(-1) as Captured;
    expect(upO.url).toBe("http://openai.fake/v1/chat/completions?foo=bar");
    expect(upO.headers.get("authorization")).toBe("Bearer sk-openai-real");

    // Gemini: key in x-goog-api-key and ?key= (stripped), model from path.
    const g = await call(hub, "POST", `/proxy/llm/gemini/v1beta/models/gemini-2.5-flash:generateContent?key=${alice.key}`, {
      body: { contents: [] },
    });
    expect(g.status).toBe(200);
    const upG = captured.at(-1) as Captured;
    expect(upG.url).toBe("http://gemini.fake/v1beta/models/gemini-2.5-flash:generateContent");
    expect(upG.headers.get("x-goog-api-key")).toBe("gm-real");

    // Dictation via Groq (multipart) and Sarvam.
    const form = new FormData();
    form.set("model", "whisper-large-v3-turbo");
    form.set("file", new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" }), "clip.wav");
    const d = await call(hub, "POST", "/proxy/dictation/groq/v1/audio/transcriptions", { key: alice.key, body: form });
    expect(d.json.text).toBe("hello world");
    const upD = captured.at(-1) as Captured;
    expect(upD.url).toBe("http://groq.fake/openai/v1/audio/transcriptions");
    expect(upD.headers.get("authorization")).toBe("Bearer gsk-real");
    expect(upD.headers.get("content-type")).toContain("multipart/form-data");

    const sv = await call(hub, "POST", "/proxy/dictation/sarvam/speech-to-text", {
      headers: { "api-subscription-key": alice.key, "content-type": "application/json" },
      body: "{}",
    });
    expect(sv.json.transcript).toBe("namaste");
    expect((captured.at(-1) as Captured).headers.get("api-subscription-key")).toBe("sv-real");

    // Hub keys never leak upstream.
    for (const c of captured) expect(JSON.stringify([...c.headers.entries()])).not.toContain(alice.key);

    const usage = await call(hub, "GET", "/api/usage", { key: alice.key });
    expect(usage.status).toBe(200);
    const find = (provider: string, model: string) =>
      usage.json.rows.find((r: { provider: string; model: string }) => r.provider === provider && r.model === model);
    expect(find("anthropic", "claude-sonnet-4-5")).toMatchObject({ kind: "llm", requests: 2, inputTokens: 1120, outputTokens: 542 });
    expect(find("anthropic", "claude-sonnet-4-5").estimatedCostUsd).toBeCloseTo((1120 * 3 + 542 * 15) / 1e6, 8);
    expect(find("openai", "gpt-4o-mini")).toMatchObject({ requests: 1, inputTokens: 30, outputTokens: 7 });
    expect(find("gemini", "gemini-2.5-flash")).toMatchObject({ inputTokens: 11, outputTokens: 9 });
    expect(find("groq", "whisper-large-v3-turbo")).toMatchObject({ kind: "dictation", audioSeconds: 12.5 });
    expect(find("sarvam", "")).toMatchObject({ kind: "dictation", requests: 1 });
    expect(usage.json.quota.usedThisMonth).toBe(1120 + 542 + 37 + 20);

    // Admin sees everyone's usage.
    const adminUsage = await call(hub, "GET", "/api/usage", { key: hub.adminKey });
    expect(adminUsage.json.totals.requests).toBe(6);
    const overview = await call(hub, "GET", "/api/admin/overview", { key: hub.adminKey });
    expect(overview.json.usage.byProvider.length).toBeGreaterThanOrEqual(4);
  });

  test("enforces allowedProviders, monthly token limits (429), and missing upstream keys", async () => {
    const { captured, fetchImpl } = fakeUpstream();
    const { hub } = makeHub({ fetch: fetchImpl, upstreamBases: BASES, upstreamKeys: { anthropic: "sk-ant-real" } });
    const bob = await createUser(hub, "bob@example.com", { allowedProviders: ["anthropic"], monthlyTokenLimit: 1000 });

    const denied = await call(hub, "POST", "/proxy/llm/openai/v1/chat/completions", { key: bob.key, body: { model: "gpt-4o" } });
    expect(denied.status).toBe(403);

    expect((await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", { key: bob.key, body: { model: "claude-sonnet-4-5" } })).status).toBe(200);
    // 1500 tokens used ≥ 1000 limit → next call is rejected before reaching upstream.
    const before = captured.length;
    const limited = await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", { key: bob.key, body: { model: "claude-sonnet-4-5" } });
    expect(limited.status).toBe(429);
    expect(limited.json).toMatchObject({ type: "hub_quota_exceeded", used: 1500, limit: 1000 });
    expect(captured.length).toBe(before);

    // Raising the limit unblocks.
    await call(hub, "PATCH", `/api/admin/users/${bob.userId}`, { key: hub.adminKey, body: { monthlyTokenLimit: 10_000 } });
    expect((await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", { key: bob.key, body: { model: "x" } })).status).toBe(200);

    // No upstream key configured for openai → 503 (for an unrestricted user).
    const carol = await createUser(hub, "carol@example.com");
    expect((await call(hub, "POST", "/proxy/llm/openai/v1/chat/completions", { key: carol.key, body: {} })).status).toBe(503);
    expect((await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", { body: {} })).status).toBe(401);
  });
});

describe("CLIProxyAPI upstream", () => {
  interface Captured {
    url: string;
    method: string;
    headers: Headers;
    body: string;
  }

  const CP_URL = "http://cliproxy.fake:8317";
  const CP_KEY = "cpk-internal-shared";
  const CP_MGMT = "cp-mgmt-secret";
  const VENDOR_KEYS = {
    anthropic: "sk-ant-vendor",
    openai: "sk-openai-vendor",
    gemini: "gm-vendor",
    openrouter: "sk-or-vendor",
    groq: "gsk-vendor",
    sarvam: "sv-vendor",
  };
  const DIRECT_BASES = {
    anthropic: "http://anthropic.fake",
    openai: "http://openai.fake",
    gemini: "http://gemini.fake",
    openrouter: "http://openrouter.fake/api",
    groq: "http://groq.fake/openai",
    sarvam: "http://sarvam.fake",
  };

  const sseStream = (events: string[]) => {
    const enc = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const e of events) {
          const mid = Math.floor(e.length / 2);
          controller.enqueue(enc.encode(e.slice(0, mid)));
          controller.enqueue(enc.encode(e.slice(mid)));
        }
        controller.close();
      },
    });
  };
  const sse = (events: string[]) => new Response(sseStream(events), { headers: { "content-type": "text/event-stream" } });

  /** Fake CLIProxyAPI + vendor APIs. CLIProxyAPI enforces its own client key like the real one does. */
  function fakeNetwork(opts: { authFiles?: unknown[] } = {}) {
    const captured: Captured[] = [];
    const fetchImpl = async (req: Request): Promise<Response> => {
      captured.push({ url: req.url, method: req.method, headers: req.headers, body: req.method === "GET" ? "" : await req.text() });
      const url = new URL(req.url);
      if (url.host === "cliproxy.fake:8317") {
        if (url.pathname.startsWith("/v0/management/")) {
          if (req.headers.get("x-management-key") !== CP_MGMT) return Response.json({ error: "invalid management key" }, { status: 401 });
          if (url.pathname === "/v0/management/auth-files") return Response.json({ files: opts.authFiles ?? [] });
          return new Response("not found", { status: 404 });
        }
        const presented =
          req.headers.get("x-api-key") ?? req.headers.get("x-goog-api-key") ?? req.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
        if (presented !== CP_KEY) return Response.json({ error: "Invalid API key" }, { status: 401 });
        if (url.pathname === "/v1/models") {
          return Response.json({ object: "list", data: [{ id: "claude-sonnet-4-5" }, { id: "gpt-5" }, { id: "gemini-2.5-pro" }] });
        }
        if (url.pathname === "/v1/messages") {
          const body = captured.at(-1)?.body ?? "";
          if (body.includes('"stream":true')) {
            return sse([
              'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":200,"output_tokens":1}}}\n\n',
              'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"via cliproxy"}}\n\n',
              'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":50}}\n\n',
              'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ]);
          }
          return Response.json({ id: "msg_cp", model: "claude-sonnet-4-5", usage: { input_tokens: 1000, output_tokens: 500 } });
        }
        if (url.pathname === "/v1/chat/completions") {
          return sse([
            'data: {"id":"c1","model":"gpt-5","choices":[{"delta":{"content":"hi"}}]}\n\n',
            'data: {"id":"c1","model":"gpt-5","choices":[],"usage":{"prompt_tokens":40,"completion_tokens":10}}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        if (url.pathname === "/v1beta/models/gemini-2.5-pro:streamGenerateContent") {
          return sse([
            'data: {"candidates":[{"content":{"parts":[{"text":"he"}]}}],"usageMetadata":{"promptTokenCount":30,"candidatesTokenCount":2},"modelVersion":"gemini-2.5-pro"}\r\n\r\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"llo"}]}}],"usageMetadata":{"promptTokenCount":30,"candidatesTokenCount":12,"thoughtsTokenCount":8},"modelVersion":"gemini-2.5-pro"}\r\n\r\n',
          ]);
        }
        return new Response("not found", { status: 404 });
      }
      if (url.host === "groq.fake") return Response.json({ text: "hello world", duration: 4 });
      if (url.host === "sarvam.fake") return Response.json({ transcript: "namaste" });
      if (url.host === "openai.fake") return Response.json({ text: "whisper says hi", duration: 2 });
      if (url.host === "openrouter.fake") return Response.json({ model: "meta/llama", usage: { prompt_tokens: 5, completion_tokens: 5 } });
      return new Response("not found", { status: 404 });
    };
    return { captured, fetchImpl };
  }

  const leaks = (captured: Captured[], secrets: string[]) =>
    captured.flatMap((c) => secrets.filter((s) => c.url.includes(s) || c.body.includes(s) || JSON.stringify([...c.headers.entries()]).includes(s)));

  test("delegates anthropic/openai/gemini to CLIProxyAPI with its client key, streams SSE, and meters per user", async () => {
    const { captured, fetchImpl } = fakeNetwork();
    const { hub } = makeHub({
      fetch: fetchImpl,
      upstreamBases: DIRECT_BASES,
      upstreamKeys: { groq: VENDOR_KEYS.groq, sarvam: VENDOR_KEYS.sarvam, openai: VENDOR_KEYS.openai, openrouter: VENDOR_KEYS.openrouter },
      cliProxy: { url: `${CP_URL}/`, apiKey: CP_KEY, managementKey: CP_MGMT },
    });
    expect(hub.ctx.cliProxy).toMatchObject({ url: CP_URL, providers: ["anthropic", "openai", "gemini"] });
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");

    // Anthropic SSE — no vendor anthropic key configured at all, CLIProxyAPI handles it.
    const a = await hub.fetch(
      new Request("http://hub.local/proxy/llm/anthropic/v1/messages", {
        method: "POST",
        headers: { "x-api-key": alice.key, "content-type": "application/json", "x-management-key": "client-supplied" },
        body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, max_tokens: 10, messages: [] }),
      }),
    );
    expect(a.status).toBe(200);
    expect(a.headers.get("content-type")).toContain("text/event-stream");
    expect(a.headers.get("x-helm-hub-upstream")).toBe("cliproxyapi");
    expect(a.headers.get("x-helm-hub-provider")).toBe("anthropic");
    const aText = await a.text();
    expect(aText).toContain('"text":"via cliproxy"');
    expect(aText).toContain("message_stop");
    const upA = captured.at(-1) as Captured;
    expect(upA.url).toBe(`${CP_URL}/v1/messages`);
    expect(upA.headers.get("x-api-key")).toBe(CP_KEY);
    expect(upA.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(upA.headers.get("authorization")).toBeNull();
    expect(upA.headers.get("x-management-key")).toBeNull();

    // OpenAI SSE — vendor key exists but LLM calls still go to CLIProxyAPI.
    const o = await call(hub, "POST", "/proxy/llm/openai/v1/chat/completions?trace=1", {
      key: alice.key,
      body: { model: "gpt-5", stream: true, stream_options: { include_usage: true }, messages: [] },
    });
    expect(o.status).toBe(200);
    expect(o.text).toContain("[DONE]");
    expect(o.headers.get("x-helm-hub-upstream")).toBe("cliproxyapi");
    const upO = captured.at(-1) as Captured;
    expect(upO.url).toBe(`${CP_URL}/v1/chat/completions?trace=1`);
    expect(upO.headers.get("authorization")).toBe(`Bearer ${CP_KEY}`);

    // Gemini SSE — hub key as ?key= is stripped; CLIProxyAPI key goes in x-goog-api-key.
    const g = await call(hub, "POST", `/proxy/llm/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=${bob.key}`, {
      body: { contents: [] },
    });
    expect(g.status).toBe(200);
    expect(g.text).toContain('"text":"llo"');
    const upG = captured.at(-1) as Captured;
    expect(upG.url).toBe(`${CP_URL}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`);
    expect(upG.headers.get("x-goog-api-key")).toBe(CP_KEY);
    expect(upG.headers.get("authorization")).toBeNull();

    // Providers not delegated keep their direct upstream + vendor key.
    const or = await call(hub, "POST", "/proxy/llm/openrouter/v1/chat/completions", { key: bob.key, body: { model: "meta/llama" } });
    expect(or.headers.get("x-helm-hub-upstream")).toBe("direct");
    expect((captured.at(-1) as Captured).url).toBe("http://openrouter.fake/api/v1/chat/completions");
    expect((captured.at(-1) as Captured).headers.get("authorization")).toBe(`Bearer ${VENDOR_KEYS.openrouter}`);

    // Neither hub keys, the management key, nor vendor keys reach CLIProxyAPI.
    const toCliProxy = captured.filter((c) => c.url.startsWith(CP_URL));
    expect(toCliProxy).toHaveLength(3);
    expect(leaks(toCliProxy, [alice.key, bob.key, CP_MGMT, "client-supplied", ...Object.values(VENDOR_KEYS)])).toEqual([]);
    expect(leaks(captured, [alice.key, bob.key, CP_MGMT])).toEqual([]);
    expect(leaks(captured.filter((c) => !c.url.startsWith(CP_URL)), [CP_KEY])).toEqual([]);

    // Metering is per hub user, keyed by the logical provider.
    const aliceUsage = await call(hub, "GET", "/api/usage", { key: alice.key });
    const find = (rows: Json[], provider: string, model: string) => rows.find((r) => r.provider === provider && r.model === model);
    expect(find(aliceUsage.json.rows, "anthropic", "claude-sonnet-4-5")).toMatchObject({ kind: "llm", requests: 1, inputTokens: 200, outputTokens: 50 });
    expect(find(aliceUsage.json.rows, "openai", "gpt-5")).toMatchObject({ kind: "llm", requests: 1, inputTokens: 40, outputTokens: 10 });
    expect(aliceUsage.json.quota.usedThisMonth).toBe(250 + 50);
    const bobUsage = await call(hub, "GET", "/api/usage", { key: bob.key });
    expect(find(bobUsage.json.rows, "gemini", "gemini-2.5-pro")).toMatchObject({ inputTokens: 30, outputTokens: 20 });
    expect(bobUsage.json.quota.usedThisMonth).toBe(50 + 10);
    expect(bobUsage.json.rows.some((r: Json) => r.provider === "anthropic")).toBe(false);
  });

  test("dictation (sarvam, groq, openai) and non-listed providers stay on direct vendor keys", async () => {
    const { captured, fetchImpl } = fakeNetwork();
    const { hub } = makeHub({
      fetch: fetchImpl,
      upstreamBases: DIRECT_BASES,
      upstreamKeys: VENDOR_KEYS,
      cliProxy: { url: CP_URL, apiKey: CP_KEY },
    });
    const alice = await createUser(hub, "alice@example.com");

    const form = new FormData();
    form.set("model", "whisper-large-v3-turbo");
    form.set("file", new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" }), "clip.wav");
    const groq = await call(hub, "POST", "/proxy/dictation/groq/v1/audio/transcriptions", { key: alice.key, body: form });
    expect(groq.json.text).toBe("hello world");
    expect(groq.headers.get("x-helm-hub-upstream")).toBe("direct");
    expect((captured.at(-1) as Captured).url).toBe("http://groq.fake/openai/v1/audio/transcriptions");
    expect((captured.at(-1) as Captured).headers.get("authorization")).toBe(`Bearer ${VENDOR_KEYS.groq}`);

    const sarvam = await call(hub, "POST", "/proxy/dictation/sarvam/speech-to-text", {
      headers: { "api-subscription-key": alice.key, "content-type": "application/json" },
      body: "{}",
    });
    expect(sarvam.json.transcript).toBe("namaste");
    expect((captured.at(-1) as Captured).headers.get("api-subscription-key")).toBe(VENDOR_KEYS.sarvam);

    // openai is delegated for LLM, but dictation/openai (Whisper) still uses the vendor API.
    const whisper = new FormData();
    whisper.set("model", "whisper-1");
    whisper.set("file", new Blob([new Uint8Array([4, 5])], { type: "audio/wav" }), "clip.wav");
    const w = await call(hub, "POST", "/proxy/dictation/openai/v1/audio/transcriptions", { key: alice.key, body: whisper });
    expect(w.json.text).toBe("whisper says hi");
    expect((captured.at(-1) as Captured).url).toBe("http://openai.fake/v1/audio/transcriptions");
    expect((captured.at(-1) as Captured).headers.get("authorization")).toBe(`Bearer ${VENDOR_KEYS.openai}`);

    expect(captured.some((c) => c.url.startsWith(CP_URL))).toBe(false);
    expect(leaks(captured, [alice.key, CP_KEY])).toEqual([]);
    const usage = await call(hub, "GET", "/api/usage", { key: alice.key });
    expect(usage.json.rows.filter((r: Json) => r.kind === "dictation")).toHaveLength(3);

    // Env-driven config: only the listed providers are delegated; unknown names are ignored.
    const logs: string[] = [];
    const { hub: envHub } = makeHub({
      fetch: fetchImpl,
      upstreamBases: DIRECT_BASES,
      upstreamKeys: VENDOR_KEYS,
      log: (m) => logs.push(m),
      env: { HELM_HUB_CLIPROXY_URL: CP_URL, HELM_HUB_CLIPROXY_KEY: CP_KEY, HELM_HUB_CLIPROXY_PROVIDERS: " Anthropic, bogus " },
    });
    expect(envHub.ctx.cliProxy).toMatchObject({ url: CP_URL, apiKey: CP_KEY, managementKey: undefined, providers: ["anthropic"] });
    expect(logs.join("\n")).toContain("bogus");
    const carol = await createUser(envHub, "carol@example.com");
    const before = captured.length;
    await call(envHub, "POST", "/proxy/llm/openai/v1/chat/completions", { key: carol.key, body: { model: "gpt-4o-mini" } });
    expect((captured.at(-1) as Captured).url).toBe("http://openai.fake/v1/chat/completions");
    await call(envHub, "POST", "/proxy/llm/anthropic/v1/messages", { key: carol.key, body: { model: "claude-sonnet-4-5" } });
    expect((captured.at(-1) as Captured).url).toBe(`${CP_URL}/v1/messages`);
    expect(captured.length).toBe(before + 2);

    // A non-http URL disables delegation instead of crashing.
    const { hub: badHub } = makeHub({ fetch: fetchImpl, log: () => {}, env: { HELM_HUB_CLIPROXY_URL: "ftp://nope" } });
    expect(badHub.ctx.cliProxy.url).toBeUndefined();
  });

  test("allowedProviders and monthlyTokenLimit (429) are enforced before CLIProxyAPI is contacted", async () => {
    const { captured, fetchImpl } = fakeNetwork();
    const { hub } = makeHub({ fetch: fetchImpl, cliProxy: { url: CP_URL, apiKey: CP_KEY } });
    const bob = await createUser(hub, "bob@example.com", { allowedProviders: ["anthropic"], monthlyTokenLimit: 1000 });

    expect((await call(hub, "POST", "/proxy/llm/openai/v1/chat/completions", { key: bob.key, body: { model: "gpt-5" } })).status).toBe(403);
    expect(captured).toHaveLength(0);

    const ok = await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", { key: bob.key, body: { model: "claude-sonnet-4-5" } });
    expect(ok.status).toBe(200);
    expect(captured).toHaveLength(1);

    const limited = await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", { key: bob.key, body: { model: "claude-sonnet-4-5", stream: true } });
    expect(limited.status).toBe(429);
    expect(limited.json).toMatchObject({ type: "hub_quota_exceeded", used: 1500, limit: 1000 });
    expect(captured).toHaveLength(1);
    expect((await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", { body: {} })).status).toBe(401);
    expect(captured).toHaveLength(1);

    // CLIProxyAPI down → 502 without echoing its URL or keys.
    const { hub: downHub } = makeHub({
      fetch: async () => {
        throw new Error(`connect ECONNREFUSED ${CP_URL} (${CP_KEY})`);
      },
      cliProxy: { url: CP_URL, apiKey: CP_KEY },
    });
    const dave = await createUser(downHub, "dave@example.com");
    const down = await call(downHub, "POST", "/proxy/llm/anthropic/v1/messages", { key: dave.key, body: { model: "x" } });
    expect(down.status).toBe(502);
    expect(down.text).not.toContain(CP_KEY);
    expect(down.text).not.toContain("cliproxy.fake");
  });

  test("GET /api/admin/cliproxy/status: disabled, reachable + management, failures — never leaks secrets", async () => {
    // Disabled.
    const { hub: off } = makeHub({ upstreamKeys: { groq: "gsk" } });
    const offStatus = await call(off, "GET", "/api/admin/cliproxy/status", { key: off.adminKey });
    expect(offStatus.status).toBe(200);
    expect(offStatus.json).toEqual({ enabled: false, url: null, providers: [], reachable: false, managementConfigured: false });
    const offOverview = await call(off, "GET", "/api/admin/overview", { key: off.adminKey });
    expect(offOverview.json.cliProxy).toEqual({ enabled: false, providers: [] });
    expect(offOverview.json.directProviders).toEqual(["groq"]);

    // Reachable, with the management API.
    const { captured, fetchImpl } = fakeNetwork({
      authFiles: [
        { name: "a@example.com.json", provider: "claude", status: "ready", disabled: false },
        { name: "b@example.com.json", provider: "codex", status: "ready" },
        { name: "c@example.com.json", provider: "claude", status: "error", unavailable: true },
      ],
    });
    const secretUrl = "http://ops:url-password@cliproxy.fake:8317";
    const { hub } = makeHub({ fetch: fetchImpl, cliProxy: { url: secretUrl, apiKey: CP_KEY, managementKey: CP_MGMT, providers: ["anthropic", "openrouter"] } });
    const member = await createUser(hub, "member@example.com");
    expect((await call(hub, "GET", "/api/admin/cliproxy/status", { key: member.key })).status).toBe(403);
    expect((await call(hub, "GET", "/api/admin/cliproxy/status")).status).toBe(401);

    const st = await call(hub, "GET", "/api/admin/cliproxy/status", { key: hub.adminKey });
    expect(st.status).toBe(200);
    expect(st.headers.get("cache-control")).toBe("no-store");
    expect(st.json).toEqual({
      enabled: true,
      url: CP_URL,
      providers: ["anthropic", "openrouter"],
      reachable: true,
      managementConfigured: true,
      managementOk: true,
      summary: { models: 3, authFiles: 3, activeAuthFiles: 2, authProviders: { claude: 2, codex: 1 } },
    });
    const mgmtCall = captured.find((c) => c.url.includes("/v0/management/auth-files"));
    expect(mgmtCall?.headers.get("x-management-key")).toBe(CP_MGMT);
    expect(mgmtCall?.headers.get("authorization")).toBeNull();
    const modelsCall = captured.find((c) => c.url.endsWith("/v1/models"));
    expect(modelsCall?.headers.get("authorization")).toBe(`Bearer ${CP_KEY}`);
    expect(modelsCall?.headers.get("x-management-key")).toBeNull();
    const overview = await call(hub, "GET", "/api/admin/overview", { key: hub.adminKey });
    expect(overview.json.cliProxy).toEqual({ enabled: true, providers: ["anthropic", "openrouter"] });

    // Wrong client + management keys: reachable, but flagged.
    const { hub: wrong } = makeHub({ fetch: fetchImpl, cliProxy: { url: CP_URL, apiKey: "wrong-client-key", managementKey: "wrong-mgmt-key" } });
    const ws = await call(wrong, "GET", "/api/admin/cliproxy/status", { key: wrong.adminKey });
    expect(ws.json).toMatchObject({ enabled: true, reachable: true, managementConfigured: true, managementOk: false, summary: { modelsStatus: 401 } });
    expect(ws.json.error).toContain("client key rejected");
    expect(ws.json.error).toContain("management API returned HTTP 401");

    // Unreachable: the transport error mentions the URL + keys; none of it is echoed back.
    const { hub: down } = makeHub({
      fetch: async (req) => {
        throw new Error(`connect ECONNREFUSED ${req.url} key=${CP_KEY} mgmt=${CP_MGMT}`);
      },
      cliProxy: { url: secretUrl, apiKey: CP_KEY, managementKey: CP_MGMT },
    });
    const ds = await call(down, "GET", "/api/admin/cliproxy/status", { key: down.adminKey });
    expect(ds.json).toMatchObject({ enabled: true, url: CP_URL, reachable: false, managementConfigured: true, managementOk: false });
    expect(ds.json.error).toContain("unreachable");
    expect(ds.json.error).toContain("[redacted]");

    for (const res of [st, ws, ds, overview]) {
      for (const secret of [CP_KEY, CP_MGMT, "url-password", "ops:", "wrong-client-key", "wrong-mgmt-key"]) expect(res.text).not.toContain(secret);
    }
  });

  test("status probe gives up after the 3s timeout even if fetch ignores the abort signal", async () => {
    const { hub } = makeHub({ fetch: () => new Promise<Response>(() => {}), cliProxy: { url: CP_URL, apiKey: CP_KEY, managementKey: CP_MGMT } });
    const started = Date.now();
    const st = await call(hub, "GET", "/api/admin/cliproxy/status", { key: hub.adminKey });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(2900);
    expect(elapsed).toBeLessThan(4500);
    expect(st.json).toMatchObject({ reachable: false, managementOk: false });
    expect(st.json.error).toContain("timed out");
  }, 10_000);

  test("dashboard ships the Upstream Proxy card", async () => {
    const { hub } = makeHub();
    const res = await call(hub, "GET", "/dashboard");
    expect(res.text).toContain("Upstream Proxy");
    expect(res.text).toContain("/api/admin/cliproxy/status");
    expect(res.text).toContain('data-act="cliproxy-refresh"');
  });

  const hasDockerCompose = (() => {
    try {
      return Bun.which("docker") !== null && Bun.spawnSync(["docker", "compose", "version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
    } catch {
      return false;
    }
  })();

  test.skipIf(!hasDockerCompose)("deploy/hub/docker-compose.yml passes `docker compose config`", () => {
    const repoRoot = join(import.meta.dir, "..", "..", "..", "..");
    const r = Bun.spawnSync(["docker", "compose", "-f", join(repoRoot, "deploy/hub/docker-compose.yml"), "--env-file", join(repoRoot, "deploy/hub/.env.example"), "config", "--format", "json"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" },
    });
    expect(r.stderr.toString()).not.toContain("error");
    expect(r.exitCode).toBe(0);
    const config = JSON.parse(r.stdout.toString()) as Json;
    const hubSvc = config.services["helm-hub"];
    const cpSvc = config.services.cliproxyapi;
    expect(hubSvc.environment.HELM_HUB_CLIPROXY_URL).toBe("http://cliproxyapi:8317");
    expect(hubSvc.environment.HELM_HUB_HOST).toBe("0.0.0.0");
    expect(hubSvc.build.dockerfile).toBe("packages/hub/Dockerfile");
    expect(Object.keys(hubSvc.depends_on)).toContain("cliproxyapi");
    expect(cpSvc.image).toBe("eceasy/cli-proxy-api:latest");
    // Management UI is published on host loopback only — never bound publicly.
    expect(cpSvc.ports).toEqual([
      expect.objectContaining({ host_ip: "127.0.0.1", published: "8317", target: 8317 }),
    ]);
    expect(Object.keys(cpSvc.networks)).toEqual(["helm-net"]);
    expect(Object.keys(hubSvc.networks)).toEqual(["helm-net"]);
  });
});

describe("telemetry + issues + dashboard", () => {
  const run = (over: Partial<HubAutomationRunReport> = {}): HubAutomationRunReport => ({
    runId: `run_${Math.random().toString(36).slice(2)}`,
    automationId: "pr-triage",
    automationName: "PR triage",
    deviceId: "alice-laptop",
    triggerKind: "webhook",
    status: "ok",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 120,
    mcpCalls: 3,
    rowsReturned: 10,
    sqlCount: 4,
    nPlusOneWarnings: [],
    ...over,
  });

  test("automation run telemetry", async () => {
    const { hub } = makeHub();
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");
    const r1 = run({ userId: "usr_spoofed" });
    const r2 = run({
      status: "error",
      error: "boom",
      nPlusOneWarnings: [{ serverId: "linear", tool: "get_issue", count: 25, source: "client_loop", message: "get_issue called 25×" }],
    });
    const post = await call(hub, "POST", "/api/telemetry/runs", { key: alice.key, body: { runs: [r1, r2] } });
    expect(post.status).toBe(201);
    expect(post.json).toMatchObject({ accepted: 2, duplicates: 0 });
    expect((await call(hub, "POST", "/api/telemetry/runs", { key: alice.key, body: r1 })).json).toMatchObject({ accepted: 0, duplicates: 1 });
    await call(hub, "POST", "/api/telemetry/runs", { key: bob.key, body: [run({ automationId: "standup" })] });
    expect((await call(hub, "POST", "/api/telemetry/runs", { key: alice.key, body: { runId: "x" } })).status).toBe(400);

    const mine = await call(hub, "GET", "/api/telemetry/runs", { key: alice.key });
    expect(mine.json.runs).toHaveLength(2);
    expect(mine.json.runs.every((r: { userId: string }) => r.userId === alice.userId)).toBe(true);
    const all = await call(hub, "GET", "/api/telemetry/runs?automationId=pr-triage", { key: hub.adminKey });
    expect(all.json.runs).toHaveLength(2);

    const overview = await call(hub, "GET", "/api/admin/overview", { key: hub.adminKey });
    expect(overview.json).toMatchObject({ nPlusOneWarnings: 1, users: { total: 2 }, runs: { last7d: 3, errorsLast7d: 1, nPlusOneRunsLast7d: 1 } });
    expect(overview.json.automations.summaries.find((m: { automationId: string }) => m.automationId === "pr-triage")).toMatchObject({ runs: 2, errors: 1, nPlusOneWarnings: 1 });
  });

  test("issues CRUD", async () => {
    const { hub } = makeHub();
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");
    const created = await call(hub, "POST", "/api/issues", {
      key: alice.key,
      body: {
        kind: "backend_n_plus_one",
        severity: "high",
        title: "Linear get_issue N+1",
        description: "25 calls per run",
        automationId: "pr-triage",
        mcpServerId: "linear",
        mcpTool: "get_issue",
        deviceId: "alice-laptop",
        attachments: [{ name: "trace.json", contentType: "application/json", content: '{"calls":25}' }],
      },
    });
    expect(created.status).toBe(201);
    const issue = IssueReportSchema.parse(created.json.issue);
    expect(issue).toMatchObject({ status: "open", userId: alice.userId, deviceId: "alice-laptop", syncedToHub: true });
    expect(issue.attachments[0]?.content).toBe('{"calls":25}');

    // Pod re-sync with a stable id is idempotent.
    const synced = await call(hub, "POST", "/api/issues", {
      key: alice.key,
      body: { id: "iss_local_1", kind: "feature_request", severity: "low", title: "Dark mode", description: "" },
    });
    expect(synced.json.issue.id).toBe("iss_local_1");
    await call(hub, "POST", "/api/issues", {
      key: alice.key,
      body: { id: "iss_local_1", kind: "feature_request", severity: "medium", title: "Dark mode please", description: "" },
    });
    expect((await call(hub, "GET", "/api/issues/iss_local_1", { key: alice.key })).json.issue).toMatchObject({ title: "Dark mode please", severity: "medium" });
    // Another user cannot hijack that id.
    expect(
      (await call(hub, "POST", "/api/issues", { key: bob.key, body: { id: "iss_local_1", kind: "helm_bug", severity: "low", title: "x", description: "" } }))
        .status,
    ).toBe(409);
    expect((await call(hub, "POST", "/api/issues", { key: alice.key, body: { kind: "nope", severity: "low", title: "x", description: "" } })).status).toBe(400);

    expect((await call(hub, "GET", "/api/issues", { key: bob.key })).json.issues).toHaveLength(0);
    expect((await call(hub, "GET", `/api/issues/${issue.id}`, { key: bob.key })).status).toBe(404);
    expect((await call(hub, "GET", "/api/issues", { key: hub.adminKey })).json.issues).toHaveLength(2);

    const ackd = await call(hub, "PATCH", `/api/issues/${issue.id}`, { key: hub.adminKey, body: { status: "acknowledged" } });
    expect(ackd.json.issue.status).toBe("acknowledged");
    expect((await call(hub, "PATCH", `/api/issues/${issue.id}`, { key: hub.adminKey, body: { status: "bogus" } })).status).toBe(400);
    expect((await call(hub, "PATCH", `/api/issues/${issue.id}`, { key: bob.key, body: { status: "resolved" } })).status).toBe(404);
    expect((await call(hub, "GET", "/api/issues?status=open", { key: hub.adminKey })).json.issues).toHaveLength(1);
    expect((await call(hub, "GET", "/api/admin/overview", { key: hub.adminKey })).json.issues).toEqual({ open: 1, acknowledged: 1, resolved: 0 });
  });

  test("dashboard is served as self-contained HTML", async () => {
    const { hub } = makeHub();
    const res = await call(hub, "GET", "/dashboard");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.text).toContain("<title>Helm Hub</title>");
    expect(res.text).toContain("sessionStorage");
    expect(res.text).not.toMatch(/<script[^>]+src=/);
    expect(res.text).not.toContain("${");
    // The inline script must at least parse.
    const script = /<script>([\s\S]*)<\/script>/.exec(res.text)?.[1] ?? "";
    expect(() => new Function(script)).not.toThrow();
    expect((await call(hub, "GET", "/healthz")).json).toMatchObject({ ok: true, service: "helm-hub" });
  });
});

describe("master template", () => {
  test("GET /api/template is readable by any key; PUT /api/admin/template is admin-only, validated, and persisted", async () => {
    const { hub, dir } = makeHub();
    const member = await createUser(hub, "member@example.com");
    const admin = await createUser(hub, "lead@example.com", { role: "admin" });

    expect((await call(hub, "GET", "/api/template")).status).toBe(401);
    expect((await call(hub, "GET", "/api/template", { key: member.key })).json).toEqual({ template: null });

    // Members cannot write; unauthenticated callers cannot either.
    expect((await call(hub, "PUT", "/api/admin/template", { key: member.key, body: STARTER_MASTER_TEMPLATE })).status).toBe(403);
    expect((await call(hub, "PUT", "/api/admin/template", { body: STARTER_MASTER_TEMPLATE })).status).toBe(401);

    // Validation errors come back as 400 with Zod issues, and nothing is stored.
    const bad = await call(hub, "PUT", "/api/admin/template", {
      key: hub.adminKey,
      body: { webApps: [{ id: "x", name: "X", url: "not a url" }], agents: [{ slug: "Bad Slug", name: "B", systemPrompt: "p" }] },
    });
    expect(bad.status).toBe(400);
    expect(bad.json.issues.map((i: { path: unknown[] }) => i.path.join("."))).toEqual(expect.arrayContaining(["webApps.0.url", "agents.0.slug"]));
    expect(hub.store.getSetting(MASTER_TEMPLATE_SETTING_KEY)).toBeUndefined();
    expect((await call(hub, "PUT", "/api/admin/template", { key: hub.adminKey, body: "{nope", headers: { "content-type": "application/json" } })).status).toBe(400);

    // Admin users (not just the bootstrap key) may publish; defaults fill in and updatedAt is stamped.
    const saved = await call(hub, "PUT", "/api/admin/template", {
      key: admin.key,
      body: { name: "Acme Onboarding", webApps: [{ id: "chat", name: "Chat", url: "https://chat.example.com" }], extraneous: true },
    });
    expect(saved.status).toBe(200);
    const template = HubMasterTemplateSchema.parse(saved.json.template);
    expect(template).toMatchObject({ name: "Acme Onboarding", version: "1.0.0", agents: [], memory: { facts: [], workingBlocks: [] } });
    expect(saved.json.template).not.toHaveProperty("extraneous");
    expect(Date.parse(template.updatedAt ?? "")).toBeGreaterThan(0);

    const read = await call(hub, "GET", "/api/template", { key: member.key });
    expect(read.status).toBe(200);
    expect(read.json.template).toEqual(saved.json.template);

    // The starter example the dashboard offers is itself a valid template.
    const starter = await call(hub, "PUT", "/api/admin/template", { key: hub.adminKey, body: STARTER_MASTER_TEMPLATE });
    expect(starter.status).toBe(200);
    expect(starter.json.template.mcpServers[0].requiredSecrets[0]).toMatchObject({ key: "github_token", target: "header", prefix: "Bearer " });

    // Persisted across restarts in hub_settings.
    await hub.close();
    const again = createHubServer({ dataDir: dir, env: {}, log: () => {} });
    cleanups.push(() => again.close());
    const reread = await call(again, "GET", "/api/template", { key: member.key });
    expect(reread.json.template.name).toBe("Workspace Template");
    expect(reread.json.template.webApps).toHaveLength(3);
  });

  test("dashboard ships a Master Template tab with the starter example inline", async () => {
    const { hub } = makeHub();
    const res = await call(hub, "GET", "/dashboard");
    expect(res.text).toContain("Master Template");
    expect(res.text).toContain("Load Starter Example");
    expect(res.text).toContain("Validate &amp; Save");
    const json = /<script id="helm-starter-template" type="application\/json">([^<]*)<\/script>/.exec(res.text)?.[1] ?? "";
    expect(HubMasterTemplateSchema.safeParse(JSON.parse(json)).success).toBe(true);
  });
});

describe("master template schema-driven form", () => {
  const form = loadTemplateSchemaForm();

  test("GET /api/template/schema requires auth and returns the annotated JSON Schema", async () => {
    const { hub } = makeHub();
    const member = await createUser(hub, "member@example.com");
    expect((await call(hub, "GET", "/api/template/schema")).status).toBe(401);
    const res = await call(hub, "GET", "/api/template/schema", { key: member.key });
    expect(res.status).toBe(200);
    expect(res.json.schema).toEqual(getHubMasterTemplateJsonSchema());
    expect(res.json.schema.properties.agents).toMatchObject({ type: "array", title: "Agents", "x-ui": { itemLabel: "Agent" } });
  });

  test("dashboard embeds the schema, the form engine, Form / Raw JSON modes and #template deep links", async () => {
    const { hub } = makeHub();
    const res = await call(hub, "GET", "/dashboard");
    const json = /<script id="helm-template-schema" type="application\/json">([^<]*)<\/script>/.exec(res.text)?.[1] ?? "";
    expect(JSON.parse(json)).toEqual(getHubMasterTemplateJsonSchema());
    for (const text of ["HelmSchemaForm", "renderForm", "Raw JSON", "Import JSON", "Revert to saved", "Format JSON", "Load Starter Example", "hashchange", "template-import-file"]) {
      expect(res.text).toContain(text);
    }
  });

  test("renders every section of the real template from the schema (no field list)", () => {
    const schema = getHubMasterTemplateJsonSchema();
    const lay = form.layout(schema);
    expect(lay.general).toEqual(["version", "name", "description", "proxyLlm"]); // updatedAt is readOnly
    const props = Object.keys((schema as { properties: object }).properties);
    expect([...lay.general, ...lay.sections, "updatedAt"].sort()).toEqual([...props].sort());

    const draft = JSON.parse(JSON.stringify(STARTER_MASTER_TEMPLATE));
    const html = form.renderForm(schema, draft, { isItemOpen: () => true });
    for (const key of ["webApps.0.url", "agents.1.systemPrompt", "mcpServers.0.requiredSecrets.0.key", "memory.facts.0.content", "dictation.defaultProvider", "onboardingSteps.3.kind"]) {
      expect(html).toContain(`data-sf-path="${key}"`);
    }
    expect(html).toContain('data-sf-tags="dictation.dictionaryWords"');
    expect(html).toContain("+ Add MCP Server");
    expect(html).toContain('<datalist id="sf-dl-agents_0_provider">');
    expect(html).toContain("Enable OAuth 2.1");
    expect(html).not.toContain('data-sf-path="updatedAt"');
    // visibleWhen: an http server shows url / oauth, not command / args.
    expect(html).toContain('data-sf-path="mcpServers.0.url"');
    expect(html).not.toContain('data-sf-path="mcpServers.0.command"');
    draft.mcpServers[0].transport = "stdio";
    const stdio = form.renderForm(schema, draft, { isItemOpen: () => true });
    expect(stdio).toContain('data-sf-path="mcpServers.0.command"');
    expect(stdio).not.toContain('data-sf-path="mcpServers.0.url"');

    // Validation issues land on the offending field and flag its item + section.
    const errors = form.issueMap([{ path: ["agents", 0, "slug"], message: "slug must be lowercase" }]);
    const withErr = form.renderForm(schema, JSON.parse(JSON.stringify(STARTER_MASTER_TEMPLATE)), { errors, isItemOpen: () => true });
    expect(withErr).toMatch(/sf-has-err" data-sf-field="agents\.0\.slug"/);
    expect(withErr).toContain("slug must be lowercase");
    expect(withErr).toMatch(/class="sf-item open sf-has-err" data-sf-item="agents\.0"/);
  });

  test("defaults and pruning produce schema-valid templates and keep unknown fields", () => {
    const schema = getHubMasterTemplateJsonSchema();
    const blank = form.defaultFor(schema, schema);
    expect(HubMasterTemplateSchema.safeParse(blank).success).toBe(true);
    expect(form.defaultFor(form.schemaAt(schema, ["mcpServers", 0]), schema)).toEqual({ id: "", name: "", transport: "http" });

    const draft = {
      ...JSON.parse(JSON.stringify(STARTER_MASTER_TEMPLATE)),
      futureFlag: { keep: true },
      agents: [{ slug: "ops", name: "Ops", systemPrompt: "Run ops.", description: "", provider: "", model: "", allowedMcpServers: [] }],
      mcpServers: [{ id: "db", name: "DB", transport: "stdio", command: "db-mcp", url: "https://stale.example.com", args: ["--ro", " "] }],
      routingRules: [{ id: "r", name: "R", source: "slack", pattern: "**", targetAgentSlug: "ops", priority: "" }],
    };
    const pruned = form.prune(draft, schema, schema);
    expect(pruned.agents[0]).toEqual({ slug: "ops", name: "Ops", systemPrompt: "Run ops." });
    expect(pruned.mcpServers[0]).toEqual({ id: "db", name: "DB", transport: "stdio", command: "db-mcp", args: ["--ro"] });
    expect(pruned.routingRules[0]).not.toHaveProperty("priority");
    expect(pruned.futureFlag).toEqual({ keep: true });
    expect(HubMasterTemplateSchema.safeParse(pruned).success).toBe(true);
  });

  test("anti-drift: brand-new fields and sections are handled with zero form changes", () => {
    const Future = HubMasterTemplateSchema.extend({
      ownerTeam: z.string().min(1).optional().meta({ title: "Owner team", description: "Who maintains this template" }),
      strictMode: z.boolean().optional().meta({ title: "Strict mode" }),
      maxSeats: z.number().int().min(1).max(500).optional(),
      billing: z.object({
        plan: z.enum(["free", "pro", "enterprise"]),
        notes: z.string().max(4000).optional(),
        contacts: z.array(z.string()).default([]),
      }).optional(),
      playbooks: z.array(z.object({
        id: z.string().min(1),
        title: z.string().min(1),
        steps: z.array(z.object({ text: z.string().min(1), done: z.boolean().optional() })).default([]),
        link: z.url().optional(),
      })).default([]).meta({ title: "Playbooks", "x-ui": { itemLabel: "Playbook", summaryFields: ["title"] } }),
    });
    const schema = z.toJSONSchema(Future, { target: "draft-2020-12", unrepresentable: "any" });
    const lay = form.layout(schema);
    expect(lay.general).toEqual(expect.arrayContaining(["ownerTeam", "strictMode", "maxSeats"]));
    expect(lay.sections).toEqual(expect.arrayContaining(["billing", "playbooks"]));
    expect(form.kindOf(form.schemaAt(schema, ["billing", "plan"]), schema)).toBe("select");
    expect(form.kindOf(form.schemaAt(schema, ["billing", "notes"]), schema)).toBe("textarea");
    expect(form.kindOf(form.schemaAt(schema, ["billing", "contacts"]), schema)).toBe("tags");
    expect(form.kindOf(form.schemaAt(schema, ["playbooks", 0, "link"]), schema)).toBe("url");
    expect(form.kindOf(form.schemaAt(schema, ["maxSeats"]), schema)).toBe("integer");

    const draft = form.defaultFor(schema, schema) as Record<string, any>;
    draft.ownerTeam = "Platform";
    draft.strictMode = true;
    draft.billing = { plan: "pro", notes: "", contacts: ["ops@example.com"] };
    draft.playbooks.push({ ...(form.defaultFor(form.schemaAt(schema, ["playbooks", 0]), schema) as object), id: "p1", title: "Incident", steps: [{ text: "Page on-call" }] });
    const html = form.renderForm(schema, draft, { isItemOpen: () => true });
    for (const key of ["ownerTeam", "strictMode", "maxSeats", "billing.plan", "billing.notes", "playbooks.0.title", "playbooks.0.steps.0.text", "playbooks.0.link"]) {
      expect(html).toContain(`data-sf-path="${key}"`);
    }
    expect(html).toContain('data-sf-tags="billing.contacts"');
    expect(html).toContain("+ Add Playbook");
    expect(html).toContain('href="#sf-sec-playbooks"');
    const pruned = form.prune(draft, schema, schema);
    expect(pruned.billing).toEqual({ plan: "pro", contacts: ["ops@example.com"] });
    expect(Future.safeParse(pruned).success).toBe(true);
  });

  test("resolves $ref / $defs and nullable anyOf schemas", () => {
    const schema = {
      type: "object",
      properties: { owner: { $ref: "#/$defs/Person" }, people: { type: "array", items: { $ref: "#/$defs/Person" } }, nick: { anyOf: [{ type: "string" }, { type: "null" }] } },
      $defs: { Person: { type: "object", title: "Person", properties: { name: { type: "string", minLength: 1 }, site: { type: "string", format: "uri" } }, required: ["name"] } },
    };
    expect(form.layout(schema)).toEqual({ general: ["nick"], sections: ["owner", "people"] });
    expect(form.kindOf(form.schemaAt(schema, ["people", 0, "site"]), schema)).toBe("url");
    expect(form.itemLabelOf(form.schemaAt(schema, ["people"]), schema)).toBe("Person");
    const html = form.renderForm(schema, { owner: { name: "A" }, people: [{ name: "B" }] }, { isItemOpen: () => true });
    expect(html).toContain('data-sf-path="owner.name"');
    expect(html).toContain('data-sf-path="people.0.site"');
  });
});

describe("git smart HTTP", () => {
  async function git(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: cwd,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "/bin/false",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  }

  test("clone → commit → push → re-clone round-trip, with per-user access control", async () => {
    const { hub } = makeHub({ publicUrl: undefined });
    const server = hub.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${server.port}`;
    expect(hub.ctx.publicUrl).toBe(base);
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");
    const work = mkdtempSync(join(tmpdir(), "helm-hub-git-"));
    cleanups.push(() => rmSync(work, { recursive: true, force: true }));

    const me = await call(hub, "GET", "/api/me", { key: alice.key });
    expect(me.json.gitUserRepoUrl).toBe(`${base}/git/users/${alice.userId}.git`);
    const authed = (url: string, key: string) => url.replace("http://", `http://x:${key}@`);

    // No credentials → 401 challenge.
    const anon = await fetch(`${base}/git/users/${alice.userId}.git/info/refs?service=git-upload-pack`);
    expect(anon.status).toBe(401);
    expect(anon.headers.get("www-authenticate")).toContain("Basic");

    const clone = await git(["clone", authed(me.json.gitUserRepoUrl, alice.key), "a"], work);
    expect(clone.code, clone.stderr).toBe(0);
    const repo = join(work, "a");
    writeFileSync(join(repo, "automation.json"), JSON.stringify({ id: "pr-triage", name: "PR triage", kind: "headless" }));
    expect((await git(["add", "."], repo)).code).toBe(0);
    expect((await git(["commit", "-m", "add automation"], repo)).code).toBe(0);
    const push = await git(["push", "origin", "HEAD:main"], repo);
    expect(push.code, push.stderr).toBe(0);

    const clone2 = await git(["clone", authed(me.json.gitUserRepoUrl, alice.key), "a2"], work);
    expect(clone2.code, clone2.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(work, "a2", "automation.json"), "utf8")).id).toBe("pr-triage");
    expect((await git(["log", "--format=%s"], join(work, "a2"))).stdout.trim()).toBe("add automation");

    // Bob cannot read Alice's private repo; the admin key can.
    const denied = await git(["clone", authed(me.json.gitUserRepoUrl, bob.key), "b"], work);
    expect(denied.code).not.toBe(0);
    const viaAdmin = await git(["clone", authed(me.json.gitUserRepoUrl, hub.adminKey), "adm"], work);
    expect(viaAdmin.code, viaAdmin.stderr).toBe(0);

    // Shared org repo: Bob pushes, Alice reads.
    const orgUrl = me.json.gitOrgRepoUrl as string;
    expect((await git(["clone", authed(orgUrl, bob.key), "org-b"], work)).code).toBe(0);
    const orgRepo = join(work, "org-b");
    writeFileSync(join(orgRepo, "README.md"), "shared automations\n");
    await git(["add", "."], orgRepo);
    await git(["commit", "-m", "init shared"], orgRepo);
    const orgPush = await git(["push", "origin", "HEAD:main"], orgRepo);
    expect(orgPush.code, orgPush.stderr).toBe(0);
    expect((await git(["clone", authed(orgUrl, alice.key), "org-a"], work)).code).toBe(0);
    expect(readFileSync(join(work, "org-a", "README.md"), "utf8")).toBe("shared automations\n");

    // Unknown user repo / bad paths.
    expect((await fetch(`${base}/git/users/usr_NOPE.git/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${hub.adminKey}` } })).status).toBe(404);
    expect((await fetch(`${base}/git/users/${alice.userId}.git/config`, { headers: { authorization: `Bearer ${alice.key}` } })).status).toBe(404);
  }, 30_000);

  test("org repo can be made read-only for members", async () => {
    const { hub } = makeHub({ orgRepoWritable: false });
    const alice = await createUser(hub, "alice@example.com");
    const res = await call(hub, "GET", "/git/org/shared.git/info/refs?service=git-receive-pack", { key: alice.key });
    expect(res.status).toBe(403);
    const read = await call(hub, "GET", "/git/org/shared.git/info/refs?service=git-upload-pack", { key: alice.key });
    expect(read.status).toBe(200);
    expect(read.headers.get("content-type")).toBe("application/x-git-upload-pack-advertisement");
  });
});
