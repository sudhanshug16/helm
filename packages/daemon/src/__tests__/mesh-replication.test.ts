import { afterAll, describe, expect, test } from "bun:test";
import { DaemonSystemMethods, MESH_TABS_SETTING_PREFIX, sanitizeMeshTabUrl } from "@helm/protocol";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decryptSecretsPayload, encryptSecretsPayload, MESH_SECRETS_PATH } from "../mesh/secrets-sync";
import { SecretStore } from "../secrets";
import { signBody, SIGNATURE_HEADER, MESH_TOKEN_HEADER, SyncManager } from "../mesh/sync-manager";
import { cleanupDirs, MESH_TOKEN, startDaemon, until, type TestDaemon } from "./helpers";

const started: TestDaemon[] = [];
const tmp: string[] = [];
afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  for (const dir of tmp.splice(0)) rmSync(dir, { recursive: true, force: true });
  cleanupDirs();
});

async function pod(name: string) {
  const d = await startDaemon({ config: { podName: name }, addPeerWaitMs: 30_000 });
  started.push(d);
  return d;
}

/** Two paired pods (B added A as a peer; A learned B from the heartbeat). */
async function pair() {
  const a = await pod("alpha");
  const b = await pod("bravo");
  await b.rpc("mesh.add_peer", { url: a.url });
  return { a, b };
}

/** One full sync round from B's side (pull + push + encrypted secret exchange). */
async function sync(from: TestDaemon) {
  const out = await from.daemon.mesh.syncNow();
  for (const r of Object.values(out)) expect(r).not.toHaveProperty("error");
}

const opsText = (d: TestDaemon) => JSON.stringify(d.daemon.core.exportOpsSince({}, 100_000));

describe("Studio Apps mesh replication", () => {
  test("create + publish replicates draft & published copy; delete propagates as a tombstone", async () => {
    const { a, b } = await pair();
    const created = await a.rpc("studio.create", { name: "Roster", description: "Team roster" });
    const appId = created.draft.id as string;
    const saved = await a.rpc("studio.save", { appId, baseRevision: 0, ops: [{ op: "setApp", name: "Team Roster" }] });
    expect(saved.ok).toBe(true);
    const published = await a.rpc("studio.publish", { appId, revision: 1 });
    expect(published).toMatchObject({ ok: true, published: { revision: 1 } });
    expect(a.daemon.core.settings.get<any>(`studio.mesh.${appId}`, null)).toMatchObject({ kind: "app", appId, draft: { revision: 1 } });

    await sync(b);
    b.daemon.studio.reconcileFromMesh();
    const onA = await a.rpc("studio.get", { appId });
    const onB = await b.rpc("studio.get", { appId });
    expect(onB.draft).toEqual(onA.draft);
    expect(onB.published).toEqual(onA.published);
    expect(onB.summary).toMatchObject({ id: appId, name: "Team Roster", draftRevision: 1, publishedRevision: 1 });
    expect((await b.rpc("studio.list")).items.map((s: { id: string }) => s.id)).toContain(appId);
    // History and Ask turns stay pod-local; the replicated head carries none.
    expect(JSON.stringify(a.daemon.core.settings.get(`studio.mesh.${appId}`, null))).not.toContain("\"history\"");

    // Re-importing is a no-op.
    expect(b.daemon.studio.reconcileFromMesh()).toEqual({ pushed: 0, imported: 0, deleted: 0 });

    // B edits; A picks it up.
    const edited = await b.rpc("studio.save", { appId, baseRevision: 1, ops: [{ op: "setApp", name: "Roster (edited on B)" }] });
    expect(edited.ok).toBe(true);
    await sync(b);
    a.daemon.studio.reconcileFromMesh();
    expect((await a.rpc("studio.get", { appId })).draft.name).toBe("Roster (edited on B)");

    // A deletes; tombstone removes B's copy.
    expect((await a.rpc("studio.delete", { appId })).deleted).toBe(true);
    await sync(b);
    b.daemon.studio.reconcileFromMesh();
    expect((await b.rpcRaw("studio.get", { appId })).body).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  test("SecretStore never overwrites a damaged file: it is kept aside and new secrets still save", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-secrets-"));
    tmp.push(dir);
    const file = join(dir, "secrets.json");
    const damaged = '{ "A": "one", "B": "tw';
    writeFileSync(file, damaged, { mode: 0o644 });
    const s = new SecretStore(file, {});
    expect(s.names()).toEqual([]);
    s.set("C", "three");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ C: "three" });
    const copies = readdirSync(dir).filter((name) => name.startsWith("secrets.json.corrupt-"));
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(dir, copies[0]!), "utf8")).toBe(damaged);
    expect(statSync(join(dir, copies[0]!)).mode & 0o777).toBe(0o600);
  });

  test("SecretStore refuses to save while the file cannot be read, and recovers once it can", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-secrets-"));
    tmp.push(dir);
    const file = join(dir, "secrets.json");
    mkdirSync(file); // reading a directory fails for every user, root included
    const s = new SecretStore(file, {});
    expect(s.names()).toEqual([]);
    expect(() => s.set("A", "one")).toThrow("secrets were not saved");
    rmSync(file, { recursive: true });
    writeFileSync(file, JSON.stringify({ A: "kept" }));
    s.set("B", "two");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ A: "kept", B: "two" });
  });

  test("apps created before replication are backfilled on reconcile; remote ops trigger import automatically", async () => {
    const { a, b } = await pair();
    const created = await a.rpc("studio.create", { name: "Legacy" });
    const appId = created.draft.id as string;
    // Simulate a pre-upgrade App: no mesh record yet.
    a.daemon.core.db.run("DELETE FROM settings WHERE key = ?", `studio.mesh.${appId}`);
    expect(a.daemon.core.settings.get(`studio.mesh.${appId}`, null)).toBeNull();
    expect(a.daemon.studio.reconcileFromMesh().pushed).toBe(1);
    await sync(b);
    // The daemon reconciles on its own once replicated settings arrive.
    await until(() => b.daemon.studio.store.get(appId));
    expect(b.daemon.studio.store.get(appId)?.draft.name).toBe("Legacy");
  });
});

