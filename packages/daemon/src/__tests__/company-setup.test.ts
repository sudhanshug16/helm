import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_FLAGSHIP_MODEL,
  HUB_TEMPLATE_APPLIED_KEY,
  type AppSummary,
  type CompanySetupStatus,
  type Conflict,
  type RpcResponse,
} from "@helm/protocol";
import type { HubSetupItemSpec, HubSetupRecallSpec, HubSetupReleasePayload } from "../apps/hub-apps-client";
import { handleRpc } from "../rpc/daemon-rpc";
import { HelmDaemon } from "../server";

class SetupTestHub {
  readonly url = "https://hub.setup.test";
  readonly hubId = "hub_setup_test";
  readonly users = new Map<string, { userId: string; email: string; name: string; role: "member" | "admin"; appRole: "person" | "editor" | "admin"; revoked?: boolean }>();
  readonly invites = new Map<string, { email: string; name: string; apiKey: string }>();
  readonly setupReleases: HubSetupReleasePayload[] = [];
  readonly givenPayloads: unknown[] = [];

  addUser(apiKey: string, u: { userId: string; email: string; name: string; role: "member" | "admin"; appRole: "person" | "editor" | "admin" }): void {
    this.users.set(apiKey, u);
  }

  createJoinLink(token: string, u: { email: string; name: string; apiKey: string }): string {
    const fullToken = `${token}_0123456789abcdef0123456789`;
    this.invites.set(fullToken, u);
    return `${this.url}/join#${fullToken}`;
  }

  pushSetup(words: string, items: HubSetupItemSpec[], recalls: HubSetupRecallSpec[] = []): HubSetupReleasePayload {
    const release = this.setupReleases.length + 1;
    const payload: HubSetupReleasePayload = {
      release,
      latestRelease: release,
      at: new Date().toISOString(),
      author: "Admin",
      words,
      items: structuredClone(items),
      recalls: structuredClone(recalls),
    };
    this.setupReleases.push(payload);
    return payload;
  }

  createFetch(): typeof fetch {
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

      if ((u.pathname === "/api/invites/read" || u.pathname === "/api/invites/accept") && method === "POST") {
        const token = String(body?.token ?? "");
        const inv = this.invites.get(token);
        if (!inv) return json({ error: "not found" }, 410);
        if (u.pathname === "/api/invites/read") {
          return json({ hubId: this.hubId, hubName: "Setup Co", email: inv.email, name: inv.name, expiresAt: "2099-01-01T00:00:00.000Z", commands: [] });
        }
        return json({
          hubUrl: this.url,
          email: inv.email,
          name: inv.name,
          apiKey: { key: inv.apiKey },
        });
      }

      const token = (headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
      const user = this.users.get(token);
      if (!user) return json({ error: "Unauthorized" }, 401);
      if (user.revoked) return json({ code: "revoked", error: "Your account was disabled by an admin." }, 401);

      if (u.pathname === "/api/me") {
        return json({
          hubId: this.hubId,
          userId: user.userId,
          email: user.email,
          name: user.name,
          role: user.role,
          allowedProviders: [],
          gitUserRepoUrl: `${this.url}/git/users/${user.userId}.git`,
          gitOrgRepoUrl: `${this.url}/git/org/shared.git`,
        });
      }
      if (u.pathname === "/api/me/providers" || u.pathname === "/api/providers") {
        return json({ items: [], vendors: [] });
      }
      if (u.pathname === "/api/setup" && method === "GET") {
        const latest = this.setupReleases.at(-1);
        return latest ? json({ ...latest, role: user.appRole }) : json({ setup: null });
      }
      if (u.pathname === "/api/setup/releases" && method === "GET") {
        return json({
          releases: [...this.setupReleases].reverse().map((r) => ({
            number: r.release,
            at: r.at,
            author: r.author,
            words: r.words,
            itemCount: r.items.length,
          })),
        });
      }
      const relMatch = /^\/api\/setup\/releases\/(\d+)$/.exec(u.pathname);
      if (relMatch && method === "GET") {
        const rel = this.setupReleases.find((r) => r.release === Number(relMatch[1]));
        return rel ? json({ ...rel, role: user.appRole }) : json({ error: "not found" }, 404);
      }
      if (u.pathname === "/api/setup/give" && method === "POST") {
        this.givenPayloads.push(body);
        const itemId = body.id ?? body.itemId;
        const whoObj = body.who && typeof body.who === "object" ? body.who : null;
        const who = whoObj?.role ? "role" : (body.who ?? "everybody");
        const role = whoObj?.role ?? body.role;
        const items = structuredClone(this.setupReleases.at(-1)?.items ?? []).filter(
          (i) => !(i.kind === body.kind && i.itemId === itemId),
        );
        items.push({
          kind: body.kind,
          itemId,
          label: body.label,
          who,
          ...(role ? { role } : {}),
          must: Boolean(body.must),
          locked: body.locked ?? [],
          data: body.data ?? body.item,
        });
        const rel = this.pushSetup(body.words || `Added ${body.label}`, items);
        return json({ release: rel.release, words: rel.words });
      }
      if (u.pathname === "/api/apps" && method === "GET") {
        return json({ items: [], role: user.appRole, recalls: [] });
      }
      return json({ error: "not found" }, 404);
    };
    return impl as unknown as typeof fetch;
  }
}

