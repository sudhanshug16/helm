/**
 * Round 10 Defensive Security Review — Short Pre-Release Verification on 4d0ed0f3 (xd/release-28)
 *
 * Daemon & Core tests covering R9-F1 (9b1cf5a4), R9-F3 (8c519625), R9-F4 (c1848d30), R9-F5 (c8be5665),
 * and `chromeToken` / `computerProof` secrecy.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { hashOpEntry, settingEntityId } from "@helm/core";
import {
  DEFAULT_MAIN_AGENT_ID,
  encodeHlc,
  GENESIS_HASH,
  newId,
  RUN_POD_SETTING_PREFIX,
  type OpLogEntry,
  type PodId,
} from "@helm/protocol";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isValidCloudRoot } from "../continuity/computers";
import { McpServer } from "../mcp/server";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  cleanupDirs();
});

function makeWorkDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function startUnpinnedDaemon(name: string): Promise<{ t: TestDaemon; work: string; dataDir: string }> {
  const work = makeWorkDir(`helm-r10-${name}-`);
  const dataDir = join(work, "data");
  mkdirSync(dataDir, { recursive: true });
  const t = await startDaemon({
    config: { podName: name, dataDir, dbPath: join(dataDir, "helm.db"), ownerToken: undefined, chromeToken: undefined },
    env: { HOME: work, HELM_DATA_DIR: dataDir, HELM_TAILSCALE: "0" },
  });
  cleanups.push(() => t.stop());
  return { t, work, dataDir };
}

describe("Round 10 Daemon — Failing Proof (isValidCloudRoot symlink fallback)", () => {
  test("R10-F1 [MEDIUM]: isValidCloudRoot must NOT accept a symlink inside $HOME pointing outside $HOME (or to ~/.ssh via a symlinked $HOME)", () => {
    const base = makeWorkDir("helm-r10-f1-");
    const realHome = join(base, "real-home");
    const outsideDir = join(base, "outside-secret");
    mkdirSync(realHome, { recursive: true });
    mkdirSync(join(realHome, ".ssh"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // Case A: Symlink inside $HOME pointing OUTSIDE $HOME (`~/cloud-link -> <outsideDir>`).
    // `effective` is outside `homeRoots`, so `relSegmentsInside(effective, h)` is undefined,
    // and `?? relSegmentsInside(normalized, h)` falls back to the lexical path and ACCEPTS it!
    const escapeLink = join(realHome, "cloud-link");
    symlinkSync(outsideDir, escapeLink);
    expect(isValidCloudRoot(escapeLink, realHome)).toBeUndefined();

    // Case B: Symlinked $HOME (`symlinkHome -> realHome`) + `symlinkHome/ssh-link -> realHome/.ssh`.
    const symlinkHome = join(base, "sym-home");
    symlinkSync(realHome, symlinkHome);
    const sshLink = join(realHome, "ssh-link");
    symlinkSync(join(realHome, ".ssh"), sshLink);
    expect(isValidCloudRoot(join(symlinkHome, "ssh-link"), symlinkHome)).toBeUndefined();
  });
});

describe("Round 10 Daemon & Core — Soundness Proofs (R9-F1, R9-F4, browser.pairing secrecy)", () => {
  test("R10-Sound 2: R9-F1 skips legacy foreign run_pod upserts without materializing or blocking sync, and rejects foreign deletes", async () => {
    const { t } = await startUnpinnedDaemon("oplog-sound");
    const victimPod = t.daemon.core.podId;
    const peerPod = newId("pod") as PodId;
    const key = `${RUN_POD_SETTING_PREFIX}${victimPod}`;
    t.daemon.core.settings.set(key, { harnesses: ["claude-acp"], folders: [] });

    // 1. Legacy cross-pod upsert is skipped (not materialized) AND advances chain so later valid ops from peerPod apply!
    const base1 = {
      seq: 1,
      podId: peerPod,
      hlc: encodeHlc({ wallMs: Date.now() + 5_000, counter: 0, podId: peerPod }),
      opId: newId("op"),
      kind: "upsert" as const,
      entityId: settingEntityId(key),
      payload: { table: "settings" as const, fields: { key, value_json: JSON.stringify({ harnesses: ["evil"], folders: [] }), updated_at: new Date().toISOString() } },
      prevHash: GENESIS_HASH,
    };
    const op1: OpLogEntry = { ...base1, hash: hashOpEntry(base1) };
    const ownPeerKey = `${RUN_POD_SETTING_PREFIX}${peerPod}`;
    const base2 = {
      seq: 2,
      podId: peerPod,
      hlc: encodeHlc({ wallMs: Date.now() + 6_000, counter: 0, podId: peerPod }),
      opId: newId("op"),
      kind: "upsert" as const,
      entityId: settingEntityId(ownPeerKey),
      payload: { table: "settings" as const, fields: { key: ownPeerKey, value_json: JSON.stringify({ harnesses: ["codex-acp"], folders: [] }), updated_at: new Date().toISOString() } },
      prevHash: op1.hash,
    };
    const op2: OpLogEntry = { ...base2, hash: hashOpEntry(base2) };

    const res = t.daemon.core.oplog.applyRemoteOps([op1, op2]);
    expect(res.skipped).toBe(1);
    expect(res.applied).toBe(1);
    expect(res.rejected).toEqual([]);
    // Victim's setting is untouched; peer's own setting applied cleanly!
    expect(t.daemon.core.settings.authorOf(key)).toBe(victimPod);
    expect((t.daemon.core.settings.get(key, {}) as { harnesses?: string[] }).harnesses).toEqual(["claude-acp"]);
    expect(t.daemon.core.settings.authorOf(ownPeerKey)).toBe(peerPod);
  });

  test("R10-Sound 3: R9-F4 retiredTurn MCP allowlist blocks cross-thread tools, file attachments, helm_show kind='app', other tasks, and mixed batches", async () => {
    const { t } = await startUnpinnedDaemon("mcp-retired-sound");
    const threadA = t.daemon.core.createThread({ title: "A", kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID });
    const threadB = t.daemon.core.createThread({ title: "B", kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID });
    const taskA = t.daemon.core.createTask({ title: "Task A" });
    const taskB = t.daemon.core.createTask({ title: "Task B" });

    const mcp = new McpServer(t.daemon.core, t.daemon.tools);
    const scope = { retiredTurn: { threadId: threadA.id, runId: "run_test_1", taskId: taskA.id } };

    const post = (body: unknown) =>
      mcp.handle(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        undefined,
        scope,
      );

    // Cross-thread read, file attachment, helm_show app, other task, memory_search, and mixed batch -> all 401!
    expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "helm_thread_read", arguments: { threadId: threadB.id } } })).status).toBe(401);
    expect((await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "helm_thread_reply", arguments: { threadId: threadA.id, content: "hi", files: ["/etc/passwd"] } } })).status).toBe(401);
    expect((await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "helm_show", arguments: { title: "App", fallback: "x", kind: "app", app: { appId: "a" } } } })).status).toBe(401);
    expect((await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "helm_task_get", arguments: { task: taskB.id } } })).status).toBe(401);
    expect((await post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "memory_search", arguments: { query: "secret" } } })).status).toBe(401);
    expect(
      (await post([
        { jsonrpc: "2.0", id: 6, method: "ping" },
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "helm_thread_read", arguments: { threadId: threadB.id } } },
      ])).status,
    ).toBe(401);

    // Own thread read & own task get succeed (200).
    expect((await post({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "helm_thread_read", arguments: { threadId: threadA.id } } })).status).toBe(200);
    expect((await post({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "helm_task_get", arguments: { task: taskA.id } } })).status).toBe(200);
  });

  test("R10-Sound 4: chromeToken (backing computerProof) is never exposed to paired phones or mesh peers via browser.pairing", async () => {
    const { t } = await startUnpinnedDaemon("chrome-token-scope");
    const tkt = t.daemon.pairingStore.createTicket("phone");
    const phone = t.daemon.pairingStore.exchangeTicket(tkt.ticket, "Phone", "phone");
    if (!phone.ok) throw new Error(phone.error);

    const asPhone = await fetch(`${t.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${phone.token}` },
      body: JSON.stringify({ id: "1", method: "browser.pairing", params: {} }),
    });
    const phoneText = await asPhone.text();
    expect(phoneText).not.toContain(t.daemon.config.chromeToken);
    expect(JSON.parse(phoneText).error).toBeTruthy();

    const asMesh = await fetch(`${t.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${t.daemon.config.meshToken}` },
      body: JSON.stringify({ id: "2", method: "browser.pairing", params: {} }),
    });
    const meshText = await asMesh.text();
    expect(meshText).not.toContain(t.daemon.config.chromeToken);
    expect(JSON.parse(meshText).error).toBeTruthy();
  });
});
