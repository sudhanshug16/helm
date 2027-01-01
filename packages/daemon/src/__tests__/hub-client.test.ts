import { afterEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { HUB_SETTING_KEY, newId, type HubIdentity, type HubQueuedEvent, type HubWebhookId } from "@helm/protocol";
import { DictationService } from "../dictation/service";
import { HubClient, redactSecrets, TokenBucket } from "../hub/client";
import { SecretStore } from "../secrets";

const cores: HelmCore[] = [];
afterEach(() => {
  for (const c of cores.splice(0)) c.close();
});

function newCore(): HelmCore {
  const core = new HelmCore({});
  cores.push(core);
  return core;
}

const IDENTITY: HubIdentity = {
  hubId: "hub_1", userId: "usr_1", email: "dev@example.com", name: "Dev", role: "member",
  gitUserRepoUrl: "", gitOrgRepoUrl: "", allowedProviders: ["anthropic", "openai"],
};

function queued(seq: number, topic: string): HubQueuedEvent {
  return { seq, id: `evt_${seq}`, topic, source: "github", webhookId: newId("hubWebhook") as HubWebhookId, payload: { n: seq }, headers: {}, receivedAt: "2026-12-11T00:00:00Z" };
}

function fakeHub(events: HubQueuedEvent[], claims: Record<string, boolean> = {}) {
  const requests: { method: string; path: string; body?: any; auth?: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const auth = new Headers(init?.headers).get("authorization");
    requests.push({ method: init?.method ?? "GET", path: url.pathname + url.search, body, auth });
    if (auth !== "Bearer hk_test_key_123") return new Response("nope", { status: 401 });
    if (url.pathname === "/api/me") return Response.json(IDENTITY);
    if (url.pathname === "/api/webhooks") return Response.json({ webhooks: [{ id: newId("hubWebhook"), name: "CI", kind: "generic", url: "https://hub.test/webhooks/x", enabled: true, defaultTopic: "ci", createdAt: "2026-12-11T00:00:00Z", updatedAt: "2026-12-11T00:00:00Z" }] });
    if (url.pathname === "/api/events/poll") {
      const after = Number(url.searchParams.get("afterSeq"));
      const limit = Number(url.searchParams.get("limit"));
      return Response.json({ events: events.filter((e) => e.seq > after).slice(0, limit) });
    }
    const claim = /^\/api\/events\/([^/]+)\/claim$/.exec(url.pathname);
    if (claim) return Response.json({ claimed: claims[`${claim[1]} ${body.handler}`] ?? true });
    return Response.json({ ok: true });
  }) as typeof fetch;
  return { requests, fetchImpl };
}

function hubSetup(events: HubQueuedEvent[] = [], opts: { claims?: Record<string, boolean>; automations?: ReturnType<typeof manifestOut>[] } = {}) {
  const core = newCore();
  const secrets = new SecretStore(undefined, { HUB_KEY: "hk_test_key_123" });
  const hub = fakeHub(events, opts.claims);
  let now = 1_000_000;
  const ran: { automationId: string; eventId: string }[] = [];
  const client = new HubClient({
    core,
    secrets,
    fetch: hub.fetchImpl,
    now: () => now,
    listAutomations: () => opts.automations ?? [],
    runWebhookAutomation: async (m, e) => {
      ran.push({ automationId: m.id, eventId: e.id });
    },
  });
  return { core, client, hub, ran, advance: (ms: number) => (now += ms) };
}

function manifestOut(id: string, topicPattern: string, updatedAt?: string) {
  return { ...(updatedAt && { updatedAt }), id, name: id, description: "", kind: "headless" as const, scope: "personal" as const, version: "1.0.0", enabled: true,
    triggers: [{ kind: "webhook" as const, topicPattern }], requiredMcps: [],
    budget: { maxMcpCalls: 20, maxCallsPerTool: 5, maxDurationMs: 30_000, maxRowsReturned: 5_000, blockOnNPlusOne: false },
    entryFile: "index.ts", tags: [] };
}

