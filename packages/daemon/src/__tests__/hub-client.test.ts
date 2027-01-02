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

function fakeHub(events: HubQueuedEvent[]) {
  const done = new Set<string>();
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
      return Response.json({ events: events.filter((e) => !done.has(e.id)).slice(0, Number(url.searchParams.get("limit"))) });
    }
    if (url.pathname === "/api/events/done") for (const id of body.ids) done.add(id);
    return Response.json({ ok: true });
  }) as typeof fetch;
  return { requests, done, fetchImpl };
}

function hubSetup(events: HubQueuedEvent[] = [], opts: { onEvent?: (event: HubQueuedEvent) => void } = {}) {
  const core = newCore();
  const secrets = new SecretStore(undefined, { HUB_KEY: "hk_test_key_123" });
  const hub = fakeHub(events);
  let now = 1_000_000;
  const seen: string[] = [];
  /** What the clock and the events ask about computers, and what this one did in order. */
  const desk = { shared: true, leads: true, synced: true, log: [] as string[] };
  const client = new HubClient({
    core, secrets, fetch: hub.fetchImpl, now: () => now,
    desk: () => ({
      hubSetUp: () => desk.shared,
      leads: (among) => { desk.log.push(`leads ${among}`); return desk.leads; },
      sync: async () => { desk.log.push("sync"); return desk.synced; },
    }),
    onEvent: (event) => { opts.onEvent?.(event); seen.push(event.id); desk.log.push(event.id); },
  });
  return { core, client, hub, desk, seen, advance: (ms: number) => (now += ms) };
}

const CONNECT = { url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true };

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

  test("events: known triggers first, then each event, then the Hub has what follows, and only then they are done", async () => {
    const { client, hub, desk, seen } = hubSetup([queued(1, "a"), queued(2, "b")]);
    await client.configure(CONNECT);
    expect(await client.pollEvents()).toBe(2);
    expect(desk.log).toEqual(["leads hub", "sync", "evt_1", "evt_2", "sync"]);
    expect(hub.requests.at(-1)).toMatchObject({ method: "POST", path: "/api/events/done", body: { ids: ["evt_1", "evt_2"] } });
    expect(await client.pollEvents()).toBe(0);
    expect(seen).toEqual(["evt_1", "evt_2"]);
    expect(client.getStatus().queuedEventsProcessed).toBe(2);
  });

  test("a computer that does not lead asks for nothing; one that cannot sync takes nothing, and says of nothing that it is done", async () => {
    const { client, hub, desk, seen } = hubSetup([queued(1, "a")]);
    await client.configure(CONNECT);
    desk.leads = false;
    expect(await client.pollEvents()).toBe(0);
    expect(hub.requests.some((r) => r.path.startsWith("/api/events"))).toBe(false);
    desk.leads = true;
    desk.synced = false;
    expect(await client.pollEvents()).toBe(0);
    expect(seen).toEqual([]);
    // The Hub goes away after the event was handled: it comes again.
    desk.synced = true;
    const { log } = desk;
    log.push = (...items: string[]) => { if (items[0] === "evt_1") desk.synced = seen.length > 1; return Array.prototype.push.apply(log, items); };
    expect(await client.pollEvents()).toBe(0);
    expect([...hub.done]).toEqual([]);
    desk.synced = true;
    expect(await client.pollEvents()).toBe(1);
    expect([seen, [...hub.done]]).toEqual([["evt_1", "evt_1"], ["evt_1"]]);
  });

  test("with a Hub that holds no chats, this computer's own sync is not waited for", async () => {
    const { client, desk } = hubSetup([queued(1, "a")]);
    await client.configure(CONNECT);
    Object.assign(desk, { shared: false, synced: false });
    expect(await client.pollEvents()).toBe(1);
    expect(desk.log).toEqual(["leads undefined", "evt_1"]);
  });

  test("an event that fails holds up no other, and is given up after ten times", async () => {
    const { client, hub, seen, advance } = hubSetup([queued(1, "a"), { ...queued(2, "b"), payload: null } as never, queued(3, "c")], {
      onEvent: ({ id }) => { if (id === "evt_1") throw new Error("disk full"); },
    });
    await client.configure({ ...CONNECT, maxEventsPerMinute: 30 });
    expect(await client.pollEvents()).toBe(1);
    expect(seen).toEqual(["evt_3"]);
    for (let n = 2; n < 10; n++) { advance(10_000); expect(await client.pollEvents()).toBe(0); }
    expect([...hub.done]).toEqual(["evt_3"]);
    expect(await client.pollEvents()).toBe(2);
    expect([...hub.done]).toEqual(["evt_3", "evt_1", "evt_2"]);
  });

  test("a full disk is not the event's fault: it waits as long as that takes", async () => {
    let full = true;
    const { client, hub, advance } = hubSetup([queued(1, "a"), queued(2, "b")], {
      onEvent: ({ id }) => { if (full && id === "evt_2") throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" }); },
    });
    await client.configure(CONNECT);
    for (let n = 0; n < 12; n++) { expect(await client.pollEvents()).toBe(0); advance(10_000); }
    expect([...hub.done]).toEqual([]);
    full = false;
    expect(await client.pollEvents()).toBe(2);
  });

  test("after a weekend, what waits is taken in by the minute", async () => {
    const { client, hub, seen, advance } = hubSetup(Array.from({ length: 5 }, (_, n) => queued(n + 1, "a")));
    await client.configure({ ...CONNECT, maxEventsPerMinute: 3, maxEventsPerBatch: 10 });
    expect(await client.pollEvents()).toBe(3);
    expect(hub.requests.find((r) => r.path.startsWith("/api/events/poll"))?.path).toContain("limit=3");
    expect(await client.pollEvents()).toBe(0);
    advance(20_000);
    expect(await client.pollEvents()).toBe(1);
    advance(60_000);
    expect(await client.pollEvents()).toBe(1);
    expect(seen).toEqual(["evt_1", "evt_2", "evt_3", "evt_4", "evt_5"]);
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
    expect(redactSecrets("Bearer abcdefghijkl sk-abcdefghijkl hk_a1b2c3d4e5f6")).toBe("Bearer [redacted] sk-[redacted] [redacted]");
  });
});
