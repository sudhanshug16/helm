/**
 * Randomized whole-company fuzz test for Helm Apps & Company Setup (not picked up by `bun test`
 * because of `.review.ts`).
 *
 * Simulates whole companies with multiple people, multiple computers per person (real SQLite
 * databases on disk), apps, connections, skills, facts, sites, dictation words, snippets,
 * schedules, company releases (renames, column removals, must-haves, locks, mistakes + rollbacks,
 * part/app recalls, withdrawals), concurrent offline edits, Hub outages, corrupted releases,
 * mid-apply crashes & restarts from disk, go-back, and offboarding.
 *
 * Run 2,500+ rounds:
 *   TMPDIR=/private/tmp bun packages/daemon/src/__tests__/company-apps-fuzz.review.ts --rounds 2500
 *
 * Reproduce a specific company seed:
 *   TMPDIR=/private/tmp bun packages/daemon/src/__tests__/company-apps-fuzz.review.ts --seed 42 --rounds 100 --verbose
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import {
  AppDocSchema,
  canonicalAppDoc,
  DEFAULT_FLAGSHIP_MODEL,
  hashAppDoc,
  staticCheckApp,
  type AppDoc,
  type AppId,
  type HubAppId,
  type PageId,
} from "@helm/protocol";
import {
  AppSyncService,
  type HubAppRecallSpec,
  type HubAppReleasePayload,
  type HubSetupItemSpec,
  type HubSetupRecallSpec,
  type HubSetupReleasePayload,
} from "../apps";
import { WebAppsStore } from "../browser/web-apps";
import { DictationService } from "../dictation/service";
import { SecretStore } from "../secrets";
import { McpClientManager } from "../tools/mcp-client";
import { McpOAuthManager } from "../tools/mcp-oauth";
import { Triggers } from "../triggers";
import { createLogger } from "../util/log";
import { createHubServer, type HubServer } from "../../../hub/src/server";
import { issueApiKey } from "../../../hub/src/auth";

/* -------------------------------------------------------------------------- */
/* Seeded PRNG                                                                */
/* -------------------------------------------------------------------------- */