describe("Personal Automations mesh replication", () => {
  test("save + toggle replicate manifest & code; delete propagates", async () => {
    const { a, b } = await pair();
    const code = "export async function run(ctx) { return { ok: true, n: ctx.input?.n ?? 0 } }";
    await a.rpc("automations.save", { manifest: { id: "daily-digest", name: "Daily digest", kind: "headless" }, code });
    await a.rpc("automations.toggle", { id: "daily-digest", enabled: false });
    expect(a.daemon.core.settings.get<any>("automations.mesh.daily-digest", null)).toMatchObject({ kind: "automation", id: "daily-digest", manifest: { enabled: false } });

    await sync(b);
    b.daemon.automationStore.reconcilePersonalFromMesh();
    const got = (await b.rpc("automations.get", { id: "daily-digest" })).source;
    expect(got.code).toBe(code);
    expect(got.manifest).toMatchObject({ id: "daily-digest", name: "Daily digest", scope: "personal", enabled: false });
    expect(got.manifest.updatedAt).toBe((await a.rpc("automations.get", { id: "daily-digest" })).source.manifest.updatedAt);
    expect((await b.rpc("automations.list")).items.map((i: any) => i.manifest.id)).toContain("daily-digest");
    // Idempotent and loop-free: importing did not publish a new op.
    const before = b.daemon.core.countOpsSince({});
    expect(b.daemon.automationStore.reconcilePersonalFromMesh()).toMatchObject({ pushed: 0, imported: 0, deleted: 0 });
    expect(b.daemon.core.countOpsSince({})).toBe(before);

    await Bun.sleep(5);
    await a.rpc("automations.delete", { id: "daily-digest" });
    await sync(b);
    b.daemon.automationStore.reconcilePersonalFromMesh();
    expect((await b.rpcRaw("automations.get", { id: "daily-digest" })).body).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  test("shared automations and automation tables never enter the op log", async () => {
    const a = await pod("solo");
    await a.rpc("automations.save", { manifest: { id: "org-tool", name: "Org", kind: "headless", scope: "shared" }, code: "export async function run() { return 1 }" });
    expect(a.daemon.core.settings.get("automations.mesh.org-tool", null)).toBeNull();
  });
});

describe("encrypted pod secrets", () => {
  test("AES-256-GCM envelope roundtrip, tamper and wrong-token rejection", () => {
    const state = { GEMINI_API_KEY: { value: "gm-secret-123", updatedAt: 10 } };
    const env = encryptSecretsPayload("token-1", state);
    expect(env.v).toBe(1);
    expect(JSON.stringify(env)).not.toContain("gm-secret-123");
    expect(decryptSecretsPayload("token-1", env)).toEqual(state);
    expect(encryptSecretsPayload("token-1", state).iv).not.toBe(env.iv);
    expect(() => decryptSecretsPayload("token-2", env)).toThrow();
    const bytes = Buffer.from(env.ciphertext, "base64");
    bytes[0] = bytes[0]! ^ 0xff;
    expect(() => decryptSecretsPayload("token-1", { ...env, ciphertext: bytes.toString("base64") })).toThrow();
    expect(() => decryptSecretsPayload("token-1", { ...env, tag: Buffer.alloc(16).toString("base64") })).toThrow();
  });

  test("SecretStore LWW: newer wins, ties are deterministic, tombstones propagate, sidecar meta persists", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-secrets-"));
    tmp.push(dir);
    const file = join(dir, "secrets.json");
    const s = new SecretStore(file, {});
    s.set("A", "one");
    const exported = s.exportSyncState();
    expect(exported.A).toMatchObject({ value: "one" });
    expect(s.mergeSyncState({ A: { value: "old", updatedAt: 1 } })).toEqual({ applied: 0, deleted: 0 });
    expect(s.resolveRef("secret:A")).toBe("one");
    expect(s.mergeSyncState({ A: { value: "two", updatedAt: exported.A!.updatedAt + 1 } })).toEqual({ applied: 1, deleted: 0 });
    expect(s.resolveRef("secret:A")).toBe("two");
    expect(s.mergeSyncState({ A: { deleted: true, updatedAt: exported.A!.updatedAt + 5 } })).toEqual({ applied: 0, deleted: 1 });
    expect(s.names()).toEqual([]);
    // Reload from disk: value file stays a flat map, tombstone persisted in the 0600 sidecar.
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
    expect(existsSync(`${file}.meta.json`)).toBe(true);
    expect(statSync(`${file}.meta.json`).mode & 0o777).toBe(0o600);
    const again = new SecretStore(file, {});
    expect(again.exportSyncState().A).toMatchObject({ deleted: true });
    expect(again.mergeSyncState({ A: { value: "stale", updatedAt: exported.A!.updatedAt + 2 } })).toEqual({ applied: 0, deleted: 0 });
    // Pre-existing secrets without metadata get a fallback timestamp any fresh edit beats.
    const legacy = join(dir, "legacy.json");
    writeFileSync(legacy, JSON.stringify({ OLD: "v" }));
    const l = new SecretStore(legacy, {});
    expect(l.mergeSyncState({ OLD: { value: "fresh", updatedAt: Date.now() + 10_000 } }).applied).toBe(1);
    expect(l.resolveRef("secret:OLD")).toBe("fresh");
  });

  test("pods exchange secrets peer-to-peer; LWW + tombstones; values never in the op log or RPC", async () => {
    const { a, b } = await pair();
    await a.rpc("secrets.set", { name: "GEMINI_API_KEY", value: "gm-value-AAA" });
    await sync(b);
    expect(b.daemon.secrets.resolveRef("secret:GEMINI_API_KEY")).toBe("gm-value-AAA");

    await Bun.sleep(5);
    await b.rpc("secrets.set", { name: "GEMINI_API_KEY", value: "gm-value-BBB" });
    await sync(b);
    expect(a.daemon.secrets.resolveRef("secret:GEMINI_API_KEY")).toBe("gm-value-BBB");

    await Bun.sleep(5);
    await a.rpc("secrets.delete", { name: "GEMINI_API_KEY" });
    await sync(b);
    expect(b.daemon.secrets.resolveRef("secret:GEMINI_API_KEY")).toBeUndefined();
    expect((await b.rpc("secrets.list")).names).not.toContain("GEMINI_API_KEY");

    for (const d of [a, b]) {
      const ops = opsText(d);
      expect(ops).not.toContain("gm-value-AAA");
      expect(ops).not.toContain("gm-value-BBB");
      expect(JSON.stringify(d.daemon.core.settings.list(""))).not.toContain("gm-value");
    }
  });

  test("the owner's Slack session stays on the computer where they connected it", async () => {
    const { a, b } = await pair();
    const workspaces = [{ teamId: "T0ACME", name: "Acme", token: `xoxc-${"a".repeat(24)}` }], cookieD = `xoxd-${"f".repeat(24)}`;
    await a.rpc("slack.session.sync", { cookieD, workspaces });
    await a.rpc("secrets.set", { name: "OTHER", value: "goes along" });
    await sync(b); await sync(a);
    expect(b.daemon.secrets.resolveRef("secret:OTHER")).toBe("goes along");
    expect((await b.rpc("slack.session.status")).connected).toBe(false);
    expect(b.daemon.secrets.names()).not.toContain("slack.browser_session");
    expect(JSON.stringify(a.daemon.secrets.exportSyncState())).not.toMatch(/slack\.browser_session|xox[cd]-/);
    // An older or hostile peer can neither replace nor remove it.
    const later = Date.now() + 60_000;
    a.daemon.secrets.mergeSyncState({ "slack.browser_session": { value: "{}", updatedAt: later } });
    a.daemon.secrets.mergeSyncState({ "slack.browser_session": { deleted: true, updatedAt: later + 1 } });
    expect((await a.rpc("slack.session.status")).workspaces[0].name).toBe("Acme");
  });

  test("/api/mesh/secrets requires mesh auth + signature, and a 404 peer never fails sync", async () => {
    const a = await pod("guarded");
    const body = JSON.stringify({ encrypted: encryptSecretsPayload(MESH_TOKEN, {}) });
    const noAuth = await fetch(`${a.url}${MESH_SECRETS_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(noAuth.status).toBe(401);
    const badSig = await fetch(`${a.url}${MESH_SECRETS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", [MESH_TOKEN_HEADER]: MESH_TOKEN, [SIGNATURE_HEADER]: "sha256=00" },
      body,
    });
    expect(badSig.status).toBe(401);
    const ok = await fetch(`${a.url}${MESH_SECRETS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", [MESH_TOKEN_HEADER]: MESH_TOKEN, [SIGNATURE_HEADER]: signBody(MESH_TOKEN, body) },
      body,
    });
    expect(ok.status).toBe(200);
    const reply = (await ok.json()) as Record<string, unknown>;
    expect(Object.keys(reply)).toEqual(["encrypted"]);

    // A peer that predates the endpoint (404) is skipped without failing the op-log sync.
    const secrets = new SecretStore(undefined, {});
    secrets.set("K", "v");
    const real = globalThis.fetch;
    const legacyFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(MESH_SECRETS_PATH)) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      return real(input, init);
    }) as typeof fetch;
    const b = await pod("legacy-peer");
    const manager = new SyncManager({
      core: b.daemon.core,
      selfUrl: () => "http://127.0.0.1:1",
      podName: "legacy-client",
      version: "test",
      meshToken: () => MESH_TOKEN,
      peers: [{ url: a.url, source: "config" }],
      tailscale: false,
      port: 0,
      intervalMs: 60_000,
      browserCapabilities: () => [],
      logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
      fetch: legacyFetch,
      secrets,
    });
    const out = await manager.syncNow();
    expect(out[a.url]).not.toHaveProperty("error");
  });
});

describe("Mesh Open Tabs (URL-only)", () => {
  test("sanitizeMeshTabUrl allows only credential-free http(s)", () => {
    expect(sanitizeMeshTabUrl("https://example.com/a?b=1#c")).toBe("https://example.com/a?b=1#c");
    expect(sanitizeMeshTabUrl("http://example.com")).toBe("http://example.com/");
    expect(sanitizeMeshTabUrl("file:///etc/passwd")).toBeNull();
    expect(sanitizeMeshTabUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeMeshTabUrl("chrome://settings")).toBeNull();
    expect(sanitizeMeshTabUrl("https://user:pass@example.com/")).toBeNull();
    expect(sanitizeMeshTabUrl("https://user@example.com/")).toBeNull();
    expect(sanitizeMeshTabUrl("not a url")).toBeNull();
  });

  test("publish sanitizes, replicates over the op log, and list excludes self unless asked", async () => {
    const { a, b } = await pair();
    const published = DaemonSystemMethods["browser.mesh_tabs.publish"].output.parse(await a.rpc("browser.mesh_tabs.publish", {
      tabs: [
        { id: "t1", url: "https://mail.example.com/inbox", title: "Inbox", appId: "gmail", pinned: true, active: true },
        { id: "t2", url: "file:///Users/me/secret.txt", title: "File" },
        { id: "t3", url: "javascript:alert(1)", title: "JS" },
        { id: "t4", url: "https://user:pass@intranet.example.com/", title: "Creds" },
        { id: "t5", url: "http://docs.example.com/page", title: "Docs" },
        { id: "t1", url: "https://dup.example.com/", title: "Duplicate id" },
      ],
    }));
    expect(published.snapshot.tabs.map((t) => t.url)).toEqual(["https://mail.example.com/inbox", "http://docs.example.com/page"]);
    expect(published.snapshot).toMatchObject({ podId: a.daemon.core.podId, podName: "alpha" });

    // Identical republish does not churn the op log.
    const before = a.daemon.core.countOpsSince({});
    await a.rpc("browser.mesh_tabs.publish", { tabs: [
      { id: "t1", url: "https://mail.example.com/inbox", title: "Inbox", appId: "gmail", pinned: true, active: true },
      { id: "t5", url: "http://docs.example.com/page", title: "Docs" },
    ] });
    expect(a.daemon.core.countOpsSince({})).toBe(before);

    await b.rpc("browser.mesh_tabs.publish", { tabs: [{ id: "x", url: "https://b.example.com/", title: "B" }] });
    await sync(b);
    const listed = DaemonSystemMethods["browser.mesh_tabs.list"].output.parse(await b.rpc("browser.mesh_tabs.list", {}));
    expect(listed.selfPodId).toBe(b.daemon.core.podId);
    expect(listed.pods.map((p) => p.podId)).toEqual([a.daemon.core.podId]);
    expect(listed.pods[0]!.tabs.map((t) => t.title)).toEqual(["Inbox", "Docs"]);
    const withSelf = DaemonSystemMethods["browser.mesh_tabs.list"].output.parse(await b.rpc("browser.mesh_tabs.list", { includeSelf: true }));
    expect(withSelf.pods.map((p) => p.podId).sort()).toEqual([a.daemon.core.podId, b.daemon.core.podId].sort());
    // Nothing but URL metadata is stored.
    expect(Object.keys(b.daemon.core.settings.list(MESH_TABS_SETTING_PREFIX))).toHaveLength(2);

    // A pod publishing an empty list drops out of the listing.
    await a.rpc("browser.mesh_tabs.publish", { tabs: [] });
    await sync(b);
    expect((await b.rpc("browser.mesh_tabs.list")).pods).toEqual([]);
  });
});
