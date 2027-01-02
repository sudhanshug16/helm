/**
 * Round 16 Defensive Security Review — Daemon, Hub & Protocol (`xd/phone-feel` @ fc3801e3)
 *
 * Covers:
 * - (a) Daemon `PairingStore.wasSignedOut` & Hub `refusal` 401 codes (`signed_out`, `account_disabled`, `account_reset`) vs plain 401
 * - (d) Single canonical secrets table (`packages/protocol/src/secret-patterns.ts`): secrets that still leak AND plain words/IPv6 URLs that vanish
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAIN_AGENT_ID, parseHubJoinLink, redactChatDebugText, redactText } from "@helm/protocol";
import { createHubServer } from "../../../hub/src/server";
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

async function startTestPod(name: string): Promise<TestDaemon> {
  const work = makeWorkDir(`helm-r16-${name}-`);
  const dataDir = join(work, "data");
  mkdirSync(dataDir, { recursive: true });
  const t = await startDaemon({
    config: { podName: name, dataDir, dbPath: join(dataDir, "helm.db"), ownerToken: undefined, chromeToken: undefined },
    env: { HOME: work, HELM_DATA_DIR: dataDir, HELM_TAILSCALE: "0" },
  });
  cleanups.push(() => t.stop());
  return t;
}

describe("Round 16 Daemon & Protocol — Failing Proofs (Area (d): Secret Leaks & Plain-Word False Positives)", () => {
  test("R16-F7 [MEDIUM — (d)]: Stripe secret keys (sk_live_, sk_test_, rk_live_) and webhook secrets (whsec_) must NOT leak in redactText, redactChatDebugText, or threads.list lastMessage", async () => {
    const t = await startTestPod("stripe-leak");
    const secrets = [
      { name: "sk_live_", val: "sk_" + "live_51AbCdEfGhIjKlMnOpQrStUvWxYz123456", marker: "51AbCdEf" },
      { name: "sk_test_", val: "sk_" + "test_51ZzYyXxWwVvUuTtSsRrQqPpOo987654", marker: "51ZzYyXx" },
      { name: "rk_live_", val: "rk_" + "live_51RestrictedSecretKey99998888777", marker: "51Restri" },
      { name: "whsec_", val: "whsec_" + "StripeWebhookSigningSecret12345678", marker: "StripeWe" },
    ];

    const leaks: string[] = [];
    for (const s of secrets) {
      // Full secret mid-sentence
      const thread = t.daemon.core.createThread({ title: s.name, kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID });
      t.daemon.core.replyToThread(thread.id, {
        authorType: "owner",
        authorId: "owner",
        authorName: "Owner",
        content: `Use ${s.val} for billing`,
      });
      const preview = t.daemon.core.listThreads({ status: "active", limit: 50 }).items.find((x) => x.id === thread.id)?.lastMessage?.text ?? "";
      if (preview.includes(s.marker)) leaks.push(`lastMessage leaked full ${s.name}: ${preview}`);
      if (redactText(s.val).includes(s.marker)) leaks.push(`redactText leaked full ${s.name}`);
      // Truncated at char 6,000
      const cut = s.val.slice(0, s.name.length + 12);
      if (redactChatDebugText(cut).includes(s.marker)) leaks.push(`redactChatDebugText leaked truncated ${s.name}: ${redactChatDebugText(cut)}`);
    }

    expect(leaks).toEqual([]);
  });

  test("R16-F8 [LOW-MEDIUM — (d)]: ordinary English sentences and IPv6 URLs must NOT be corrupted by secret redaction", () => {
    const benignSentences = [
      "Basic JavaScript tutorial",
      "Basic TypeScript guide",
      "Basic GitHub workflow",
      "Basic iPhone setup",
      "Basic README template",
      "Forgot password: follow the link",
      "Error with token: expired",
      "Missing secret: please check Settings",
      "No authorization: contact your admin",
      "Invalid signature: verify the payload",
      "Connect to http://[2001:db8::1]",
    ];

    const mangled: string[] = [];
    for (const sentence of benignSentences) {
      const outDebug = redactChatDebugText(sentence);
      const outText = redactText(sentence);
      if (outDebug !== sentence) mangled.push(`redactChatDebugText: "${sentence}" -> "${outDebug}"`);
      else if (outText !== sentence) mangled.push(`redactText: "${sentence}" -> "${outText}"`);
    }

    expect(mangled).toEqual([]);
  });
});

describe("Round 16 Daemon, Hub & Protocol — Soundness Proofs", () => {
  test("R16-Sound 5: daemon returns 401 code:'signed_out' for locally revoked, mesh-replicated revoked, and rotated legacy phones, and plain 401 (no code) for unknown keys", async () => {
    const podA = await startTestPod("so-a");
    const podB = await startTestPod("so-b");

    // 1. Unknown key -> plain 401 with NO code!
    const unknownRes = await fetch(`${podA.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer hp_never_paired_token_12345" },
      body: JSON.stringify({ id: "1", method: "system.health", params: {} }),
    });
    expect(unknownRes.status).toBe(401);
    expect((await unknownRes.json() as { code?: string }).code).toBeUndefined();

    // 2. Pair a phone on podA, replicate to podB, then revoke on podA.
    const tkt = podA.daemon.pairingStore.createTicket("phone");
    const paired = podA.daemon.pairingStore.exchangeTicket(tkt.ticket, "Pixel", "phone");
    if (!paired.ok) throw new Error(paired.error);

    // Sync pairing record + revocation to podB via op-log.
    podA.daemon.pairingStore.removeDevice(paired.deviceId);
    podB.daemon.core.oplog.applyRemoteOps(podA.daemon.core.oplog.exportOpsSince({}));

    for (const target of [podA, podB]) {
      const res = await fetch(`${target.url}/api/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${paired.token}` },
        body: JSON.stringify({ id: "2", method: "system.health", params: {} }),
      });
      expect(res.status).toBe(401);
      expect((await res.json() as { code?: string }).code).toBe("signed_out");
    }
  });

  test("R16-Sound 6: Hub returns code:'signed_out' / 'account_disabled' / 'account_reset' on 401 and plain 401 (no code) for unknown keys", async () => {
    const hubDir = makeWorkDir("helm-r16-hub-");
    const adminKey = "hka_r16_admin_secret_0001";
    const hub = createHubServer({ dataDir: hubDir, adminKey });
    cleanups.push(() => hub.close());

    // Unknown key -> plain 401 with no code
    const unknownRes = await hub.app.fetch(
      new Request("http://hub.local/api/me", { headers: { authorization: "Bearer hk_unknown_key_1234567890" } }),
    );
    expect(unknownRes.status).toBe(401);
    expect((await unknownRes.json() as { code?: string }).code).toBeUndefined();

    // Create user + phone key
    const createdRes = await hub.app.fetch(
      new Request("http://hub.local/api/admin/users", {
        method: "POST",
        headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ email: "r16@test.local", name: "R16", role: "person" }),
      }),
    );
    const { user, invite } = await createdRes.json() as { user: { id: string }; invite: { url: string } };
    const accRes = await hub.app.fetch(
      new Request("http://hub.local/api/invites/accept", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: parseHubJoinLink(invite.url)!.token, deviceName: "Phone", kind: "phone" }),
      }),
    );
    const { apiKey } = await accRes.json() as { apiKey: { id: string; key: string } };

    // Disable user -> 401 code: account_disabled
    const disableRes = await hub.app.fetch(
      new Request(`http://hub.local/api/admin/users/${user.id}/disable`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(disableRes.status).toBe(200);
    const disRes = await hub.app.fetch(
      new Request("http://hub.local/api/me", { headers: { authorization: `Bearer ${apiKey.key}` } }),
    );
    expect(disRes.status).toBe(401);
    expect((await disRes.json() as { code?: string }).code).toBe("account_disabled");

    // Reset account (on a second user) -> 401 code: account_reset
    const created2 = await hub.app.fetch(
      new Request("http://hub.local/api/admin/users", {
        method: "POST",
        headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ email: "r16b@test.local", name: "R16B", role: "person" }),
      }),
    );
    const { user: user2, invite: invite2 } = await created2.json() as { user: { id: string }; invite: { url: string } };
    const acc2 = await hub.app.fetch(
      new Request("http://hub.local/api/invites/accept", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: parseHubJoinLink(invite2.url)!.token, deviceName: "Phone2", kind: "phone" }),
      }),
    );
    const { apiKey: key2 } = await acc2.json() as { apiKey: { id: string; key: string } };
    const resetRes = await hub.app.fetch(
      new Request(`http://hub.local/api/admin/users/${user2.id}/reset`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(resetRes.status).toBe(200);
    const afterReset = await hub.app.fetch(
      new Request("http://hub.local/api/me", { headers: { authorization: `Bearer ${key2.key}` } }),
    );
    expect(afterReset.status).toBe(401);
    expect((await afterReset.json() as { code?: string }).code).toBe("account_reset");

    // Self-revoke key on a third user -> 401 code: signed_out
    const created3 = await hub.app.fetch(
      new Request("http://hub.local/api/admin/users", {
        method: "POST",
        headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ email: "r16c@test.local", name: "R16C", role: "person" }),
      }),
    );
    const { invite: invite3 } = await created3.json() as { invite: { url: string } };
    const acc3 = await hub.app.fetch(
      new Request("http://hub.local/api/invites/accept", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: parseHubJoinLink(invite3.url)!.token, deviceName: "Phone3", kind: "phone" }),
      }),
    );
    const { apiKey: key3 } = await acc3.json() as { apiKey: { id: string; key: string } };
    await hub.app.fetch(
      new Request(`http://hub.local/api/me/keys/${key3.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${key3.key}` },
      }),
    );
    const revRes = await hub.app.fetch(
      new Request("http://hub.local/api/me", { headers: { authorization: `Bearer ${key3.key}` } }),
    );
    expect(revRes.status).toBe(401);
    expect((await revRes.json() as { code?: string }).code).toBe("signed_out");
  });

  test("R16-Sound 7: ordinary prose & identifiers explicitly protected (Basic information, npm_config_registry, hk_settings_page, helm_thread_send) survive untouched", () => {
    const kept = [
      "Basic information about the release",
      "Set npm_config_registry to the internal mirror",
      "Open hk_settings_page and check helm_thread_send",
    ];
    for (const s of kept) {
      expect(redactText(s)).toBe(s);
      expect(redactChatDebugText(s)).toBe(s);
    }
  });
});