const daemons: HelmDaemon[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDaemon(hub: SetupTestHub, name: string, which?: (cmd: string) => string | null): { daemon: HelmDaemon; dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), `helm-setup-${name}-`));
  dirs.push(dataDir);
  const daemon = new HelmDaemon({
    config: { dataDir, dbPath: ":memory:", podName: name },
    env: {},
    fetch: hub.createFetch(),
    which: which ?? ((cmd) => (cmd === "codex" ? "/usr/bin/codex" : null)),
  });
  daemon.core.ensureDefaultMainAgent({ modelConfig: DEFAULT_FLAGSHIP_MODEL });
  daemon.runtime.setInternalModel({ mode: "cloud", provider: "openai", model: "gpt-4o-mini", fallback: false });
  daemons.push(daemon);
  return { daemon, dataDir };
}

async function rpc<T = unknown>(d: HelmDaemon, method: string, params: unknown = {}): Promise<T> {
  const res: RpcResponse = await handleRpc(d, { id: `req_${Math.random().toString(36).slice(2)}`, method, params }, { local: true });
  if (!res.ok) throw new Error(`RPC ${method} failed (${res.error.code}): ${res.error.message}`);
  return res.result as T;
}

describe("Company Setup — Matching, Legacy Seed, Stdio Consent, Give, Go Back & Offboarding", () => {
  test("matches pre-existing connections, sites, skills, words & schedules on join without duplicating or silently overwriting", async () => {
    const hub = new SetupTestHub();
    hub.addUser("hk_ada", { userId: "usr_ada", email: "ada@co.test", name: "Ada", role: "member", appRole: "person" });

    hub.pushSetup("Initial company setup", [
      {
        kind: "connection",
        itemId: "co_erp",
        label: "Company ERP",
        who: "everybody",
        must: false,
        locked: [],
        data: { id: "co_erp", name: "Company ERP", transport: "http", url: "https://erp.co.test/mcp", oauth: { enabled: true, scopes: ["read"] } },
      },
      {
        kind: "site",
        itemId: "co_portal",
        label: "Company Portal",
        who: "everybody",
        must: false,
        locked: [],
        data: { id: "co_portal", name: "Company Portal", url: "https://portal.co.test/home" },
      },
      {
        kind: "skill",
        itemId: "dispatch",
        label: "Dispatch Guide",
        who: "everybody",
        must: false,
        locked: [],
        data: { slug: "dispatch", title: "Dispatch Guide", description: "Company rules", body: "Company dispatch rules." },
      },
      {
        kind: "dictation_word",
        itemId: "scrubs",
        label: "Scrubs",
        who: "everybody",
        must: false,
        locked: [],
        data: { word: "Scrubs" },
      },
      {
        kind: "harness",
        itemId: "codex",
        label: "Codex CLI",
        who: "everybody",
        must: false,
        locked: [],
        data: { id: "codex", name: "Codex CLI", command: "codex" },
      },
      {
        kind: "harness",
        itemId: "claude",
        label: "Claude CLI",
        who: "everybody",
        must: false,
        locked: [],
        data: { id: "claude", name: "Claude CLI", command: "claude" },
      },
    ]);

    const { daemon } = makeDaemon(hub, "match-test");

    // Pre-existing local items BEFORE joining!
    daemon.mcpClients.register({
      id: "my_personal_erp",
      name: "Company ERP",
      transport: "http",
      url: "https://ERP.CO.TEST/mcp/", // different case + trailing slash!
      oauth: { enabled: true, scopes: ["read"] },
    });
    daemon.webApps.upsertApp({ id: "my_portal", name: "Company Portal", url: "https://portal.co.test/home/" });
    daemon.core.skills.upsert({ slug: "dispatch", title: "Dispatch Guide", description: "My rules", body: "Ada's personal dispatch rules." });
    daemon.dictation.setConfig({ dictionary: ["scrubs"] });

    await rpc(daemon, "hub.join", { link: hub.createJoinLink("t1", { email: "ada@co.test", name: "Ada", apiKey: "hk_ada" }), agreed: [] });

    // Zero duplicates!
    expect(daemon.mcpClients.list()).toHaveLength(1);
    expect(daemon.mcpClients.list()[0]!.id).toBe("my_personal_erp");
    expect(daemon.webApps.listApps()).toHaveLength(1);
    expect(daemon.webApps.listApps()[0]!.id).toBe("my_portal");
    expect(daemon.dictation.getConfig().dictionary).toHaveLength(1);

    // Differing local skill was NOT silently overwritten — Ada's text stayed and a conflict question was raised!
    expect(daemon.core.skills.getBySlug("dispatch")?.body).toBe("Ada's personal dispatch rules.");
    const status = await rpc<CompanySetupStatus>(daemon, "company.setup.status");
    const skillStatus = status.items.find((i) => i.kind === "skill" && i.itemId === "dispatch")!;
    expect(skillStatus.state).toBe("conflict");
    expect(skillStatus.conflicts.length).toBeGreaterThanOrEqual(1);

    // First steps checklist evaluates OAuth sign-in and harness PATH presence!
    expect(status.firstSteps.find((s) => s.kind === "signin" && s.target === "my_personal_erp")?.done).toBe(false);
    expect(status.firstSteps.find((s) => s.kind === "harness" && s.target === "codex")?.done).toBe(true);
    expect(status.firstSteps.find((s) => s.kind === "harness" && s.target === "claude")?.done).toBe(false);

    // Resolve the skill conflict choosing "theirs" -> applied and remembered so next sync never re-asks!
    const answers = skillStatus.conflicts.map((c: Conflict) => ({ conflictId: c.id, choice: "theirs" as const }));
    const resolved = await rpc<{ ok: true; remainingConflicts: Conflict[] }>(daemon, "company.setup.resolveConflict", {
      kind: "skill",
      itemId: "dispatch",
      answers,
    });
    expect(resolved.remainingConflicts).toHaveLength(0);
    expect(daemon.core.skills.getBySlug("dispatch")?.body).toBe("Company dispatch rules.");

    // Re-syncing does not re-ask!
    const resync = await rpc<{ conflictCount: number }>(daemon, "company.setup.sync", { agreed: [] });
    expect(resync.conflictCount).toBe(0);
  });

  test("seeds setup_items from legacy local.hub.templateApplied and requires consent for stdio commands", async () => {
    const hub = new SetupTestHub();
    hub.addUser("hk_ada", { userId: "usr_ada", email: "ada@co.test", name: "Ada", role: "member", appRole: "person" });

    const { daemon } = makeDaemon(hub, "legacy-stdio");

    // Simulate legacy Master Template already applied before upgrade
    daemon.core.skills.upsert({ slug: "legacy-guide", title: "Legacy Guide", description: "Old", body: "My edited legacy guide." });
    daemon.core.settings.set(HUB_TEMPLATE_APPLIED_KEY, {
      version: "1.0.0",
      appliedIds: ["skill:legacy-guide"],
      appliedAt: "2026-12-20T00:00:00.000Z",
    });

    hub.pushSetup("Add local tool + keep legacy guide", [
      {
        kind: "skill",
        itemId: "legacy-guide",
        label: "Legacy Guide",
        who: "everybody",
        must: false,
        locked: [],
        data: { slug: "legacy-guide", title: "Legacy Guide", description: "Old", body: "My edited legacy guide." },
      },
      {
        kind: "connection",
        itemId: "local_cli_mcp",
        label: "Local Printer Tool",
        who: "everybody",
        must: false,
        locked: [],
        data: { id: "local_cli_mcp", name: "Local Printer Tool", transport: "stdio", command: "printer-mcp", args: ["--serve"] },
      },
    ]);

    await rpc(daemon, "hub.join", { link: hub.createJoinLink("t_leg", { email: "ada@co.test", name: "Ada", apiKey: "hk_ada" }), agreed: [] });

    // Legacy skill seeded cleanly into setup_items
    expect(daemon.core.setupItems.get("skill", "legacy-guide")?.state).toBe("on");

    // Stdio command NOT registered without explicit consent (full command + args shown)!
    expect(daemon.mcpClients.get("local_cli_mcp")).toBeUndefined();
    const sync1 = await rpc<{ needsAgreement?: string[] }>(daemon, "company.setup.sync", { agreed: [] });
    expect(sync1.needsAgreement).toContain("Local Printer Tool (printer-mcp --serve)");
    expect(daemon.mcpClients.get("local_cli_mcp")).toBeUndefined();

    // Bare binary name alone does NOT authorize arbitrary args.
    const syncBare = await rpc<{ needsAgreement?: string[] }>(daemon, "company.setup.sync", { agreed: ["printer-mcp"] });
    expect(syncBare.needsAgreement).toContain("Local Printer Tool (printer-mcp --serve)");
    expect(daemon.mcpClients.get("local_cli_mcp")).toBeUndefined();

    // Once user agrees to the exact command + args, it registers cleanly and subsequent syncs remember consent!
    const sync2 = await rpc<{ needsAgreement?: string[] }>(daemon, "company.setup.sync", { agreed: ["printer-mcp --serve"] });
    expect(sync2.needsAgreement).toBeUndefined();
    expect(daemon.mcpClients.get("local_cli_mcp")?.command).toBe("printer-mcp");
    expect(daemon.mcpClients.get("local_cli_mcp")?.args).toEqual(["--serve"]);

    // If the company later changes args on that stdio command, the person is asked again before it changes!
    hub.pushSetup("Updated printer args", [
      {
        kind: "connection",
        itemId: "local_cli_mcp",
        label: "Local Printer Tool",
        who: "everybody",
        must: false,
        locked: [],
        data: { id: "local_cli_mcp", name: "Local Printer Tool", transport: "stdio", command: "printer-mcp", args: ["--serve", "--port=9999"] },
      },
    ]);
    const sync3 = await rpc<{ needsAgreement?: string[] }>(daemon, "company.setup.sync", { agreed: [] });
    expect(sync3.needsAgreement?.some((s) => s.includes("Local Printer Tool (printer-mcp --serve --port=9999)") && s.includes("changed arguments"))).toBe(true);
    expect(daemon.mcpClients.get("local_cli_mcp")?.args).toEqual(["--serve"]);
  });

  test("company.setup.give strips all literal secrets and company.setup.goBack restores any earlier release", async () => {
    const hub = new SetupTestHub();
    hub.addUser("hk_admin", { userId: "usr_admin", email: "admin@co.test", name: "Maya", role: "admin", appRole: "admin" });

    const { daemon } = makeDaemon(hub, "give-goback");
    await rpc(daemon, "hub.join", { link: hub.createJoinLink("t_adm", { email: "admin@co.test", name: "Maya", apiKey: "hk_admin" }), agreed: [] });

    // Local site with a secret query parameter, and local HTTP connection using secret ref
    daemon.webApps.upsertApp({ id: "billing", name: "Billing", url: "https://billing.co.test/app?token=SUPERSECRET123&tab=home" });
    daemon.mcpClients.register({
      id: "crm",
      name: "CRM",
      transport: "http",
      url: "https://crm.co.test/mcp?api_key=sk-ant-api03-LEAKME123456",
      headers: { Authorization: "Bearer ${secret:crm_token}" },
    });

    const giveSite = await rpc<{ ok: true; release: number }>(daemon, "company.setup.give", { kind: "site", itemId: "billing", who: "everybody" });
    expect(giveSite.release).toBe(1);
    const giveConn = await rpc<{ ok: true; release: number }>(daemon, "company.setup.give", { kind: "connection", itemId: "crm", who: "everybody", must: true });
    expect(giveConn.release).toBe(2);

    // Assert NO raw secrets left the pod!
    const wireJson = JSON.stringify(hub.givenPayloads);
    expect(wireJson).not.toContain("SUPERSECRET123");
    expect(wireJson).not.toContain("LEAKME123456");
    expect(wireJson).toContain("crm_token");

    // Verify setup releases list
    const rels = await rpc<{ releases: { number: number }[] }>(daemon, "company.setup.releases", {});
    expect(rels.releases.map((r) => r.number)).toEqual([2, 1]);

    // Update Billing site in release 3, sync, then use company.setup.goBack to restore release 1!
    const curItems = structuredClone(hub.setupReleases.at(-1)!.items);
    const billingItem = curItems.find((i) => i.kind === "site" && i.itemId === "billing")!;
    billingItem.data = { id: "billing", name: "Billing v2", url: "https://billing.co.test/v2" };
    hub.pushSetup("Moved Billing to v2", curItems);

    await rpc(daemon, "company.setup.sync", { agreed: [] });
    expect(daemon.webApps.listApps().find((a) => a.id === "billing")?.name).toBe("Billing v2");

    await rpc(daemon, "company.setup.goBack", { kind: "site", itemId: "billing", release: 1 });
    expect(daemon.webApps.listApps().find((a) => a.id === "billing")?.name).toBe("Billing");
  });

  test("leaving the company purges pod-local app cache, drops company OAuth tokens, and stops company schedules while keeping personal data", async () => {
    const hub = new SetupTestHub();
    hub.addUser("hk_ada", { userId: "usr_ada", email: "ada@co.test", name: "Ada", role: "member", appRole: "person" });

    hub.pushSetup("Company tools", [
      {
        kind: "connection",
        itemId: "co_api",
        label: "Company API",
        who: "everybody",
        must: true,
        locked: [],
        data: { id: "co_api", name: "Company API", transport: "http", url: "https://api.co.test/mcp", oauth: { enabled: true, scopes: ["read"] } },
      },
      {
        kind: "schedule",
        itemId: "co_standup",
        label: "Company Standup",
        who: "everybody",
        must: false,
        locked: [],
        data: { name: "Company Standup", when: { kind: "repeat", cron: "0 9 * * *", timezone: "UTC" }, say: "Post daily standup.", enabled: true },
      },
    ]);

    const { daemon, dataDir } = makeDaemon(hub, "leave-company");
    await rpc(daemon, "hub.join", { link: hub.createJoinLink("t_lv", { email: "ada@co.test", name: "Ada", apiKey: "hk_ada" }), agreed: [] });

    // Create personal items alongside company items
    const personalApp = await rpc<{ summary: AppSummary }>(daemon, "apps.create", { name: "My Personal Budget" });
    daemon.triggers.save({ name: "My Water Reminder", when: { kind: "repeat", cron: "0 14 * * *", timezone: "UTC" }, say: "Drink water.", enabled: true });

    // Seed pod-local cached company answers + simulate stored OAuth token for company connection
    const cacheDir = join(dataDir, "app-cache");
    mkdirSync(cacheDir, { recursive: true });
    const cacheFile = join(cacheDir, "co_orders.json");
    writeFileSync(cacheFile, JSON.stringify({ rows: [{ id: 1, customer: "Secret" }] }), { mode: 0o600 });

    // Seed an OAuth token directly on mcpOAuth's private token store via its internal data for test verification
    let disconnectedIds: string[] = [];
    const origDisconnect = daemon.mcpOAuth.disconnect.bind(daemon.mcpOAuth);
    daemon.mcpOAuth.disconnect = async (serverId: string) => {
      disconnectedIds.push(serverId);
      return origDisconnect(serverId);
    };

    expect(existsSync(cacheFile)).toBe(true);
    expect(daemon.triggers.list().find((t) => t.name === "Company Standup")?.enabled).toBe(true);

    // Admin disables Ada's account on Hub -> next sync gets 401 revoked -> triggers offboarding purge!
    hub.users.get("hk_ada")!.revoked = true;
    await daemon.hubClient.refreshIdentity();
    // Wait a tick for async onLeaveCompany triggered by onSignedOut
    await Bun.sleep(30);

    // 1. Pod-local cached company answers are PURGED!
    expect(existsSync(cacheFile)).toBe(false);
    // 2. Company connection OAuth tokens dropped!
    expect(disconnectedIds).toContain("co_api");
    // 3. Company schedule stopped!
    expect(daemon.triggers.list().find((t) => t.name === "Company Standup")?.enabled).toBe(false);
    // 4. Personal app and personal schedule are 100% intact!
    expect((await rpc<{ items: AppSummary[] }>(daemon, "apps.list")).items.some((a) => a.id === personalApp.summary.id)).toBe(true);
    expect(daemon.triggers.list().find((t) => t.name === "My Water Reminder")?.enabled).toBe(true);
  });

  test("canGoBack is false on freshly installed unchanged items and true after a local change or company update", async () => {
    const hub = new SetupTestHub();
    hub.addUser("hk_sam", { userId: "usr_sam", email: "sam@co.test", name: "Sam", role: "member", appRole: "person" });
    hub.pushSetup("Initial setup", [
      {
        kind: "skill",
        itemId: "laundry-guide",
        label: "Laundry Guide",
        who: "everybody",
        must: false,
        locked: [],
        data: { slug: "laundry-guide", title: "Laundry Guide", description: "Steps", body: "Wash cold." },
      },
    ]);

    const { daemon } = makeDaemon(hub, "can-go-back");
    await rpc(daemon, "hub.join", { link: hub.createJoinLink("t_gb", { email: "sam@co.test", name: "Sam", apiKey: "hk_sam" }), agreed: [] });

    const initial = await rpc<CompanySetupStatus>(daemon, "company.setup.status");
    const firstItem = initial.items.find((i) => i.itemId === "laundry-guide");
    expect(firstItem?.canGoBack).toBe(false);

    // Company publishes a second release updating the skill -> now there is a prior snapshot to go back to!
    hub.pushSetup("Updated guide", [
      {
        kind: "skill",
        itemId: "laundry-guide",
        label: "Laundry Guide",
        who: "everybody",
        must: false,
        locked: [],
        data: { slug: "laundry-guide", title: "Laundry Guide", description: "Steps", body: "Wash cold and fold." },
      },
    ]);
    await rpc(daemon, "company.setup.sync", { agreed: [] });

    const updated = await rpc<CompanySetupStatus>(daemon, "company.setup.status");
    const updatedItem = updated.items.find((i) => i.itemId === "laundry-guide");
    expect(updatedItem?.canGoBack).toBe(true);
  });
});
