import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubServer } from "../../../hub/src/server";
import {
  normalizeRelativePosixPath,
  resolveSafeLocalPath,
  shouldIgnoreSyncPath,
  toLocalRelativeSegments,
} from "../files/cloud-folder-sync";
import { HelmDaemon } from "../server";
import { createLogger } from "../util/log";
import { until } from "./helpers";
import { makeMember } from "./hub-helper";

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!().catch(() => undefined);
  }
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("Cross-platform Windows/POSIX path safety", () => {
  test("sanitizes Windows reserved device names, illegal NTFS chars, and trailing dots/spaces", () => {
    expect(toLocalRelativeSegments("reports/q4:2026?.md", "win32")).toEqual(["reports", "q4_2026_.md"]);
    expect(toLocalRelativeSegments("CON.txt", "win32")).toEqual(["_CON.txt"]);
    expect(toLocalRelativeSegments("notes/aux", "win32")).toEqual(["notes", "_aux"]);
    expect(toLocalRelativeSegments("folder.../file.txt ", "win32")).toEqual(["folder", "file.txt"]);
    expect(toLocalRelativeSegments("reports/q4:2026?.md", "darwin")).toEqual(["reports", "q4:2026?.md"]);
    expect(normalizeRelativePosixPath("../escape.txt")).toBeNull();
    expect(normalizeRelativePosixPath("C:\\Windows\\system32")).toBeNull();
    expect(resolveSafeLocalPath("/tmp/root", "../../etc/passwd")).toBeNull();
  });
});

test("what a network disk leaves of a deleted file that is still open is not synced", () => {
  expect(shouldIgnoreSyncPath("notes/.nfs00000000005a31c200000007")).toBe(true);
  expect(shouldIgnoreSyncPath("notes/.nfsrc")).toBe(false);
});

/** Two pods of one account on a local Hub; each may have its own `fetch`. */
async function twoPods(targetFetch?: typeof fetch, sourceFetch?: typeof fetch) {
  const hub = createHubServer({ dataDir: tempDir("helm-hub-reload-"), dbPath: ":memory:" });
  const hubUrl = `http://127.0.0.1:${hub.listen(0, "127.0.0.1").port}`;
  cleanups.push(() => hub.close());
  const apiKey = await makeMember(hub, { email: "dev@example.com", name: "Dev" });
  const pod = async (podFetch?: typeof fetch) => {
    const daemon = new HelmDaemon({
      config: { host: "127.0.0.1", port: 0, dataDir: tempDir("helm-pod-reload-"), tailscale: false, enablePlaywright: false },
      env: { HELM_HUB_URL: hubUrl, HELM_HUB_API_KEY: apiKey, HELM_CLOUD_WORKSPACE_DIR: tempDir("helm-ws-reload-") },
      background: false,
      logger: createLogger("silent"),
      fetch: podFetch,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    return daemon;
  };
  return { source: await pod(sourceFetch), target: await pod(targetFetch) };
}

describe("a request whose answer never comes", () => {
  /** Of the requests that `hangs` names, the next one is never answered; it ends only when its sender gives up. */
  function swallows() {
    const state = { hangs: undefined as string | undefined, swallowed: 0, body: false };
    const podFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!state.hangs || !url.includes(state.hangs)) return fetch(input, init);
      state.hangs = undefined;
      state.swallowed++;
      const gaveUp = new Promise<never>((_, failed) => init?.signal?.addEventListener("abort", () => failed(init.signal!.reason), { once: true }));
      if (!state.body) return gaveUp;
      return new Response(new ReadableStream({ start: (c) => { c.enqueue(new TextEncoder().encode("{")); void gaveUp.catch((e) => c.error(e)); } }));
    }) as typeof fetch;
    return { state, podFetch };
  }
  const limits = (daemon: HelmDaemon, scale: number) => { (daemon.hubSync as unknown as { deps: { limitScale?: number } }).deps.limitScale = scale; };

  for (const path of ["/api/sync/ops", "/api/sync/cursor", "/api/sync/files/manifest", "/api/sync/secrets"]) for (const body of [false, true]) {
    test(`${path}${body ? ", which stops in the middle," : ""} holds up nothing for long`, async () => {
      const { state, podFetch } = swallows();
      const { source, target } = await twoPods(podFetch);
      limits(target, 0.01); // 150 ms instead of 15 s
      Object.assign(state, { hangs: path, body });
      const first = target.hubSync.syncNow().catch(() => undefined);
      await until(() => state.swallowed === 1);
      const thread = source.core.createThread({ title: "Written meanwhile" });
      await source.hubSync.syncNow();
      const startedAt = Date.now();
      await first;
      await target.hubSync.prepareForAgentTurn();
      expect(target.core.getThread(thread.id)?.title).toBe("Written meanwhile");
      expect(Date.now() - startedAt).toBeLessThan(3_000);
    });
  }

  test("what was asked before the computer slept is dropped, and the sync after it goes through", async () => {
    const { state, podFetch } = swallows();
    const { source, target } = await twoPods(podFetch);
    state.hangs = "/api/sync/ops";
    const first = target.hubSync.syncOps().then(() => "done", () => "dropped");
    await until(() => state.swallowed === 1);
    const thread = source.core.createThread({ title: "Written meanwhile" });
    await source.hubSync.syncNow();
    target.hubSync.dropRequests();
    expect(await first).toBe("dropped");
    await target.hubSync.syncOps();
    expect(target.core.getThread(thread.id)?.title).toBe("Written meanwhile");
  });

  test("a file that stops coming is given up, and comes with the next sync", async () => {
    const { state, podFetch } = swallows();
    const { source, target } = await twoPods(podFetch);
    limits(target, 0.01);
    writeFileSync(join(source.hubSync.getCloudFolderPath(), "report.md"), "the report");
    await source.hubSync.syncNow();
    Object.assign(state, { hangs: "/api/sync/files/content", body: true });
    await target.hubSync.syncNow();
    expect(state.swallowed).toBe(1);
    await target.hubSync.syncNow();
    expect(readFileSync(join(target.hubSync.getCloudFolderPath(), "report.md"), "utf8")).toBe("the report");
  });
});