describe("HubClient", () => {
  test("token bucket refills evenly", () => {
    let t = 0;
    const b = new TokenBucket(6, () => t);
    for (let i = 0; i < 6; i++) expect(b.take()).toBe(true);
    expect(b.take()).toBe(false);
    t += 10_000;
    expect(b.available()).toBe(1);
  });

  test("configure + /api/me + test connection; deviceId is local and stable", async () => {
    const { client, core, hub } = hubSetup();
    expect(client.getStatus()).toMatchObject({ configured: false, connected: false });
    const deviceId = client.deviceId();
    expect(deviceId).toMatch(/^dev_/);
    const status = await client.configure({ url: "https://hub.test/", apiKeyRef: "env:HUB_KEY", enabled: true });
    expect(status).toMatchObject({ configured: true, connected: true, identity: { userId: "usr_1" }, config: { deviceId } });
    expect(core.settings.get<Record<string, unknown>>(HUB_SETTING_KEY, {})).not.toHaveProperty("deviceId");
    expect(hub.requests.at(-1)).toMatchObject({ path: "/api/me", auth: "Bearer hk_test_key_123" });

    const bad = await client.testConnection({ apiKeyRef: "env:MISSING" });
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining("env:MISSING") });
    const good = await client.testConnection();
    expect(good).toMatchObject({ ok: true, identity: { email: "dev@example.com" } });
    expect(good.latencyMs).toBeGreaterThanOrEqual(0);
  });

  test("a saved key is never sent to another Hub's address", async () => {
    const { client, hub } = hubSetup();
    await client.configure({ url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true });
    hub.requests.length = 0;
    const typed = { url: "https://typed.example", enabled: true };
    expect(await client.testConnection(typed)).toMatchObject({ ok: false, error: expect.stringContaining("Enter the API key for typed.example") });
    await expect(client.configure(typed)).rejects.toThrow("belongs to hub.test");
    // Nor by way of an empty address.
    await client.configure({ url: "", enabled: false });
    await expect(client.configure(typed)).rejects.toThrow("Enter the API key for typed.example");
    expect(hub.requests).toEqual([]);
    expect(client.getConfig().url).toBe("");

    // With a key of its own it is used, and the same Hub needs none.
    expect(await client.testConnection({ ...typed, apiKeyRef: "env:HUB_KEY" })).toMatchObject({ ok: true });
    await client.configure({ url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true });
    expect(await client.configure({ url: "https://hub.test/" })).toMatchObject({ connected: true });
  });

  test("event poll: glob match, each automation once per event, ack, and per-minute throttling", async () => {
    const events = [
      queued(1, "github.pull_request.opened"),
      queued(2, "stripe.charge.failed"),
      queued(3, "github.pull_request.closed"),
      queued(4, "github.issue.opened"),
      queued(5, "github.pull_request.opened"),
    ];
    const { client, hub, ran, advance, core } = hubSetup(events, {
      claims: { "evt_3 pr": false },
      automations: [manifestOut("pr", "github.pull_request.*"), manifestOut("all-gh", "github.**"), manifestOut("made-later", "github.**", "2026-12-12T00:00:00Z")],
    });
    await client.configure({ url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true, maxEventsPerMinute: 3, maxEventsPerBatch: 10 });

    expect(await client.pollEvents()).toBe(3);
    // made-later is newer than every event, so it runs on none.
    // evt_1 → pr (claimed) + all-gh; evt_2 → nothing; evt_3 → another computer has pr, all-gh runs.
    expect(ran).toEqual([
      { automationId: "pr", eventId: "evt_1" },
      { automationId: "all-gh", eventId: "evt_1" },
      { automationId: "all-gh", eventId: "evt_3" },
    ]);
    expect(hub.requests.find((r) => r.path.startsWith("/api/events/poll"))?.path).toContain("limit=3");
    expect(hub.requests.filter((r) => r.path.endsWith("/claim")).map((r) => `${r.path.split("/")[3]} ${r.body.handler}`)).toEqual(["evt_1 pr", "evt_1 all-gh", "evt_3 pr", "evt_3 all-gh"]);
    expect(hub.requests.find((r) => r.path === "/api/events/ack")?.body).toMatchObject({ lastSeq: 3, deviceId: client.deviceId() });
    expect(core.settings.get("local.hub.lastEventSeq", 0)).toBe(3);

    // Bucket drained: a wake-up burst does not process more until tokens refill.
    expect(await client.pollEvents()).toBe(0);
    advance(20_000);
    expect(await client.pollEvents()).toBe(1);
    advance(60_000);
    expect(await client.pollEvents()).toBe(1);
    expect(client.getStatus().queuedEventsProcessed).toBe(5);
    expect(ran.map((r) => r.eventId)).toEqual(["evt_1", "evt_1", "evt_3", "evt_4", "evt_5", "evt_5"]);
  });

  test("dictation proxy override", async () => {
    const { client } = hubSetup();
    await client.configure({ url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true });
    expect(client.getDictationProxyOverride("sarvam")).toBeUndefined();
    await client.configure({ proxyDictation: true });
    expect(client.getDictationProxyOverride("sarvam")).toEqual({ baseUrl: "https://hub.test/proxy/dictation/sarvam", apiKey: "hk_test_key_123" });
    expect(client.getDictationProxyOverride("groq")).toEqual({ baseUrl: "https://hub.test/proxy/dictation/groq/v1", apiKey: "hk_test_key_123" });
  });

  test("DictationService sends Groq transcription through the hub proxy", async () => {
    const urls: { url: string; auth: string | null }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      urls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
      return Response.json({ text: "hello world" });
    }) as typeof fetch;
    const core = newCore();
    const dictation = new DictationService({
      core, secrets: new SecretStore(undefined, {}), env: {}, fetch: fetchImpl, retryDelayMs: 1,
      getHubProxyOverride: (p) => ({ baseUrl: `https://hub.test/proxy/dictation/${p}`, apiKey: "hk_test_key_123" }),
    });
    expect(dictation.getStatus().providers.find((p) => p.id === "groq")?.available).toBe(true);
    const res = await dictation.transcribe({ audioBase64: Buffer.from("abc").toString("base64"), provider: "groq", rawOnly: true });
    expect(res.rawText).toBe("hello world");
    expect(urls[0]).toEqual({ url: "https://hub.test/proxy/dictation/groq/audio/transcriptions", auth: "Bearer hk_test_key_123" });
  });

  test("issues are redacted, stored, and synced when connected", async () => {
    const { client, core, hub } = hubSetup();
    const offline = await client.createIssue({ kind: "helm_bug", severity: "low", title: "offline", description: "token sk-abcdefghijklmnop" });
    expect(offline.syncedToHub).toBe(false);
    expect(offline.description).not.toContain("abcdefghijklmnop");
    await client.configure({ url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true });
    const issue = await client.createIssue({
      kind: "backend_n_plus_one", severity: "high", title: "orders N+1", description: "Authorization: Bearer abcdef0123456789xyz",
      mcpServerId: "db", mcpTool: "list_orders",
      attachments: [{ name: "log.txt", content: "key=hk_live_abcdef123456 and sk-ant-0123456789abcdef" }],
    });
    expect(issue.syncedToHub).toBe(true);
    expect(core.issues.get(offline.id)?.syncedToHub).toBe(true);
    const uploaded = hub.requests.filter((r) => r.path === "/api/issues").map((r) => JSON.stringify(r.body));
    expect(uploaded).toHaveLength(2);
    for (const body of uploaded) {
      expect(body).not.toContain("abcdef0123456789xyz");
      expect(body).not.toContain("hk_live_abcdef123456");
      expect(body).not.toContain("0123456789abcdef\"");
    }
    expect(redactSecrets("Bearer abcdefghijkl sk-abcdefghijkl hk_abcdefgh")).toBe("Bearer [redacted] sk-[redacted] hk_[redacted]");
  });
});
