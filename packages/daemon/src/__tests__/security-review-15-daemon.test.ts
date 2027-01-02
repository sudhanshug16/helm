/**
 * Round 15 Defensive Security Review — Daemon, Core & Hub (`xd/phone-feel` @ 2985cefc)
 *
 * Covers:
 * - Area 1 (server-side): own-computer `/api/attachments` & `/api/files/content` auth + Hub cross-user attachment isolation.
 * - Area 3: EVERY secret kind redaction knows cut at EVERY position across the 6,000-character preview boundary (`substr(content, 1, 6000)` -> `formatLastMessage`).
 * - Area 4: names without control characters synced from an older computer (op-log compatibility + `syncTaskThreadTitles` loop check).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
  const work = makeWorkDir(`helm-r15-${name}-`);
  const dataDir = join(work, "data");
  mkdirSync(dataDir, { recursive: true });
  const t = await startDaemon({
    config: { podName: name, dataDir, dbPath: join(dataDir, "helm.db"), ownerToken: undefined, chromeToken: undefined },
    env: { HOME: work, HELM_DATA_DIR: dataDir, HELM_TAILSCALE: "0" },
  });
  cleanups.push(() => t.stop());
  return t;
}

describe("Round 15 Daemon & Core — Failing Security Proofs (Areas 3 & 4)", () => {
  test("R15-F3a [MEDIUM/HIGH]: secrets cut at the 6,000-char lastMessage boundary (URL user:pass before @, helm_ token, hp_/hmt_ tokens, pk_live_/npm_/pypi_/pat_, unquoted YAML password:) must NOT leak in threads.list", async () => {
    const t = await startTestPod("cut-6000");

    // Helper: place `secret` so SQL `substr(content, 1, 6000)` cuts it at `keepChars` chars,
    // preceded by spaces so `stripMarkdown` collapses the prefix and the cut secret lands right in `lastMessage.text` (first 140 chars)!
    const previewAtCut = (secret: string, keepChars: number): string => {
      const padLen = 6000 - keepChars;
      const content = " ".repeat(padLen) + secret;
      const thread = t.daemon.core.createThread({ title: "Cut test", kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID });
      t.daemon.core.replyToThread(thread.id, {
        authorType: "owner",
        authorId: "owner",
        authorName: "Owner",
        content,
      });
      const row = t.daemon.core.listThreads({ status: "active", limit: 200 }).items.find((x) => x.id === thread.id);
      return row?.lastMessage?.text ?? "";
    };

    const leaks: string[] = [];

    // 1. URL with embedded credentials `https://alice:SUPERSECRET_PASS@internal.corp/api` cut BEFORE `@`!
    const urlCredSecret = "https://alice:SUPERSECRET_PASS99@internal.corp/api";
    const urlCredPreview = previewAtCut(urlCredSecret, "https://alice:SUPERSECRET_PA".length);
    if (urlCredPreview.includes("SUPERSECRET")) leaks.push(`URL user:pass before @: ${urlCredPreview}`);

    // 2. Helm owner/pod token `helm_AbCdEf99` cut after 7 random chars (below `diag-log.ts`'s `{8,}` and missing from `TRUNCATED_TAIL_RULES`)!
    const helmTokPreview = previewAtCut("helm_AbCdEf99ZzYyXxWw", "helm_AbCdEf9".length);
    if (helmTokPreview.includes("AbCdEf9")) leaks.push(`helm_ truncated at 7 chars: ${helmTokPreview}`);

    // 3. Helm's own phone token `hp_...` and mesh token `hmt_...` (leaked both UNCUT and CUT at 6,000 chars!)
    const hpPreview = previewAtCut("hp_9a8b7c6d5e4f3a2b1c0d9e8f", 20);
    if (hpPreview.includes("9a8b7c6d")) leaks.push(`hp_ phone token: ${hpPreview}`);
    const hmtPreview = previewAtCut("hmt_11223344556677889900aabb", 20);
    if (hmtPreview.includes("11223344")) leaks.push(`hmt_ mesh token: ${hmtPreview}`);

    // 4. Keys in `redactText` / `TRUNCATED_TAIL_RULES` that are missing from `redactDiagText` (called by `redactChatDebugText`!):
    const pkLivePreview = previewAtCut("pk_live_SECRETSTRIPE999999 done", "pk_live_SECRETSTRIPE999999 done".length);
    if (pkLivePreview.includes("SECRETSTRIPE")) leaks.push(`pk_live_ before trailing text: ${pkLivePreview}`);
    const npmPreview = previewAtCut("npm_SECRETNPMTOKEN999999 done", "npm_SECRETNPMTOKEN999999 done".length);
    if (npmPreview.includes("SECRETNPMTOKEN")) leaks.push(`npm_ before trailing text: ${npmPreview}`);

    expect(leaks).toEqual([]);
  });

  test("R15-F3b [MEDIUM]: sweep every secret kind known to redactText/redactChatDebugText across EVERY cut position (from 6 chars after prefix to full length)", () => {
    const cases: { name: string; secret: string; prefixLen: number; marker: string }[] = [
      { name: "Bearer", secret: "Bearer SECRETBEARER1234567890", prefixLen: 7, marker: "SECRET" },
      { name: "Basic", secret: "Basic U0VDUkVUU0VDUkVU", prefixLen: 6, marker: "U0VDUk" },
      { name: "JWT", secret: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTRUNSRVQxMjM0In0.SIG999999", prefixLen: 21, marker: "eyJzdW" },
      { name: "sk-ant-", secret: "sk-ant-api03-SECRETANTHROPIC123456", prefixLen: 13, marker: "SECRET" },
      { name: "hk_", secret: "hk_SECRETHUBKEY1234567890", prefixLen: 3, marker: "SECRET" },
      { name: "hka_", secret: "hka_SECRETADMINKEY1234567890", prefixLen: 4, marker: "SECRET" },
      { name: "ghp_", secret: "ghp_" + "SECRETGITHUB1234567890", prefixLen: 4, marker: "SECRET" },
      { name: "github_pat_", secret: "github_pat_SECRETGITHUBPAT123456", prefixLen: 11, marker: "SECRET" },
      { name: "xoxb-", secret: "xoxb-" + "1234567890-SECRETSLACKTOKEN", prefixLen: 5, marker: "123456" },
      { name: "AKIA", secret: "AKIA" + "IOSFODNN7EXAMPLE", prefixLen: 4, marker: "IOSFOD" },
      { name: "AIza", secret: "AIzaSySECRETGOOGLEAPIKEY123456", prefixLen: 4, marker: "SySECR" },
      { name: "PEM", secret: "-----BEGIN PRIVATE KEY" + "-----\nMIIEvgIBADANSECRETKEYBODY1234567890\n-----END PRIVATE KEY-----", prefixLen: 28, marker: "MIIEvg" },
      { name: "URL cred", secret: "https://user:SECRETPASSWORD123@db.internal/app", prefixLen: 13, marker: "SECRET" },
      { name: "URL query", secret: "https://api.example/v1?api_key=SECRETQUERYKEY123", prefixLen: 31, marker: "SECRET" },
      { name: "URL hash", secret: "https://app.example/cb#access_token=SECRETHASHTOK123", prefixLen: 36, marker: "SECRET" },
      { name: "JSON password", secret: '{"password": "SECRETPASSVALUE123"}', prefixLen: 14, marker: "SECRET" },
      { name: "YAML password", secret: "password: SECRETYAMLVALUE123 next", prefixLen: 10, marker: "SECRET" },
      { name: "helm_", secret: "helm_AbCdSECRETTOKEN123456", prefixLen: 5, marker: "AbCdSE" },
      { name: "hp_", secret: "hp_9a8b7c6d5e4f3a2b1c0d9e8f", prefixLen: 3, marker: "9a8b7c" },
      { name: "hmt_", secret: "hmt_11223344556677889900aabb", prefixLen: 4, marker: "112233" },
      { name: "glpat-", secret: "glpat-SECRETGITLAB12345678", prefixLen: 6, marker: "SECRET" },
      { name: "pk_live_ + text", secret: "pk_live_SECRETSTRIPE123456 ok", prefixLen: 8, marker: "SECRET" },
      { name: "npm_ + text", secret: "npm_SECRETNPMTOKEN123456 ok", prefixLen: 4, marker: "SECRET" },
      { name: "Cookie", secret: "Cookie: session=SECRETCOOKIE123456", prefixLen: 16, marker: "SECRET" },
    ];

    const failures: string[] = [];
    for (const c of cases) {
      for (let cut = c.prefixLen + c.marker.length; cut <= c.secret.length; cut++) {
        const sliced = c.secret.slice(0, cut);
        const outDebug = redactChatDebugText(sliced);
        const outText = redactText(sliced);
        if (outDebug.includes(c.marker)) {
          failures.push(`redactChatDebugText leaked ${c.name} at cut=${cut}: ${outDebug}`);
          break;
        }
        if (outText.includes(c.marker)) {
          failures.push(`redactText leaked ${c.name} at cut=${cut}: ${outText}`);
          break;
        }
      }
    }
    expect(failures).toEqual([]);
  });

  test("R15-F4 [MEDIUM]: syncTaskThreadTitles() must NOT emit infinite op-log patches on every startup when a synced task title from an older computer contains control chars (or is >194 chars)", async () => {
    const podOld = await startTestPod("legacy-old");
    const podNew = await startTestPod("legacy-new");

    // 1. Simulate a task + task_thread synced from an older computer (pre-cleanName) whose task title still has `\r\n` & ANSI!
    const created = podOld.daemon.core.createTask({ title: "Temp", status: "backlog", priority: "normal" });
    const taskThread = podOld.daemon.core.createThread({
      title: `${created.key}: Temp`,
      kind: "task_thread",
      taskId: created.id,
      roleId: DEFAULT_MAIN_AGENT_ID,
    });
    const dirtyTaskTitle = "Fix login\r\n\x1b[31mbug\x1b[0m";
    // Commit raw ops on podOld (bypassing cleanName, exactly as v0.2.28 / older pods produce)
    podOld.daemon.core.oplog.commit("tasks", created.id, "patch", { title: dirtyTaskTitle });
    podOld.daemon.core.oplog.commit("threads", taskThread.id, "patch", {
      title: `${created.key}: ${dirtyTaskTitle}`,
    });

    // Sync from old computer to new computer via real op-log!
    const opsFromOld = podOld.daemon.core.oplog.exportOpsSince({});
    const applied = podNew.daemon.core.oplog.applyRemoteOps(opsFromOld);
    expect(applied.rejected).toHaveLength(0);
    expect(applied.applied).toBeGreaterThanOrEqual(2);

    // First startup reconciliation cleans the thread title.
    const first = podNew.daemon.core.threads.syncTaskThreadTitles();
    expect(first).toBe(1);
    const opsCountAfterFirst = podNew.daemon.core.oplog.exportOpsSince({}).length;

    // Second call (e.g. next startup of HelmCore, line 343 of core.ts) MUST be a 0-write no-op!
    // BUG: SQL compares `t.title != ('T-' || k.key_num || ': ' || k.title)` against the uncleaned `k.title`,
    // so it matches FOREVER and writes a new replicated op-log patch on EVERY single startup!
    const second = podNew.daemon.core.threads.syncTaskThreadTitles();
    expect(second).toBe(0);
    expect(podNew.daemon.core.oplog.exportOpsSince({}).length).toBe(opsCountAfterFirst);
  });
});

describe("Round 15 Daemon, Core & Hub — Soundness Proofs (Areas 1, 3 & 4)", () => {
  test("R15-Sound 4: own-computer /api/attachments/:id and /api/files/content require auth; Hub isolates attachments across two users", async () => {
    const pod = await startTestPod("att-auth");
    // Upload an attachment as owner
    const form = new FormData();
    form.set("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "secret.png", { type: "image/png" }));
    const upRes = await fetch(`${pod.url}/api/attachments/upload`, {
      method: "POST",
      headers: { authorization: `Bearer ${pod.daemon.config.ownerToken}` },
      body: form,
    });
    expect(upRes.status).toBe(201);
    const { attachment } = await upRes.json() as { attachment: { id: string; url: string } };

    // Unauthenticated request (what a bare `<Image source={{ uri }} />` sends without a token) gets 401!
    const unauthAtt = await fetch(`${pod.url}${attachment.url}`);
    expect(unauthAtt.status).toBe(401);
    const unauthFile = await fetch(`${pod.url}/api/files/content?path=secret.png`);
    expect(unauthFile.status).toBe(401);

    // Hub cross-user attachment isolation: Alice uploads to `namespace=attachments`, Bob cannot read it!
    const hubDir = makeWorkDir("helm-r15-hub-");
    const adminKey = "hka_r15_admin_secret_0001";
    const hub = createHubServer({ dataDir: hubDir, adminKey });
    cleanups.push(() => hub.close());
    const joinUser = async (email: string, name: string): Promise<string> => {
      const createdRes = await hub.app.fetch(
        new Request("http://hub.local/api/admin/users", {
          method: "POST",
          headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
          body: JSON.stringify({ email, name, role: "person" }),
        }),
      );
      expect(createdRes.status).toBe(201);
      const { invite } = await createdRes.json() as { invite: { url: string } };
      const token = parseHubJoinLink(invite.url)!.token;
      const accRes = await hub.app.fetch(
        new Request("http://hub.local/api/invites/accept", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, deviceName: `${name} Mac`, kind: "computer" }),
        }),
      );
      expect(accRes.status).toBe(201);
      const { apiKey } = await accRes.json() as { apiKey: { key: string } };
      return apiKey.key;
    };
    const aliceKey = await joinUser("alice@r15.test", "Alice");
    const bobKey = await joinUser("bob@r15.test", "Bob");

    const payload = Buffer.from("ALICE_PRIVATE_ATTACHMENT_BYTES");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const putRes = await hub.app.fetch(
      new Request(
        `http://hub.local/api/sync/files/content?namespace=attachments&path=${encodeURIComponent("att_alice_01.png")}&expectedVersion=0&sha256=${sha256}`,
        { method: "PUT", headers: { authorization: `Bearer ${aliceKey}` }, body: payload },
      ),
    );
    expect(putRes.status).toBe(200);

    // Bob tries to read Alice's attachment by exact path -> must be 404!
    const bobGet = await hub.app.fetch(
      new Request(
        `http://hub.local/api/sync/files/content?namespace=attachments&path=${encodeURIComponent("att_alice_01.png")}`,
        { headers: { authorization: `Bearer ${bobKey}` } },
      ),
    );
    expect(bobGet.status).toBe(404);
  });

  test("R15-Sound 5: legacy pod op-log sync with control chars in threads.title, tasks.title, and projects.name is accepted without rejection", async () => {
    const podOld = await startTestPod("old-compat");
    const podNew = await startTestPod("new-compat");
    const proj = podOld.daemon.core.createProject({ name: "CleanProj" });
    const thr = podOld.daemon.core.createThread({ title: "CleanChat", kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID, projectId: proj.id });

    // Inject raw control-char names directly into podOld's op-log (simulating pre-v0.2.29 computer)
    podOld.daemon.core.oplog.commit("projects", proj.id, "patch", { name: "Legacy\r\nProject\x1b[32m" });
    podOld.daemon.core.oplog.commit("threads", thr.id, "patch", { title: "Legacy\r\nChat\u202e" });

    const applied = podNew.daemon.core.oplog.applyRemoteOps(podOld.daemon.core.oplog.exportOpsSince({}));
    expect(applied.rejected).toHaveLength(0);
    expect(applied.applied).toBeGreaterThanOrEqual(4);
    expect(podNew.daemon.core.threads.get(thr.id)?.id).toBe(thr.id);
    expect(podNew.daemon.core.projects.get(proj.id)?.id).toBe(proj.id);
  });
});