describe("ops pulled from Helm Hub", () => {
  test("a turn, and the flush after one, have their messages synced while a sync is moving files", async () => {
    // Holds the target's sync once it is past its messages.
    let atFiles: (() => void) | undefined;
    let release = () => {};
    let held = Promise.resolve();
    const { source, target } = await twoPods((async (input: string | URL | Request, init?: RequestInit) => {
      if (atFiles && String(input).includes("/api/sync/files/manifest?namespace=workspace")) {
        atFiles();
        atFiles = undefined;
        await held;
      }
      return fetch(input, init);
    }) as typeof fetch);
    const thread = source.core.createThread({ title: "Synthetic chat" });
    await source.hubSync.syncNow();
    await target.hubSync.syncNow();
    const holdSync = async () => {
      held = new Promise((r) => (release = r));
      const reached = new Promise<void>((r) => (atFiles = r));
      void target.hubSync.syncNow();
      await reached;
    };
    const say = (daemon: HelmDaemon, content: string) => daemon.core.replyToThread(thread.id, { content, authorType: "agent", authorId: thread.roleId });
    const said = (daemon: HelmDaemon) => daemon.core.threads.transcript(thread.id).map((m) => m.content);

    // The other pod answers while this one's sync is moving files, and a turn starts here.
    await holdSync();
    say(source, "from the other pod");
    await source.hubSync.syncNow();
    await target.hubSync.prepareForAgentTurn(1_000);
    expect(said(target)).toEqual(["from the other pod"]);
    release();
    await target.hubSync.syncNow();

    // The turn ends during another sync: its reply still leaves this pod, and doesn't wait for the files either.
    await holdSync();
    say(target, "from this pod");
    target.hubSync.flushAfterAgentTurn();
    await until(async () => {
      await source.hubSync.syncNow();
      return said(source).includes("from this pod");
    });
    release();
  }, 30_000);

  test("clients reload once for a pull their events do not cover, and not for one they do", async () => {
    const { source, target } = await twoPods();
    const thread = source.core.createThread({ title: "Synthetic chat" });
    await source.hubSync.syncNow();
    await target.hubSync.syncNow();
    await source.hubSync.syncNow();

    const phases: string[] = [];
    let messages = 0;
    target.hub.subscribe(({ event }) => {
      if (event.type === "mesh.sync.progress" && event.progress.peerUrl === "mesh:incoming") phases.push(`${event.progress.phase} ${event.progress.appliedOps}`);
      if (event.type === "message.created") messages++;
    });
    const deliver = async (count: number) => {
      phases.length = messages = 0;
      for (let i = 0; i < count; i++) source.core.replyToThread(thread.id, { content: `m${i}`, authorType: "agent", authorId: thread.roleId });
      await source.hubSync.syncNow();
      return (await target.hubSync.syncNow()).opLog.pulled;
    };
    // Over one page of the Hub and over the limit of ops that stream as events.
    const pulled = await deliver(600);
    expect(pulled).toBeGreaterThanOrEqual(600);
    expect(phases).toEqual([`applying ${pulled}`, `idle ${pulled}`]);
    expect(target.core.threads.messageCount(thread.id)).toBe(600);
    await deliver(1);
    expect({ phases, messages }).toEqual({ phases: [], messages: 1 });
  }, 30_000);
});

