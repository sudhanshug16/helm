/**
 * Round 14 Defensive Security Review — Daemon & Core (`xd/phone-feel` @ 622d4de8)
 *
 * Covers Area 3 (`threads.markUnread`, `threads.rename`, `lastMessage` in `threads.list`)
 * and Area 5 (WebSocket with empty `Origin: ""`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID } from "@helm/protocol";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const work = makeWorkDir(`helm-r14-${name}-`);
  const dataDir = join(work, "data");
  mkdirSync(dataDir, { recursive: true });
  const t = await startDaemon({
    config: { podName: name, dataDir, dbPath: join(dataDir, "helm.db"), ownerToken: undefined, chromeToken: undefined },
    env: { HOME: work, HELM_DATA_DIR: dataDir, HELM_TAILSCALE: "0" },
  });
  cleanups.push(() => t.stop());
  return t;
}

describe("Round 14 Daemon & Core — Failing Security Proofs (Area 3)", () => {
  test("P14-F5a [HIGH]: threads.list lastMessage preview must NOT leak raw PEM private key material when substr(content, 1, 600) cuts off the END footer", async () => {
    const t = await startTestPod("pem-preview");
    const thread = t.daemon.core.createThread({ title: "Cert setup", kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID });
    const fakeKeyBody = "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC9SECRETKEYBODY1234567890";
    // Realistic ~1700-char PEM private key: substr(content, 1, 600) cuts off `-----END PRIVATE KEY-----`!
    const fullPem = [
      "-----BEGIN PRIVATE KEY-----",
      fakeKeyBody,
      ...Array.from({ length: 24 }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"),
      "-----END PRIVATE KEY-----",
    ].join("\n");

    t.daemon.core.replyToThread(thread.id, {
      authorType: "owner",
      authorId: "owner",
      authorName: "Owner",
      content: fullPem,
    });

    const listed = t.daemon.core.listThreads({ status: "active", limit: 20 });
    const row = listed.items.find((x) => x.id === thread.id);
    expect(row?.lastMessage?.text ?? "").not.toContain("SECRETKEYBODY1234567890");
    expect(row?.lastMessage?.text ?? "").not.toContain("MIIEvgIBADAN");
  });

  test("P14-F5b [MEDIUM]: threads.rename must strip/reject raw control characters (CRLF, ANSI escapes, BiDi RLO, NUL)", async () => {
    const t = await startTestPod("rename-ctrl");
    const thread = t.daemon.core.createThread({ title: "Original", kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID });
    const hostileTitle = "Chat\r\n\x1b[31mFAKE\x1b[0m\u202egnp.exe\x00";

    const res = await t.rpc(
      "threads.rename",
      { threadId: thread.id, title: hostileTitle },
      { authorization: `Bearer ${t.daemon.config.ownerToken}` },
    ) as { thread: { title: string } };
    expect(res.thread.title).not.toMatch(/[\x00-\x1f\x7f\u202e]/);
  });
});

describe("Round 14 Daemon & Core — Soundness Proofs (Areas 3 & 5)", () => {
  test("P14-Sound 3: threads.markUnread/rename reject system_internal threads, inline API secrets are redacted in lastMessage, and changes sync via op-log", async () => {
    const podA = await startTestPod("sync-a");
    const podB = await startTestPod("sync-b");

    // 1. system_internal thread is invisible to threads.list and rejected by markUnread & rename.
    const internal = podA.daemon.core.createThread({ title: "Internal", kind: "system_internal", roleId: DEFAULT_MAIN_AGENT_ID });
    podA.daemon.core.replyToThread(internal.id, { authorType: "system", authorId: "sys", authorName: "Sys", content: "INTERNAL_SECRET_DATA" });
    expect(podA.daemon.core.listThreads({ status: "active" }).items.some((x) => x.id === internal.id)).toBe(false);

    const markInternal = await fetch(`${podA.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${podA.daemon.config.ownerToken}` },
      body: JSON.stringify({ id: "1", method: "threads.markUnread", params: { threadId: internal.id } }),
    }).then((r) => r.json() as Promise<{ error?: unknown }>);
    expect(markInternal.error).toBeTruthy();

    const renameInternal = await fetch(`${podA.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${podA.daemon.config.ownerToken}` },
      body: JSON.stringify({ id: "2", method: "threads.rename", params: { threadId: internal.id, title: "Hacked" } }),
    }).then((r) => r.json() as Promise<{ error?: unknown }>);
    expect(renameInternal.error).toBeTruthy();

    // 2. Standard inline API secrets are redacted in lastMessage, and markUnread/rename replicate to podB.
    const visible = podA.daemon.core.createThread({ title: "Ops", kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID });
    podA.daemon.core.replyToThread(visible.id, {
      authorType: "owner",
      authorId: "owner",
      authorName: "Owner",
      content: "Use key sk-ant-api03-SUPERSECRETKEY12345678 and Bearer tok_secret_999999",
    });
    const preview = podA.daemon.core.listThreads({ status: "active" }).items.find((x) => x.id === visible.id)?.lastMessage?.text ?? "";
    expect(preview).not.toContain("SUPERSECRETKEY12345678");
    expect(preview).not.toContain("tok_secret_999999");

    const authA = { authorization: `Bearer ${podA.daemon.config.ownerToken}` };
    await podA.rpc("threads.rename", { threadId: visible.id, title: "Ops Renamed" }, authA);
    await podA.rpc("threads.markUnread", { threadId: visible.id }, authA);
    const ops = podA.daemon.core.oplog.exportOpsSince({});
    podB.daemon.core.oplog.applyRemoteOps(ops);
    const synced = podB.daemon.core.getThread(visible.id);
    expect(synced?.title).toBe("Ops Renamed");
    expect(synced?.unreadCount).toBe(1);
  });

  test("P14-Sound 4: WebSocket with empty Origin still keeps hostile web pages out (403 on evil/null Origin, 401 on empty Origin without token or cross-site Sec-Fetch-Site), while mobile Bearer + empty Origin works", async () => {
    const t = await startTestPod("ws-origin");
    const tkt = t.daemon.pairingStore.createTicket("phone");
    const phone = t.daemon.pairingStore.exchangeTicket(tkt.ticket, "Pixel", "phone");
    if (!phone.ok) throw new Error(phone.error);

    // 1. Evil browser Origin -> 403 Forbidden origin (even with valid token!).
    const evilOrigin = await fetch(`${t.url}/ws/events`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        origin: "https://evil.example",
        authorization: `Bearer ${phone.token}`,
      },
    });
    expect(evilOrigin.status).toBe(403);

    // 2. Sandboxed iframe / file:// Origin: null -> 403 Forbidden origin.
    const nullOrigin = await fetch(`${t.url}/ws/events`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        origin: "null",
        authorization: `Bearer ${phone.token}`,
      },
    });
    expect(nullOrigin.status).toBe(403);

    // 3. Empty Origin: "" WITHOUT a token -> 401 Unauthorized (cannot piggyback tokenless loopback auth!).
    const emptyNoTok = await fetch(`${t.url}/ws/events`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        origin: "",
      },
    });
    expect(emptyNoTok.status).toBe(401);

    // 4. Empty Origin: "" with Sec-Fetch-Site: cross-site and no token -> 401 Unauthorized.
    const emptyCrossSite = await fetch(`${t.url}/ws/events`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        origin: "",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(emptyCrossSite.status).toBe(401);

    // 5. Native mobile app with empty Origin: "" + valid Bearer phone token -> passes auth & Origin gate (attempts upgrade -> 426 on plain HTTP fetch).
    const mobileOk = await fetch(`${t.url}/ws/events`, {
      headers: {
        origin: "",
        authorization: `Bearer ${phone.token}`,
      },
    });
    expect(mobileOk.status).toBe(426);
  });
});
