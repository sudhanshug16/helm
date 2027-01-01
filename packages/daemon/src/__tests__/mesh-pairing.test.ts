import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonSystemMethods, DEFAULT_MAIN_AGENT_ID, SLACK_TRIGGER_ID, parsePairCode, helmAgentTemplate } from "@helm/protocol";
import { HelmClient } from "../../../../apps/desktop/src/lib/helm-client";
import { runJoin } from "../mesh/join-cli";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

const started: TestDaemon[] = [];
afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  cleanupDirs();
});

/** A pod with its own random mesh token from credentials.json (no HELM_MESH_TOKEN). */
async function pod(name: string, extra: Record<string, unknown> = {}) {
  const d = await startDaemon({ config: { podName: name, meshToken: undefined, ...extra } });
  started.push(d);
  return d;
}

const mode = (file: string) => statSync(file).mode & 0o777;
const taskIds = async (d: TestDaemon) => ((await d.rpc("tasks.list", {})).items as { id: string }[]).map((t) => t.id);
const roleIds = (list: { roles: { id: string }[] }) => list.roles.map((r) => r.id);

describe("live mesh pairing", () => {
  test("join code pairs two running pods both ways, adopting the mesh token", async () => {
    const a = await pod("pod-a");
    const b = await pod("pod-b");
    expect(a.daemon.config.meshToken).not.toBe(b.daemon.config.meshToken);
    // Each fresh pod seeded the same deterministic Main agent + catch-all rule on its own.
    for (const d of [a, b]) {
      const list = await d.rpc("agents.list");
      expect(roleIds(list)).toEqual([DEFAULT_MAIN_AGENT_ID]);
      expect(list.defaultRoleId).toBe(DEFAULT_MAIN_AGENT_ID);
      expect((await d.rpc("triggers.list")).items.map((t: { id: string }) => t.id)).toEqual([SLACK_TRIGGER_ID]);
    }

    const { task: onA } = await a.rpc("tasks.create", { title: "Made on A before pairing" });
    const { task: onB } = await b.rpc("tasks.create", { title: "Made on B before pairing" });
    const { role } = await a.rpc("agents.upsert", { role: HELM_ROLE });

    const ticket = DaemonSystemMethods["mesh.ticket.create"].output.parse(await a.rpc("mesh.ticket.create", { kind: "computer" }));
    expect(ticket.code.startsWith("helm-pair:")).toBe(true);
    expect(ticket.code).not.toMatch(/\s/);
    expect(ticket.advertiseUrl).toBe(a.url);
    expect(ticket.podName).toBe("pod-a");
    // The one-time pairing code NEVER carries the long-lived mesh token.
    expect(ticket.code).not.toContain(a.daemon.config.meshToken);
    expect(parsePairCode(ticket.code)).toMatchObject({ url: a.url, podName: "pod-a", ticket: expect.stringMatching(/^pt_/) });

    const added = DaemonSystemMethods["mesh.add_peer"].output.parse(await b.rpc("mesh.add_peer", { pairCode: ticket.code }));
    expect(added).toMatchObject({ ok: true, peerUrl: a.url, podId: a.daemon.core.podId, podName: "pod-a", meshTokenChanged: true });
    expect(added.syncedOps.pulled).toBeGreaterThan(0);
    expect(added.syncedOps.pushed).toBeGreaterThan(0);
    expect(added.pods.map((p) => p.id).sort()).toEqual([a.daemon.core.podId, b.daemon.core.podId].sort());

    // B adopted A's mesh token in memory and on disk (0600).
    expect(b.daemon.config.meshToken).toBe(a.daemon.config.meshToken);
    const creds = join(b.daemon.config.dataDir, "credentials.json");
    expect(JSON.parse(readFileSync(creds, "utf8")).meshToken).toBe(a.daemon.config.meshToken);
    expect(mode(creds)).toBe(0o600);

    // Ops flowed both ways in one call.
    expect(await taskIds(b)).toContain(onA.id);
    expect(await taskIds(a)).toContain(onB.id);

    // A learned B from its heartbeat — no restart, no manual add on A.
    const statusA = DaemonSystemMethods["mesh.status"].output.parse(await a.rpc("mesh.status"));
    expect(statusA.mode).toBe("mesh");
    expect(statusA.peers).toContainEqual(expect.objectContaining({ baseUrl: b.url, podId: b.daemon.core.podId, source: "heartbeat" }));
    const peersA = join(a.daemon.config.dataDir, "mesh-peers.json");
    expect(JSON.parse(readFileSync(peersA, "utf8")).peers).toContainEqual(expect.objectContaining({ url: b.url, source: "heartbeat" }));
    expect(mode(peersA)).toBe(0o600);

    // A can now push to B on its own (A → B direction with the shared token).
    const { task: later } = await a.rpc("tasks.create", { title: "Made on A after pairing" });
    const sync = await a.rpc("mesh.sync");
    expect(sync.results[b.url]).toMatchObject({ pushed: expect.any(Number) });
    expect(await taskIds(b)).toContain(later.id);

    // Converged: one Main agent, one main thread, one catch-all rule — no duplicates from the independent seeds.
    const listA = await a.rpc("agents.list");
    expect(await b.rpc("agents.list")).toEqual(listA);
    expect(roleIds(listA)).toEqual([DEFAULT_MAIN_AGENT_ID]);
    expect(role.id).toBe(DEFAULT_MAIN_AGENT_ID);
    expect(listA.defaultRoleId).toBe(DEFAULT_MAIN_AGENT_ID);
    for (const d of [a, b]) {
      expect((await d.rpc("triggers.list")).items.map((t: { id: string }) => t.id)).toEqual([SLACK_TRIGGER_ID]);
      expect((await d.rpc("threads.list", {})).items.filter((t: { kind: string }) => t.kind === "role_main")).toHaveLength(1);
    }
  });

  test("a Helm config edit on one pod reaches the other and keeps existing chats", async () => {
    const a = await pod("config-origin");
    const b = await pod("config-peer");
    const origin = new HelmClient(a.url);
    const peer = new HelmClient(b.url);
    const { thread } = await origin.call("threads.create", { title: "Existing chat" });
    const ticket = await origin.callSystem("mesh.ticket.create", { kind: "computer" });
    await peer.callSystem("mesh.add_peer", { pairCode: ticket.code });
    const { role } = await peer.call("agents.upsert", { id: DEFAULT_MAIN_AGENT_ID, role: { ...HELM_ROLE, systemInstructions: "Edited on the peer" } });
    expect(role.id).toBe(DEFAULT_MAIN_AGENT_ID);
    await peer.callSystem("mesh.sync", {});
    for (const client of [origin, peer]) {
      const list = await client.call("agents.list", {});
      expect(roleIds(list)).toEqual([DEFAULT_MAIN_AGENT_ID]);
      expect(list.roles[0]?.systemInstructions).toBe("Edited on the peer");
      expect((await client.call("threads.list", {})).items).toContainEqual(thread);
    }
  });

  test("crisp errors for an unreachable pod or a rejected mesh token, with rollback", async () => {
    const a = await pod("pod-a2");
    const b = await pod("pod-b2");
    const before = b.daemon.config.meshToken;

    const down = await b.rpcRaw("mesh.add_peer", { url: "http://127.0.0.1:1", meshToken: "x".repeat(32) });
    expect(down.body.ok).toBe(false);
    expect(down.body.error.code).toBe("unavailable");
    expect(down.body.error.message).toContain("Can't reach a Helm pod at http://127.0.0.1:1");

    const wrong = await b.rpcRaw("mesh.add_peer", { url: a.url, meshToken: "not-the-mesh-token" });
    expect(wrong.body.ok).toBe(false);
    expect(wrong.body.error.code).toBe("forbidden");
    expect(wrong.body.error.message).toContain("rejected this pod's mesh token");

    const bad = await b.rpcRaw("mesh.add_peer", { pairCode: "helm-pair:@@@" });
    expect(bad.body.error.code).toBe("bad_request");
    const legacy = await b.rpcRaw("mesh.add_peer", { pairCode: "helm-mesh:eyJ1cmwiOiJodHRwOi8vMTI3LjAuMC4xOjQyNDIiLCJtZXNoVG9rZW4iOiJ4eHh4eHh4eCJ9" });
    expect(legacy.body.error.code).toBe("bad_request");
    const ftp = await b.rpcRaw("mesh.add_peer", { url: "ftp://example.com" });
    expect(ftp.body.error.code).toBe("bad_request");
    const self = await b.rpcRaw("mesh.add_peer", { url: b.url });
    expect(self.body.error.message).toContain("is this pod");

    // Nothing stuck: token unchanged, no peers live or on disk.
    expect(b.daemon.config.meshToken).toBe(before);
    expect((await b.rpc("mesh.status")).peers).toEqual([]);
    expect(existsSync(join(b.daemon.config.dataDir, "mesh-peers.json"))).toBe(false);
  });

  test("pairing survives a restart and remove_peer forgets cleanly", async () => {
    const a = await pod("pod-a3");
    const dataDir = mkdtempSync(join(tmpdir(), "helmd-pair-"));
    let b = await pod("pod-b3", { dataDir });
    await b.rpc("mesh.add_peer", { url: a.url, meshToken: a.daemon.config.meshToken });
    const aToken = a.daemon.config.meshToken;
    await b.stop();

    b = await pod("pod-b3", { dataDir });
    expect(b.daemon.config.meshToken).toBe(aToken);
    const status = await b.rpc("mesh.status");
    expect(status.peers).toContainEqual(expect.objectContaining({ baseUrl: a.url, source: "manual" }));
    expect((await b.rpc("mesh.sync")).results[a.url]).toMatchObject({ pulled: expect.any(Number) });

    // A learned the restarted B (new pod id and port) from its heartbeat; remove it from A by URL.
    const learned = (await a.rpc("mesh.status")).peers.find((p: { baseUrl: string }) => p.baseUrl === b.url);
    expect(learned).toBeTruthy();
    const removed = DaemonSystemMethods["mesh.remove_peer"].output.parse(await a.rpc("mesh.remove_peer", { url: b.url }));
    expect(removed.removed).toContain(b.url);
    expect(removed.peers.map((p) => p.baseUrl)).not.toContain(b.url);
    expect(removed.pods.map((p) => p.id)).not.toContain(b.daemon.core.podId);
    const stored = JSON.parse(readFileSync(join(a.daemon.config.dataDir, "mesh-peers.json"), "utf8"));
    expect(stored.peers.map((p: { url: string }) => p.url)).not.toContain(b.url);
    expect(stored.forgotten).toContainEqual(expect.objectContaining({ url: b.url }));

    // B still heartbeats A, but A does not re-learn a peer its owner removed…
    await b.rpc("mesh.sync");
    expect((await a.rpc("mesh.status")).peers.map((p: { baseUrl: string }) => p.baseUrl)).not.toContain(b.url);
    // …until the owner adds it again explicitly.
    await a.rpc("mesh.add_peer", { url: b.url });
    expect((await a.rpc("mesh.status")).peers).toContainEqual(expect.objectContaining({ baseUrl: b.url, source: "manual" }));

    // Remove by pod id on B.
    const byId = await b.rpc("mesh.remove_peer", { podId: a.daemon.core.podId });
    expect(byId.removed).toContain(a.url);
    expect(byId.peers).toEqual([]);
    const missing = await b.rpcRaw("mesh.remove_peer", { url: "http://127.0.0.1:2" });
    expect(missing.body.ok).toBe(false);
  });

  test("helmd join: live via the running daemon, or written to disk when none is running", async () => {
    const a = await pod("pod-a4");
    const b = await pod("pod-b4");
    const liveTicket = await a.rpc("mesh.ticket.create", { kind: "computer" });
    const live = await runJoin(liveTicket.code, {
      config: { dataDir: b.daemon.config.dataDir, port: b.daemon.port, ownerToken: b.daemon.config.ownerToken, chromeToken: "c" },
      env: {},
    });
    expect(live).toMatchObject({ mode: "live", peerUrl: a.url, meshTokenChanged: true });
    expect(b.daemon.config.meshToken).toBe(a.daemon.config.meshToken);

    const offlineDir = mkdtempSync(join(tmpdir(), "helmd-join-"));
    const offlineTicket = await a.rpc("mesh.ticket.create", { kind: "computer" });
    const offline = await runJoin(offlineTicket.code, { config: { dataDir: offlineDir, port: 1 }, env: {} });
    expect(offline).toMatchObject({ mode: "offline", peerUrl: a.url, meshTokenChanged: true, podName: "pod-a4" });
    expect(JSON.parse(readFileSync(join(offlineDir, "credentials.json"), "utf8")).meshToken).toBe(a.daemon.config.meshToken);
    expect(JSON.parse(readFileSync(join(offlineDir, "mesh-peers.json"), "utf8")).peers).toEqual([
      expect.objectContaining({ url: a.url, source: "manual", podName: "pod-a4" }),
    ]);
    expect(mode(join(offlineDir, "mesh-peers.json"))).toBe(0o600);

    // The next start picks the pairing up.
    const c = await pod("pod-c4", { dataDir: offlineDir });
    expect(c.daemon.config.meshToken).toBe(a.daemon.config.meshToken);
    expect((await c.rpc("mesh.sync")).results[a.url]).toMatchObject({ pulled: expect.any(Number) });
  });
});
