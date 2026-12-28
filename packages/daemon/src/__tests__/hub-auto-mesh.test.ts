import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubServer } from "../../../hub/src/server";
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

describe("Automatic pod mesh formation from Helm Hub account", () => {
  test("two pods on the same Hub account auto-converge meshToken, discover each other, replicate directly, and respect remove_peer", async () => {
    const hub = createHubServer({ dataDir: tempDir("helm-hub-automeshtest-"), dbPath: ":memory:" });
    const hubSrv = hub.listen(0, "127.0.0.1");
    cleanups.push(() => hub.close());
    const hubUrl = `http://127.0.0.1:${hubSrv.port}`;

    const mkUser = async (email: string, name: string) => {
      const res = await fetch(`${hubUrl}/api/admin/users`, {
        method: "POST",
        headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ email, name }),
      });
      return ((await res.json()) as { apiKey: { key: string } }).apiKey.key;
    };

    const keyOwner = await mkUser("owner@noscrubs.io", "Owner");
    const keyOther = await mkUser("other@noscrubs.io", "Other");

    const dataMac = tempDir("helm-pod-mac-");
    const dataJalebi = tempDir("helm-pod-jalebi-");
    const dataOther = tempDir("helm-pod-other-");

    // Simulate `helm hub login` on Jalebi having written `<dataDir>/hub-cli.json` before `helmd` starts.
    writeFileSync(
      join(dataJalebi, "hub-cli.json"),
      JSON.stringify({ url: hubUrl, apiKey: keyOwner, updatedAt: new Date().toISOString() }),
    );

    const mac = new HelmDaemon({
      config: { host: "127.0.0.1", port: 0, dataDir: dataMac, podName: "macbook", tailscale: false, enablePlaywright: false },
      env: { HELM_HUB_URL: hubUrl, HELM_HUB_API_KEY: keyOwner },
      background: false,
      seedMainAgent: false,
      allowLoopbackHubMesh: true,
      logger: createLogger("silent"),
    });
    const jalebi = new HelmDaemon({
      config: { host: "127.0.0.1", port: 0, dataDir: dataJalebi, podName: "jalebi", tailscale: false, enablePlaywright: false },
      env: {},
      background: false,
      seedMainAgent: false,
      allowLoopbackHubMesh: true,
      logger: createLogger("silent"),
    });
    const other = new HelmDaemon({
      config: { host: "127.0.0.1", port: 0, dataDir: dataOther, podName: "stranger", tailscale: false, enablePlaywright: false },
      env: { HELM_HUB_URL: hubUrl, HELM_HUB_API_KEY: keyOther },
      background: false,
      seedMainAgent: false,
      allowLoopbackHubMesh: true,
      logger: createLogger("silent"),
    });

    await mac.start();
    await jalebi.start();
    await other.start();
    cleanups.push(() => mac.stop(), () => jalebi.stop(), () => other.stop());

    // Initially Mac and Jalebi have completely different random mesh tokens and zero configured peers.
    expect(mac.config.meshToken).not.toBe(jalebi.config.meshToken);
    expect(mac.mesh.peerStates()).toHaveLength(0);
    expect(jalebi.mesh.peerStates()).toHaveLength(0);

    // Mac creates a task before any pairing happens.
    const task = mac.core.createTask({ title: "Auto-meshed via Helm Hub" });

    // Each pod announces to Hub (no `helm join`, no `HELM_PEERS`).
    await mac.hubSync.announceMesh();
    await jalebi.hubSync.announceMesh();
    await mac.hubSync.announceMesh();
    await other.hubSync.announceMesh();

    // Mac and Jalebi automatically adopted the same canonical mesh token; Stranger stays isolated.
    expect(jalebi.config.meshToken).toBe(mac.config.meshToken);
    expect(other.config.meshToken).not.toBe(mac.config.meshToken);

    // Wait for automatic peer-to-peer sync between Mac and Jalebi to land Mac's task on Jalebi.
    await until(() => jalebi.core.listTasks().items.some((t) => t.id === task.id), 5_000);
    expect(jalebi.mesh.peerStates()).toContainEqual(expect.objectContaining({ baseUrl: mac.url, source: "hub" }));
    expect(mac.mesh.peerStates()).toContainEqual(expect.objectContaining({ baseUrl: jalebi.url, source: "hub" }));
    expect(other.mesh.peerStates()).toHaveLength(0);

    // Explicit `removeMeshPeer` marks the peer forgotten so subsequent Hub announces do NOT re-add it.
    mac.removeMeshPeer({ podId: jalebi.core.podId });
    expect(mac.mesh.peerStates()).toHaveLength(0);
    await mac.hubSync.announceMesh();
    expect(mac.mesh.peerStates()).toHaveLength(0);
  });
});
