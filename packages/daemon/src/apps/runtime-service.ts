import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HelmCore, HelmError } from "@helm/core";
import {
  type AppDoc,
  type AppId,
  type AppsActionInput,
  type AppsActionResult,
  type AppsAutoPageInput,
  type AppsAutoPageResult,
  type AppsCheckInput,
  type AppsCheckResult,
  type AppsConnectionsResult,
  type AppsPageInput,
  type AppsPageResult,
  type AppSourceState,
  type AppSummary,
  type ComponentId,
  type PageId,
  type QueryId,
  redactText,
  staticCheckApp,
  type StudioIssue,
  ulid,
} from "@helm/protocol";
import type { AutomationStore } from "../automations/store";
import type { McpToolInfo } from "../tools/mcp-client";
import type { McpOAuthManager } from "../tools/mcp-oauth";
import { ActionRequestLedger, type ActionLedgerEntry, runAppAction } from "./actions";
import { AppAnswerCache, ensurePrivateDir0700, writePrivateFile0600 } from "./answer-cache";
import { APPS_CACHE_DIR } from "./company-caches";
import { fetchRecordComments, fetchRecordHistory, promoteAutoPageIntoApp, runAutoPage } from "./auto-pages";
import { formatAdminRecallMessage, getActivePartRecalls, getWholeAppRecall } from "./recalls";
import { AppSchemaWatch, type ToolSchemaChange } from "./schema-watch";
import {
  classifyMcpFailure,
  companyConnectionIds,
  matchAppConnections,
  runAppPage,
  type RuntimeMcpClient,
  type SourcesRuntimeDeps,
} from "./sources";

export type FlaggedIssueHubStatus = "sent" | "waiting" | "no_hub";

export interface FlaggedAppIssue {
  issueId: string;
  appId: AppId;
  title: string;
  detail?: string;
  sourceId?: string;
  componentId?: ComponentId;
  at: string;
  queuedForHub: boolean;
  hubStatus?: FlaggedIssueHubStatus;
}

export interface AppRuntimeServiceDeps {
  mcp?: RuntimeMcpClient;
  mcpOAuth?: Pick<McpOAuthManager, "status" | "hasTokens">;
  automationStore?: Pick<AutomationStore, "get">;
  dataDir?: string;
  clock?: () => Date;
  sites?: () => readonly string[];
  identity?: { userId(): string | undefined; deviceId(): string | undefined };
  onSourceReady?: (event: { appId: string; pageId: string; queryId: string; state: AppSourceState }) => void;
  loadScript?: SourcesRuntimeDeps["loadScript"];
  /** Optional Hub hook for forwarding flagged issues when connected to a company Hub. */
  reportIssueToHub?: (
    issue: FlaggedAppIssue,
  ) => boolean | { issueId?: string; hubStatus: FlaggedIssueHubStatus } | Promise<boolean | { issueId?: string; hubStatus: FlaggedIssueHubStatus }>;
  pageTimeoutMs?: number;
  answerCacheTtlMs?: number;
}

const MAX_FLAGGED_ISSUES = 200;

/**
 * Runtime service for executing Helm App pages, actions, automatic record pages,
 * connection matching, pod-local answer caching, changed-tool detection, live checks,
 * record history/comments, and issue reporting.
 */
export class AppRuntimeService {
  readonly answerCache: AppAnswerCache;
  readonly schemaWatch: AppSchemaWatch;
  readonly actionLedger: ActionRequestLedger;
  private readonly clock: () => Date;
  private readonly issuesFilePath?: string;

  constructor(
    private readonly core: HelmCore,
    private readonly deps: AppRuntimeServiceDeps = {},
  ) {
    this.clock = deps.clock ?? (() => this.core.clock());
    this.answerCache = new AppAnswerCache({
      ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
      ...(deps.answerCacheTtlMs !== undefined ? { defaultTtlMs: deps.answerCacheTtlMs } : {}),
      clock: this.clock,
    });
    this.schemaWatch = new AppSchemaWatch({
      ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
      clock: this.clock,
    });
    this.actionLedger = new ActionRequestLedger({
      ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
      clock: this.clock,
    });
    if (deps.dataDir) {
      const dir = join(deps.dataDir, APPS_CACHE_DIR);
      try {
        ensurePrivateDir0700(dir);
      } catch {
        // An unwritable cache dir must never crash startup.
      }
      this.issuesFilePath = join(dir, "flagged-issues.json");
    }
  }

