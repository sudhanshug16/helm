import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_SCHEMA_VERSION,
  canonicalAppDoc,
  newStudioId,
  type AppDoc,
  type AppId,
  type ComponentId,
  type HubAppId,
  type PageId,
  type QueryId,
  type RpcResponse,
} from "@helm/protocol";
import { createHubServer, type HubServer } from "../../../hub/src/server";
import { handleRpc } from "../rpc/daemon-rpc";
import { HelmDaemon } from "../server";

/**
 * End-to-end rules for syncing, sharing, going back from updates, concurrent company setup saves,
 * and employees leaving and returning. Uses throwaway HubServer + HelmDaemon instances in tmpdir().
 */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function rpc(daemon: HelmDaemon, method: string, params: Record<string, unknown> = {}): Promise<RpcResponse> {
  return await handleRpc(daemon, { id: "req_1", method, params }, { signal: new AbortController().signal });
}

async function hubJson(
  baseUrl: string,
  method: string,
  path: string,
  key: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  return { status: res.status, json, text };
}

async function startRealHub(dataDir?: string, port = 0) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "helm-rule-hub-"));
  const ownDir = !dataDir;
  const hub: HubServer = createHubServer({ dataDir: dir, log: () => {} });
  const srv = hub.listen(port, "127.0.0.1");
  const actualPort = srv.port;
  const url = `http://127.0.0.1:${actualPort}`;
  if (ownDir) {
    cleanups.push(async () => {
      await hub.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    });
  }
  return { hub, dir, port: actualPort, url };
}

async function createHubUser(hubUrl: string, adminKey: string, email: string, name: string, role: "person" | "editor" | "admin") {
  const res = await hubJson(hubUrl, "POST", "/api/admin/users", adminKey, { email, name, role });
  expect(res.status).toBe(201);
  const inviteUrl = String(res.json.invite.url);
  const token = inviteUrl.split("#")[1]!;
  const accepted = await hubJson(hubUrl, "POST", "/api/invites/accept", "", { token, deviceName: `${name}'s Laptop` });
  expect(accepted.status).toBe(201);
  return {
    userId: String(res.json.user.id),
    email,
    name,
    role,
    inviteUrl,
    apiKey: String(accepted.json.apiKey.key),
  };
}

async function bootRealDaemon(opts: {
  name: string;
  hubUrl?: string;
  apiKey?: string;
  clock?: () => Date;
  dataDir?: string;
}) {
  const dir = opts.dataDir ?? mkdtempSync(join(tmpdir(), `helm-rule-pod-${opts.name}-`));
  const ownDir = !opts.dataDir;
  const daemon = new HelmDaemon({
    config: {
      port: 0,
      podName: opts.name,
      dataDir: dir,
      dbPath: join(dir, "helm.sqlite"),
      enablePlaywright: false,
      syncIntervalMs: 600_000,
    },
    env: { PATH: "/usr/bin:/bin" },
    coreOptions: { clock: opts.clock ?? (() => new Date("2026-11-01T10:00:00.000Z")) },
  });
  // @ts-expect-error test isolation: avoid spawning host CLIs during sync
  if (daemon.apps.sync.deps) daemon.apps.sync.deps.runtime = () => undefined;
  await daemon.start();
  if (opts.hubUrl && opts.apiKey) {
    daemon.hubClient.bootstrapFromEnv({ HELM_HUB_URL: opts.hubUrl, HELM_HUB_API_KEY: opts.apiKey });
    await daemon.hubClient.configure({ enabled: true, url: opts.hubUrl });
  }
  cleanups.push(async () => {
    await daemon.stop().catch(() => {});
    if (ownDir) rmSync(dir, { recursive: true, force: true });
  });
  return { daemon, dir };
}

