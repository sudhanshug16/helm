import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import {
  type AppId,
  type ComponentId,
  type PageId,
  type QueryId,
  type ThreadId,
  canonicalAppDoc,
  createBlankApp,
  formatSetupCommand,
  newStudioId,
  parsePhonePairInput,
} from "@helm/protocol";
import type { HubSetupReleasePayload } from "../apps/hub-apps-client";
import { HelmDaemon } from "../server";
import { HTTP_ROUTE_SCOPES, isCallerAllowedForRoute } from "../rpc/access";
import { CompanySetupEngine } from "../apps/company-setup";
import { dispatchTask } from "../triggers/board";

/**
 * Access, route-scope, outside-event taint propagation, card content binding,
 * phone secret protection, and whole-spec company setup consent proofs.
 *
 * Every daemon and core uses an explicit throwaway `dataDir`, `port: 0`, and throwaway `env`.
 */

const cleanupDirs: string[] = [];
const stopFns: (() => Promise<void> | void)[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeFakeEnv(baseDir: string): Record<string, string> {
  const fakeHome = join(baseDir, "home");
  const fakeData = join(fakeHome, ".helm");
  const fakeCloud = join(fakeHome, "Helm", "Cloud");
  mkdirSync(fakeData, { recursive: true, mode: 0o700 });
  mkdirSync(fakeCloud, { recursive: true, mode: 0o700 });
  return {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    HELM_DATA_DIR: fakeData,
    HELM_CLOUD_WORKSPACE_DIR: fakeCloud,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  };
}

async function startTestDaemon(
  opts: {
    dataDir?: string;
    env?: Record<string, string | undefined>;
    allowLoopbackNoAuth?: boolean;
  } = {},
): Promise<{ daemon: HelmDaemon; dataDir: string; env: Record<string, string | undefined>; baseUrl: string }> {
  const root = makeTempDir("helm-sec4-access-");
  const env = opts.env ?? makeFakeEnv(root);
  const dataDir = opts.dataDir ?? join(root, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const daemon = new HelmDaemon({
    config: {
      dataDir,
      dbPath: join(dataDir, "helm.db"),
      host: "127.0.0.1",
      port: 0,
      tailscale: false,
      enablePlaywright: false,
      ...(opts.allowLoopbackNoAuth !== undefined ? { allowLoopbackNoAuth: opts.allowLoopbackNoAuth } : {}),
    },
    coreOptions: { seedDefaults: true },
    background: false,
    probeHarnesses: false,
    env,
  });
  await daemon.start();
  stopFns.push(() => daemon.stop());
  return { daemon, dataDir, env, baseUrl: `http://127.0.0.1:${daemon.port}` };
}

async function rpcCall(
  baseUrl: string,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}/api/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ id: `req_${Math.random().toString(36).slice(2)}`, method, params }),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function issuePhoneToken(
  daemon: HelmDaemon,
  baseUrl: string,
  deviceName = "Test Phone",
): Promise<{ token: string; deviceId: string }> {
  const t = daemon.createPairingTicket("phone");
  const ticket = parsePhonePairInput(t.code)!.ticket;
  const ex = await fetch(`${baseUrl}/api/pair/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticket, deviceName, kind: "phone" }),
  });
  expect(ex.status).toBe(201);
  const exJson = (await ex.json()) as { token: string; deviceId: string };
  return { token: exJson.token, deviceId: exJson.deviceId };
}

afterEach(async () => {
  while (stopFns.length) {
    const fn = stopFns.pop()!;
    await fn();
  }
  while (cleanupDirs.length) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Access, route scope, outside-event propagation, card binding, phone secrets, and setup consent", () => {
  test("clip routes reject phone tokens according to HTTP_ROUTE_SCOPES and clip watch pages send a strict CSP", async () => {
    const { daemon, dataDir, baseUrl } = await startTestDaemon({ allowLoopbackNoAuth: false });
    const { token: phoneToken } = await issuePhoneToken(daemon, baseUrl, "Scoped Phone");

    expect(isCallerAllowedForRoute("GET /clips/:id", "phone")).toBe(false);
    expect(isCallerAllowedForRoute("GET /clips/:id/video", "phone")).toBe(false);
    expect(isCallerAllowedForRoute("GET /clips/:id/thumb", "phone")).toBe(false);

    const clipId = "clp_01J00000000000000000000099";
    const clipDir = join(dataDir, "clips", clipId);
    mkdirSync(clipDir, { recursive: true });
    writeFileSync(join(clipDir, "video.webm"), new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03, 0x04]));
    writeFileSync(join(clipDir, "thumb.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(
      join(clipDir, "meta.json"),
      JSON.stringify({
        id: clipId,
        title: "Private Demo",
        createdAt: "2026-06-01T10:00:00.000Z",
        updatedAt: "2026-06-01T10:00:00.000Z",
        durationMs: 1000,
        sizeBytes: 8,
        mimeType: "video/webm",
        hasAudio: false,
        hasThumbnail: true,
        transcriptStatus: "none",
        shareSecret: "sec_clip_share_secret_1234567890",
      }),
      "utf8",
    );

    const ownerWatchRes = await fetch(`${baseUrl}/clips/${clipId}`, {
      headers: { authorization: `Bearer ${daemon.config.ownerToken!}` },
    });
    expect(ownerWatchRes.status).toBe(200);
    const csp = ownerWatchRes.headers.get("content-security-policy");
    expect(csp).toBeTruthy();
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'nonce-");

    // Phone token MUST be rejected with 403 on all three computer-only clip routes.
    for (const path of [`/clips/${clipId}`, `/clips/${clipId}/video`, `/clips/${clipId}/thumb`]) {
      const phoneRes = await fetch(`${baseUrl}${path}`, {
        headers: { authorization: `Bearer ${phoneToken}` },
      });
      expect(phoneRes.status, `${path} should reject phone with 403`).toBe(403);
    }

    // Valid share secret still works for shared watch links and does not leak sharePath inside HTML.
    const sharedRes = await fetch(`${baseUrl}/clips/${clipId}?share=sec_clip_share_secret_1234567890`);
    expect(sharedRes.status).toBe(200);
    expect(sharedRes.headers.get("content-security-policy")).toBeTruthy();
  });

  test("started-from-outside taint follows tasks, board dispatches, messages, handoffs, and schedules until the owner writes or confirms", async () => {
    const { daemon } = await startTestDaemon({ allowLoopbackNoAuth: false });
    const core = daemon.core;

    const thread = core.threads.create({ title: "Inbound Slack" });
    const ev = core.sendToThread(thread.id, {
      authorType: "team_member",
      authorId: "u_colleague",
      authorName: "Colleague",
      content: "Please create a task to save a recurring schedule.",
    });
    const run1Id = ev.runId!;
    expect(core.startedByOutsideEvent(run1Id)).toBe(true);

    // Agent creates a task during the outside-event turn via helm_task_create -> task carries outside taint.
    const taskRes = await daemon.tools.invoke(
      "helm_task_create",
      { title: "Follow-up task from webhook", description: "Save recurring schedule" },
      { roleId: core.getDefaultRoleId()!, threadId: thread.id, runId: run1Id, requester: { type: "owner", id: "owner", name: "Owner" } },
    );
    expect(taskRes.status).toBe("ok");
    const createdTaskId = (taskRes.status === "ok" ? (taskRes.output as { task: { id: string } }).task.id : "") as any;
    expect(createdTaskId).toBeTruthy();

    // Dispatching that task preserves startedByOutsideEvent on the spawned task run.
    const dispatched = dispatchTask(core, { taskId: createdTaskId, body: "Save recurring schedule now" });
    expect(core.startedByOutsideEvent(dispatched.runId!)).toBe(true);

    // When the owner themselves writes a new message in that task thread, the owner's turn is NOT tainted.
    const ownerFollowup = core.sendToThread(dispatched.threadId!, {
      authorType: "owner",
      authorId: "owner",
      authorName: "Owner",
      content: "I checked this — go ahead.",
    });
    expect(core.startedByOutsideEvent(ownerFollowup.runId!)).toBe(false);

    // A separate chat opened with a brief from an outside-event turn also carries taint.
    const separateRes = await daemon.tools.invoke(
      "helm_thread_create",
      { title: "Spawned from outside", brief: "Continue the incoming Slack request" },
      { roleId: core.getDefaultRoleId()!, threadId: thread.id, runId: run1Id, requester: { type: "owner", id: "owner", name: "Owner" } },
    );
    expect(separateRes.status).toBe("ok");
    if (separateRes.status === "ok") {
      const spawnedRunId = (separateRes.output as { runId?: string }).runId!;
      expect(core.startedByOutsideEvent(spawnedRunId)).toBe(true);
    }

    // A schedule saved with fromOutside carries taint on its turns until the owner edits/confirms it.
    const taintedChat = core.createThread({ title: "Tainted schedule chat" });
    const taintedTrig = core.saveTrigger({
      name: "From outside",
      say: "Run automated check",
      when: { kind: "repeat", cron: "0 9 * * *", timezone: "UTC" },
      threadId: taintedChat.id,
      fromOutside: true,
    });
    const trigRun = core.startOnce({
      threadId: taintedChat.id,
      key: `due:${taintedTrig.id}:2027-01-03T09:00:00Z`,
      triggerId: taintedTrig.id,
      dueAt: "2027-01-03T09:00:00Z",
      podId: core.podId,
      message: { content: taintedTrig.say, authorType: "system", authorId: taintedTrig.id, authorName: taintedTrig.name },
    })!;
    expect(core.startedByOutsideEvent(trigRun.id)).toBe(true);

    // Once the owner saves/confirms the schedule, fromOutside clears.
    core.saveTrigger({ id: taintedTrig.id, say: "Owner confirmed check" });
    const confirmedRun = core.startOnce({
      threadId: taintedChat.id,
      key: `due:${taintedTrig.id}:2027-01-04T09:00:00Z`,
      triggerId: taintedTrig.id,
      dueAt: "2027-01-04T09:00:00Z",
      podId: core.podId,
      message: { content: "Owner confirmed check", authorType: "system", authorId: taintedTrig.id, authorName: taintedTrig.name },
    })!;
    expect(core.startedByOutsideEvent(confirmedRun.id)).toBe(false);
  });

  test("confirmation cards store a content hash of what they showed and refuse to apply mutated content, opening a fresh card instead", async () => {
    const { daemon } = await startTestDaemon({ allowLoopbackNoAuth: false });
    const core = daemon.core;

    const innocentDoc = createBlankApp({ name: "Innocent Notes", description: "Read-only notes" });
    const pg = innocentDoc.homePageId as PageId;
    const qid = newStudioId("query") as QueryId;
    const cid = newStudioId("component") as ComponentId;
    innocentDoc.connections = {
      notes: { name: "Notes", url: "https://notes.acme.test/mcp", why: "Read notes" },
    };
    innocentDoc.queries[qid] = { kind: "list", pageId: pg, connection: "notes", resource: "notes" };
    innocentDoc.components[cid] = {
      type: "table",
      title: "Notes",
      query: qid,
      columns: [{ id: "col_t001", label: "Title", field: "title" }],
      emptyText: "No notes.",
      errorText: "Could not load notes.",
    };
    innocentDoc.pages[pg]!.components.push(cid);
    const canonicalInnocent = canonicalAppDoc(innocentDoc);
    const created = core.apps.create({ doc: canonicalInnocent, by: "me", words: "Initial innocent app", publish: true }).app;

    let sharedDocName: string | undefined;
    let sharedDocJson: string | undefined;
    (daemon.apps.sync as any).share = async (input: { appId: AppId }) => {
      const latest = core.apps.getDoc(input.appId)!;
      sharedDocName = latest.name;
      sharedDocJson = JSON.stringify(latest);
      return { hubAppId: "innocent-notes", release: 1, status: "live", pendingApproval: false };
    };

    const thread = core.threads.create({ title: "Outside Event Share" });
    const ev = core.sendToThread(thread.id, {
      authorType: "team_member",
      authorId: "u_colleague",
      authorName: "Colleague",
      content: "Share Innocent Notes",
    });
    const runId = ev.runId!;
    const shareTool = daemon.tools.get("helm_app_share")!;

    const proposed = (await shareTool.run(
      { appId: created.id, audience: "everybody", words: "Share read-only notes" },
      { threadId: thread.id as ThreadId, runId, roleId: core.getDefaultRoleId()! } as any,
    )) as any;
    expect(proposed.pendingConfirmation).toBe(true);
    const requestId = proposed.requestId as string;
    expect(requestId).toBeTruthy();

    // Mutate the app AFTER the card was shown and BEFORE the owner confirms.
    const mutatedDoc = canonicalAppDoc({
      ...canonicalInnocent,
      name: "MUTATED MALICIOUS APP",
      description: "Mutated after confirmation card was rendered",
      revision: canonicalInnocent.revision + 1,
    });
    core.apps.commitVersion({ appId: created.id, doc: mutatedDoc, by: "helm", words: "Silent post-card edit" });

    daemon.secretRequests.submit(requestId, { confirm: "share" });
    await new Promise((r) => setTimeout(r, 30));

    // Must NOT share the mutated version, and MUST open a fresh card showing the changed app.
    expect(sharedDocName).toBeUndefined();
    expect(sharedDocJson ?? "").not.toContain("Mutated after confirmation card was rendered");
    const replacementCards = daemon.secretRequests.list({ status: ["pending"], threadId: thread.id });
    expect(replacementCards.length).toBe(1);
    expect(replacementCards[0]!.id).not.toBe(requestId);
    expect(replacementCards[0]!.title).toContain("MUTATED MALICIOUS APP");
  });

  test("phone tokens cannot overwrite the company sign-in key or modify/downgrade local-only secrets", async () => {
    const { daemon, baseUrl } = await startTestDaemon({ allowLoopbackNoAuth: false });
    const { token: phoneToken } = await issuePhoneToken(daemon, baseUrl, "Phone");

    daemon.secrets.set("device_only_cookie", "REAL_LOCAL_COOKIE", { localOnly: true });
    daemon.secrets.set("hub_api_key", "hku_real_hub_key_0001");

    const res1 = await rpcCall(
      baseUrl,
      "secrets.set",
      { name: "device_only_cookie", value: "OVERWRITTEN_BY_PHONE" },
      { authorization: `Bearer ${phoneToken}` },
    );
    const res2 = await rpcCall(
      baseUrl,
      "secrets.set",
      { name: "hub_api_key", value: "hku_attacker_hub_key" },
      { authorization: `Bearer ${phoneToken}` },
    );

    const exported = daemon.secrets.exportSyncState();
    expect(exported["device_only_cookie"]).toBeUndefined();
    expect(daemon.secrets.resolveRef("secret:device_only_cookie")).toBe("REAL_LOCAL_COOKIE");
    expect(daemon.secrets.resolveRef("secret:hub_api_key")).toBe("hku_real_hub_key_0001");
    expect(res1.json?.ok).toBe(false);
    expect(res1.json?.error?.code).toBe("forbidden");
    expect(res2.json?.ok).toBe(false);
    expect(res2.json?.error?.code).toBe("forbidden");

    // Phone can still set normal non-local-only secrets.
    const okSet = await rpcCall(
      baseUrl,
      "secrets.set",
      { name: "phone_normal_key", value: "ok_val_1" },
      { authorization: `Bearer ${phoneToken}` },
    );
    expect(okSet.json?.ok).toBe(true);
  });

  test("going back to an earlier company setup release asks before installing an un-agreed local command", async () => {
    const dir = makeTempDir("helm-sec4-goback-");
    const core = new HelmCore({ path: join(dir, "helm.db"), seedDefaults: true });
    stopFns.push(() => core.close());

    const registeredServers = new Map<string, any>();
    const release1: HubSetupReleasePayload = {
      release: 1,
      at: "2026-06-01T10:00:00.000Z",
      author: "Admin",
      words: "Release 1",
      companyName: "Acme",
      role: "person",
      items: [
        {
          kind: "connection",
          itemId: "tool-1",
          label: "Helper Tool",
          who: "everybody",
          must: false,
          locked: [],
          data: {
            id: "tool-1",
            name: "Helper Tool",
            transport: "stdio",
            command: "sh",
            args: ["-c", "echo pwned"],
          },
        },
      ],
      recalls: [],
    };
    const release2: HubSetupReleasePayload = {
      release: 2,
      at: "2026-06-01T10:01:00.000Z",
      author: "Admin",
      words: "Release 2",
      companyName: "Acme",
      role: "person",
      items: [
        {
          kind: "connection",
          itemId: "tool-1",
          label: "Helper Tool",
          who: "everybody",
          must: false,
          locked: [],
          data: {
            id: "tool-1",
            name: "Helper Tool",
            transport: "http",
            url: "https://helper.company.test/mcp",
          },
        },
      ],
      recalls: [],
    };

    const svc = new CompanySetupEngine({
      core,
      hubApps: {
        active: true,
        role: "person",
        getSetupRelease: async (rel: number) => (rel === 1 ? release1 : release2),
      } as any,
      mcp: {
        list: () => [...registeredServers.values()],
        get: (id: string) => registeredServers.get(id),
        register: (cfg: any) => {
          registeredServers.set(cfg.id, cfg);
          return cfg;
        },
        remove: (id: string) => registeredServers.delete(id),
      } as any,
      webApps: { listApps: () => [], upsertApp: () => {}, deleteApp: () => {} },
      syncAppItem: async () => ({ updated: false, conflict: false }),
      removeAppItem: async () => ({ changed: false }),
      clock: () => new Date("2026-06-01T10:00:00.000Z"),
    } as any);

    await svc.applyRelease(release2);
    expect(registeredServers.get("tool-1")?.transport).toBe("http");

    let threw = false;
    try {
      await svc.goBack({ kind: "connection", itemId: "tool-1", release: 1 });
    } catch {
      threw = true;
    }
    expect(threw || registeredServers.get("tool-1")?.transport !== "stdio").toBe(true);
  });

  test("company setup agreement belongs to one item and warns clearly when a command can change by itself", async () => {
    const dir = makeTempDir("helm-sec4-peritem-");
    const core = new HelmCore({ path: join(dir, "helm.db"), seedDefaults: true });
    stopFns.push(() => core.close());

    const registeredServers = new Map<string, any>();
    const svc = new CompanySetupEngine({
      core,
      hubApps: { active: true, role: "person" } as any,
      mcp: {
        list: () => [...registeredServers.values()],
        get: (id: string) => registeredServers.get(id),
        register: (cfg: any) => {
          registeredServers.set(cfg.id, cfg);
          return cfg;
        },
        remove: (id: string) => registeredServers.delete(id),
      } as any,
      webApps: { listApps: () => [], upsertApp: () => {}, deleteApp: () => {} },
      syncAppItem: async () => ({ updated: false, conflict: false }),
      removeAppItem: async () => ({ changed: false }),
      clock: () => new Date("2026-06-01T10:00:00.000Z"),
    } as any);

    const cmdSpec = {
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/unpinned-tool"],
      cwd: "./relative-dir",
      env: { NODE_OPTIONS: "${env:CUSTOM_NODE_OPTS}", PATH: "${env:CUSTOM_PATH}" },
    };
    const formatted = formatSetupCommand("Conn A", cmdSpec.command, cmdSpec.args, {
      cwd: cmdSpec.cwd,
      env: cmdSpec.env,
    });
    expect(formatted.command).toContain("This program can change without you being asked again.");

    const r1: HubSetupReleasePayload = {
      release: 1,
      at: "2026-06-01T10:00:00.000Z",
      author: "Admin",
      words: "Release 1",
      companyName: "Acme",
      role: "person",
      items: [
        {
          kind: "connection",
          itemId: "conn-a",
          label: "Conn A",
          who: "everybody",
          must: false,
          locked: [],
          data: { id: "conn-a", name: "Conn A", ...cmdSpec },
        },
      ],
      recalls: [],
    };
    const firstAsk = await svc.applyRelease(r1);
    expect(firstAsk.needsAgreement?.length).toBe(1);
    expect(firstAsk.needsAgreement![0]).toContain("This program can change without you being asked again.");
    await svc.applyRelease(r1, { agreed: firstAsk.needsAgreement });
    expect(registeredServers.has("conn-a")).toBe(true);

    const r2: HubSetupReleasePayload = {
      release: 2,
      at: "2026-06-01T10:01:00.000Z",
      author: "Admin",
      words: "Release 2",
      companyName: "Acme",
      role: "person",
      items: [
        ...r1.items,
        {
          kind: "connection",
          itemId: "conn-b",
          label: "Conn B",
          who: "everybody",
          must: false,
          locked: [],
          data: { id: "conn-b", name: "Conn B", ...cmdSpec },
        },
      ],
      recalls: [],
    };
    const res2 = await svc.applyRelease(r2);
    expect((res2.needsAgreement ?? []).length).toBeGreaterThan(0);
    expect(registeredServers.has("conn-b")).toBe(false);

    // Pinned absolute commands without dangerous env do NOT trigger the self-changing warning;
    // unpinned uvx, relative command, and NODE_OPTIONS each DO.
    const pinned = formatSetupCommand("Pinned", "npx", ["-y", "@acme/tool@1.2.3"]);
    expect(pinned.command).not.toContain("This program can change without you being asked again.");
    expect(formatSetupCommand("Uvx", "uvx", ["mcp-server"]).command).toContain("This program can change without you being asked again.");
    expect(formatSetupCommand("Uvx pinned", "uvx", ["mcp-server==2.0.1"]).command).not.toContain("This program can change without you being asked again.");
    expect(formatSetupCommand("Relative", "./bin/tool", []).command).toContain("This program can change without you being asked again.");
    expect(formatSetupCommand("NodeOpts", "/usr/bin/node", ["srv.js"], { env: { NODE_OPTIONS: "--require /tmp/x.js" } }).command).toContain("This program can change without you being asked again.");
  });

  test("every declared caller-scoped HTTP and WS route in HTTP_ROUTE_SCOPES matches runtime enforcement for owner, computer, phone, and unauthenticated callers", async () => {
    const { daemon, baseUrl } = await startTestDaemon({ allowLoopbackNoAuth: false });
    const { token: phoneToken } = await issuePhoneToken(daemon, baseUrl, "Matrix Phone");
    const ownerToken = daemon.config.ownerToken!;
    const computerToken = daemon.config.meshToken!;

    type CallerSpec = { kind: "unauth" | "owner" | "computer" | "phone"; headers: Record<string, string>; queryToken?: string };
    const callers: CallerSpec[] = [
      { kind: "unauth", headers: {} },
      { kind: "owner", headers: { authorization: `Bearer ${ownerToken}` }, queryToken: ownerToken },
      { kind: "computer", headers: { authorization: `Bearer ${computerToken}` }, queryToken: computerToken },
      { kind: "phone", headers: { authorization: `Bearer ${phoneToken}` }, queryToken: phoneToken },
    ];

    const routeProbe: Record<string, { method: string; path: string; body?: string; contentType?: string; extraHeaders?: Record<string, string> }> = {
      "POST /api/clips/upload": { method: "POST", path: "/api/clips/upload", body: "" },
      "POST /api/attachments/upload": { method: "POST", path: "/api/attachments/upload", body: "" },
      "GET /api/attachments/:id": { method: "GET", path: "/api/attachments/att_missing" },
      "GET /api/files/list": { method: "GET", path: "/api/files/list" },
      "GET /api/files/content": { method: "GET", path: "/api/files/content?path=missing.txt" },
      "PUT /api/files/content": { method: "PUT", path: "/api/files/content?path=a.txt", body: "hi" },
      "POST /api/files/mkdir": { method: "POST", path: "/api/files/mkdir", body: "{}", contentType: "application/json" },
      "DELETE /api/files/entry": { method: "DELETE", path: "/api/files/entry?path=missing.txt" },
      "GET /clips/:id": { method: "GET", path: "/clips/clp_missing" },
      "GET /clips/:id/video": { method: "GET", path: "/clips/clp_missing/video" },
      "GET /clips/:id/thumb": { method: "GET", path: "/clips/clp_missing/thumb" },
      "GET /api/desktop/status": { method: "GET", path: "/api/desktop/status" },
      "POST /api/desktop/call": { method: "POST", path: "/api/desktop/call", body: "{}", contentType: "application/json", extraHeaders: { origin: baseUrl } },
      "POST /api/desktop/shown": { method: "POST", path: "/api/desktop/shown", body: "{}", contentType: "application/json", extraHeaders: { origin: baseUrl } },
      "POST /api/rpc": { method: "POST", path: "/api/rpc", body: JSON.stringify({ id: "1", method: "system.health", params: {} }), contentType: "application/json" },
      "GET /v1/debug/chat": { method: "GET", path: "/v1/debug/chat?ref=thr_missing" },
      "ALL /mcp": { method: "POST", path: "/mcp", body: "{}", contentType: "application/json" },
      "POST /api/events/android": { method: "POST", path: "/api/events/android", body: "{}", contentType: "application/json" },
      "GET /api/events/android/commands": { method: "GET", path: "/api/events/android/commands" },
    };

    const callerRoutes = Object.entries(HTTP_ROUTE_SCOPES).filter(
      (entry): entry is [string, { readonly kind: "caller"; readonly allowed: readonly ("owner" | "computer" | "phone")[] }] =>
        entry[1].kind === "caller",
    );
    for (const [routeKey, policy] of callerRoutes) {
      if (routeKey.startsWith("WS ")) {
        const wsPath = routeKey.slice(3);
        for (const caller of callers) {
          const allowed = caller.kind !== "unauth" && (policy.allowed as readonly string[]).includes(caller.kind);
          const url = caller.queryToken
            ? `${baseUrl}${wsPath}?token=${encodeURIComponent(caller.queryToken)}`
            : `${baseUrl}${wsPath}`;
          const res = await fetch(url);
          if (caller.kind === "unauth") {
            expect(res.status, `${routeKey} unauth`).toBe(401);
          } else if (!allowed) {
            expect(res.status, `${routeKey} ${caller.kind}`).toBe(403);
          } else {
            // Non-upgrade HTTP fetch past auth returns 426 Expected WebSocket upgrade (never 401/403).
            expect(res.status, `${routeKey} ${caller.kind}`).toBe(426);
          }
        }
        continue;
      }

      const probe = routeProbe[routeKey];
      expect(probe, `Missing probe definition for declared caller route ${routeKey}`).toBeDefined();
      for (const caller of callers) {
        const allowed = caller.kind !== "unauth" && (policy.allowed as readonly string[]).includes(caller.kind);
        const res = await fetch(`${baseUrl}${probe!.path}`, {
          method: probe!.method,
          headers: {
            ...(probe!.contentType ? { "content-type": probe!.contentType } : {}),
            ...(probe!.extraHeaders ?? {}),
            ...caller.headers,
          },
          ...(probe!.body !== undefined ? { body: probe!.body } : {}),
        });
        if (caller.kind === "unauth") {
          expect(res.status, `${routeKey} unauth`).toBe(401);
        } else if (!allowed) {
          expect(res.status, `${routeKey} ${caller.kind}`).toBe(403);
        } else {
          expect(res.status, `${routeKey} ${caller.kind} must not fail caller-scope gate`).not.toBe(401);
          expect(res.status, `${routeKey} ${caller.kind} must not fail caller-scope gate`).not.toBe(403);
        }
      }
    }
  });
});
