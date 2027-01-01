import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HubIdentitySchema,
  IssueReportSchema,
  type HubAutomationRunReport,
} from "@helm/protocol";
import { createHubServer, type HubServer, type HubServerOptions } from "../server";
import { sha256Hex } from "../auth";
import { HUB_VERSION } from "../context";
import { HUB_MIGRATIONS, HubStore } from "../db";
import { USAGE_DASHBOARD_SCRIPT } from "../usage-dashboard";
import { acceptInvite, call, createUser, sse, type Json } from "./helpers";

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

describe("bootstrap + users + keys", () => {
  test("generates a 0600 admin key on first boot and reuses them", async () => {
    const { hub, dir } = makeHub();
    expect(hub.adminKeyGenerated).toBe(true);
    const path = join(dir, "admin-key.txt");
    expect(readFileSync(path, "utf8").trim()).toBe(hub.adminKey);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, "repos", "org", "shared.git", "HEAD"))).toBe(false);
    const adminKey = hub.adminKey;
    await hub.close();
    const again = createHubServer({ dataDir: dir, env: {}, log: () => {} });
    cleanups.push(() => again.close());
    expect(again.adminKeyGenerated).toBe(false);
    expect(again.adminKey).toBe(adminKey);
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
    expect(existsSync(join(dir, "repos", "users", `${alice.userId}.git`, "HEAD"))).toBe(false);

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

    // A second device, then an admin signs out the first.
    const link = await call(hub, "POST", "/api/me/invites", { key: alice.key });
    const key2 = await acceptInvite(hub, link.json.invite.url, "Laptop");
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
    expect((await call(hub, "POST", `/api/admin/users/${alice.userId}/disable`, { key: hub.adminKey })).status).toBe(200);
    expect((await call(hub, "GET", "/api/me", { key: key2 })).status).toBe(401);

    const session = await call(hub, "GET", "/api/session", { key: hub.adminKey });
    expect(session.json).toMatchObject({ kind: "admin", isAdmin: true, user: null });
  });

  test("DB migration v8 → v9 preserves existing keys and allows re-issuing a revoked custom key", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-hub-mig9-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "hub.db");
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const raw = new Database(dbPath, { create: true });
    for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 8)) raw.exec(m.sql);
    raw.exec("PRAGMA user_version = 8");
    const now = new Date().toISOString();
    raw.query("INSERT INTO hub_users (id, email, name, role, webhook_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("usr_1", "a@b.test", "A", "member", "wh_1", now, now);
    const hash = sha256Hex("reusable-custom-key");
    raw.query("INSERT INTO hub_api_keys (id, user_id, label, key_prefix, key_hash, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("key_old", "usr_1", "Old", "reusable", hash, now, now);
    raw.close();

    const store = new HubStore(dbPath);
    cleanups.push(() => store.close());
    expect((store.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(HUB_MIGRATIONS.at(-1)!.version);
    expect(store.getApiKey("key_old")?.revokedAt).toBe(now);
    const fresh = store.insertApiKey({ userId: "usr_1", label: "New", prefix: "reusable", hash });
    expect(fresh.id).not.toBe("key_old");
    expect(store.findActiveKeyByHash(hash)?.id).toBe(fresh.id);
    // Inserting a second active key with the same hash still fails at the DB layer.
    expect(() => store.insertApiKey({ userId: "usr_1", label: "Dup", prefix: "reusable", hash })).toThrow();
  });
});