function makeSimpleApp(opts: {
  id?: AppId;
  name?: string;
  pageTitle?: string;
  heading?: string;
  bodyText?: string;
  extraNotesCount?: number;
} = {}): AppDoc {
  const appId = opts.id ?? newStudioId("app");
  const pageId = "pg_home01" as PageId;
  const cmpHead = "cmp_head1" as ComponentId;
  const components: AppDoc["components"] = {
    [cmpHead]: {
      type: "widget",
      kind: "markdown",
      label: opts.heading ?? "Welcome",
      text: opts.bodyText ?? "Laundry dashboard overview.",
    },
  };
  const pageComponents: ComponentId[] = [cmpHead];
  for (let i = 0; i < (opts.extraNotesCount ?? 0); i++) {
    const cid = `cmp_note${String(i).padStart(4, "0")}` as ComponentId;
    components[cid] = {
      type: "widget",
      kind: "markdown",
      label: `Section ${i}`,
      text: `Detailed SOP instructions block ${i}: ${"wash-fold-press-inspect ".repeat(25)}`,
    };
    pageComponents.push(cid);
  }
  return canonicalAppDoc({
    schemaVersion: APP_SCHEMA_VERSION,
    id: appId,
    name: opts.name ?? "Laundry Desk",
    description: "Front desk operations",
    revision: 0,
    homePageId: pageId,
    pages: {
      [pageId]: {
        name: opts.pageTitle ?? "Overview",
        components: pageComponents,
      },
    },
    queries: {} as Record<QueryId, never>,
    components,
  });
}

