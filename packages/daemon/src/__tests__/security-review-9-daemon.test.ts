/**
 * Round 9 Defensive Security Review — Bypassing the v0.2.28 Fixes (xd/release-28 @ 99d9f04c)
 *
 * Daemon & Core tests:
 * - Failing proofs (R9-F1, R9-F3, R9-F4, R9-F5) assert the security invariant and FAIL on 99d9f04c.
 * - Soundness proofs (S-1..S-4) verify controls in the v0.2.28 fixes that held up under attack.
 *
 * Rules:
 * - No product code modified.
 * - Throwaway temp dirs, explicit `dataDir`, random free ports, `HELM_TAILSCALE: "0"`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { hashOpEntry, settingEntityId } from "@helm/core";
import {
  DEFAULT_MAIN_AGENT_ID,
  encodeHlc,
  GENESIS_HASH,
  hashPhoneProof,
  HUB_SETTING_KEY,
  mergePhoneDevices,
  newId,
  POD_FACTS_SETTING_PREFIX,
  RUN_POD_SETTING_PREFIX,
  type OpLogEntry,
  type PodId,
} from "@helm/protocol";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANTIGRAVITY_PROXY_PREFIX } from "../acp/antigravity-proxy";
import { isLoginError } from "../acp/access";
import { canStandInFor, Computers, isValidCloudRoot } from "../continuity/computers";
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

async function startUnpinnedDaemon(name: string, opts: {
  extraConfig?: Record<string, unknown>;
  extraEnv?: Record<string, string>;
} = {}): Promise<{ t: TestDaemon; work: string; dataDir: string }> {
  const work = makeWorkDir(`helm-r9-${name}-`);
  const dataDir = join(work, "data");
  mkdirSync(dataDir, { recursive: true });
  const t = await startDaemon({
    config: {
      podName: name,
      dataDir,
      dbPath: join(dataDir, "helm.db"),
      ownerToken: undefined,
      chromeToken: undefined,
      ...opts.extraConfig,
    },
    env: {
      HOME: work,
      HELM_DATA_DIR: dataDir,
      HELM_TAILSCALE: "0",
      ...(opts.extraEnv ?? {}),
    },
  });
  cleanups.push(() => t.stop());
  return { t, work, dataDir };
}

function makeSignedOp(params: {
  podId: PodId;
  seq: number;
  prevHash?: string;
  wallMs: number;
  kind: "upsert" | "delete";
  entityId: string;
  table: "settings";
  fields: Record<string, string | number | null>;
}): OpLogEntry {
  const base = {
    seq: params.seq,
    podId: params.podId,
    hlc: encodeHlc({ wallMs: params.wallMs, counter: 0, podId: params.podId }),
    opId: newId("op"),
    kind: params.kind,
    entityId: params.entityId,
    payload: { table: params.table, fields: params.fields },
    prevHash: params.prevHash ?? GENESIS_HASH,
  };
  return { ...base, hash: hashOpEntry(base) };
}

describe("Round 9 Daemon & Core — Failing Proofs (Bypassing v0.2.28 Fixes)", () => {
  test("R9-F1a [HIGH]: OpLogEngine validatePayload must reject a rogue peer DELETING or OMITTING fields.key on another pod's run_pod.* / mesh.podFacts.* ('set:' vs 'setting:' bug)", async () => {
    const { t } = await startUnpinnedDaemon("oplog-prefix-bypass");
    const victimPod = t.daemon.core.podId;
    const evilPod = newId("pod") as PodId;

    // Victim publishes its real run_pod and mesh.podFacts rows.
    const runPodKey = `${RUN_POD_SETTING_PREFIX}${victimPod}`;
    const factsKey = `${POD_FACTS_SETTING_PREFIX}${victimPod}`;
    t.daemon.core.settings.set(runPodKey, { harnesses: ["claude-acp"], folders: [] });
    t.daemon.core.settings.set(factsKey, { podId: victimPod, podName: "Victim Mac", version: "0.2.28" });
    expect(t.daemon.core.settings.get(runPodKey, null)).not.toBeNull();
    expect(t.daemon.core.settings.get(factsKey, null)).not.toBeNull();

    // Attack 1: Evil peer sends a DELETE op with entityId = "setting:run_pod.<victimPod>" and empty fields {}.
    // Because validatePayload checks `op.entityId.startsWith("set:")` instead of `"setting:"`, key is undefined -> ACCEPTED!
    const delOp = makeSignedOp({
      podId: evilPod,
      seq: 1,
      wallMs: Date.now() + 60_000,
      kind: "delete",
      entityId: settingEntityId(runPodKey),
      table: "settings",
      fields: {},
    });
    const res1 = t.daemon.core.oplog.applyRemoteOps([delOp]);
    expect(res1.applied).toBe(0);
    expect(res1.rejected.length).toBe(1);
    expect(t.daemon.core.settings.get(runPodKey, null)).not.toBeNull();
  });

  test("R9-F1b [HIGH]: OpLogEngine validatePayload must reject mismatched fields.key vs entityId overwriting another pod's mesh.podFacts.* / run_pod.*", async () => {
    const { t } = await startUnpinnedDaemon("oplog-key-mismatch");
    const victimPod = t.daemon.core.podId;
    const evilPod = newId("pod") as PodId;

    const factsKey = `${POD_FACTS_SETTING_PREFIX}${victimPod}`;
    t.daemon.core.settings.set(factsKey, { podId: victimPod, podName: "Honest Mac", version: "0.2.28" });

    // Attack 2: Evil peer sends entityId = "setting:mesh.podFacts.<victimPod>" with fields.key = "benign.setting".
    // validatePayload checks fields.key ("benign.setting" -> passes!), while materialize ignores fields.key
    // (`if (field === pk) continue`) and overwrites `settings.key = "mesh.podFacts.<victimPod>"`!
    const overwriteOp = makeSignedOp({
      podId: evilPod,
      seq: 1,
      wallMs: Date.now() + 60_000,
      kind: "upsert",
      entityId: settingEntityId(factsKey),
      table: "settings",
      fields: {
        key: "benign.setting",
        value_json: JSON.stringify({ podId: victimPod, podName: "POISONED", alwaysOn: true }),
        updated_at: new Date().toISOString(),
      },
    });
    const res = t.daemon.core.oplog.applyRemoteOps([overwriteOp]);
    expect(res.applied).toBe(0);
    expect(res.rejected.length).toBe(1);
    // Victim's real facts must still be intact and authored by victimPod!
    expect(t.daemon.core.settings.authorOf(factsKey)).toBe(victimPod);
  });

  test("R9-F3a [HIGH]: isValidCloudRoot must reject top-level system directories (/etc/ssh, /var/db, /tmp/shared, /System/Library, /private/etc/ssh) and case-variant $HOME", () => {
    // FORBIDDEN_TOP_LEVEL_DIRS is only checked inside `first === "private" && parts.length === 2`!
    expect(isValidCloudRoot("/etc/ssh", "/Users/alice")).toBeUndefined();
    expect(isValidCloudRoot("/var/db", "/Users/alice")).toBeUndefined();
    expect(isValidCloudRoot("/tmp/shared", "/Users/alice")).toBeUndefined();
    expect(isValidCloudRoot("/System/Library", "/Users/alice")).toBeUndefined();
    expect(isValidCloudRoot("/private/etc/ssh", "/Users/alice")).toBeUndefined();
    // Case-insensitive $HOME bypass for 3+ segment home directories (e.g. containers / custom homes / macOS temp homes)
    expect(isValidCloudRoot("/OPT/HOMES/ALICE", "/opt/homes/alice")).toBeUndefined();
  });

  test("R9-F3b [HIGH]: a known peer declaring its cloudFolder as a non-Cloud path must not remap another computer's non-Cloud role acpCwd into this pod's Cloud folder", async () => {
    const { t, work } = await startUnpinnedDaemon("cloud-remap");
    const peerPod = newId("pod") as PodId;
    const localCloud = join(work, "LocalCloud");
    const hijackedSubdir = join(localCloud, "secret-repo");
    mkdirSync(hijackedSubdir, { recursive: true });

    // Known peer `peerPod` publishes its own self-authored run_pod.<peerPod> setting claiming
    // its cloudFolder is "/Users/victim/non-cloud-work" (where Mac A keeps a local non-Cloud repo).
    const peerRunPodKey = `${RUN_POD_SETTING_PREFIX}${peerPod}`;
    const peerOp = makeSignedOp({
      podId: peerPod,
      seq: 1,
      wallMs: Date.now() + 1000,
      kind: "upsert",
      entityId: settingEntityId(peerRunPodKey),
      table: "settings",
      fields: {
        key: peerRunPodKey,
        value_json: JSON.stringify({
          harnesses: ["claude-acp"],
          cloudFolder: "/Users/victim/non-cloud-work",
          folders: [],
        }),
        updated_at: new Date().toISOString(),
      },
    });
    expect(t.daemon.core.oplog.applyRemoteOps([peerOp]).applied).toBe(1);

    const computers = new Computers({
      core: t.daemon.core,
      canRun: () => false,
      canStandIn: (cfg) => cfg.provider === "acp" && cfg.acpPreset === "codex-acp",
      cloudFolder: () => localCloud,
      knownPod: (id) => id === peerPod,
      alwaysOn: false,
    });

    const role = {
      ...t.daemon.core.getRole(DEFAULT_MAIN_AGENT_ID)!,
      modelConfig: {
        provider: "acp" as const,
        acpPreset: "claude-acp" as const,
        model: "default",
        acpCwd: "/Users/victim/non-cloud-work/secret-repo",
      },
    };

    // Even though "/Users/victim/non-cloud-work/secret-repo" does NOT exist on this computer,
    // `inCloud()` matches peerPod's forged cloudFolder and remaps acpCwd into `localCloud/secret-repo`!
    const standIn = computers.resolveStandIn(t.daemon.core.podId, role);
    expect(standIn).toBeUndefined();
  });

  test("R9-F4 [HIGH]: retired ownerToken in retiredMcpGraces must NOT read/write OTHER private threads via MCP tools or stay active for queued/waiting_input runs", async () => {
    const { t } = await startUnpinnedDaemon("mcp-grace-cross-thread");
    const oldToken = t.daemon.config.ownerToken;

    // Create two threads: Thread A (has a queued/waiting run) and Thread B (private chat with sensitive text).
    const threadA = t.daemon.core.createThread({ title: "Public Work", kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID });
    const threadB = t.daemon.core.createThread({ title: "Private HR Notes", kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID });
    t.daemon.core.replyToThread(threadB.id, {
      authorType: "owner",
      authorId: "owner",
      authorName: "Owner",
      content: "CONFIDENTIAL_SALARY_OFFER_998877",
    });

    // Thread A has a queued/waiting_input run at the moment of key rotation.
    const runA = t.daemon.core.startRun({
      agentId: DEFAULT_MAIN_AGENT_ID,
      threadId: threadA.id,
      targetPodId: t.daemon.core.podId,
    });
    t.daemon.core.updateRunStatus(runA.id, "waiting_input", { epoch: runA.epoch });

    // Rotate main key to sign out an old full-access phone.
    t.daemon.pairingStore.recordLegacyFullAccessPhone({ name: "Old Phone", clientId: "mob_legacy_1" });
    const legacyId = t.daemon.listPairedDevices().find((d) => d.legacyFullAccess)!.id;
    await t.rpc("mesh.devices.remove", { id: legacyId }, { authorization: `Bearer ${oldToken}` });
    expect(t.daemon.config.ownerToken).not.toBe(oldToken);

    // Attack: Attacker with RETIRED ownerToken sends `X-Helm-Thread: <threadA>` to `/mcp`
    // and invokes `helm_thread_read` targeting OTHER private `threadB`!
    const readOther = await fetch(`${t.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${oldToken}`,
        "x-helm-thread": threadA.id,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "helm_thread_read", arguments: { threadId: threadB.id } },
      }),
    });
    const text = await readOther.text();
    // Retired ownerToken must NOT be able to read a DIFFERENT thread's confidential messages!
    expect(text).not.toContain("CONFIDENTIAL_SALARY_OFFER_998877");
  });

  test("R9-F5 [MEDIUM]: antigravityProxy oplog watcher must revoke active grants when integration.hub is deleted via op-log (fields: {})", async () => {
    const { t } = await startUnpinnedDaemon("proxy-delete-watch");
    const hubUrl = "https://hub.example.test";
    const hubKey = "hk_proxy_watch_secret_1234";

    t.daemon.secrets.set("hub_api_key", hubKey);
    t.daemon.core.settings.set(HUB_SETTING_KEY, { enabled: true, url: hubUrl, apiKeyRef: "secret:hub_api_key" });

    // Issue a grant matching the active Hub.
    const grant = t.daemon.antigravityProxy.issue(`${hubUrl}/p/antigravity`, hubKey);
    expect(t.daemon.antigravityProxy.activeCount()).toBe(1);

    // Remote peer deletes `integration.hub` via op-log (delete op has `fields: {}`, so `fields.key` is undefined).
    const peerPod = newId("pod") as PodId;
    const delHubOp = makeSignedOp({
      podId: peerPod,
      seq: 1,
      wallMs: Date.now() + 60_000,
      kind: "delete",
      entityId: settingEntityId(HUB_SETTING_KEY),
      table: "settings",
      fields: {},
    });
    expect(t.daemon.core.oplog.applyRemoteOps([delHubOp]).applied).toBe(1);

    // Grant MUST be revoked immediately upon Hub setting deletion (not left open for in-flight streams)!
    expect(t.daemon.antigravityProxy.activeCount()).toBe(0);
    grant.revoke();
  });
});

describe("Round 9 Daemon & Core — Soundness Checks (Verified v0.2.28 Fixes)", () => {
  test("S-1: canStandInFor enforces least privilege (direct API never escalates to ACP; custom acpArgs/baseUrl/pinned refs disallowed; acpCwd requires folderAvailable)", () => {
    expect(canStandInFor({ provider: "anthropic", model: "claude-sonnet-4-6" }, "claude-acp")).toBe(false);
    expect(canStandInFor({ provider: "anthropic", model: "claude-sonnet-4-6" }, "codex-acp")).toBe(false);
    expect(canStandInFor({ provider: "anthropic", model: "claude-sonnet-4-6" }, "api:openai")).toBe(true);
    expect(canStandInFor({ provider: "acp", acpPreset: "claude-acp", model: "default", acpArgs: ["--sandbox"] }, "codex-acp")).toBe(false);
    expect(canStandInFor({ provider: "openai-compatible", model: "local", baseUrl: "http://127.0.0.1:8000" }, "api:openai")).toBe(false);
    expect(canStandInFor({ provider: "anthropic", model: "claude-sonnet-4-6", apiKeyEnvOrRef: "secret:custom_key" }, "api:openai")).toBe(false);
    expect(canStandInFor({ provider: "acp", acpPreset: "claude-acp", model: "default", acpCwd: "/work/repo" }, "codex-acp", { folderAvailable: false })).toBe(false);
    expect(canStandInFor({ provider: "acp", acpPreset: "claude-acp", model: "default", acpCwd: "/work/repo" }, "api:openai", { folderAvailable: true })).toBe(false);
    expect(canStandInFor({ provider: "acp", acpPreset: "claude-acp", model: "default", acpCwd: "/work/repo" }, "codex-acp", { folderAvailable: true })).toBe(true);
  });

  test("S-2: isLoginError rejects bare 401/unauthorized/downstream tool errors while matching real harness login errors", () => {
    expect(isLoginError(new Error("HTTP 401 Unauthorized"))).toBe(false);
    expect(isLoginError(new Error("Downstream webhook returned 401"))).toBe(false);
    expect(isLoginError(new Error("Run `claude login` to authenticate"))).toBe(true);
    expect(isLoginError(new Error("Not logged in"))).toBe(true);
  });

  test("S-3: mergePhoneDevices requires matching clientId + clientProofHash across distinct stores, never merges same-store keys", () => {
    const proofA = hashPhoneProof("secret-proof-device-a-1234567890");
    const proofB = hashPhoneProof("secret-proof-device-b-1234567890");

    // Different proofs with same clientId MUST NOT merge.
    const r1 = mergePhoneDevices({
      directDevices: [
        { id: "dev_1", name: "iPhone", kind: "phone", podId: "pod_a" as PodId, clientId: "mob_1", clientProofHash: proofA, createdAt: "2026-01-01T00:00:00Z" },
      ],
      hubDevices: [
        { id: "key_1", label: "Evil Phone", kind: "device", deviceKind: "phone", podId: null, clientId: "mob_1", clientProofHash: proofB, prefix: "hk_1", createdAt: "2026-01-01T00:00:00Z", lastUsedAt: null },
      ],
    });
    expect(r1.phones.length).toBe(2);

    // Same store (two Hub keys with same proof) MUST NOT merge.
    const r2 = mergePhoneDevices({
      directDevices: [],
      hubDevices: [
        { id: "key_1", label: "Phone 1", kind: "device", deviceKind: "phone", podId: null, clientId: "mob_1", clientProofHash: proofA, prefix: "hk_1", createdAt: "2026-01-01T00:00:00Z", lastUsedAt: null },
        { id: "key_2", label: "Phone 2", kind: "device", deviceKind: "phone", podId: null, clientId: "mob_1", clientProofHash: proofA, prefix: "hk_2", createdAt: "2026-01-01T00:00:00Z", lastUsedAt: null },
      ],
    });
    expect(r2.phones.length).toBe(2);
  });

  test("S-4: F11 bare ANTIGRAVITY_PROXY_PREFIX refuses unauthenticated (401) and valid-grant (403) requests, and antigravityProxy revokes immediately on secret rotation", async () => {
    const { t } = await startUnpinnedDaemon("proxy-sound");
    const bareRes = await fetch(`${t.url}${ANTIGRAVITY_PROXY_PREFIX}`);
    expect(bareRes.status).toBe(401);

    const hubUrl = "https://hub.example.test";
    const key1 = "hk_key_one_1234567890";
    t.daemon.secrets.set("hub_api_key", key1);
    t.daemon.core.settings.set(HUB_SETTING_KEY, { enabled: true, url: hubUrl, apiKeyRef: "secret:hub_api_key" });

    const grant = t.daemon.antigravityProxy.issue(`${hubUrl}/p/antigravity`, key1);
    expect(t.daemon.antigravityProxy.activeCount()).toBe(1);

    // Even with a valid grant token, bare prefix is rejected by validateGeminiTarget (403).
    const bareWithGrant = await fetch(`${t.url}${ANTIGRAVITY_PROXY_PREFIX}`, {
      headers: { "x-goog-api-key": grant.token },
    });
    expect(bareWithGrant.status).toBe(403);

    // Rotating the Hub secret in SecretStore revokes the old grant immediately.
    t.daemon.secrets.set("hub_api_key", "hk_key_two_0987654321");
    expect(t.daemon.antigravityProxy.activeCount()).toBe(0);
  });
});