interface Captured {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

describe("provider proxy + metering", () => {
  function fakeUpstream() {
    const captured: Captured[] = [];
    const fetchImpl = async (req: Request): Promise<Response> => {
      captured.push({ url: req.url, method: req.method, headers: req.headers, body: await req.text() });
      const url = new URL(req.url);
      if (url.host === "anthropic.fake" && url.pathname === "/v1/messages") {
        if (captured.at(-1)?.body.includes('"stream":true')) {
          return sse([
            'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":120,"output_tokens":1}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]);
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

describe("external CLIProxyAPI removal & standalone Docker deployment", () => {
  test("GET /api/admin/cliproxy/status is removed (404) and /api/admin/overview omits cliProxy", async () => {
    const { hub } = makeHub({ upstreamKeys: { groq: "gsk" } });
    expect((await call(hub, "GET", "/api/admin/cliproxy/status", { key: hub.adminKey })).status).toBe(404);
    const overview = await call(hub, "GET", "/api/admin/overview", { key: hub.adminKey });
    expect(overview.status).toBe(200);
    expect(overview.json).not.toHaveProperty("cliProxy");
    expect(overview.json.directProviders).toEqual(["groq"]);
  });

  test("deploy/hub contains no external cliproxyapi service, env vars, or example yaml", () => {
    const repoRoot = join(import.meta.dir, "..", "..", "..", "..");
    const compose = readFileSync(join(repoRoot, "deploy/hub/docker-compose.yml"), "utf8");
    const envExample = readFileSync(join(repoRoot, "deploy/hub/.env.example"), "utf8");
    expect(existsSync(join(repoRoot, "deploy/hub/cliproxyapi.example.yaml"))).toBe(false);
    expect(existsSync(join(repoRoot, "deploy/hub/cliproxyapi.yaml.example"))).toBe(false);
    for (const forbidden of ["cliproxyapi", "HELM_HUB_CLIPROXY_", "CLIPROXY_API_KEY", "CLIPROXY_MANAGEMENT_KEY", "cliproxy-auth", "depends_on"]) {
      expect(compose).not.toContain(forbidden);
      expect(envExample).not.toContain(forbidden);
    }
    expect(compose).toContain("helm-hub:");
    expect(compose).toContain("helm-hub-data:/data");
  });

  test("the Hub says the version it was built from, and whoever follows the commands gives it one", () => {
    const root = join(import.meta.dir, "..", "..", "..", "..");
    const read = (file: string) => readFileSync(join(root, file), "utf8");
    const says = (version?: string) => Bun.spawnSync([process.execPath, "packages/hub/src/cli.ts", "--version"], { cwd: root, env: { ...process.env, HELM_BUILD_VERSION: version } }).stdout.toString().trim();
    // What `git describe --tags` prints, nothing, and what docker compose makes of nothing.
    expect([says("v0.2.19-3-g1234567"), says(), says("")]).toEqual(["0.2.19-3-g1234567", "dev", "dev"]);

    const runtime = read("packages/hub/Dockerfile").split("AS runtime")[1]!;
    expect(runtime).toContain("\nARG HELM_BUILD_VERSION\nENV HELM_BUILD_VERSION=$HELM_BUILD_VERSION\n");
    expect(read("deploy/hub/docker-compose.yml")).toContain("HELM_BUILD_VERSION: ${HELM_BUILD_VERSION:-}");
    for (const file of ["deploy/hub/README.md", "deploy/hub/docker-compose.yml", "packages/hub/Dockerfile"]) {
      const builds = read(file).match(/^.*docker (build |compose (build|up .*--build)).*$/gm)!;
      expect([file, builds.length > 0, builds.filter((line) => !line.includes("HELM_BUILD_VERSION="))]).toEqual([file, true, []]);
    }
  });

  const hasDockerCompose = (() => {
    try {
      return Bun.which("docker") !== null && Bun.spawnSync(["docker", "compose", "version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
    } catch {
      return false;
    }
  })();

  test.skipIf(!hasDockerCompose)("deploy/hub/docker-compose.yml passes `docker compose config` with standalone helm-hub", () => {
    const repoRoot = join(import.meta.dir, "..", "..", "..", "..");
    const r = Bun.spawnSync(["docker", "compose", "-f", join(repoRoot, "deploy/hub/docker-compose.yml"), "--env-file", join(repoRoot, "deploy/hub/.env.example"), "config", "--format", "json"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" },
    });
    expect(r.stderr.toString()).not.toContain("error");
    expect(r.exitCode).toBe(0);
    const config = JSON.parse(r.stdout.toString()) as Json;
    expect(Object.keys(config.services)).toEqual(["helm-hub"]);
    expect(config.services.cliproxyapi).toBeUndefined();
    const hubSvc = config.services["helm-hub"];
    expect(hubSvc.environment.HELM_HUB_CLIPROXY_URL).toBeUndefined();
    expect(hubSvc.environment.HELM_HUB_HOST).toBe("0.0.0.0");
    expect(hubSvc.build.dockerfile).toBe("packages/hub/Dockerfile");
    expect(hubSvc.depends_on).toBeUndefined();
    expect(Object.keys(config.volumes)).toEqual(["helm-hub-data"]);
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
    // Alice sees what went wrong. An admin sees that it did, not the texts, which may quote her data.
    const warning = { serverId: "linear", tool: "get_issue", count: 25, source: "client_loop" };
    expect(mine.json.runs.find((r: Json) => r.status === "error")).toMatchObject({ error: "boom", nPlusOneWarnings: [{ ...warning, message: "get_issue called 25×" }] });
    expect(all.json.runs.find((r: Json) => r.status === "error")).toMatchObject({ error: null, nPlusOneWarnings: [{ ...warning, message: "" }] });
    // Nor can one report a run as somebody else's.
    expect((await call(hub, "POST", "/api/telemetry/runs", { key: hub.adminKey, body: run({ userId: alice.userId }) })).status).toBe(403);

    const overview = await call(hub, "GET", "/api/admin/overview", { key: hub.adminKey });
    expect(overview.text).not.toContain("boom");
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
    const mine = (await call(hub, "GET", "/api/issues", { key: alice.key })).json.issues;
    expect(mine.find((i: { id: string }) => i.id === "iss_local_1")).toMatchObject({ title: "Dark mode please", severity: "medium" });
    // Another user cannot hijack that id.
    expect(
      (await call(hub, "POST", "/api/issues", { key: bob.key, body: { id: "iss_local_1", kind: "helm_bug", severity: "low", title: "x", description: "" } }))
        .status,
    ).toBe(409);
    expect((await call(hub, "POST", "/api/issues", { key: alice.key, body: { kind: "nope", severity: "low", title: "x", description: "" } })).status).toBe(400);

    expect((await call(hub, "GET", "/api/issues", { key: bob.key })).json.issues).toHaveLength(0);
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
    expect(res.text).toContain(USAGE_DASHBOARD_SCRIPT);
    expect(res.text).not.toMatch(/<script[^>]+src=/);
    expect(res.text).not.toContain("${");
    // The inline script must at least parse.
    const script = /<script>([\s\S]*)<\/script>/.exec(res.text)?.[1] ?? "";
    expect(() => new Function(script)).not.toThrow();
    expect((await call(hub, "GET", "/healthz")).json).toMatchObject({ ok: true, service: "helm-hub", version: HUB_VERSION });
  });
});

