/**
 * Round 10 Defensive Security Review — Short Pre-Release Verification on 4d0ed0f3 (xd/release-28)
 *
 * Hub tests covering `computerProof` (4d0ed0f3) and R9-F2 (bb24e918):
 * - Failing proofs R10-F2a/b: `proof_hash` overwrite by shared-key peer and sticky `proof_hash` after revocation.
 * - Soundness proof R10-Sound 1: other-key takeover, guessed/replayed proof, pre-proof v0.2.27 row, phone key
 *   with exact proof, cross-user isolation, and zero proof/hash leakage in responses & audit logs.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { computerProof } from "@helm/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueApiKey } from "../auth";
import { createHubServer, type HubServer } from "../server";
import { call } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function makeHub(): HubServer {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-r10-hub-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const hub = createHubServer({
    dataDir,
    publicUrl: "https://hub.test",
    env: {},
    log: () => {},
  });
  cleanups.push(() => hub.close());
  return hub;
}

describe("Round 10 Hub — Failing Proofs (computerProof edge cases)", () => {
  test("R10-F2a [LOW-MEDIUM]: a second computer sharing an old key must NOT overwrite Air's stored proof_hash to lock Air out when Air signs in with its own new key", async () => {
    const hub = makeHub();
    const user = hub.store.createUser({
      email: "shared@example.com",
      name: "Shared",
      role: "member",
      allowedProviders: [],
      monthlyTokenLimit: null,
    });
    const shared = issueApiKey(hub.store, user.id, "Shared Legacy Key", "device");
    const ownAir = issueApiKey(hub.store, user.id, "MacBook Air", "device");

    const airPodId = "pod_air_1";
    const airProof = computerProof(airPodId, "real-air-chrome-token-secret");
    const studioFakeProof = computerProof(airPodId, "attacker-studio-fake-secret");

    // 1. Real Air announces first under the shared key with its genuine computerProof.
    const r1 = await call(hub, "POST", "/api/mesh/announce", {
      key: shared.key,
      body: { podId: airPodId, podName: "MacBook Air", advertiseUrl: "", computerProof: airProof },
    });
    expect(r1.status).toBe(200);

    // 2. Dishonest/buggy Studio (also holding `shared`) announces `airPodId` with `studioFakeProof`.
    const r2 = await call(hub, "POST", "/api/mesh/announce", {
      key: shared.key,
      body: { podId: airPodId, podName: "MacBook Air", advertiseUrl: "", computerProof: studioFakeProof },
    });
    expect(r2.status).toBe(200);

    // 3. Real Air now signs in with its own new key + genuine `airProof` — MUST NOT be locked out!
    const r3 = await call(hub, "POST", "/api/mesh/announce", {
      key: ownAir.key,
      body: { podId: airPodId, podName: "MacBook Air", advertiseUrl: "", computerProof: airProof },
    });
    expect(r3.status).toBe(200);
  });
});

describe("Round 10 Hub — Soundness Proofs (computerProof & R9-F2)", () => {
  test("R10-Sound 1b: revoking a computer's key clears its peer row and old proof_hash so a stolen machine cannot replay oldProof", async () => {
    const hub = makeHub();
    const user = hub.store.createUser({
      email: "revoke@example.com",
      name: "Revoke",
      role: "member",
      allowedProviders: [],
      monthlyTokenLimit: null,
    });
    const oldCompKey = issueApiKey(hub.store, user.id, "Old Laptop", "device");
    const newCompKey = issueApiKey(hub.store, user.id, "Restored Laptop (v0.2.27)", "device");
    const stolenToolKey = issueApiKey(hub.store, user.id, "Other Tool Key", "device");

    const podId = "pod_laptop_revoked";
    const oldProof = computerProof(podId, "old-stolen-chrome-token");

    // 1. Old laptop registers with oldCompKey + oldProof.
    expect(
      (await call(hub, "POST", "/api/mesh/announce", {
        key: oldCompKey.key,
        body: { podId, podName: "Laptop", advertiseUrl: "", computerProof: oldProof },
      })).status,
    ).toBe(200);

    // 2. Owner signs out oldCompKey; a v0.2.27 replacement reclaims podId WITHOUT sending computerProof.
    expect((await call(hub, "DELETE", `/api/me/keys/${oldCompKey.record.id}`, { key: newCompKey.key })).status).toBe(200);
    expect(
      (await call(hub, "POST", "/api/mesh/announce", {
        key: newCompKey.key,
        body: { podId, podName: "Restored Laptop", advertiseUrl: "" },
      })).status,
    ).toBe(200);

    // 3. Stolen old laptop replays oldProof with another non-phone key -> rejected (old proof_hash cleared on revocation!).
    const replay = await call(hub, "POST", "/api/mesh/announce", {
      key: stolenToolKey.key,
      body: { podId, podName: "Stolen", advertiseUrl: "", computerProof: oldProof },
    });
    expect(replay.status).toBe(403);
  });

  test("R10-Sound 1: computerProof blocks other keys, guessed/replayed proofs, pre-proof rows, phone keys even with exact proof, cross-user replay, and leaks nothing in answers/audit", async () => {
    const hub = makeHub();
    const alice = hub.store.createUser({ email: "alice@example.com", name: "Alice", role: "member", allowedProviders: [], monthlyTokenLimit: null });
    const bob = hub.store.createUser({ email: "bob@example.com", name: "Bob", role: "member", allowedProviders: [], monthlyTokenLimit: null });

    const aliceComp = issueApiKey(hub.store, alice.id, "Alice Mac", "device");
    const aliceOther = issueApiKey(hub.store, alice.id, "Alice Tool", "device");
    const alicePhone = issueApiKey(hub.store, alice.id, "Alice iPhone", "device", { deviceKind: "phone" });
    const bobComp = issueApiKey(hub.store, bob.id, "Bob Mac", "device");

    const podPreProof = "pod_alice_v27";
    const podWithProof = "pod_alice_v28";
    const realProof = computerProof(podWithProof, "alice-secret-chrome-token-xyz");
    const otherPodProof = computerProof("pod_other", "alice-secret-chrome-token-xyz");

    // 1. Pre-proof row (v0.2.27, proof_hash IS NULL): another active key CANNOT take it with or without a proof.
    expect((await call(hub, "POST", "/api/mesh/announce", { key: aliceComp.key, body: { podId: podPreProof, podName: "Old Mac", advertiseUrl: "" } })).status).toBe(200);
    expect(
      (await call(hub, "POST", "/api/mesh/announce", {
        key: aliceOther.key,
        body: { podId: podPreProof, podName: "Evil", advertiseUrl: "", computerProof: realProof },
      })).status,
    ).toBe(403);

    // 2. Row with stored proof: another key fails with no proof, guessed proof, or proof from another podId.
    const annOk = await call(hub, "POST", "/api/mesh/announce", {
      key: aliceComp.key,
      body: { podId: podWithProof, podName: "Alice Mac", advertiseUrl: "", computerProof: realProof },
    });
    expect(annOk.status).toBe(200);
    expect(annOk.text).not.toContain(realProof);
    expect(annOk.text).not.toContain("proofHash");
    expect(annOk.text).not.toContain("proof_hash");

    expect((await call(hub, "POST", "/api/mesh/announce", { key: aliceOther.key, body: { podId: podWithProof, podName: "Evil", advertiseUrl: "" } })).status).toBe(403);
    expect((await call(hub, "POST", "/api/mesh/announce", { key: aliceOther.key, body: { podId: podWithProof, podName: "Evil", advertiseUrl: "", computerProof: "a".repeat(64) } })).status).toBe(403);
    expect((await call(hub, "POST", "/api/mesh/announce", { key: aliceOther.key, body: { podId: podWithProof, podName: "Evil", advertiseUrl: "", computerProof: otherPodProof } })).status).toBe(403);

    // 3. Phone key is rejected even if it somehow presents the EXACT valid computerProof!
    expect(
      (await call(hub, "POST", "/api/mesh/announce", {
        key: alicePhone.key,
        body: { podId: podWithProof, podName: "Phone Impostor", advertiseUrl: "", computerProof: realProof },
      })).status,
    ).toBe(403);

    // 4. Cross-user isolation: Bob announcing the exact same podId + realProof never touches Alice's row.
    expect(
      (await call(hub, "POST", "/api/mesh/announce", {
        key: bobComp.key,
        body: { podId: podWithProof, podName: "Bob Copy", advertiseUrl: "", computerProof: realProof },
      })).status,
    ).toBe(200);
    expect(hub.store.syncCloud.getMeshPeer(alice.id, podWithProof)?.keyId).toBe(aliceComp.record.id);

    // 5. Proof and proof_hash never leak in /api/me/keys or /api/me/audit.
    const keysRes = await call(hub, "GET", "/api/me/keys", { key: aliceComp.key });
    const storedHash = hub.store.syncCloud.getMeshPeer(alice.id, podWithProof)!.proofHash!;
    expect(keysRes.text).not.toContain(realProof);
    expect(keysRes.text).not.toContain(storedHash);
    const auditRes = await call(hub, "GET", "/api/me/audit", { key: aliceComp.key });
    expect(auditRes.text).not.toContain(realProof);
    expect(auditRes.text).not.toContain(storedHash);
  });
});
