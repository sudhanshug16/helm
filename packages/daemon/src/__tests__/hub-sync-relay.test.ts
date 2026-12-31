import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubServer } from "../../../hub/src/server";
import { PlaywrightPod } from "../browser/playwright-pod";
import {
  normalizeRelativePosixPath,
  resolveSafeLocalPath,
  toLocalRelativeSegments,
} from "../files/cloud-folder-sync";
import { HelmDaemon } from "../server";
import { createLogger } from "../util/log";
import { until } from "./helpers";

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

describe("PlaywrightPod lazy idle shutdown", () => {
  test("closes idle Chromium context automatically and relaunches lazily on next action", async () => {
    let launches = 0;
    let closes = 0;
    const fakePage = {
      keyboard: { press: async () => {} },
      goto: async () => {},
      url: () => "https://example.com",
      title: async () => "Example",
      locator: () => ({ click: async () => {}, hover: async () => {}, fill: async () => {}, press: async () => {}, count: async () => 1 }),
      evaluate: async () => "aria",
      screenshot: async () => new Uint8Array([1, 2, 3]),
      isClosed: () => false,
    };
    const fakeLoader = async () => ({
      chromium: {
        launchPersistentContext: async () => {
          launches += 1;
          return {
            newPage: async () => fakePage,
            close: async () => { closes += 1; },
          };
        },
      },
    });
    const pod = new PlaywrightPod({
      profileDir: tempDir("helm-pw-idle-"),
      headless: true,
      enabled: true,
      logger: createLogger("silent"),
      loader: fakeLoader,
      idleTimeoutMs: 60,
    });

    await pod.openTab("https://example.com");
    expect(pod.running).toBe(true);
    expect(launches).toBe(1);

    await new Promise((r) => setTimeout(r, 140));
    expect(pod.running).toBe(false);
    expect(closes).toBe(1);

    // Next action lazily relaunches Chromium.
    await pod.openTab("https://example.com");
    expect(pod.running).toBe(true);
    expect(launches).toBe(2);
    await pod.close();
  });
});

describe("ops pulled from Helm Hub", () => {
  /** Two pods of one account on a local Hub; `fetch` is the target's. */
  async function twoPods(targetFetch?: typeof fetch) {
    const hub = createHubServer({ dataDir: tempDir("helm-hub-reload-"), dbPath: ":memory:" });
    const hubUrl = `http://127.0.0.1:${hub.listen(0, "127.0.0.1").port}`;
    cleanups.push(() => hub.close());
    const userRes = await fetch(`${hubUrl}/api/admin/users`, {
      method: "POST",
      headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
      body: JSON.stringify({ email: "dev@example.com", name: "Dev" }),
    });
    const { apiKey } = (await userRes.json()) as { apiKey: { key: string } };
    const pod = async (podFetch?: typeof fetch) => {
      const daemon = new HelmDaemon({
        config: { host: "127.0.0.1", port: 0, dataDir: tempDir("helm-pod-reload-"), tailscale: false, enablePlaywright: false },
        env: { HELM_HUB_URL: hubUrl, HELM_HUB_API_KEY: apiKey.key, HELM_CLOUD_WORKSPACE_DIR: tempDir("helm-ws-reload-") },
        background: false,
        logger: createLogger("silent"),
        fetch: podFetch,
      });
      await daemon.start();
      cleanups.push(() => daemon.stop());
      return daemon;
    };
    return { source: await pod(), target: await pod(targetFetch) };
  }

  test("a turn, and the flush after one, get their own pass when a sync is already moving files", async () => {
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
    const ready = target.hubSync.prepareForAgentTurn();
    await Bun.sleep(50);
    release();
    await ready;
    expect(said(target)).toEqual(["from the other pod"]);

    // The turn ends during another sync: its reply still leaves this pod.
    await holdSync();
    say(target, "from this pod");
    target.hubSync.flushAfterAgentTurn();
    release();
    await until(async () => {
      await source.hubSync.syncNow();
      return said(source).includes("from this pod");
    });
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

    const userRes = await fetch(`${hubUrl}/api/admin/users`, {
      method: "POST",
      headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
      body: JSON.stringify({ email: "dev@noscrubs.io", name: "Dev" }),
    });
    const { apiKey } = (await userRes.json()) as { apiKey: { key: string } };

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
      hub.store.getUserByEmail("dev@noscrubs.io")!.id,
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
    expect(prompt).toContain("Laptop uploading handoff.csv (50%)");

    // Simulate Laptop finishing upload 120ms later while Pod B waits in prepareForAgentTurn!
    setTimeout(() => {
      void fetch(`${hubUrl}/api/sync/files/content?namespace=workspace&path=handoff.csv&podId=${encodeURIComponent(podA.core.podId)}`, {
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
