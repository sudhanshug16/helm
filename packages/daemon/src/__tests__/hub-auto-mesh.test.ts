import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubServer } from "../../../hub/src/server";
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

describe("Automatic pod mesh formation from Helm Hub account", () => {
  test("two pods on the same Hub account auto-converge meshToken, discover each other, replicate directly, and respect remove_peer", async () => {
    const hub = createHubServer({ dataDir: tempDir("helm-hub-automeshtest-"), dbPath: ":memory:" });
    const hubSrv = hub.listen(0, "127.0.0.1");
    cleanups.push(() => hub.close());
    const hubUrl = `http://127.0.0.1:${hubSrv.port}`;

    const mkUser = (email: string, name: string) => makeMember(hub, { email, name });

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

  test("a computer that is signed out leaves the mesh of the others, and never gets their new token", async () => {
    const hub = createHubServer({ dataDir: tempDir("helm-hub-signout-"), dbPath: ":memory:", env: {}, log: () => {} });
    hub.listen(0, "127.0.0.1");
    cleanups.push(() => hub.close());
    const hubUrl = hub.ctx.publicUrl;
    const key = await makeMember(hub, { email: "owner@example.com" });
    const start = async (podName: string) => {
      const daemon = new HelmDaemon({
        config: { host: "127.0.0.1", port: 0, dataDir: tempDir(`helm-pod-${podName}-`), podName, tailscale: false, enablePlaywright: false },
        env: {}, background: false, seedMainAgent: false, allowLoopbackHubMesh: true, logger: createLogger("silent"),
      });
      await daemon.start();
      cleanups.push(() => daemon.stop());
      return daemon;
    };
    const invite = async () => ((await (await fetch(`${hubUrl}/api/me/invites`, { method: "POST", headers: { authorization: `Bearer ${key}` } })).json()) as { invite: { url: string } }).invite.url;
    const [kept, lost] = [await start("kept"), await start("lost")];
    for (const pod of [kept, lost]) { await pod.hubClient.join(await invite()); await pod.hubSync.announceMesh(); }
    await kept.hubSync.announceMesh();
    await until(() => kept.mesh.peerStates().some((p) => p.podId === lost.core.podId) && kept.core.listPods().pods.some((p) => p.id === lost.core.podId), 5_000);
    const sharedToken = kept.config.meshToken;
    expect(lost.config.meshToken).toBe(sharedToken);

    const { devices } = await kept.hubClient.account();
    expect(devices.map((d) => [d.label, !!d.current])).toEqual([["Test device", false], ["kept", true], ["lost", false]]);
    await kept.hubClient.signOutDevice(devices.find((d) => d.label === "lost")!.id);
    await kept.hubSync.announceMesh();
    expect(kept.config.meshToken).not.toBe(sharedToken);
    expect(kept.mesh.peerStates()).toEqual([]);
    expect(kept.core.listPods().pods.map((p) => p.id)).toEqual([kept.core.podId]);
    expect(readFileSync(join(kept.config.dataDir, "pods.json"), "utf8")).not.toContain(lost.core.podId);
    expect((await kept.hubClient.account()).log[0]).toMatchObject({ actor: "owner@example.com", action: "Signed out a device", detail: "lost" });

    // The one that was signed out is told why, once, and can sign in again with an invite.
    const told: string[] = [];
    lost.hub.publish = ((publish) => (event) => { if (event.type === "hub.signed_out") told.push(event.message); return publish(event); })(lost.hub.publish.bind(lost.hub));
    await lost.hubClient.refreshIdentity();
    await lost.hubClient.refreshIdentity();
    expect(told).toEqual([expect.stringContaining("signed out of Helm Hub from another of your devices")]);
    expect(lost.hubClient.isConnected).toBe(false);
    await lost.hubClient.join(await invite());
    await lost.hubSync.announceMesh();
    await kept.hubSync.announceMesh();
    expect(lost.config.meshToken).toBe(kept.config.meshToken);
    expect(kept.mesh.peerStates().map((p) => p.podId ?? p.baseUrl)).toHaveLength(1);
  });
});