class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = (seed >>> 0) || 1;
  }
  next(): number {
    let t = (this.s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(arr: readonly T[]): T {
    return arr[Math.floor(this.next() * arr.length)]!;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
}

const FORBIDDEN_JARGON_RE =
  /\b(studio|publish|published|publishing|draft|drafts|source|sources|query|queries|schema|schemas|mcp|repository|repositories|merge|merged|merging|conflict|conflicts|fork|forked|forks|template|templates)\b/i;

function assertInvariant(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`INVARIANT FAILED: ${message}`);
}

function assertPlain(text: string, ctx: string): void {
  assertInvariant(text.trim().length > 0, `${ctx}: empty wording`);
  assertInvariant(!FORBIDDEN_JARGON_RE.test(text), `${ctx}: forbidden jargon in "${text}"`);
}

/* -------------------------------------------------------------------------- */
/* In-memory Played Hub for Fuzzing                                           */
/* -------------------------------------------------------------------------- */

interface FuzzHubApp {
  hubAppId: HubAppId;
  name: string;
  about: string;
  icon: string;
  state: "live" | "withdrawn" | "recalled";
  withdrawnReason?: string;
  recallReason?: string;
  activeRecalls: HubAppRecallSpec[];
  releases: HubAppReleasePayload[];
  updatedAt: string;
}

interface FuzzHubDriver {
  readonly url: string;
  outage: boolean;
  corruptNextReleaseFor?: string;
  failAfterRequests: number | null;
  provisionPerson(personName: string): Promise<[string, string]>;
  revokePerson(personName: string, apiKey: string): Promise<void>;
  publishApp(input: {
    hubAppId: HubAppId;
    doc: AppDoc;
    words: string;
    locks?: string[];
    recalls?: HubAppRecallSpec[];
  }): Promise<void>;
  publishSetup(words: string, items: HubSetupItemSpec[], recalls?: HubSetupRecallSpec[]): Promise<void>;
  latestAppReleaseNumber(hubAppId: HubAppId): number;
  setupReleaseCount(): number;
  createFetch(): typeof fetch;
  close(): Promise<void>;
}

class FuzzHub implements FuzzHubDriver {
  readonly url = "https://hub.fuzz.test";
  readonly apps = new Map<string, FuzzHubApp>();
  readonly setupReleases: HubSetupReleasePayload[] = [];
  readonly revokedKeys = new Set<string>();
  outage = false;
  corruptNextReleaseFor?: string;
  /** Abort mid-apply after N requests (for crash/restart simulation). */
  failAfterRequests: number | null = null;
  private reqCount = 0;

  async provisionPerson(personName: string): Promise<[string, string]> {
    return [`hk_${personName}_1`, `hk_${personName}_2`];
  }

  async revokePerson(_personName: string, apiKey: string): Promise<void> {
    this.revokedKeys.add(apiKey);
  }

  latestAppReleaseNumber(hubAppId: HubAppId): number {
    return this.apps.get(hubAppId)?.releases.length ?? 0;
  }

  setupReleaseCount(): number {
    return this.setupReleases.length;
  }

  async close(): Promise<void> {
    // nothing to close
  }

  async publishApp(input: {
    hubAppId: HubAppId;
    doc: AppDoc;
    words: string;
    locks?: string[];
    recalls?: HubAppRecallSpec[];
  }): Promise<void> {
    const canon = canonicalAppDoc(input.doc);
    const existing = this.apps.get(input.hubAppId);
    const number = existing ? existing.releases.length + 1 : 1;
    const at = new Date(1700000000000 + number * 60_000).toISOString();
    const activeRecalls = existing ? [...existing.activeRecalls] : [];
    for (const r of input.recalls ?? []) {
      if (!activeRecalls.some((x) => x.kind === r.kind && x.targetId === r.targetId)) {
        activeRecalls.push(r);
      }
    }
    const rel: HubAppReleasePayload = {
      hubAppId: input.hubAppId,
      name: canon.name,
      about: canon.description ?? "",
      icon: canon.icon ?? "box",
      audience: "everybody",
      state: "live",
      recalled: false,
      stateReason: "",
      release: number,
      commit: `commit_${number}`,
      hash: hashAppDoc(canon),
      words: input.words,
      authorId: "usr_admin",
      authorName: "Admin",
      approvedBy: "admin@fuzz.test",
      at,
      doc: canon,
      locks: input.locks ?? [],
      recalls: input.recalls ?? [],
    };
    if (existing) {
      existing.name = canon.name;
      existing.state = "live";
      existing.activeRecalls = activeRecalls;
      existing.releases.push(rel);
      existing.updatedAt = at;
    } else {
      this.apps.set(input.hubAppId, {
        hubAppId: input.hubAppId,
        name: canon.name,
        about: canon.description ?? "",
        icon: canon.icon ?? "box",
        state: "live",
        activeRecalls,
        releases: [rel],
        updatedAt: at,
      });
    }
  }

  async publishSetup(words: string, items: HubSetupItemSpec[], recalls: HubSetupRecallSpec[] = []): Promise<void> {
    const release = this.setupReleases.length + 1;
    const payload: HubSetupReleasePayload = {
      release,
      latestRelease: release,
      at: new Date(1700000000000 + release * 60_000).toISOString(),
      author: "Admin",
      words,
      items: structuredClone(items),
      recalls: structuredClone(recalls),
    };
    this.setupReleases.push(payload);
  }

  createFetch(): typeof fetch {
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      this.reqCount++;
      if (this.failAfterRequests !== null && this.reqCount >= this.failAfterRequests) {
        this.failAfterRequests = null;
        throw new Error("Simulated mid-apply process crash / network drop");
      }
      if (this.outage) return json({ error: "Service unavailable" }, 503);

      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const headers = new Headers(init?.headers);
      const token = (headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
      if (this.revokedKeys.has(token)) {
        return json({ code: "revoked", error: "Your company signed you out." }, 401);
      }

      if (u.pathname === "/api/setup") {
        const latest = this.setupReleases.at(-1);
        return latest ? json({ ...latest, role: "person" }) : json({ setup: null });
      }
      const setupRel = /^\/api\/setup\/releases\/(\d+)$/.exec(u.pathname);
      if (setupRel) {
        const rel = this.setupReleases.find((r) => r.release === Number(setupRel[1]));
        return rel ? json({ ...rel, role: "person" }) : json({ error: "not found" }, 404);
      }
      if (u.pathname === "/api/apps") {
        const items = [...this.apps.values()]
          .filter((a) => a.state !== "recalled")
          .map((a) => ({
            hubAppId: a.hubAppId,
            name: a.name,
            about: a.about,
            icon: a.icon,
            ownerName: "Admin",
            state: a.state,
            release: a.releases.length,
            audience: "everybody" as const,
            updatedAt: a.updatedAt,
          }));
        const recalls = [...this.apps.values()]
          .filter((a) => a.state === "recalled")
          .map((a) => ({
            hubAppId: a.hubAppId,
            name: a.name,
            reason: a.recallReason ?? "Removed by your company.",
            at: a.updatedAt,
          }));
        return json({ items, role: "person", recalls });
      }
      const appMatch = /^\/api\/apps\/([^/]+)(?:\/(releases\/(\d+)|installs?))?$/.exec(u.pathname);
      if (appMatch) {
        const hubAppId = decodeURIComponent(appMatch[1]!) as HubAppId;
        const app = this.apps.get(hubAppId);
        if (!app) return json({ error: "not found" }, 404);
        if (this.corruptNextReleaseFor === hubAppId) {
          this.corruptNextReleaseFor = undefined;
          return json({
            hubAppId,
            release: app.releases.length,
            hash: "badhash",
            words: "Broken release",
            doc: { schemaVersion: 1, id: "app_bad", name: "Broken", revision: 1, homePageId: "pg_missing", pages: {}, components: {}, queries: {} },
          });
        }
        if (appMatch[2] === "install" || appMatch[2] === "installs") return json({ ok: true });
        if (appMatch[3]) {
          const rel = app.releases.find((r) => r.release === Number(appMatch[3]));
          return rel ? json(rel) : json({ error: "not found" }, 404);
        }
        const latest = app.releases.at(-1);
        return json({
          hubAppId: app.hubAppId,
          name: app.name,
          about: app.about,
          icon: app.icon,
          ownerName: "Admin",
          state: app.state,
          recalled: app.state === "recalled",
          stateReason: app.recallReason ?? app.withdrawnReason ?? "",
          release: app.releases.length,
          audience: "everybody",
          latestCommit: latest?.commit ?? null,
          latestHash: latest?.hash ?? null,
          locks: latest?.locks ?? [],
          recalls: app.activeRecalls,
          updatedAt: app.updatedAt,
        });
      }
      return json({ error: "not found" }, 404);
    };
  return impl as unknown as typeof fetch;
  }
}

/** Real A2a Hub (`createHubServer`, real SQLite + `/git/apps/*.git` + `/git/setup.git`). */
class RealHubAdapter implements FuzzHubDriver {
  readonly url = "http://real-hub.fuzz.test";
  private readonly adminKey = "hka_fuzz_real_hub_admin_key_0123456789";
  private readonly hub: HubServer;
  private readonly userIds = new Map<string, string>();
  private readonly appReleaseCounts = new Map<string, number>();
  private setupCount = 0;
  private reqCount = 0;
  outage = false;
  corruptNextReleaseFor?: string;
  failAfterRequests: number | null = null;

  constructor(rootDir: string) {
    const hubDir = join(rootDir, "real-hub");
    mkdirSync(hubDir, { recursive: true });
    this.hub = createHubServer({
      dataDir: hubDir,
      adminKey: this.adminKey,
      publicUrl: this.url,
      log: () => {},
    });
  }

  private async adminCall(method: string, path: string, body?: unknown): Promise<Response> {
    return this.hub.app.fetch(
      new Request(`${this.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.adminKey}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  }

  async provisionPerson(personName: string): Promise<[string, string]> {
    const res = await this.adminCall("POST", "/api/admin/users", {
      email: `${personName}@fuzz.test`,
      name: personName[0]!.toUpperCase() + personName.slice(1),
      role: "person",
    });
    if (!res.ok) throw new Error(`RealHub create user failed: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as { user: { id: string } };
    this.userIds.set(personName, body.user.id);
    const k1 = issueApiKey(this.hub.store, body.user.id, `${personName}-laptop`);
    const k2 = issueApiKey(this.hub.store, body.user.id, `${personName}-desktop`);
    return [k1.key, k2.key];
  }

  async revokePerson(personName: string): Promise<void> {
    const uid = this.userIds.get(personName);
    if (!uid) return;
    const res = await this.adminCall("POST", `/api/admin/users/${encodeURIComponent(uid)}/disable`, {});
    if (!res.ok) throw new Error(`RealHub disable failed: ${res.status} ${await res.text()}`);
  }

  async publishApp(input: {
    hubAppId: HubAppId;
    doc: AppDoc;
    words: string;
    locks?: string[];
    recalls?: HubAppRecallSpec[];
  }): Promise<void> {
    const canon = canonicalAppDoc(input.doc);
    const res = await this.adminCall("POST", "/api/apps/share", {
      hubAppId: input.hubAppId,
      name: canon.name,
      about: canon.description ?? "",
      icon: canon.icon ?? "box",
      audience: "everybody",
      words: input.words,
      doc: canon,
    });
    if (!res.ok) throw new Error(`RealHub share failed: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as { release: number };
    this.appReleaseCounts.set(input.hubAppId, body.release);

    if (input.locks) {
      const lRes = await this.adminCall("PUT", `/api/apps/${encodeURIComponent(input.hubAppId)}/locks`, {
        locks: input.locks,
      });
      if (!lRes.ok) throw new Error(`RealHub locks failed: ${lRes.status} ${await lRes.text()}`);
    }
    if (input.recalls && input.recalls.length > 0) {
      const partIds = input.recalls.map((r) => r.targetId);
      const rRes = await this.adminCall("POST", `/api/apps/${encodeURIComponent(input.hubAppId)}/recall`, {
        reason: input.recalls[0]!.reason,
        partIds,
      });
      if (!rRes.ok) throw new Error(`RealHub recall failed: ${rRes.status} ${await rRes.text()}`);
    }
  }

  async publishSetup(words: string, items: HubSetupItemSpec[]): Promise<void> {
    const wireItems = items.map((i) => ({
      kind: i.kind,
      id: i.itemId,
      label: i.label || i.itemId,
      who: i.who === "role" ? { role: (i.role === "admin" || i.role === "editor" || i.role === "person" ? i.role : "editor") } : "everybody",
      must: Boolean(i.must),
      locked: i.locked ?? [],
      data: (i.data && typeof i.data === "object" && !Array.isArray(i.data) ? i.data : { value: i.data }) as Record<string, unknown>,
    }));
    const currentRelease = this.hub.store.getLatestHubSetupReleaseMeta()?.number ?? this.setupCount;
    const res = await this.adminCall("PUT", "/api/setup", {
      baseRelease: currentRelease,
      items: wireItems,
      words,
      confirmRemovals: true,
    });
    if (!res.ok) throw new Error(`RealHub PUT /api/setup failed: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as { release: number };
    this.setupCount = body.release;
  }

  latestAppReleaseNumber(hubAppId: HubAppId): number {
    return this.appReleaseCounts.get(hubAppId) ?? 0;
  }

  setupReleaseCount(): number {
    return this.setupCount;
  }

  createFetch(): typeof fetch {
    const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      this.reqCount++;
      if (this.failAfterRequests !== null && this.reqCount >= this.failAfterRequests) {
        this.failAfterRequests = null;
        throw new Error("Simulated mid-apply process crash / network drop");
      }
      if (this.outage) {
        return new Response(JSON.stringify({ error: "Service unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(urlStr);
      const appRel = /^\/api\/apps\/([^/]+)\/releases\/\d+$/.exec(u.pathname);
      if (appRel && this.corruptNextReleaseFor === decodeURIComponent(appRel[1]!)) {
        const hubAppId = decodeURIComponent(appRel[1]!);
        this.corruptNextReleaseFor = undefined;
        return new Response(
          JSON.stringify({
            hubAppId,
            release: this.latestAppReleaseNumber(hubAppId as HubAppId),
            hash: "badhash",
            words: "Broken release",
            doc: { schemaVersion: 1, id: "app_bad", name: "Broken", revision: 1, homePageId: "pg_missing", pages: {}, components: {}, queries: {} },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const req = input instanceof Request ? input : new Request(urlStr, init);
      return this.hub.app.fetch(req);
    };
    return impl as unknown as typeof fetch;
  }

  async close(): Promise<void> {
    await this.hub.close();
  }
}

/* -------------------------------------------------------------------------- */
/* Real Disk-Backed Pod (reopenable after simulated mid-apply crash)          */
/* -------------------------------------------------------------------------- */

class FuzzComputer {
  readonly dataDir: string;
  readonly dbPath: string;
  core!: HelmCore;
  secrets!: SecretStore;
  mcp!: McpClientManager;
  oauth!: McpOAuthManager;
  webApps!: WebAppsStore;
  dictation!: DictationService;
  triggers!: Triggers;
  sync!: AppSyncService;
  online = true;
  leftCompany = false;
  readonly notices: string[] = [];
  readonly personalAppIds = new Set<AppId>();
  readonly personalPageIds = new Set<PageId>();
  readonly answeredConflicts = new Map<string, string>();

  constructor(
    readonly personName: string,
    readonly deviceName: string,
    readonly apiKey: string,
    private readonly hub: FuzzHubDriver,
    parentDir: string,
  ) {
    this.dataDir = join(parentDir, `${personName}-${deviceName}`);
    mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = join(this.dataDir, "helm.db");
    this.boot();
  }

  /** Boot (or reboot after simulated crash) from the exact same SQLite DB & files on disk. */
  boot(): void {
    this.core = new HelmCore({ path: this.dbPath });
    this.core.ensureDefaultMainAgent({ modelConfig: DEFAULT_FLAGSHIP_MODEL });
    this.secrets = new SecretStore(join(this.dataDir, "secrets.json"), {});
    this.oauth = new McpOAuthManager({
      file: join(this.dataDir, "mcp-oauth.json"),
      redirectBaseUrl: () => "http://127.0.0.1:4242",
    });
    this.mcp = new McpClientManager(this.secrets, join(this.dataDir, "mcp-servers.json"), this.hub.createFetch(), this.oauth);
    this.webApps = new WebAppsStore(this.core);
    this.dictation = new DictationService({ core: this.core, secrets: this.secrets, env: {} });
    this.triggers = new Triggers({
      core: this.core,
      desk: { hubSetUp: () => false, decides: async () => "home", leads: () => true, sync: async () => true },
      logger: createLogger("error", "fuzz"),
      lateMs: 60_000,
    });
    this.sync = new AppSyncService({
      core: this.core,
      hub: {
        getActiveConnection: () => (this.online && !this.leftCompany ? { url: this.hub.url, apiKey: this.apiKey } : undefined),
        identity: { role: "member", userId: `usr_${this.personName}`, email: `${this.personName}@fuzz.test`, name: this.personName },
        deviceId: () => `dev_${this.personName}_${this.deviceName}`,
        onAuthRefused: (msg) => {
          this.leftCompany = true;
          void this.sync.onLeaveCompany(msg);
        },
      },
      fetch: this.hub.createFetch(),
      mcp: this.mcp,
      mcpOAuth: this.oauth,
      webApps: this.webApps,
      dictation: this.dictation,
      triggers: this.triggers,
      secrets: this.secrets,
      which: () => "/usr/bin/codex",
      dataDir: this.dataDir,
      onNotice: (m) => this.notices.push(m),
      pollJitterMs: 0,
    });
  }

  restart(): void {
    this.oauth.close();
    this.core.close();
    this.boot();
  }

  close(): void {
    this.oauth.close();
    this.core.close();
  }
}

/* -------------------------------------------------------------------------- */
/* Seeded AppDoc generator & mutators                                         */
/* -------------------------------------------------------------------------- */

function makeBaseCompanyApp(_hubAppId: string, name: string): AppDoc {
  return canonicalAppDoc(AppDocSchema.parse({
    schemaVersion: 1,
    id: "app_seed0001",
    name,
    icon: "box",
    description: `${name} workspace`,
    revision: 1,
    homePageId: "pg_orders",
    connections: {
      ops: { name: "Ops API", url: "https://ops.fuzz.test/mcp", why: "Load orders" },
    },
    pages: {
      pg_orders: {
        name: "Orders",
        components: ["cmp_head1", "cmp_tbl1", "cmp_btn1"],
      },
      pg_drivers: {
        name: "Drivers",
        components: ["cmp_head2", "cmp_code1"],
      },
    },
    components: {
      cmp_head1: { type: "widget", kind: "heading", label: "Orders heading", text: "Daily Orders" },
      cmp_tbl1: {
        type: "table",
        title: "Orders",
        query: "qry_orders",
        rowIdField: "id",
        columns: [
          { id: "col_ordId", field: "id", label: "Order" },
          { id: "col_cust", field: "customer", label: "Customer" },
          { id: "col_stat", field: "status", label: "Status" },
          { id: "col_note", field: "notes", label: "Notes" },
        ],
      },
      cmp_btn1: { type: "widget", kind: "button", label: "Export", action: "tool", actionId: "act_exp1" },
      cmp_head2: { type: "widget", kind: "heading", label: "Drivers heading", text: "Drivers" },
      cmp_code1: { type: "code", title: "Dispatch Map", html: "<div>v1</div>", js: "init();", fallback: "Dispatch map" },
    },
    queries: {
      qry_orders: {
        kind: "list",
        pageId: "pg_orders",
        connection: "ops",
        resource: "orders",
        fields: ["id", "customer", "status", "notes", "phone", "payout", "zone"],
        pageSize: 50,
      },
    },
    actions: {
      act_exp1: { label: "Export", connection: "ops", tool: "export_orders", input: {} },
    },
  }));
}

function syncPair(a: FuzzComputer, b: FuzzComputer): void {
  const ab = a.core.exportOpsSince(b.core.getSyncCursor());
  if (ab.length > 0) b.core.applyRemoteOps(ab);
  const ba = b.core.exportOpsSince(a.core.getSyncCursor());
  if (ba.length > 0) a.core.applyRemoteOps(ba);
}

/* -------------------------------------------------------------------------- */
/* Run One Fuzz Company (N rounds)                                            */
/* -------------------------------------------------------------------------- */

interface FuzzStats {
  rounds: number;
  releases: number;
  edits: number;
  outages: number;
  crashes: number;
  conflictsResolved: number;
  recalls: number;
  goBacks: number;
  offboardings: number;
}

async function runCompany(seed: number, rounds: number, verbose: boolean, stats: FuzzStats, realHub: boolean): Promise<void> {
  const rng = new Rng(seed);
  const rootDir = mkdtempSync(join(tmpdir(), `helm-fuzz-co-${seed}-`));
  const computers: FuzzComputer[] = [];
  const hub: FuzzHubDriver = realHub ? new RealHubAdapter(rootDir) : new FuzzHub();

  try {
    const hubAppId = "laundry-ops" as HubAppId;
    let companyDoc = makeBaseCompanyApp(hubAppId, "Laundry Ops");
    const docHistory: AppDoc[] = [structuredClone(companyDoc)];
    await hub.publishApp({ hubAppId, doc: companyDoc, words: "Initial Laundry Ops." });

    let setupItems: HubSetupItemSpec[] = [
      { kind: "app", itemId: hubAppId, label: "Laundry Ops", who: "everybody", must: false, locked: [], data: { hubAppId } },
      { kind: "connection", itemId: "ops_api", label: "Ops API", who: "everybody", must: true, locked: [], data: { id: "ops_api", name: "Ops API", transport: "http", url: "https://ops.fuzz.test/mcp", oauth: { enabled: true, scopes: ["read"] } } },
      { kind: "skill", itemId: "triage", label: "Order Triage", who: "everybody", must: false, locked: [], data: { slug: "triage", title: "Order Triage", description: "Triage guide", body: "Step 1: Check order.\nStep 2: Notify driver.\nStep 3: Close ticket." } },
      { kind: "fact", itemId: "sla", label: "Delivery SLA", who: "everybody", must: false, locked: [], data: { title: "Delivery SLA", summary: "Deliver within 24 hours.", body: "Deliver within 24 hours." } },
      { kind: "site", itemId: "portal", label: "Ops Portal", who: "everybody", must: false, locked: [], data: { id: "portal", name: "Ops Portal", url: "https://portal.fuzz.test" } },
      { kind: "dictation_word", itemId: "laundromat", label: "laundromat", who: "everybody", must: false, locked: [], data: { word: "laundromat" } },
      { kind: "dictation_snippet", itemId: ";eta", label: ";eta", who: "everybody", must: false, locked: [], data: { trigger: ";eta", replacement: "Arriving soon." } },
      { kind: "schedule", itemId: "daily_check", label: "Daily Check", who: "everybody", must: false, locked: [], data: { name: "Daily Check", when: { kind: "repeat", cron: "0 8 * * *", timezone: "UTC" }, say: "Check open orders.", enabled: true } },
    ];
    const setupHistory: HubSetupItemSpec[][] = [structuredClone(setupItems)];
    await hub.publishSetup("Company setup v1.", setupItems);

    const people = ["ada", "bob"];
    const byPerson = new Map<string, [FuzzComputer, FuzzComputer]>();
    for (const p of people) {
      const [key1, key2] = await hub.provisionPerson(p);
      const c1 = new FuzzComputer(p, "laptop", key1, hub, rootDir);
      const c2 = new FuzzComputer(p, "desktop", key2, hub, rootDir);
      computers.push(c1, c2);
      byPerson.set(p, [c1, c2]);
      await c1.sync.setupSync({ agreed: [] });
      await c2.sync.setupSync({ agreed: [] });
      syncPair(c1, c2);
      // Give each person a personal app that must NEVER vanish!
      const pApp = c1.core.apps.create({
        doc: canonicalAppDoc(AppDocSchema.parse({
          schemaVersion: 1,
          id: `app_pers${p}01` as AppId,
          name: `${p}'s Personal Notes`,
          revision: 1,
          homePageId: "pg_pers1",
          pages: { pg_pers1: { name: "Notes", components: [] } },
          components: {},
          queries: {},
        })),
      });
      c1.personalAppIds.add(pApp.app.id);
      c2.personalAppIds.add(pApp.app.id);
      syncPair(c1, c2);
    }

    let recalledBtn = false;
    let mustFactAdded = false;
    let editCounter = 0;

    for (let r = 1; r <= rounds; r++) {
      stats.rounds++;
      const action = rng.int(1, 100);

      if (action <= 20) {
        // --- Company app or setup release ---
        stats.releases++;
        const kind = rng.int(1, 8);
        if (kind === 1) {
          // Rename page AND update heading (causes real same_field conflicts with user heading edits!)
          companyDoc = structuredClone(companyDoc);
          companyDoc.pages.pg_orders!.name = `Orders R${r}`;
          if (companyDoc.components.cmp_head1?.type === "widget" && companyDoc.components.cmp_head1.kind === "heading") {
            companyDoc.components.cmp_head1.text = `Company Orders R${r}`;
          }
          companyDoc.revision++;
          docHistory.push(structuredClone(companyDoc));
          await hub.publishApp({
            hubAppId,
            doc: companyDoc,
            words: `Renamed Orders page for release ${r}.`,
            locks: rng.chance(0.2) ? ["components.cmp_head1.text"] : [],
          });
        } else if (kind === 2) {
          // Add/remove payout column OR rename/remove `col_note` (causes real delete_edit / same_field conflicts!)
          companyDoc = structuredClone(companyDoc);
          const tbl = companyDoc.components.cmp_tbl1;
          if (tbl?.type === "table") {
            if (rng.chance(0.5)) {
              const hasPayout = tbl.columns.some((c) => c.id === "col_payout");
              if (hasPayout) {
                tbl.columns = tbl.columns.filter((c) => c.id !== "col_payout");
              } else {
                tbl.columns.push({ id: "col_payout", field: "payout", label: `Payout R${r}` });
              }
            } else {
              const noteCol = tbl.columns.find((c) => c.id === "col_note");
              if (noteCol && rng.chance(0.4)) {
                tbl.columns = tbl.columns.filter((c) => c.id !== "col_note");
              } else if (noteCol) {
                noteCol.label = `Company Notes R${r}`;
              } else {
                tbl.columns.push({ id: "col_note", field: "notes", label: `Notes R${r}` });
              }
            }
          }
          companyDoc.revision++;
          docHistory.push(structuredClone(companyDoc));
          await hub.publishApp({ hubAppId, doc: companyDoc, words: `Updated table columns in release ${r}.` });
        } else if (kind === 3) {
          // Update code part (triggers 3-option `code_both` conflict when user also edited it!)
          companyDoc = structuredClone(companyDoc);
          const code = companyDoc.components.cmp_code1;
          if (code?.type === "code") code.html = `<div>Company Map R${r}</div>`;
          companyDoc.revision++;
          docHistory.push(structuredClone(companyDoc));
          await hub.publishApp({ hubAppId, doc: companyDoc, words: `Improved Dispatch Map in release ${r}.` });
        } else if (kind === 4 && !recalledBtn && r > Math.floor(rounds / 3)) {
          // Recall old export button (`must go`)
          recalledBtn = true;
          stats.recalls++;
          companyDoc = structuredClone(companyDoc);
          companyDoc.pages.pg_orders!.components = companyDoc.pages.pg_orders!.components.filter((x) => x !== "cmp_btn1");
          delete companyDoc.components.cmp_btn1;
          if (companyDoc.actions) delete companyDoc.actions.act_exp1;
          companyDoc.revision++;
          docHistory.push(structuredClone(companyDoc));
          await hub.publishApp({
            hubAppId,
            doc: companyDoc,
            words: "Removed old Export button for safety.",
            recalls: [{ targetId: "cmp_btn1", kind: "component", mode: "remove", reason: "Old export was unsafe", at: "2027-01-01T00:00:00.000Z" }],
          });
        } else if (kind === 5 && docHistory.length >= 2) {
          // Admin rollback of app doc (except never resurrect recalled btn)
          const prior = structuredClone(docHistory[rng.int(0, docHistory.length - 2)]!);
          if (recalledBtn) {
            prior.pages.pg_orders!.components = prior.pages.pg_orders!.components.filter((x) => x !== "cmp_btn1");
            delete prior.components.cmp_btn1;
            if (prior.actions) delete prior.actions.act_exp1;
          }
          prior.revision = companyDoc.revision + 1;
          companyDoc = prior;
          docHistory.push(structuredClone(companyDoc));
          await hub.publishApp({ hubAppId, doc: companyDoc, words: `Rolled back Laundry Ops in release ${r}.` });
        } else if (kind === 6 || kind === 8) {
          // Update skill / fact / word / must-have in company setup
          setupItems = structuredClone(setupItems);
          const sk = setupItems.find((i) => i.kind === "skill" && i.itemId === "triage");
          if (sk) {
            sk.data = { slug: "triage", title: "Order Triage", description: "Triage guide", body: `Step 1: Check order (R${r}).\nStep 2: Notify driver.\nStep 3: Close ticket.` };
          }
          const fact = setupItems.find((i) => i.kind === "fact" && i.itemId === "sla");
          if (fact) {
            fact.data = { title: "Delivery SLA", summary: `Deliver within ${12 + (r % 24)} hours.`, body: `Deliver within ${12 + (r % 24)} hours.` };
          }
          if (!mustFactAdded && rng.chance(0.4)) {
            mustFactAdded = true;
            setupItems.push({
              kind: "fact",
              itemId: "must_safety",
              label: "Safety Rule",
              who: "everybody",
              must: true,
              locked: [],
              data: { title: "Safety Rule", summary: "Always tag bags.", body: "Always tag bags." },
            });
          }
          setupHistory.push(structuredClone(setupItems));
          await hub.publishSetup(`Updated company guides in release ${r}.`, setupItems);
        } else {
          // Mistake removal or rollback of optional site in company setup
          setupItems = structuredClone(setupItems);
          const hasPortal = setupItems.some((i) => i.kind === "site" && i.itemId === "portal");
          if (hasPortal) {
            setupItems = setupItems.filter((i) => !(i.kind === "site" && i.itemId === "portal"));
            setupHistory.push(structuredClone(setupItems));
            await hub.publishSetup(`Removed Ops Portal in release ${r}.`, setupItems);
          } else {
            setupItems.push({ kind: "site", itemId: "portal", label: "Ops Portal", who: "everybody", must: false, locked: [], data: { id: "portal", name: "Ops Portal", url: "https://portal.fuzz.test" } });
            setupHistory.push(structuredClone(setupItems));
            await hub.publishSetup(`Restored Ops Portal in release ${r}.`, setupItems);
          }
        }
      } else if (action <= 45) {
        // --- Personal edit on a random computer ---
        const c = rng.pick(computers);
        if (c.leftCompany) continue;
        stats.edits++;
        editCounter++;
        const coApp = c.core.apps.list().find((a) => a.origin?.hubAppId === hubAppId);
        if (coApp) {
          const curDoc = c.core.apps.getDoc(coApp.id);
          if (curDoc) {
            const nextDoc = structuredClone(curDoc);
            const editKind = rng.int(1, 5);
            if (editKind === 1 && nextDoc.components.cmp_tbl1?.type === "table") {
              const colId = `col_u${c.personName}${editCounter}`;
              if (nextDoc.components.cmp_tbl1.columns.length < 25) {
                nextDoc.components.cmp_tbl1.columns.push({ id: colId, field: "phone", label: `Phone ${editCounter}` });
              }
            } else if (editKind === 2 && nextDoc.components.cmp_tbl1?.type === "table") {
              const noteCol = nextDoc.components.cmp_tbl1.columns.find((col) => col.id === "col_note");
              if (noteCol) noteCol.label = `Notes ${c.deviceName} ${editCounter}`;
            } else if (editKind === 3 && Object.keys(nextDoc.pages).length < 12) {
              const pid = `pg_usr${String(editCounter).padStart(4, "0")}` as PageId;
              nextDoc.pages[pid] = { name: `My Page ${editCounter}`, components: [] };
              c.personalPageIds.add(pid);
            } else if (editKind === 4 && nextDoc.components.cmp_code1?.type === "code") {
              nextDoc.components.cmp_code1.html = `<div>${c.personName} custom ${editCounter}</div>`;
            } else if (nextDoc.components.cmp_head1?.type === "widget" && nextDoc.components.cmp_head1.kind === "heading") {
              nextDoc.components.cmp_head1.text = `My Orders ${editCounter}`;
            }
            nextDoc.revision++;
            if (staticCheckApp(nextDoc).ok) {
              c.core.apps.commitVersion({ appId: coApp.id, doc: nextDoc, by: "me", words: `Personal edit ${editCounter}` });
            }
          }
        }
        // Also occasionally edit skill locally
        if (rng.chance(0.35)) {
          const sk = c.core.skills.getBySlug("triage");
          if (sk && !sk.archivedAt) {
            c.core.skills.upsert({
              slug: "triage",
              body: `Step 1: Check order.\nStep 2: Notify driver.\nStep 3: Close ticket.\nPersonal tip ${editCounter}.`,
            });
          }
        }
      } else if (action <= 60) {
        // --- Toggle online/offline OR trigger Hub outage / corrupt release ---
        const mode = rng.int(1, 3);
        if (mode === 1) {
          const c = rng.pick(computers);
          c.online = !c.online;
        } else if (mode === 2) {
          hub.outage = !hub.outage;
          if (hub.outage) stats.outages++;
        } else {
          hub.corruptNextReleaseFor = hubAppId;
          stats.outages++;
        }
      } else if (action <= 78) {
        // --- Sync one online computer with Hub (sometimes crashing mid-apply!) ---
        const c = rng.pick(computers);
        if (!c.online || c.leftCompany) continue;
        const crashMid = rng.chance(0.18);
        const beforeSnap = new Map<string, string>();
        for (const a of c.core.apps.list()) {
          const d = c.core.apps.getDoc(a.id);
          if (d) beforeSnap.set(a.id, hashAppDoc(d));
        }
        if (crashMid) {
          stats.crashes++;
          hub.failAfterRequests = rng.int(1, 2);
        }
        try {
          await c.sync.setupSync({ agreed: [] });
          await c.sync.updateCheck({});
        } catch {
          // Outage or simulated crash mid-apply!
        } finally {
          hub.failAfterRequests = null;
        }
        if (crashMid) {
          c.restart();
        }
        if (hub.outage) {
          // During an outage, every app's working doc stays identical!
          for (const [id, oldHash] of beforeSnap) {
            const cur = c.core.apps.getDoc(id);
            assertInvariant(
              cur && hashAppDoc(cur) === oldHash,
              `seed=${seed} r=${r} crashMid=${crashMid}: outage mutated app ${id} (cur=${cur ? hashAppDoc(cur) : "undefined"}, old=${oldHash})`,
            );
          }
        }
      } else if (action <= 84) {
        // --- OpLog sync between a person's two computers ---
        const pair = byPerson.get(rng.pick(people))!;
        if (pair[0].online && pair[1].online && !pair[0].leftCompany && !pair[1].leftCompany) {
          syncPair(pair[0], pair[1]);
        }
      } else if (action <= 94) {
        // --- Resolve open conflicts (apps + setup items) on a computer ---
        const c = rng.pick(computers);
        if (c.leftCompany) continue;
        for (const a of c.core.apps.list()) {
          if (a.conflicts.length > 0) {
            const answers = a.conflicts.map((cnf) => {
              const choice = rng.chance(0.5) ? ("mine" as const) : ("theirs" as const);
              c.answeredConflicts.set(`app|${a.id}|${cnf.field}|${cnf.theirsHash}`, choice);
              return { conflictId: cnf.id, choice };
            });
            await c.sync.resolveConflict({ appId: a.id, answers });
            stats.conflictsResolved += answers.length;
          }
        }
        for (const item of c.core.setupItems.list({ state: "conflict" })) {
          if (item.kind !== "app" && item.conflicts.length > 0) {
            const answers = item.conflicts.map((cnf) => ({
              conflictId: cnf.id,
              choice: rng.chance(0.5) ? ("mine" as const) : ("theirs" as const),
            }));
            await c.sync.setupResolveConflict({ kind: item.kind, itemId: item.itemId, answers });
            stats.conflictsResolved += answers.length;
          }
        }
      } else if (action <= 98) {
        // --- Go back on an app or setup item ---
        const c = rng.pick(computers);
        if (c.leftCompany) continue;
        const coApp = c.core.apps.list().find((a) => a.origin?.hubAppId === hubAppId);
        if (coApp) {
          const hist = c.core.apps.listVersions(coApp.id, 10);
          if (hist.length >= 2) {
            const target = hist[rng.int(1, hist.length - 1)]!;
            c.core.apps.goBack(coApp.id, target.id);
            stats.goBacks++;
          }
        }
      } else {
        // --- Test offboarding on Bob late in the run ---
        const bobPair = byPerson.get("bob")!;
        if (r > Math.floor(rounds * 0.85) && !bobPair[0].leftCompany) {
          stats.offboardings++;
          const cacheDir = join(bobPair[0].dataDir, "app-cache");
          mkdirSync(cacheDir, { recursive: true });
          const cacheFile = join(cacheDir, "orders.json");
          writeFileSync(cacheFile, JSON.stringify({ secret: true }), { mode: 0o600 });
          await hub.revokePerson("bob", bobPair[0].apiKey);
          bobPair[0].leftCompany = true;
          await bobPair[0].sync.onLeaveCompany("You left the company.");
          assertInvariant(!existsSync(cacheFile), `seed=${seed} r=${r}: offboarding left cache file`);
          const daily = bobPair[0].triggers.list().find((t) => t.name === "Daily Check");
          assertInvariant(!daily || !daily.enabled, `seed=${seed} r=${r}: offboarding left company schedule running`);
          for (const pId of bobPair[0].personalAppIds) {
            assertInvariant(bobPair[0].core.apps.get(pId), `seed=${seed} r=${r}: offboarding deleted personal app ${pId}`);
          }
        }
      }

      // --- Per-round invariants across EVERY computer ---
      for (const c of computers) {
        const apps = c.core.apps.list();
        // 1. No duplicate hubAppIds
        const seenHubIds = new Set<string>();
        for (const a of apps) {
          if (a.origin?.hubAppId) {
            assertInvariant(!seenHubIds.has(a.origin.hubAppId), `seed=${seed} r=${r}: duplicate hubAppId ${a.origin.hubAppId} on ${c.personName}-${c.deviceName}`);
            seenHubIds.add(a.origin.hubAppId);
          }
          // 2. Every app is schema-valid & passes staticCheckApp
          const doc = c.core.apps.getDoc(a.id);
          assertInvariant(doc, `seed=${seed} r=${r}: missing doc for ${a.id}`);
          assertInvariant(AppDocSchema.safeParse(doc).success, `seed=${seed} r=${r}: invalid AppDoc ${a.id}`);
          const chk = staticCheckApp(doc);
          assertInvariant(chk.ok, `seed=${seed} r=${r}: staticCheckApp failed on ${a.id}: ${chk.oneLineIssues.join("; ")}`);
          // 3. Plain English news & conflict questions (2–3 options, zero jargon)
          if (a.news?.words) assertPlain(a.news.words, `seed=${seed} r=${r} app news`);
          for (const cnf of a.conflicts) {
            assertPlain(cnf.question, `seed=${seed} r=${r} conflict question`);
            assertInvariant(cnf.options.length >= 2 && cnf.options.length <= 3, `seed=${seed} r=${r} conflict options count ${cnf.options.length}`);
            for (const o of cnf.options) assertPlain(o.label, `seed=${seed} r=${r} conflict option`);
          }
        }
        // 4. Personal apps NEVER vanish
        for (const pId of c.personalAppIds) {
          assertInvariant(c.core.apps.get(pId), `seed=${seed} r=${r}: personal app ${pId} disappeared on ${c.personName}-${c.deviceName}`);
        }
      }
    }

    // --- Final Convergence Check (clear outages, bring Ada's computers online, sync & verify) ---
    hub.outage = false;
    hub.corruptNextReleaseFor = undefined;
    hub.failAfterRequests = null;
    const [adaLap, adaDsk] = byPerson.get("ada")!;
    adaLap.online = true;
    adaDsk.online = true;

    syncPair(adaLap, adaDsk);
    await adaLap.sync.setupSync({ agreed: [] });
    await adaLap.sync.updateCheck({});
    await adaDsk.sync.setupSync({ agreed: [] });
    await adaDsk.sync.updateCheck({});
    syncPair(adaLap, adaDsk);
    await adaLap.sync.updateCheck({});
    await adaDsk.sync.updateCheck({});

    const lapCoApp = adaLap.core.apps.list().find((a) => a.origin?.hubAppId === hubAppId);
    const dskCoApp = adaDsk.core.apps.list().find((a) => a.origin?.hubAppId === hubAppId);
    assertInvariant(lapCoApp && dskCoApp, `seed=${seed}: Ada missing company app after convergence`);
    assertInvariant(lapCoApp.id === dskCoApp.id, `seed=${seed}: Ada devices diverged on appId`);
    const latestRelNum = hub.latestAppReleaseNumber(hubAppId);
    assertInvariant(lapCoApp.origin?.release === latestRelNum, `seed=${seed}: Laptop at ${lapCoApp.origin?.release}, expected ${latestRelNum}`);
    assertInvariant(dskCoApp.origin?.release === latestRelNum, `seed=${seed}: Desktop at ${dskCoApp.origin?.release}, expected ${latestRelNum}`);

    const lapDoc = adaLap.core.apps.getDoc(lapCoApp.id)!;
    const dskDoc = adaDsk.core.apps.getDoc(dskCoApp.id)!;
    if (recalledBtn) {
      assertInvariant(!lapDoc.components.cmp_btn1, `seed=${seed}: Laptop still has recalled cmp_btn1`);
      assertInvariant(!dskDoc.components.cmp_btn1, `seed=${seed}: Desktop still has recalled cmp_btn1`);
    }
    if (mustFactAdded) {
      assertInvariant(adaLap.core.setupItems.get("fact", "must_safety")?.state === "on", `seed=${seed}: Laptop missing must_safety`);
      assertInvariant(adaDsk.core.setupItems.get("fact", "must_safety")?.state === "on", `seed=${seed}: Desktop missing must_safety`);
    }

    // Company news has zero jargon
    const finalStatus = await adaLap.sync.setupStatus();
    for (const n of finalStatus.news) assertPlain(n.words, `seed=${seed} company news`);

    if (verbose) {
      console.log(`seed=${seed} OK (${rounds} rounds, latestAppRel=${latestRelNum}, setupRel=${hub.setupReleaseCount()})`);
    }
  } finally {
    for (const c of computers) {
      try { c.close(); } catch { /* ignore */ }
    }
    try { await hub.close(); } catch { /* ignore */ }
    rmSync(rootDir, { recursive: true, force: true });
  }
}

/* -------------------------------------------------------------------------- */
/* CLI Entrypoint                                                             */
/* -------------------------------------------------------------------------- */

function parseArgs(argv: string[]): { totalRounds: number; startSeed: number; roundsPerCompany: number; verbose: boolean; realHub: boolean } {
  let totalRounds = 2500;
  let startSeed = 1001;
  let roundsPerCompany = 50;
  let verbose = false;
  let realHub = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--rounds" && argv[i + 1]) totalRounds = Math.max(1, Number(argv[++i]));
    else if (a === "--seed" && argv[i + 1]) {
      startSeed = Number(argv[++i]);
      roundsPerCompany = totalRounds;
    } else if (a === "--start" && argv[i + 1]) startSeed = Number(argv[++i]);
    else if (a === "--per-company" && argv[i + 1]) roundsPerCompany = Math.max(1, Number(argv[++i]));
    else if (a === "--verbose") verbose = true;
    else if (a === "--real-hub") realHub = true;
  }
  return { totalRounds, startSeed, roundsPerCompany, verbose, realHub };
}

async function main(): Promise<void> {
  const { totalRounds, startSeed, roundsPerCompany, verbose, realHub } = parseArgs(process.argv.slice(2));
  const started = performance.now();
  const stats: FuzzStats = {
    rounds: 0,
    releases: 0,
    edits: 0,
    outages: 0,
    crashes: 0,
    conflictsResolved: 0,
    recalls: 0,
    goBacks: 0,
    offboardings: 0,
  };

  let seed = startSeed;
  let companies = 0;
  while (stats.rounds < totalRounds) {
    const batch = Math.min(roundsPerCompany, totalRounds - stats.rounds);
    await runCompany(seed, batch, verbose, stats, realHub);
    companies++;
    seed++;
  }

  if (totalRounds >= 2000) {
    assertInvariant(stats.releases > 50, `expected >50 releases, got ${stats.releases}`);
    assertInvariant(stats.edits > 50, `expected >50 edits, got ${stats.edits}`);
    assertInvariant(stats.outages > 20, `expected >20 outages, got ${stats.outages}`);
    assertInvariant(stats.crashes > 10, `expected >10 crashes, got ${stats.crashes}`);
    assertInvariant(stats.recalls > 5, `expected >5 recalls, got ${stats.recalls}`);
    assertInvariant(stats.conflictsResolved > 10, `expected >10 resolved conflicts, got ${stats.conflictsResolved}`);
    assertInvariant(stats.goBacks > 10, `expected >10 go-backs, got ${stats.goBacks}`);
    assertInvariant(stats.offboardings > 0, `expected >0 offboardings, got ${stats.offboardings}`);
  }

  const elapsedSec = ((performance.now() - started) / 1000).toFixed(2);
  console.log(
    `PASS: ${stats.rounds} rounds across ${companies} companies in ${elapsedSec}s ` +
    `(releases=${stats.releases}, edits=${stats.edits}, outages=${stats.outages}, crashes=${stats.crashes}, ` +
    `recalls=${stats.recalls}, conflictsResolved=${stats.conflictsResolved}, goBacks=${stats.goBacks}, offboardings=${stats.offboardings})`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