describe("App syncing, sharing, rollback, company setup merge, and return rules", () => {
  test("large app (>16 KB) travels compressed inside its synced row, opens on a second computer, and merges concurrent edits", async () => {
    const { daemon: podA, dir: dirA } = await bootRealDaemon({ name: "alice-mac" });
    const { daemon: podB, dir: dirB } = await bootRealDaemon({ name: "alice-linux" });

    const syncPods = () => {
      podB.core.applyRemoteOps(podA.core.exportOpsSince(podB.core.getSyncCursor()));
      podA.core.applyRemoteOps(podB.core.exportOpsSince(podA.core.getSyncCursor()));
      podB.core.applyRemoteOps(podA.core.exportOpsSince(podB.core.getSyncCursor()));
      podA.core.applyRemoteOps(podB.core.exportOpsSince(podA.core.getSyncCursor()));
    };

    const largeDoc = makeSimpleApp({ name: "Large Operations Manual App", extraNotesCount: 35 });
    expect(Buffer.byteLength(JSON.stringify(largeDoc), "utf8")).toBeGreaterThan(16 * 1024);
    podA.core.apps.create({ doc: largeDoc, words: "Created large app" });

    // No separate app-blobs directory should ever be created.
    expect(existsSync(join(dirA, "app-blobs"))).toBe(false);
    expect(existsSync(join(dirB, "app-blobs"))).toBe(false);

    syncPods();

    const getOnB = await rpc(podB, "apps.get", { appId: largeDoc.id });
    expect(getOnB.ok).toBe(true);
    expect(podB.core.apps.getDoc(largeDoc.id)?.name).toBe("Large Operations Manual App");
    expect(Object.keys(podB.core.apps.getDoc(largeDoc.id)?.components ?? {}).length).toBe(36);

    // Offline concurrent edits on both computers converge identically on a >16 KB app.
    const docA = podA.core.apps.getDoc(largeDoc.id)!;
    podA.core.apps.commitVersion({
      appId: largeDoc.id,
      by: "me",
      words: "Mac addition",
      doc: canonicalAppDoc({
        ...docA,
        revision: docA.revision + 1,
        components: { ...docA.components, cmp_mac01: { type: "widget", kind: "markdown", label: "Mac", text: "Added on Mac" } },
        pages: { pg_home01: { ...docA.pages.pg_home01!, components: [...docA.pages.pg_home01!.components, "cmp_mac01" as ComponentId] } },
      }),
    });
    const docB = podB.core.apps.getDoc(largeDoc.id)!;
    podB.core.apps.commitVersion({
      appId: largeDoc.id,
      by: "me",
      words: "Linux addition",
      doc: canonicalAppDoc({
        ...docB,
        revision: docB.revision + 1,
        components: { ...docB.components, cmp_lnx01: { type: "widget", kind: "markdown", label: "Linux", text: "Added on Linux" } },
        pages: { pg_home01: { ...docB.pages.pg_home01!, components: [...docB.pages.pg_home01!.components, "cmp_lnx01" as ComponentId] } },
      }),
    });

    syncPods();

    expect(podA.core.apps.get(largeDoc.id)?.headVersionId).toBe(podB.core.apps.get(largeDoc.id)?.headVersionId);
    const mergedA = podA.core.apps.getDoc(largeDoc.id)!;
    const mergedB = podB.core.apps.getDoc(largeDoc.id)!;
    expect(Boolean(mergedA.components["cmp_mac01" as ComponentId])).toBe(true);
    expect(Boolean(mergedA.components["cmp_lnx01" as ComponentId])).toBe(true);
    expect(Boolean(mergedB.components["cmp_mac01" as ComponentId])).toBe(true);
    expect(Boolean(mergedB.components["cmp_lnx01" as ComponentId])).toBe(true);
  });

  test("going back from company release R holds back R, offers R+1 without silently applying it, and updates when asked", async () => {
    const hub = await startRealHub();
    const admin = await createHubUser(hub.url, hub.hub.adminKey, "admin-gb@laundry.test", "Admin", "admin");
    const bob = await createHubUser(hub.url, hub.hub.adminKey, "bob-gb@laundry.test", "Bob", "person");
    const { daemon: bobPod } = await bootRealDaemon({ name: "bob-laptop", hubUrl: hub.url, apiKey: bob.apiKey });

    // v1 shared by admin
    const v1 = makeSimpleApp({ name: "Pricing Guide", heading: "Standard Rates", bodyText: "Shirts $5" });
    const s1 = await hubJson(hub.url, "POST", "/api/apps/share", admin.apiKey, {
      name: "Pricing Guide", about: "Prices", icon: "tag", audience: "everybody", words: "Initial pricing", doc: v1,
    });
    const hubAppId = s1.json.hubAppId as HubAppId;

    const inst = await rpc(bobPod, "apps.install", { hubAppId });
    expect(inst.ok).toBe(true);
    const localId = (inst as { ok: true; result: { summary: { id: AppId } } }).result.summary.id;

    // Bob edits locally on v1
    const bobDoc = bobPod.core.apps.getDoc(localId)!;
    bobPod.core.apps.commitVersion({
      appId: localId,
      by: "me",
      words: "Renamed heading for VIP desk",
      doc: canonicalAppDoc({
        ...bobDoc,
        revision: bobDoc.revision + 1,
        components: {
          ...bobDoc.components,
          cmp_head1: { type: "widget", kind: "markdown", label: "Bob's VIP Rates", text: "Shirts $5" },
        },
      }),
    });

    // Company releases v2
    const v2 = makeSimpleApp({ name: "Pricing Guide", heading: "Standard Rates", bodyText: "Shirts $6, Coats $15" });
    await hubJson(hub.url, "POST", "/api/apps/share", admin.apiKey, {
      hubAppId, name: "Pricing Guide", about: "Prices", icon: "tag", audience: "everybody", words: "Holiday rates", doc: v2,
    });
    await rpc(bobPod, "apps.updateCheck", { appId: localId });
    expect(bobPod.core.apps.get(localId)?.origin?.release).toBe(2);
    expect((bobPod.core.apps.getDoc(localId)?.components["cmp_head1" as ComponentId] as { text?: string })?.text).toBe("Shirts $6, Coats $15");

    // Bob goes back to before v2
    const history = (await rpc(bobPod, "apps.history", { appId: localId }) as { ok: true; result: { items: { id: string; words: string }[] } }).result.items;
    const beforeV2 = history.find((h) => h.words.includes("Renamed heading"))!;
    expect(beforeV2).toBeDefined();
    const rolledBack = await rpc(bobPod, "apps.goBack", {
      appId: localId,
      versionId: beforeV2.id,
      words: "Went back to before the update",
    });
    expect(rolledBack.ok).toBe(true);
    expect(bobPod.core.apps.get(localId)?.origin?.release).toBe(1);
    expect(bobPod.core.apps.get(localId)?.origin?.heldBackFromRelease).toBe(2);

    // Next automatic updateCheck MUST NOT re-apply release 2!
    await rpc(bobPod, "apps.updateCheck", { appId: localId });
    expect(bobPod.core.apps.get(localId)?.origin?.release).toBe(1);
    expect(bobPod.core.apps.get(localId)?.origin?.heldBackFromRelease).toBe(2);
    expect((bobPod.core.apps.getDoc(localId)?.components["cmp_head1" as ComponentId] as { text?: string })?.text).toBe("Shirts $5");

    // Company releases v3 (R+1): must be OFFERED, not silently applied while Bob is on v1!
    const v3 = makeSimpleApp({ name: "Pricing Guide", heading: "Standard Rates", bodyText: "Shirts $7, Coats $18" });
    await hubJson(hub.url, "POST", "/api/apps/share", admin.apiKey, {
      hubAppId, name: "Pricing Guide", about: "Prices", icon: "tag", audience: "everybody", words: "Spring rates", doc: v3,
    });
    await rpc(bobPod, "apps.updateCheck", { appId: localId });
    expect(bobPod.core.apps.get(localId)?.origin?.release).toBe(1);
    expect(bobPod.core.apps.get(localId)?.origin?.heldBackFromRelease).toBe(2);
    expect(bobPod.core.apps.get(localId)?.origin?.offeredRelease).toBe(3);
    expect((bobPod.core.apps.getDoc(localId)?.components["cmp_head1" as ComponentId] as { text?: string })?.text).toBe("Shirts $5");

    // When Bob explicitly clicks Update (`force: true`), v3 is applied and held-back state clears!
    await rpc(bobPod, "apps.updateCheck", { appId: localId, force: true });
    expect(bobPod.core.apps.get(localId)?.origin?.release).toBe(3);
    expect(bobPod.core.apps.get(localId)?.origin?.heldBackFromRelease).toBeUndefined();
    expect(bobPod.core.apps.get(localId)?.origin?.offeredRelease).toBeUndefined();
    expect((bobPod.core.apps.getDoc(localId)?.components["cmp_head1" as ComponentId] as { text?: string })?.text).toBe("Shirts $7, Coats $18");
  });

  test("kill -9 mid-share after Hub commits does not create a duplicate app on retry, and Hub write requests are idempotent", async () => {
    const hub = await startRealHub();
    const admin = await createHubUser(hub.url, hub.hub.adminKey, "admin-idem@laundry.test", "Admin", "admin");
    const bob = await createHubUser(hub.url, hub.hub.adminKey, "bob-idem@laundry.test", "Bob", "editor");
    const staff = await createHubUser(hub.url, hub.hub.adminKey, "staff-idem@laundry.test", "Staff", "person");

    // 1. Real kill -9 mid-share AFTER Hub commits, BEFORE daemon receives the reply
    const dirShare = mkdtempSync(join(tmpdir(), "helm-rule-k9-share-"));
    cleanups.push(() => rmSync(dirShare, { recursive: true, force: true }));
    const { daemon: preShare } = await bootRealDaemon({ name: "pre-k9-share", hubUrl: hub.url, apiKey: bob.apiKey, dataDir: dirShare });
    const bobLocalDoc = makeSimpleApp({ name: "Bob Shift Log", bodyText: "Shift log v1" });
    preShare.core.apps.create({ doc: bobLocalDoc, words: "Created Bob Shift Log" });
    await preShare.stop();

    let resolveHit!: () => void;
    const hitPromise = new Promise<void>((r) => { resolveHit = r; });
    const proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        const upstream = await fetch(`${hub.url}${u.pathname}${u.search}`, {
          method: req.method,
          headers: req.headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
        });
        const body = await upstream.arrayBuffer();
        if (u.pathname.startsWith("/api/apps/share")) {
          resolveHit();
          await Bun.sleep(1_500);
        }
        return new Response(body, { status: upstream.status, headers: upstream.headers });
      },
    });
    cleanups.push(() => proxy.stop(true));

    const scriptPath = join(dirShare, "kill9-share.ts");
    writeFileSync(scriptPath, `
import { join } from "node:path";
import { HelmDaemon } from ${JSON.stringify(join(import.meta.dir, "../server.ts"))};
import { handleRpc } from ${JSON.stringify(join(import.meta.dir, "../rpc/daemon-rpc.ts"))};

const dir = process.env.POD_DIR!;
const hubUrl = process.env.HUB_URL!;
const apiKey = process.env.HUB_KEY!;
const daemon = new HelmDaemon({
  config: { port: 0, podName: "kill-share", dataDir: dir, dbPath: join(dir, "helm.sqlite"), enablePlaywright: false, syncIntervalMs: 600_000 },
  env: { PATH: "/usr/bin:/bin" },
});
if ((daemon.apps.sync as any).deps) (daemon.apps.sync as any).deps.runtime = () => undefined;
await daemon.start();
daemon.hubClient.bootstrapFromEnv({ HELM_HUB_URL: hubUrl, HELM_HUB_API_KEY: apiKey });
await daemon.hubClient.configure({ enabled: true, url: hubUrl });
await handleRpc(daemon, { id: "1", method: "apps.share", params: { appId: process.env.LOCAL_APP_ID!, audience: "everybody", words: "Initial share" } }, { signal: new AbortController().signal });
await daemon.stop();
`);
    const proc = Bun.spawn([process.execPath, "run", scriptPath], {
      env: { ...process.env, POD_DIR: dirShare, HUB_URL: `http://127.0.0.1:${proxy.port}`, HUB_KEY: bob.apiKey, LOCAL_APP_ID: bobLocalDoc.id },
      stdout: "pipe",
      stderr: "pipe",
    });
    await Promise.race([hitPromise, Bun.sleep(4_000)]);
    await Bun.sleep(15);
    proc.kill("SIGKILL");
    await proc.exited;
    proxy.stop(true);

    // Hub already committed bob-shift-log; now restart daemon and retry Share.
    const { daemon: afterShare } = await bootRealDaemon({ name: "after-k9-share", hubUrl: hub.url, apiKey: bob.apiKey, dataDir: dirShare });
    const retryRes = await rpc(afterShare, "apps.share", { appId: bobLocalDoc.id, audience: "everybody", words: "Initial share" });
    expect(retryRes.ok).toBe(true);
    expect((retryRes as { ok: true; result: { hubAppId: string; release: number } }).result).toMatchObject({
      hubAppId: "bob-shift-log",
      release: 1,
    });
    const catalogue = await hubJson(hub.url, "GET", "/api/apps", bob.apiKey);
    const ids = (catalogue.json.items ?? []).map((i: { hubAppId: string }) => i.hubAppId);
    expect(ids).toEqual(["bob-shift-log"]);
    expect(afterShare.core.apps.get(bobLocalDoc.id)?.origin?.hubAppId).toBe("bob-shift-log");

    // 2. Repeated setup publish, setup give, approval decide, and install record with same requestId return same release/result
    const put1 = await hubJson(hub.url, "PUT", "/api/setup", admin.apiKey, {
      requestId: "req_setup_put_1",
      baseRelease: 0,
      words: "Initial setup",
      items: [{ kind: "site", id: "site_pos", label: "POS", who: "everybody", must: false, locked: [], data: { name: "POS", url: "https://pos.laundry.test" } }],
    });
    const put2 = await hubJson(hub.url, "PUT", "/api/setup", admin.apiKey, {
      requestId: "req_setup_put_1",
      baseRelease: 0,
      words: "Initial setup",
      items: [{ kind: "site", id: "site_pos", label: "POS", who: "everybody", must: false, locked: [], data: { name: "POS", url: "https://pos.laundry.test" } }],
    });
    expect(put1.status).toBe(200);
    expect(put2.status).toBe(200);
    expect(put2.json.release).toBe(put1.json.release);

    const give1 = await hubJson(hub.url, "POST", "/api/setup/give", admin.apiKey, {
      requestId: "req_give_1",
      kind: "fact",
      id: "fact_1",
      label: "Check pockets",
      data: { content: "Check coat pockets." },
    });
    const give2 = await hubJson(hub.url, "POST", "/api/setup/give", admin.apiKey, {
      requestId: "req_give_1",
      kind: "fact",
      id: "fact_1",
      label: "Check pockets",
      data: { content: "Check coat pockets." },
    });
    expect(give1.status).toBe(201);
    expect(give2.status).toBe(201);
    expect(give2.json.release).toBe(give1.json.release);

    // Approval decision repeated with same requestId returns same result (never 409)
    const sub = await hubJson(hub.url, "POST", "/api/apps/share", staff.apiKey, {
      requestId: "req_staff_share_1",
      name: "Stain Log",
      about: "Track stains",
      icon: "box",
      audience: "opt_in",
      words: "Initial",
      doc: makeSimpleApp({ name: "Stain Log" }),
    });
    expect(sub.status).toBe(201);
    expect(sub.json.state).toBe("waiting");
    const dec1 = await hubJson(hub.url, "POST", `/api/approvals/${sub.json.approvalId}/decide`, admin.apiKey, {
      requestId: "req_approve_1",
      approve: true,
      word: "Approved",
    });
    const dec2 = await hubJson(hub.url, "POST", `/api/approvals/${sub.json.approvalId}/decide`, admin.apiKey, {
      requestId: "req_approve_1",
      approve: true,
      word: "Approved",
    });
    expect(dec1.status).toBe(200);
    expect(dec2.status).toBe(200);
    expect(dec2.json).toEqual(dec1.json);

    // Install record repeated with same requestId returns same install
    const inst1 = await hubJson(hub.url, "POST", "/api/apps/bob-shift-log/install", staff.apiKey, { requestId: "req_inst_1", release: 1 });
    const inst2 = await hubJson(hub.url, "POST", "/api/apps/bob-shift-log/install", staff.apiKey, { requestId: "req_inst_1", release: 1 });
    expect(inst1.status).toBe(200);
    expect(inst2.status).toBe(200);
    expect(inst2.json.install).toEqual(inst1.json.install);
  }, 30_000);

  test("two admins saving Company Setup merge changes to different items and report true clashes with who changed what", async () => {
    const hub = await startRealHub();
    const admin1 = await createHubUser(hub.url, hub.hub.adminKey, "admin1-setup@laundry.test", "Admin One", "admin");
    const admin2 = await createHubUser(hub.url, hub.hub.adminKey, "admin2-setup@laundry.test", "Admin Two", "admin");

    // Seed release 1 with site_a and site_b
    const seed = await hubJson(hub.url, "PUT", "/api/setup", admin1.apiKey, {
      baseRelease: 0,
      words: "Seed two sites",
      items: [
        { kind: "site", id: "site_a", label: "Site A", who: "everybody", must: false, locked: [], data: { name: "Site A", url: "https://a.laundry.test" } },
        { kind: "site", id: "site_b", label: "Site B", who: "everybody", must: false, locked: [], data: { name: "Site B", url: "https://b.laundry.test" } },
      ],
    });
    expect(seed.status).toBe(200);
    const baseRelease = seed.json.release as number;

    // Admin 1 updates site_a from baseRelease -> lands as release 2
    const editA = await hubJson(hub.url, "PUT", "/api/setup", admin1.apiKey, {
      baseRelease,
      words: "Update Site A URL",
      items: [
        { kind: "site", id: "site_a", label: "Site A", who: "everybody", must: false, locked: [], data: { name: "Site A", url: "https://a-v2.laundry.test" } },
        { kind: "site", id: "site_b", label: "Site B", who: "everybody", must: false, locked: [], data: { name: "Site B", url: "https://b.laundry.test" } },
      ],
    });
    expect(editA.status).toBe(200);
    expect(editA.json.release).toBe(2);

    // Admin 2 (still based on release 1!) updates site_b -> Hub MUST merge both changes cleanly!
    const editB = await hubJson(hub.url, "PUT", "/api/setup", admin2.apiKey, {
      baseRelease,
      words: "Update Site B URL",
      items: [
        { kind: "site", id: "site_a", label: "Site A", who: "everybody", must: false, locked: [], data: { name: "Site A", url: "https://a.laundry.test" } },
        { kind: "site", id: "site_b", label: "Site B", who: "everybody", must: false, locked: [], data: { name: "Site B", url: "https://b-v2.laundry.test" } },
      ],
    });
    expect(editB.status).toBe(200);
    expect(editB.json.release).toBe(3);
    expect(editB.json.merged).toBe(true);

    const afterMerge = await hubJson(hub.url, "GET", "/api/setup", admin1.apiKey);
    expect((afterMerge.json.items ?? []).find((i: { id: string }) => i.id === "site_a")?.data?.url).toBe("https://a-v2.laundry.test");
    expect((afterMerge.json.items ?? []).find((i: { id: string }) => i.id === "site_b")?.data?.url).toBe("https://b-v2.laundry.test");

    // True clash: both Admin 1 and Admin 2 edit site_a starting from release 3!
    const clashA = await hubJson(hub.url, "PUT", "/api/setup", admin1.apiKey, {
      baseRelease: 3,
      words: "Admin One edits Site A",
      items: [
        { kind: "site", id: "site_a", label: "Site A", who: "everybody", must: false, locked: [], data: { name: "Site A", url: "https://a-one.laundry.test" } },
        { kind: "site", id: "site_b", label: "Site B", who: "everybody", must: false, locked: [], data: { name: "Site B", url: "https://b-v2.laundry.test" } },
      ],
    });
    expect(clashA.status).toBe(200);
    expect(clashA.json.release).toBe(4);

    const clashB = await hubJson(hub.url, "PUT", "/api/setup", admin2.apiKey, {
      baseRelease: 3,
      words: "Admin Two edits Site A",
      items: [
        { kind: "site", id: "site_a", label: "Site A", who: "everybody", must: false, locked: [], data: { name: "Site A", url: "https://a-two.laundry.test" } },
        { kind: "site", id: "site_b", label: "Site B", who: "everybody", must: false, locked: [], data: { name: "Site B", url: "https://b-v2.laundry.test" } },
      ],
    });
    expect(clashB.status).toBe(409);
    expect(clashB.json.conflict).toBe(true);
    expect(clashB.json.currentRelease).toBe(4);
    expect(Array.isArray(clashB.json.clashes)).toBe(true);
    expect(clashB.json.clashes).toHaveLength(1);
    expect(clashB.json.clashes[0]).toMatchObject({
      key: "site:site_a",
      changedBy: "Admin One",
      changedInRelease: 4,
    });

    // Admin One's change was NOT overwritten!
    const afterClash = await hubJson(hub.url, "GET", "/api/setup", admin1.apiKey);
    expect(afterClash.json.release).toBe(4);
    expect((afterClash.json.items ?? []).find((i: { id: string }) => i.id === "site_a")?.data?.url).toBe("https://a-one.laundry.test");
  });

  test("leaving turns off company schedules and coming back restores only what leaving turned off", async () => {
    const hub = await startRealHub();
    const admin = await createHubUser(hub.url, hub.hub.adminKey, "admin-emp@laundry.test", "Admin", "admin");
    const emp = await createHubUser(hub.url, hub.hub.adminKey, "maya@laundry.test", "Maya", "person");

    const putSetup = await hubJson(hub.url, "PUT", "/api/setup", admin.apiKey, {
      baseRelease: 0,
      words: "Two company schedules",
      items: [
        {
          kind: "schedule",
          id: "morning-check",
          label: "Morning Check",
          who: "everybody",
          must: false,
          locked: [],
          data: { name: "Morning Check", say: "Summarize today's orders", when: { kind: "repeat", cron: "0 8 * * *", timezone: "UTC" }, enabled: true },
        },
        {
          kind: "schedule",
          id: "evening-check",
          label: "Evening Check",
          who: "everybody",
          must: false,
          locked: [],
          data: { name: "Evening Check", say: "Summarize evening orders", when: { kind: "repeat", cron: "0 18 * * *", timezone: "UTC" }, enabled: true },
        },
      ],
    });
    expect(putSetup.status).toBe(200);

    const mayaDir = mkdtempSync(join(tmpdir(), "helm-rule-maya-"));
    cleanups.push(() => rmSync(mayaDir, { recursive: true, force: true }));
    const { daemon: mayaPod } = await bootRealDaemon({ name: "maya-laptop", hubUrl: hub.url, apiKey: emp.apiKey, dataDir: mayaDir });

    expect((await rpc(mayaPod, "company.setup.sync", {})).ok).toBe(true);

    // Maya personally turns OFF Evening Check before leaving, and creates a personal disabled schedule too.
    const eveningTrig = mayaPod.triggers.list().find((t) => t.name === "Evening Check")!;
    expect(eveningTrig.enabled).toBe(true);
    mayaPod.triggers.save({ id: eveningTrig.id, enabled: false });

    const personalTrig = mayaPod.triggers.save({
      name: "My Own Reminder",
      when: { kind: "repeat", cron: "0 12 * * *", timezone: "UTC" },
      say: "Drink water",
      enabled: false,
    });

    // Admin disables Maya -> leaving turns off Morning Check (the one that was on)
    expect((await hubJson(hub.url, "POST", `/api/admin/users/${emp.userId}/disable`, admin.apiKey, {})).status).toBe(200);
    await rpc(mayaPod, "company.setup.sync", {});
    await Bun.sleep(100);
    // Even if a second disabled check happens before she rejoins, the remembered list must not be lost!
    await rpc(mayaPod, "company.setup.sync", {});
    await Bun.sleep(100);

    const byName = () => Object.fromEntries(mayaPod.triggers.list().map((t) => [t.name, t.enabled]));
    expect(byName()["Morning Check"]).toBe(false);
    expect(byName()["Evening Check"]).toBe(false);
    expect(byName()["My Own Reminder"]).toBe(false);

    // Admin re-enables Maya and Maya reconnects & syncs
    const reEnable = await hubJson(hub.url, "POST", `/api/admin/users/${emp.userId}/enable`, admin.apiKey, {});
    expect(reEnable.status).toBe(200);
    const newToken = String(reEnable.json.invite.url).split("#")[1]!;
    const reAccepted = await hubJson(hub.url, "POST", "/api/invites/accept", "", { token: newToken, deviceName: "Maya Laptop Returned" });
    expect(reAccepted.status).toBe(201);
    mayaPod.hubClient.bootstrapFromEnv({ HELM_HUB_URL: hub.url, HELM_HUB_API_KEY: String(reAccepted.json.apiKey.key) });
    await mayaPod.hubClient.configure({ enabled: true, url: hub.url });

    const reJoinSync = await rpc(mayaPod, "company.setup.sync", {});
    expect(reJoinSync.ok).toBe(true);

    // Morning Check (which leaving turned off) is back ON!
    // Evening Check (which Maya turned off herself before leaving) stays OFF!
    // My Own Reminder (personal) stays OFF!
    expect(byName()["Morning Check"]).toBe(true);
    expect(byName()["Evening Check"]).toBe(false);
    expect(byName()["My Own Reminder"]).toBe(false);
    expect(personalTrig.id).toBeTruthy();
  });

  test("second computer receives synced setup_items, conflict_answers, and hydrates large chat_uis blobs on demand", async () => {
    const { daemon: podA } = await bootRealDaemon({ name: "sync-chat-a" });
    const { daemon: podB } = await bootRealDaemon({ name: "sync-chat-b" });

    // Seed setup_items and conflict_answers on podA
    podA.core.setupItems.upsert({
      kind: "site",
      itemId: "site_hq",
      base: { name: "HQ", url: "https://hq.laundry.test" },
      release: 1,
      state: "on",
    });
    podA.core.conflictAnswers.put({
      itemKind: "app",
      itemId: "app_test0001",
      field: "name",
      theirsHash: "hash_theirs_1",
      answer: "mine",
    });

    // Seed a large (>64 KB) chat_uis spilled into podA's AttachmentStore
    const thread = podA.core.createThread({ title: "Big View Chat", kind: "side_chat" });
    const bigHtml = `<div>${"Laundry status row ".repeat(5_000)}</div>`;
    expect(Buffer.byteLength(bigHtml, "utf8")).toBeGreaterThan(64 * 1024);
    const { storeChatUiPayload } = await import("../agents/chat-ui-tools");
    const storedPayload = storeChatUiPayload({ html: bigHtml }, podA.attachments);
    const blobId = storedPayload.blob?.attachmentId;
    expect(blobId).toBeTruthy();
    const ui = podA.core.createChatUi({
      threadId: thread.id,
      title: "Big Laundry Board",
      fallback: "Fallback summary",
      kind: "html",
      payload: storedPayload,
    });

    // Sync OpLog from podA -> podB (without pre-copying podA's attachments dir!)
    podB.core.applyRemoteOps(podA.core.exportOpsSince(podB.core.getSyncCursor()));

    // setup_items and conflict_answers arrived on podB directly via OpLog
    expect(podB.core.setupItems.get("site", "site_hq")?.release).toBe(1);
    expect(podB.core.conflictAnswers.get("app", "app_test0001", "name", "hash_theirs_1")?.answer).toBe("mine");

    // Wire podB's on-demand Hub attachment pull to serve from podA's AttachmentStore (simulating Hub relay)
    let pulledId: string | undefined;
    podB.hubSync.pullAttachmentOnDemand = async (attachmentId: string) => {
      pulledId = attachmentId;
      const src = podA.attachments.get(attachmentId);
      if (!src) return "absent";
      const bytes = await Bun.file(src.path).bytes();
      podB.attachments.saveById(attachmentId, { bytes, name: src.name, mimeType: src.mimeType });
      return "saved";
    };

    // Calling chats.uis with includePayloads on podB must pull the missing blob on demand and return the full HTML!
    const uisRes = await rpc(podB, "chats.uis", { threadId: thread.id, includePayloads: true });
    expect(uisRes.ok).toBe(true);
    expect(pulledId).toBe(blobId);
    const returned = (uisRes as { ok: true; result: { items: { id: string; payload: { html?: string; blob?: unknown } }[] } }).result.items;
    expect(returned).toHaveLength(1);
    expect(returned[0]!.id).toBe(ui.id);
    expect(returned[0]!.payload.html).toBe(bigHtml);
    expect(returned[0]!.payload.blob).toBeUndefined();
  });
});