  private requireMcp(): RuntimeMcpClient {
    if (!this.deps.mcp) {
      throw new HelmError("unavailable", "No MCP client manager is configured in this daemon.");
    }
    return this.deps.mcp;
  }

  private sourcesDeps(): SourcesRuntimeDeps {
    return {
      core: this.core,
      mcp: this.requireMcp(),
      mcpOAuth: this.deps.mcpOAuth,
      automationStore: this.deps.automationStore,
      answerCache: this.answerCache,
      schemaWatch: this.schemaWatch,
      clock: this.clock,
      identity: this.deps.identity,
      onSourceReady: this.deps.onSourceReady,
      loadScript: this.deps.loadScript,
      pageTimeoutMs: this.deps.pageTimeoutMs,
    };
  }

  private loadAppAndDoc(appId: AppId, draftDoc?: AppDoc): {
    doc: AppDoc;
    slotBindings: Record<string, string>;
    isCompanyApp: boolean;
    hubAppId?: import("@helm/protocol").HubAppId;
  } {
    const app = this.core.apps.get(appId);
    const maybeDeleted = app ?? this.core.apps.get(appId, { includeDeleted: true });
    if (maybeDeleted?.origin?.hubAppId) {
      const wholeRecall = getWholeAppRecall(this.core, maybeDeleted.origin.hubAppId);
      if (wholeRecall) {
        throw new HelmError("forbidden", formatAdminRecallMessage(wholeRecall.reason));
      }
    }
    if (draftDoc) {
      return {
        doc: draftDoc,
        slotBindings: app?.slotBindings ?? {},
        isCompanyApp: Boolean(app?.origin),
        ...(app?.origin?.hubAppId ? { hubAppId: app.origin.hubAppId } : {}),
      };
    }
    if (!app) throw new HelmError("not_found", `App ${appId} was not found.`);
    const doc = this.core.apps.getDoc(appId);
    if (!doc) throw new HelmError("not_found", `App ${appId} has no readable version.`);
    return {
      doc,
      slotBindings: app.slotBindings,
      isCompanyApp: Boolean(app.origin),
      ...(app.origin?.hubAppId ? { hubAppId: app.origin.hubAppId } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Pages & Sources
  // ---------------------------------------------------------------------------

  async page(
    input: AppsPageInput,
    signal?: AbortSignal,
    opts?: { onSourceReady?: (queryId: QueryId, state: AppSourceState) => void },
  ): Promise<AppsPageResult> {
    const { doc, slotBindings, isCompanyApp } = this.loadAppAndDoc(input.appId, input.draftDoc);
    if (!doc.pages[input.pageId]) {
      throw new HelmError("not_found", `Page ${input.pageId} does not exist in "${doc.name}".`);
    }
    try {
      return await runAppPage(doc, slotBindings, input, this.sourcesDeps(), {
        isCompanyApp,
        signal,
        onSourceReady: opts?.onSourceReady,
      });
    } catch (e) {
      if (e instanceof HelmError) throw e;
      throw new HelmError("bad_request", e instanceof Error ? e.message : String(e));
    }
  }

  // ---------------------------------------------------------------------------
  // Actions & Forms
  // ---------------------------------------------------------------------------

  async action(input: AppsActionInput, signal?: AbortSignal): Promise<AppsActionResult> {
    // Confirmation and action rules for real writes are ALWAYS decided from the saved app,
    // never from a caller-supplied `draftDoc` (only `dryRun` previews may use `draftDoc`).
    const { doc, slotBindings, hubAppId } = this.loadAppAndDoc(
      input.appId,
      input.dryRun ? input.draftDoc : undefined,
    );
    if (hubAppId) {
      const partRecalls = getActivePartRecalls(this.core, hubAppId);
      const targetAct = input.actionId ?? input.actionKey;
      const recalledAct = partRecalls.find((r) => r.kind === "action" && r.targetId === targetAct);
      if (recalledAct) {
        return {
          ok: false,
          status: "error",
          requestId: input.requestId,
          message: formatAdminRecallMessage(recalledAct.reason),
        };
      }
      if (input.componentId) {
        const recalledComp = partRecalls.find((r) => r.kind === "component" && r.targetId === input.componentId);
        if (recalledComp) {
          return {
            ok: false,
            status: "error",
            requestId: input.requestId,
            message: formatAdminRecallMessage(recalledComp.reason),
          };
        }
      }
    }
    return await runAppAction(
      doc,
      slotBindings,
      input,
      {
        core: this.core,
        mcp: this.requireMcp(),
        mcpOAuth: this.deps.mcpOAuth,
        automationStore: this.deps.automationStore,
        loadScript: this.deps.loadScript,
        answerCache: this.answerCache,
        schemaWatch: this.schemaWatch,
        ledger: this.actionLedger,
        clock: this.clock,
        identity: this.deps.identity,
      },
      signal,
    );
  }

  /** Look up the persisted state of a past or uncertain action request by `requestId`. */
  getActionStatus(requestId: string): ActionLedgerEntry | undefined {
    return this.actionLedger.get(requestId);
  }

  /** List recent action requests (newest first), optionally scoped to one app. */
  listActionRequests(appId?: AppId): ActionLedgerEntry[] {
    return this.actionLedger.list(appId);
  }

  // ---------------------------------------------------------------------------
  // Free Record Pages (`auto:`) & Promotion
  // ---------------------------------------------------------------------------

  async autoPage(input: AppsAutoPageInput, signal?: AbortSignal): Promise<AppsAutoPageResult> {
    return await runAutoPage(input, this.sourcesDeps(), signal);
  }

  async promoteAutoPage(input: {
    appId: AppId;
    connection: string;
    resource: string;
    kind: "list" | "detail" | "form";
  }): Promise<{ summary: AppSummary; doc: AppDoc; pageId: PageId }> {
    return await promoteAutoPageIntoApp(input, this.sourcesDeps());
  }

  // ---------------------------------------------------------------------------
  // Static + Live Check
  // ---------------------------------------------------------------------------

  async check(input: AppsCheckInput, signal?: AbortSignal): Promise<AppsCheckResult> {
    const app = input.appId ? this.core.apps.get(input.appId) : undefined;
    const doc = input.doc ?? (input.appId ? this.core.apps.getDoc(input.appId) : undefined);
    if (!doc) {
      throw new HelmError("not_found", input.appId ? `App ${input.appId} was not found.` : "Provide an appId or doc to check.");
    }

    const staticRes = staticCheckApp(doc, {
      requireConnections: input.requireConnections,
      requireCopy: input.requireCopy,
      ...(this.deps.sites ? { sites: this.deps.sites() } : {}),
    });

    if (!input.live) {
      return {
        ok: staticRes.ok,
        releaseReady: staticRes.releaseReady,
        issues: staticRes.issues,
        oneLineIssues: staticRes.oneLineIssues,
        liveChecked: false,
      };
    }

    const mcp = this.requireMcp();
    const slotBindings = app?.slotBindings ?? {};
    const issues: StudioIssue[] = [...staticRes.issues];
    const addIssue = (issue: StudioIssue) => issues.push(issue);

    // 1. Verify connection matching & tool availability
    const matches = matchAppConnections(doc, slotBindings, {
      core: this.core,
      mcp,
      mcpOAuth: this.deps.mcpOAuth,
    });
    const toolsBySlot = new Map<string, McpToolInfo[]>();

    for (const m of matches) {
      if (m.state === "missing") {
        addIssue({
          severity: "blocker",
          code: "connection_missing",
          message: `Connection "${m.name}" is not set up on this computer.`,
          path: `connections.${m.slot}`,
        });
        continue;
      }
      if (m.state === "needs_signin") {
        addIssue({
          severity: "blocker",
          code: "not_signed_in",
          message: `Sign in to "${m.name}" before checking this app.`,
          path: `connections.${m.slot}`,
        });
        continue;
      }
      if (m.state === "needs_consent" || m.state === "ambiguous") {
        addIssue({
          severity: "blocker",
          code: "connection_unbound",
          message: `Choose which local server backs "${m.name}".`,
          path: `connections.${m.slot}`,
        });
        continue;
      }
      if (m.boundConnectionId) {
        try {
          const tools = await mcp.discoverTools(m.boundConnectionId, { refresh: true });
          const changes = this.schemaWatch.observeTools(m.boundConnectionId, tools);
          for (const ch of changes) {
            addIssue({
              severity: "warning",
              code: "tool_changed",
              message: ch.summary,
              path: `connections.${m.slot}`,
            });
          }
          toolsBySlot.set(m.slot, tools);
        } catch (e) {
          const err = classifyMcpFailure(m.name, e);
          addIssue({
            severity: "blocker",
            code: err.kind,
            message: err.message,
            path: `connections.${m.slot}`,
          });
        }
      }
    }

    // 2. Verify every action & form has its tool and required arguments on the live server
    const checkActionLive = (
      slot: string,
      toolName: string,
      argKeys: readonly string[],
      path: string,
      componentId?: ComponentId,
    ) => {
      const tools = toolsBySlot.get(slot);
      if (!tools) return;
      const toolDef = tools.find((t) => t.name === toolName);
      if (!toolDef) {
        addIssue({
          severity: "blocker",
          code: "tool_missing",
          message: `Tool "${toolName}" is not available on "${slot}".`,
          path,
          ...(componentId ? { componentId } : {}),
        });
        return;
      }
      const schema = toolDef.inputSchema && typeof toolDef.inputSchema === "object" ? toolDef.inputSchema : {};
      const props = schema.properties && typeof schema.properties === "object" ? (schema.properties as Record<string, unknown>) : {};
      const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
      for (const req of required) {
        if (req === "idempotency_key" || req === "idempotencyKey") continue;
        if (!argKeys.includes(req)) {
          addIssue({
            severity: "blocker",
            code: "missing_argument",
            message: `Action "${toolName}" is missing required argument "${req}".`,
            path,
            ...(componentId ? { componentId } : {}),
          });
        }
      }
      if (schema.additionalProperties === false) {
        for (const key of argKeys) {
          if (!(key in props)) {
            addIssue({
              severity: "blocker",
              code: "unknown_argument",
              message: `Action "${toolName}" does not accept argument "${key}".`,
              path,
              ...(componentId ? { componentId } : {}),
            });
          }
        }
      }
    };

    for (const [aid, act] of Object.entries(doc.actions ?? {})) {
      checkActionLive(act.connection, act.tool, Object.keys(act.input), `actions.${aid}`);
    }
    for (const [cid, c] of Object.entries(doc.components) as [ComponentId, AppDoc["components"][ComponentId]][]) {
      if (c.type === "form") {
        const keys = [...Object.keys(c.fixedInput ?? {}), ...c.fields.map((f) => f.name)];
        checkActionLive(c.connection, c.tool, keys, `components.${cid}`, cid);
      } else if (c.type === "table") {
        if (c.batchAction) {
          checkActionLive(c.batchAction.connection, c.batchAction.tool, Object.keys(c.batchAction.input), `components.${cid}.batchAction`, cid);
        }
        c.rowButtons?.forEach((b, i) => {
          if (b.action) {
            checkActionLive(b.action.connection, b.action.tool, Object.keys(b.action.input), `components.${cid}.rowButtons.${i}.action`, cid);
          }
        });
      } else if (c.type === "detail") {
        c.actions?.forEach((a, i) => {
          checkActionLive(a.connection, a.tool, Object.keys(a.input), `components.${cid}.actions.${i}`, cid);
        });
      } else if (c.type === "widget" && c.kind === "button" && c.toolAction) {
        checkActionLive(c.toolAction.connection, c.toolAction.tool, Object.keys(c.toolAction.input), `components.${cid}.toolAction`, cid);
      }
    }

    // 3. Run every page's read-only sources live (only pages that do not require an external record id param)
    for (const [pageId, page] of Object.entries(doc.pages) as [PageId, AppDoc["pages"][PageId]][]) {
      const hasRequiredParam = Object.values(page.params ?? {}).some((p) => p.required !== false);
      const hasQueries = Object.values(doc.queries).some((q) => q.pageId === pageId);
      if (!hasQueries || hasRequiredParam) continue;
      if (signal?.aborted) break;

      const pageRes = await runAppPage(
        doc,
        slotBindings,
        { appId: doc.id, pageId, fresh: true },
        this.sourcesDeps(),
        { isCompanyApp: Boolean(app?.origin), signal },
      );

      for (const [qid, st] of Object.entries(pageRes.sources)) {
        if (st.status === "error") {
          addIssue({
            severity: "blocker",
            code: st.errorKind ?? "source_failed",
            message: st.schemaDiff
              ? `Source "${qid}" on "${page.name}": ${st.schemaDiff}`
              : `Source "${qid}" on "${page.name}" failed: ${st.errorMessage ?? "unknown error"}`,
            path: `queries.${qid}`,
            pageId,
            queryId: qid as QueryId,
          });
        }
      }
      for (const w of pageRes.warnings) {
        addIssue({
          severity: "warning",
          code: "runtime_warning",
          message: w,
          path: `pages.${pageId}`,
          pageId,
        });
      }
    }

    const ok = !issues.some((i) => i.severity === "error");
    const releaseReady = !issues.some((i) => i.severity !== "warning");
    const oneLineIssues = issues
      .filter((i) => i.severity !== "warning")
      .map((i) => (i.path ? `${i.path}: ${i.message}` : i.message));

    return {
      ok,
      releaseReady,
      issues,
      oneLineIssues,
      liveChecked: true,
    };
  }

  // ---------------------------------------------------------------------------
  // Connections inspection
  // ---------------------------------------------------------------------------

  async connections(input: { appId?: AppId; doc?: AppDoc }): Promise<AppsConnectionsResult> {
    const mcp = this.requireMcp();
    const servers = mcp.list();
    const companyIds = companyConnectionIds(this.core, servers);

    let matches: AppsConnectionsResult["connections"] = [];
    if (input.doc || input.appId) {
      const app = input.appId ? this.core.apps.get(input.appId) : undefined;
      const doc = input.doc ?? (input.appId ? this.core.apps.getDoc(input.appId) : undefined);
      if (doc) {
        matches = matchAppConnections(doc, app?.slotBindings ?? {}, {
          core: this.core,
          mcp,
          mcpOAuth: this.deps.mcpOAuth,
        });
      }
    }

    const available = servers.map((s) => {
      const cached = mcp.cachedTools?.(s.id);
      const oauthSt = this.deps.mcpOAuth?.status(s.id);
      const connected = s.enabled && (!s.oauth?.enabled || oauthSt?.state === "authorized");
      return {
        id: s.id,
        name: s.name || s.id,
        ...(s.url ? { url: s.url } : {}),
        connected,
        fromCompany: companyIds.has(s.id),
        ...(cached
          ? {
              tools: cached.map((t) => ({
                name: t.name,
                ...(t.description ? { description: t.description.slice(0, 200) } : {}),
                ...(typeof t.annotations?.readOnlyHint === "boolean" ? { readOnly: t.annotations.readOnlyHint } : {}),
              })),
            }
          : {}),
      };
    });

    return { connections: matches, available };
  }

  // ---------------------------------------------------------------------------
  // Record history, comments & issue reporting
  // ---------------------------------------------------------------------------

  async recordHistory(
    input: { appId?: AppId; connection: string; resource: string; recordId: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<{ items: { id: string; at: string; by: string; summary: string; details?: Record<string, unknown> }[] }> {
    return await fetchRecordHistory(
      input,
      { core: this.core, mcp: this.requireMcp(), mcpOAuth: this.deps.mcpOAuth, schemaWatch: this.schemaWatch },
      signal,
    );
  }

  async recordComments(
    input: { appId?: AppId; connection: string; resource: string; recordId: string; addText?: string },
    signal?: AbortSignal,
  ): Promise<{ items: { id: string; at: string; by: string; text: string }[] }> {
    return await fetchRecordComments(
      input,
      { core: this.core, mcp: this.requireMcp(), mcpOAuth: this.deps.mcpOAuth, schemaWatch: this.schemaWatch },
      signal,
    );
  }

  async flagIssue(input: {
    appId: AppId;
    title: string;
    detail?: string;
    sourceId?: string;
    componentId?: ComponentId;
  }): Promise<{ issueId: string; queuedForHub: boolean; hubStatus: FlaggedIssueHubStatus }> {
    let issueId = `iss_${ulid()}`;
    const entry: FlaggedAppIssue = {
      issueId,
      appId: input.appId,
      title: redactText(input.title),
      ...(input.detail ? { detail: redactText(input.detail) } : {}),
      ...(input.sourceId ? { sourceId: input.sourceId } : {}),
      ...(input.componentId ? { componentId: input.componentId } : {}),
      at: this.clock().toISOString(),
      queuedForHub: false,
      hubStatus: "no_hub",
    };

    if (this.deps.reportIssueToHub) {
      try {
        const res = await this.deps.reportIssueToHub(entry);
        if (typeof res === "boolean") {
          entry.queuedForHub = res;
          entry.hubStatus = res ? "sent" : "waiting";
        } else {
          if (res.issueId) {
            issueId = res.issueId;
            entry.issueId = res.issueId;
          }
          entry.hubStatus = res.hubStatus;
          entry.queuedForHub = res.hubStatus === "sent" || res.hubStatus === "waiting";
        }
      } catch {
        entry.queuedForHub = false;
        entry.hubStatus = "waiting";
      }
    }

    if (this.issuesFilePath) {
      let existing: FlaggedAppIssue[] = [];
      if (existsSync(this.issuesFilePath)) {
        try {
          const parsed = JSON.parse(readFileSync(this.issuesFilePath, "utf8"));
          if (Array.isArray(parsed)) existing = parsed;
        } catch {
          existing = [];
        }
      }
      existing.push(entry);
      if (existing.length > MAX_FLAGGED_ISSUES) existing = existing.slice(-MAX_FLAGGED_ISSUES);
      try {
        writePrivateFile0600(this.issuesFilePath, JSON.stringify(existing));
      } catch {
        // Best-effort local issue log; never crash when disk is full.
      }
    }

    return { issueId, queuedForHub: entry.queuedForHub, hubStatus: entry.hubStatus ?? "no_hub" };
  }

  // ---------------------------------------------------------------------------
  // Daily schema watch & offboarding cache purge
  // ---------------------------------------------------------------------------

  async checkSchemaChanges(): Promise<ToolSchemaChange[]> {
    const mcp = this.requireMcp();
    const ids = mcp.list().filter((s) => s.enabled).map((s) => s.id);
    return await this.schemaWatch.scanConnections(ids, (id, opts) => mcp.discoverTools(id, opts));
  }

  startSchemaWatch(onChanges?: (changes: ToolSchemaChange[]) => void, intervalMs?: number): void {
    if (!this.deps.mcp) return;
    const mcp = this.deps.mcp;
    this.schemaWatch.startDaily(
      () => mcp.list().filter((s) => s.enabled).map((s) => s.id),
      (id, opts) => mcp.discoverTools(id, opts),
      onChanges,
      intervalMs,
    );
  }

  stopSchemaWatch(): void {
    this.schemaWatch.stop();
  }

  /** Purge all pod-local cached answers, schema snapshots, and action ledger (e.g. Hub sign-out / offboarding). */
  purgeCache(): void {
    this.answerCache.purgeAll();
    this.schemaWatch.purgeAll();
    this.actionLedger.purgeAll();
  }
}