describe("Two-pod end-to-end sync through Helm Hub (OpLog + encrypted secrets + attachments + ~/Helm/Cloud)", () => {
  test("syncs tasks, AES-256-GCM secrets, chat attachments, and workspace files with conflict preservation", async () => {
    const hub = createHubServer({ dataDir: tempDir("helm-hub-e2e-"), dbPath: ":memory:" });
    const hubSrv = hub.listen(0, "127.0.0.1");
    cleanups.push(() => hub.close());
    const hubUrl = `http://127.0.0.1:${hubSrv.port}`;

    const apiKey = { key: await makeMember(hub, { email: "dev@example.com", name: "Dev" }) };

    const wsA = tempDir("helm-cloud-ws-a-");
    const wsB = tempDir("helm-cloud-ws-b-");
    const dataA = tempDir("helm-pod-data-a-");
    const dataB = tempDir("helm-pod-data-b-");

    // Laptop Pod A & Cloud Pod B: zero peer-to-peer config, only connected to Hub via env bootstrap!
    const podA = new HelmDaemon({
      config: { host: "127.0.0.1", port: 0, dataDir: dataA, tailscale: false, enablePlaywright: false },
      env: { HELM_HUB_URL: hubUrl, HELM_HUB_API_KEY: apiKey.key, HELM_CLOUD_WORKSPACE_DIR: wsA },
      background: false,
      seedMainAgent: false,
      logger: createLogger("silent"),
    });
    const podB = new HelmDaemon({
      config: { host: "127.0.0.1", port: 0, dataDir: dataB, tailscale: false, enablePlaywright: false },
      env: { HELM_HUB_URL: hubUrl, HELM_HUB_API_KEY: apiKey.key, HELM_CLOUD_WORKSPACE_DIR: wsB },
      background: false,
      seedMainAgent: false,
      logger: createLogger("silent"),
    });
    await podA.start();
    await podB.start();
    cleanups.push(() => podA.stop());
    cleanups.push(() => podB.stop());

    // 1. Create a task, a secret, a chat attachment, and a workspace file on Laptop Pod A.
    podA.core.createTask({ title: "Ship multi-region AWS Cloud Pods" });
    podA.secrets.set("stripe_key", "sk_live_super_secret_123");
    const att = podA.attachments.save({
      bytes: new Uint8Array([137, 80, 78, 71, 13, 10]),
      name: "diagram.png",
      mimeType: "image/png",
    });
    mkdirSync(join(wsA, "notes"), { recursive: true });
    writeFileSync(join(wsA, "notes", "plan.md"), "# Plan v1\n");

    // Sync Pod A -> Hub, then Hub -> Pod B.
    const resA = await podA.hubSync.syncNow();
    expect(resA.opLog.pushed).toBeGreaterThan(0);
    expect(resA.files.uploaded).toBe(1);
    expect(resA.attachments.uploaded).toBe(2); // payload + .meta.json

    // Verify Hub stored secrets strictly encrypted (plaintext never present in Hub DB!).
    const rawSec = hub.store.syncCloud.getSyncSecrets(
      hub.store.getUserByEmail("dev@example.com")!.id,
    );
    expect(rawSec).not.toBeNull();
    expect(JSON.stringify(rawSec!.envelope)).not.toContain("sk_live_super_secret_123");

    const resB = await podB.hubSync.syncNow();
    expect(resB.opLog.pulled).toBeGreaterThan(0);
    expect(resB.secrets.applied).toBeGreaterThan(0);
    expect(resB.files.downloaded).toBe(1);

    // Verify Pod B received task, decrypted secret, attachment, and workspace file!
    expect(podB.core.listTasks().items.some((t) => t.title === "Ship multi-region AWS Cloud Pods")).toBe(true);
    expect(podB.secrets.resolveRef("secret:stripe_key")).toBe("sk_live_super_secret_123");
    expect(podB.attachments.get(att.id)?.name).toBe("diagram.png");
    expect(readFileSync(join(wsB, "notes", "plan.md"), "utf8")).toBe("# Plan v1\n");

    // 2. Test offline conflict preservation: both sides edit notes/plan.md differently.
    writeFileSync(join(wsA, "notes", "plan.md"), "# Plan edited on Laptop\n");
    writeFileSync(join(wsB, "notes", "plan.md"), "# Plan edited on Cloud Pod\n");
    await podA.hubSync.syncNow(); // Laptop wins canonical path on Hub first
    const conflictRes = await podB.hubSync.syncNow(); // Cloud Pod sees divergence, keeps conflict copy!
    expect(conflictRes.files.conflicts).toBe(1);
    expect(readFileSync(join(wsB, "notes", "plan.md"), "utf8")).toBe("# Plan edited on Laptop\n");
    const noteFiles = readdirSync(join(wsB, "notes"));
    const conflictFile = noteFiles.find((f) => f.includes(".conflict-"));
    expect(conflictFile).toBeDefined();
    expect(readFileSync(join(wsB, "notes", conflictFile!), "utf8")).toBe("# Plan edited on Cloud Pod\n");

    // 3. Test Mobile workspace HTTP endpoints (`/api/files/*`) on Pod B.
    const listRes = await fetch(`${podB.url}/api/files/list?path=notes`, {
      headers: { authorization: `Bearer ${podB.config.ownerToken}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { entries: { name: string; path: string }[] };
    expect(listJson.entries.some((e) => e.path === "notes/plan.md")).toBe(true);

    const putRes = await fetch(`${podB.url}/api/files/content?path=mobile-upload.txt`, {
      method: "PUT",
      headers: { authorization: `Bearer ${podB.config.ownerToken}` },
      body: "uploaded from phone",
    });
    expect(putRes.status).toBe(201);
    expect(existsSync(join(wsB, "mobile-upload.txt"))).toBe(true);

    // A whole folder deleted from the phone is meant, so it needs no second confirmation.
    const files = (method: string, path: string, body?: string) => fetch(`${podB.url}/api/files/${path}`, { method, body, headers: { authorization: `Bearer ${podB.config.ownerToken}` } });
    mkdirSync(join(wsB, "many"));
    for (let i = 0; i < 12; i++) writeFileSync(join(wsB, "many", `${i}.txt`), String(i));
    await podB.hubSync.syncNow().then(() => podB.hubSync.syncNow());
    expect((await files("DELETE", "entry?path=many")).status).toBe(200);
    await podB.hubSync.syncNow().then(() => podB.hubSync.syncNow());
    expect(podB.hubSync.getStatus()).toMatchObject({ decision: null, lastError: null, problems: [] });
    expect(hub.store.syncCloud.listSyncFiles(hub.store.getUserByEmail("dev@example.com")!.id, "workspace", false).filter((f) => f.path.startsWith("many/"))).toEqual([]);

    // The same files gone without Helm: Settings shows it, and asks.
    for (let i = 0; i < 12; i++) writeFileSync(join(wsB, `loose${i}.txt`), String(i));
    await podB.hubSync.syncNow();
    for (let i = 0; i < 12; i++) rmSync(join(wsB, `loose${i}.txt`));
    const held = await podB.hubSync.syncNow();
    expect(held.status).toMatchObject({ decision: { kind: "deletes", count: 12 }, lastError: expect.stringContaining("12 files are gone") });
    expect((await podB.hubSync.syncNow({ confirmDeletes: 12 })).files.deleted).toBe(12);
    expect(podB.hubSync.getStatus()).toMatchObject({ decision: null, lastError: null });

    // Deleted here but not yet on the Hub: reading it doesn't bring it back.
    rmSync(join(wsB, "mobile-upload.txt"));
    expect((await files("GET", "content?path=mobile-upload.txt")).status).toBe(404);

    // The folder is gone: nothing writes to where it was, and it says so.
    renameSync(wsB, `${wsB}-unmounted`);
    expect(podB.hubSync.syncNow()).rejects.toThrow("nothing was deleted");
    await podB.hubSync.syncNow().catch(() => undefined);
    expect(podB.hubSync.getStatus()).toMatchObject({ decision: { kind: "folder" }, lastError: expect.stringContaining("missing") });
    expect([(await files("PUT", "content?path=x.txt", "x")).status, (await files("GET", "list?path=")).status, (await files("DELETE", "entry?path=notes")).status]).toEqual([409, 400, 409]);
    expect(existsSync(wsB)).toBe(false);
    renameSync(`${wsB}-unmounted`, wsB);
    await podB.hubSync.syncNow();

    // 4. Test on-demand attachment pull before periodic sync tick!
    const att2 = podA.attachments.save({
      bytes: new Uint8Array([1, 2, 3, 4]),
      name: "report.pdf",
      mimeType: "application/pdf",
    });
    await podA.hubSync.syncNow();
    expect(podB.attachments.get(att2.id)).toBeUndefined();
    const fetchedAtt = await fetch(`${podB.url}/api/attachments/${att2.id}?token=${encodeURIComponent(podB.config.ownerToken)}`);
    expect(fetchedAtt.status).toBe(200);
    expect(new Uint8Array(await fetchedAtt.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));

    // 5. Seamless handoff: Pod A is mid-upload of handoff.csv -> Pod B's prepareForAgentTurn waits and pulls it!
    await fetch(`${hubUrl}/api/sync/transfers`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        transferId: "tx_handoff",
        namespace: "workspace",
        path: "handoff.csv",
        direction: "upload",
        podId: podA.core.podId,
        podName: "Laptop",
        bytesDone: 50,
        totalBytes: 100,
        state: "active",
      }),
    });
    // Prompt section surfaces canonical folder path + active upload notice when polled.
    await podB.hubSync.getFleetStatus();
    const prompt = podB.hubSync.promptSection() ?? "";
    expect(prompt).toContain(wsB);
    expect(podB.hubSync.turnNotice()).toContain("handoff.csv (Laptop is uploading it, 50%)");

    // Simulate Laptop finishing upload 120ms later while Pod B waits in prepareForAgentTurn!
    setTimeout(() => {
      void fetch(`${hubUrl}/api/sync/files/content?namespace=workspace&path=handoff.csv&podId=${encodeURIComponent(podA.core.podId)}&expectedVersion=0&sha256=${new Bun.CryptoHasher("sha256").update("col1,col2\n1,2\n").digest("hex")}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${apiKey.key}` },
        body: "col1,col2\n1,2\n",
      });
    }, 120);

    await podB.hubSync.prepareForAgentTurn(3000);
    expect(existsSync(join(wsB, "handoff.csv"))).toBe(true);
    expect(readFileSync(join(wsB, "handoff.csv"), "utf8")).toBe("col1,col2\n1,2\n");
  });
});

/** A pod with a Hub of its own, where the upload of `path` waits for `release`. */
async function podWithHeldUpload(path: string) {
  const hub = createHubServer({ dataDir: tempDir("helm-hub-held-"), dbPath: ":memory:" });
  const hubUrl = `http://127.0.0.1:${hub.listen(0, "127.0.0.1").port}`;
  cleanups.push(() => hub.close());
  const apiKey = await makeMember(hub, { email: "owner@example.com" }), userId = hub.store.getUserByEmail("owner@example.com")!.id;
  const dir = tempDir("helm-cloud-held-");
  const pod = new HelmDaemon({
    config: { host: "127.0.0.1", port: 0, dataDir: tempDir("helm-pod-held-"), tailscale: false, enablePlaywright: false },
    env: { HELM_HUB_URL: hubUrl, HELM_HUB_API_KEY: apiKey, HELM_CLOUD_WORKSPACE_DIR: dir },
    background: false,
    seedMainAgent: false,
    logger: createLogger("silent"),
  });
  await pod.start();
  cleanups.push(() => pod.stop());

  const started = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
  cleanups.push(async () => released.resolve());
  const relay = pod.hubSync as unknown as { fetchImpl: (input: string, init?: RequestInit) => Promise<Response> };
  const real = relay.fetchImpl;
  relay.fetchImpl = async (input, init) => {
    const url = new URL(input);
    if (init?.method === "PUT" && url.searchParams.get("path") === path) {
      started.resolve();
      await released.promise;
    }
    return real(input, init);
  };
  const onHub = (namespace: "workspace" | "attachments") => hub.store.syncCloud.listSyncFiles(userId, namespace, false).map((f) => f.path).sort();
  return { pod, dir, conn: { url: hubUrl, apiKey }, relay, onHub, started: started.promise, release: released.resolve };
}

describe("what an agent's turn waits for", () => {
  test("not for a large file on its way from another device", async () => {
    const { pod, dir, conn } = await podWithHeldUpload("none");
    const headers = { authorization: `Bearer ${conn.apiKey}` };
    await fetch(`${conn.url}/api/sync/transfers`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ transferId: "tx_video", namespace: "workspace", path: "video.mp4", direction: "upload", podId: "laptop", podName: "Laptop", bytesDone: 0, totalBytes: 2 * 1024 ** 3, state: "active" }),
    });
    const sha256 = new Bun.CryptoHasher("sha256").update("report").digest("hex");
    await fetch(`${conn.url}/api/sync/files/content?namespace=workspace&path=report.md&podId=laptop&expectedVersion=0&sha256=${sha256}`, { method: "PUT", headers, body: "report" });

    const startedAt = Date.now();
    await pod.hubSync.prepareForAgentTurn(4_000);
    expect(Date.now() - startedAt).toBeLessThan(1_900);
    expect(readFileSync(join(dir, "report.md"), "utf8")).toBe("report");
    expect(pod.hubSync.turnNotice()).toContain("video.mp4 (Laptop is uploading it, 0%)");
  });

  test("not for a Hub that doesn't answer", async () => {
    const { pod, relay } = await podWithHeldUpload("none");
    relay.fetchImpl = () => new Promise(() => {});
    const waited = pod.hubSync.prepareForAgentTurn(100).then(() => "started");
    expect(await Promise.race([waited, Bun.sleep(3_000)])).toBe("started");
  });
});

test("opening a file while the Cloud folder's disk is gone puts nothing in its place", async () => {
  const { pod, dir, conn } = await podWithHeldUpload("none");
  await pod.hubSync.syncNow();
  const sha256 = new Bun.CryptoHasher("sha256").update("new").digest("hex");
  await fetch(`${conn.url}/api/sync/files/content?namespace=workspace&path=notes/new.md&podId=phone&expectedVersion=0&sha256=${sha256}`, { method: "PUT", headers: { authorization: `Bearer ${conn.apiKey}` }, body: "new" });
  const open = () => fetch(`${pod.url}/api/files/content?path=notes/new.md`, { headers: { authorization: `Bearer ${pod.config.ownerToken}` } });

  renameSync(dir, `${dir}-unmounted`);
  dirs.push(`${dir}-unmounted`);
  const res = await open();
  expect([res.status, existsSync(dir)]).toEqual([409, false]);
  expect(await res.text()).toContain("missing");

  renameSync(`${dir}-unmounted`, dir);
  expect(await (await open()).text()).toBe("new");

  // While it isn't synced, it is a folder like any other, which may be made anew.
  rmSync(dir, { recursive: true });
  await pod.hubClient.configure({ cloudFolderEnabled: false });
  const headers = { authorization: `Bearer ${pod.config.ownerToken}` };
  expect((await fetch(`${pod.url}/api/files/list?path=`, { headers })).status).toBe(200);
  expect((await fetch(`${pod.url}/api/files/content?path=a.txt`, { method: "PUT", headers, body: "a" })).status).toBe(201);
});

describe("a file on its way to the Hub doesn't hold up others", () => {
  test("while a video uploads, new files and chat attachments sync at once", async () => {
    const { pod, dir, onHub, started, release } = await podWithHeldUpload("video.mp4");
    writeFileSync(join(dir, "video.mp4"), "");
    truncateSync(join(dir, "video.mp4"), 9 * 1024 * 1024);
    await pod.hubSync.syncNow();
    await started;
    expect(pod.hubSync.getStatus().syncing).toBe(true);

    writeFileSync(join(dir, "report.md"), "report");
    const image = pod.attachments.save({ bytes: new Uint8Array([1, 2, 3]), name: "image.png", mimeType: "image/png" });
    await pod.hubSync.prepareForAgentTurn();
    expect(onHub("workspace")).toEqual(["report.md"]);
    expect(onHub("attachments")).toContain(`${image.id}.meta.json`);
    expect(onHub("attachments")).toHaveLength(2);

    release();
    for (let i = 0; i < 200 && pod.hubSync.getStatus().syncing; i++) await Bun.sleep(25);
    expect(onHub("workspace")).toEqual(["report.md", "video.mp4"]);
    expect((await pod.hubSync.syncNow()).status).toMatchObject({ fileCount: 2, problems: [], lastError: null });
  });

  test("a file made while a pass runs is part of the sync asked for after it", async () => {
    const { pod, dir, onHub, started, release } = await podWithHeldUpload("first.txt");
    writeFileSync(join(dir, "first.txt"), "first");
    const first = pod.hubSync.syncNow();
    await started;
    writeFileSync(join(dir, "report.md"), "report");
    const second = pod.hubSync.syncNow();
    release();
    expect((await second).files.uploaded).toBe(2);
    await first;
    expect(onHub("workspace")).toEqual(["first.txt", "report.md"]);
  });
});

describe("what a message or a turn needs from another machine", () => {
  /** `fetch` that holds the requests `held` picks until `release`, and notes them. */
  function holding(held: (method: string, url: URL) => boolean) {
    const reached = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
    cleanups.push(async () => released.resolve());
    const requests: string[] = [];
    const held_ = async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (held(init?.method ?? "GET", url)) {
        requests.push(url.searchParams.get("path") ?? url.pathname);
        reached.resolve();
        await released.promise;
      }
      return fetch(input, init);
    };
    return { fetch: held_ as typeof fetch, requests, reached: reached.promise, release: released.resolve };
  }
  const attach = (daemon: HelmDaemon, name: string, sizeBytes: number) => daemon.attachments.save({ bytes: new Uint8Array(sizeBytes).fill(7), name });
  const say = (daemon: HelmDaemon, thread: { id: string; roleId: string }, attachments: ReturnType<typeof attach>[]) =>
    daemon.core.replyToThread(thread.id, { content: "see the file", authorType: "owner", authorId: "owner", attachments });
  const settled = (daemon: HelmDaemon) => until(() => !daemon.hubSync.getStatus().syncing, 15_000);

  test("a file of 10 MB attached on one machine is there for the turn on another", async () => {
    const { source, target } = await twoPods();
    const thread = source.core.createThread({ title: "Synthetic chat" });
    const pdf = attach(source, "report.pdf", 10 * 1024 ** 2);
    say(source, thread, [pdf]);
    await source.hubSync.syncNow();
    await settled(source);

    await target.hubSync.prepareForAgentTurn();
    await target.hubSync.fetchAttachments(target.core.threads.transcript(thread.id));
    expect(target.attachments.resolve(pdf)).toMatchObject({ name: "report.pdf", sizeBytes: 10 * 1024 ** 2 });
  }, 40_000);

  test("a message leaves with the files attached to it, also while other files are on their way", async () => {
    const files = holding((_, url) => url.pathname === "/api/sync/files/manifest");
    const { source, target } = await twoPods(undefined, files.fetch);
    void source.hubSync.syncNow().catch(() => undefined);
    await files.reached;
    const thread = source.core.createThread({ title: "Synthetic chat" });
    const photo = attach(source, "photo.jpg", 200 * 1024);
    say(source, thread, [photo]);
    void source.hubSync.syncNow().catch(() => undefined);

    const messages = () => (target.core.getThread(thread.id) ? target.core.threads.transcript(thread.id) : []);
    await until(async () => {
      await target.hubSync.prepareForAgentTurn();
      return messages().length > 0;
    }, 10_000);
    await target.hubSync.fetchAttachments(messages(), 1_000);
    expect(target.attachments.resolve(photo)?.sizeBytes).toBe(200 * 1024);
  }, 40_000);

  test("a message doesn't wait long for a slow upload; the turn does, and the file goes up once", async () => {
    let slow = "";
    const upload = holding((method, url) => method === "PUT" && url.searchParams.get("path") === slow);
    const { source, target } = await twoPods(undefined, upload.fetch);
    const thread = source.core.createThread({ title: "Synthetic chat" });
    const video = attach(source, "clip.mp4", 9 * 1024 ** 2);
    slow = `${video.id}.mp4`;
    say(source, thread, [video]);
    await source.hubSync.syncNow();
    await target.hubSync.syncNow();
    // As if it were old: only the upload that is under way tells that the file is coming.
    const messages = target.core.threads.transcript(thread.id).map((m) => ({ ...m, createdAt: "2026-01-01T00:00:00.000Z" }));
    expect(messages).toHaveLength(1);
    let isReady = false;
    const turn = target.hubSync.fetchAttachments(messages).then(() => { isReady = true; });
    await Bun.sleep(1_000);
    expect(isReady).toBe(false);
    upload.release();
    await turn;
    expect(target.attachments.resolve(video)?.sizeBytes).toBe(9 * 1024 ** 2);
    await settled(source);
    expect(upload.requests).toEqual([slow]);
  }, 40_000);

  test("a turn doesn't wait for a file that nobody uploads", async () => {
    const { target } = await twoPods();
    const startedAt = Date.now();
    await target.hubSync.fetchAttachments([{ createdAt: "2026-01-01T00:00:00.000Z", attachments: [{ id: "a", kind: "file", name: "gone.pdf", url: "/api/attachments/att_0123456789" }] }]);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  }, 40_000);

  test("a chat with many files the Hub doesn't have: they are asked for together, and not again on the next turn", async () => {
    const asked: string[] = [];
    let open = 0, most = 0, offline = true;
    const { source, target } = await twoPods((async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if ((init?.method ?? "GET") !== "GET" || url.pathname !== "/api/sync/files/content") return fetch(input, init);
      asked.push(url.searchParams.get("path")!);
      if (offline) throw new Error("no network");
      most = Math.max(most, ++open);
      await Bun.sleep(20);
      return fetch(input, init).finally(() => { open--; });
    }) as typeof fetch);
    const thread = source.core.createThread({ title: "Synthetic chat" });
    const files = Array.from({ length: 12 }, (_, i) => attach(source, `report-${i}.pdf`, 1024));
    say(source, thread, files);
    const messages = source.core.threads.transcript(thread.id).map((message) => ({ ...message, createdAt: "2026-01-01T00:00:00.000Z" }));
    const turn = async () => {
      asked.length = 0;
      await target.hubSync.fetchAttachments(messages);
      return asked.length;
    };
    expect(await turn()).toBe(12);
    offline = false;
    expect(await turn()).toBe(12); // Nothing was known after the first one.
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(4);
    expect(await turn()).toBe(0);

    // One that arrives on the Hub after all comes with the next sync.
    await source.hubSync.syncNow();
    await settled(source);
    await target.hubSync.syncNow();
    await settled(target);
    expect(files.every((file) => target.attachments.resolve(file))).toBe(true);
  }, 40_000);

  test("the agent is told of a large file that is still to be downloaded, until it is here", async () => {
    const download = holding((method, url) => method === "GET" && url.searchParams.get("path") === "data.csv");
    const { source, target } = await twoPods(download.fetch);
    writeFileSync(join(source.hubSync.getCloudFolderPath(), "data.csv"), new Uint8Array(12 * 1024 ** 2));
    await source.hubSync.syncNow();
    await settled(source);

    await target.hubSync.prepareForAgentTurn();
    expect(target.hubSync.turnNotice()).toContain("data.csv (12.0 MB, to be downloaded)");
    download.release();
    await settled(target);
    expect(existsSync(join(target.hubSync.getCloudFolderPath(), "data.csv"))).toBe(true);
    expect(target.hubSync.turnNotice()).toBeUndefined();

    // A newer version of a file that is here counts as well.
    writeFileSync(join(source.hubSync.getCloudFolderPath(), "data.csv"), new Uint8Array(13 * 1024 ** 2));
    await source.hubSync.syncNow();
    await settled(source);
    const relay = target.hubSync as unknown as { fetchImpl: typeof fetch };
    const again = holding((method, url) => method === "GET" && url.searchParams.get("path") === "data.csv");
    relay.fetchImpl = again.fetch;
    await target.hubSync.prepareForAgentTurn();
    expect(target.hubSync.turnNotice()).toContain("data.csv (13.0 MB, to be downloaded)");
    again.release();
    await settled(target);
  }, 60_000);

  test("with a Hub from before versions, files stop and both the owner and the agent are told what to update", async () => {
    const { target } = await twoPods((async (input: string | URL | Request, init?: RequestInit) => {
      const res = await fetch(input, init);
      if (!String(input).includes("/api/sync/files/manifest")) return res;
      const { userId: _, ...old } = (await res.json()) as Record<string, unknown>;
      return Response.json(old);
    }) as typeof fetch);
    await expect(target.hubSync.syncNow()).rejects.toThrow("Update the Hub");
    expect(target.hubSync.getStatus().lastError).toContain("This Helm Hub is older than Helm on this computer");
    expect(target.hubSync.turnNotice()).toContain("Update the Hub");
  });

  test("unsentFiles reuses its result while the Cloud folder is unchanged and re-scans after edits or when fresh", async () => {
    const { source } = await twoPods();
    await source.hubSync.syncNow();
    const first = await source.hubSync.unsentFiles();
    expect(first).toEqual([]);
    // Unchanged: returns the exact cached array when the watcher is active (no disk scan).
    const second = await source.hubSync.unsentFiles();
    expect(second).toEqual([]);
    const watch = (source.hubSync as unknown as { cloudWatch?: { failed: boolean } }).cloudWatch;
    if (watch && !watch.failed) expect(second).toBe(first);

    // Writing a new file invalidates the watcher (or fresh scan sees it right away).
    writeFileSync(join(source.hubSync.getCloudFolderPath(), "new-note.md"), "hello");
    const fresh = await source.hubSync.unsentFiles({ fresh: true });
    expect(fresh.map((f) => f.path)).toEqual(["new-note.md"]);
    await source.hubSync.syncNow();
    expect(await source.hubSync.unsentFiles()).toEqual([]);
  });
});
