import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

    // A whole folder deleted from the phone is meant, so it needs no second confirmation.
    const files = (method: string, path: string, body?: string) => fetch(`${podB.url}/api/files/${path}`, { method, body, headers: { authorization: `Bearer ${podB.config.ownerToken}` } });
    mkdirSync(join(wsB, "many"));
    for (let i = 0; i < 12; i++) writeFileSync(join(wsB, "many", `${i}.txt`), String(i));
    await podB.hubSync.syncNow().then(() => podB.hubSync.syncNow());
    expect((await files("DELETE", "entry?path=many")).status).toBe(200);
    await podB.hubSync.syncNow().then(() => podB.hubSync.syncNow());
    expect(podB.hubSync.getStatus()).toMatchObject({ decision: null, lastError: null, problems: [] });
    expect(hub.store.syncCloud.listSyncFiles(hub.store.getUserByEmail("dev@noscrubs.io")!.id, "workspace", false).filter((f) => f.path.startsWith("many/"))).toEqual([]);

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
    expect(prompt).toContain("Laptop uploading handoff.csv (50%)");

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
