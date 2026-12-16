import { HelmError } from "@helm/core";
import { parseStudioMeshRecord, putStudioMeshRecord, STUDIO_MESH_SETTING_PREFIX, type StudioMeshCore, studioHeadNewer, studioMeshKey } from "./mesh-sync";
import {
  actionAvailability,
  type AppDoc,
  AppDocSchema,
  type AppId,
  applyStudioEdit,
  buildBatchActionCall,
  buildQueryCall,
  type ComponentId,
  createBlankApp,
  describeStudioOp,
  HELM_MCP_META_KEY,
  isRowSelectable,
  isWindowOpen,
  normalizeQueryResult,
  type PageId,
  planPageQueries,
  type QueryId,
  resolvePageParams,
  rowIdOf,
  STUDIO_FIELD_PATH_REGEX,
  STUDIO_LIMITS,
  STUDIO_METADATA_TOOL,
  STUDIO_READ_TOOLS,
  type StudioActionAvailability,
  type StudioAppSummary,
  type StudioAskInput,
  type StudioAskTurn,
  type StudioBatchAction,
  type StudioConnectionMetadata,
  StudioConnectionMetadataSchema,
  type StudioHistoryEntry,
  type StudioIssue,
  type StudioLiveActionInputSchema,
  type StudioLiveActionResult,
  type StudioLivePageInputSchema,
  type StudioLivePageResult,
  type StudioMetadataInputSchema,
  type StudioMetadataResult,
  type StudioPublishResult,
  type StudioQueryResult,
  type StudioReadTool,
  type StudioResourceMeta,
  StudioResourceMetaSchema,
  StudioResourceSchema,
  type StudioRow,
  type StudioSaveInputSchema,
  type StudioSaveResult,
  type StudioTableComponent,
  type StudioToolCall,
  type StudioToolMeta,
  type StudioValidateContext,
  studioQueryFilters,
  studioAttachedIds,
  ulid,
  validateApp,
} from "@helm/protocol";
import { createHash } from "node:crypto";
import type { z } from "zod";
import { decodeMcpResult } from "../automations/runner";
import type { McpCallOptions, McpCallResult, McpServerConfig, McpToolInfo } from "../tools/mcp-client";
import { McpOAuthError } from "../tools/mcp-oauth";
import { errorMessage, type Logger } from "../util/log";
import { sameAnchor, type StudioAppRecord, StudioNotFoundError, StudioStaleError, StudioStore } from "./store";
import { StudioAskJobs, type StudioAssistant, type StudioConnection } from "./ask";
import { StudioLiveTracker } from "./live";
import { ambiguous, bindingOnly, bindSample, designOnly, matchingResources, namedConnections, SAMPLE_CONNECTION } from "./connections";
import { checkStudioOps } from "./suggest";
import { stripeListResult, stripeResources } from "./stripe";

/**
 * Helm Studio in helmd: the local App store plus the Live runtime.
 *
 * - Edits go through the protocol's `applyStudioEdit` (stale base → rejected
 *   with the current draft) and `validateApp`; nothing here re-implements them.
 * - Publish re-reads the connection's metadata (explicit, metadata-only calls),
 *   validates against that fresh read only (cache never authorizes a publish),
 *   re-checks the draft revision after that async work, and promotes the draft.
 * - MCP `_meta.budget.remainingCalls` counts the call it rides on (servers
 *   refuse a value below 1), so the last call of a page or action sends 1.
 * - Live only ever runs the published copy, with the viewer's own MCP identity
 *   (`McpClientManager`, which owns per-user OAuth). Each page load runs the
 *   static query plan: one batched call per query, joined queries after their
 *   parent, never one call per row. Actions are one confirmed call, resolved
 *   from the published document; the client never supplies a tool or args.
 * - Rows, results and credentials are never persisted.
 */

export interface StudioMcp {
  get(serverId: string): McpServerConfig | undefined;
  list(): McpServerConfig[];
  discoverTools(serverId: string, opts?: { refresh?: boolean }): Promise<McpToolInfo[]>;
  callTool(serverId: string, tool: string, args?: Record<string, unknown>, opts?: McpCallOptions): Promise<McpCallResult>;
}

export interface StudioServiceOptions {
  dataDir: string;
  assistant: StudioAssistant;
  mcp: StudioMcp;
  clock: () => Date;
  logger?: Logger;
  /** Installed Site (Web App) ids, for link validation. */
  sites?: () => readonly string[];
  /** Trace identity attached to MCP `_meta.trace` (never credentials). */
  identity?: { userId(): string | undefined; deviceId(): string | undefined };
  /** Wall-clock budget for one Live page load (default 30s). */
  pageTimeoutMs?: number;
  /** Timeout for the single action call (default 60s). */
  actionTimeoutMs?: number;
  /** Timeout per metadata call (default 15s). */
  metadataTimeoutMs?: number;
  /**
   * Replicated settings (`HelmCore`). When set, every local App change is
   * mirrored to `studio.mesh.<appId>` and `reconcileFromMesh` imports peers' Apps.
   */
  core?: StudioMeshCore;
}

export type StudioSaveParams = z.output<typeof StudioSaveInputSchema>;
export type StudioMetadataParams = z.input<typeof StudioMetadataInputSchema>;
export type StudioLivePageParams = z.input<typeof StudioLivePageInputSchema>;
export type StudioLiveActionParams = z.input<typeof StudioLiveActionInputSchema>;

/** Resources one metadata refresh may describe (mirrors the RPC input limit). */
const MAX_DESCRIBE = 20;
const DESCRIBE_CONCURRENCY = 4;
const MAX_TOOLS = 1_000;
const MAX_RESOURCE_NAMES = 1_000;
const MAX_ACTION_RESULT_BYTES = 64_000;
const SEGMENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

type ToolAccess =
  | { status: "ok"; tools: McpToolInfo[] }
  | { status: "unavailable"; reason: "connection_missing" | "needs_sign_in"; message: string }
  | { status: "error"; message: string };

type MetadataRefresh = {
  /** Cache merged with this refresh (for the editor); may hold stale entries. */
  metadata: StudioConnectionMetadata | null;
  resourceNames: string[];
  /** Set only when `tools/list` answered during this refresh. */
  tools?: McpToolInfo[];
  /** Resources described during this refresh. */
  described?: ReadonlyMap<string, StudioResourceMeta>;
  /** Resources this refresh tried and failed to describe, with why. */
  failed?: ReadonlyMap<string, string>;
  /** Resource names the server listed during this refresh (null: the list failed). */
  listed?: readonly string[] | null;
  error?: string;
};

type Source = { server: StudioConnection; metadata: StudioConnectionMetadata; fresh: MetadataRefresh; matches: string[]; bindsSample: boolean };

export class StudioService {
  readonly store: StudioStore;
  readonly jobs: StudioAskJobs;
  /** Live phase of Ask requests per App (chat debug links). */
  readonly live: StudioLiveTracker;
  /** In-flight actions per App component: a second click never sends a second call. */
  private readonly runningActions = new Set<string>();

  constructor(private readonly opts: StudioServiceOptions) {
    this.store = new StudioStore({
      dataDir: opts.dataDir,
      clock: opts.clock,
      logger: opts.logger,
      onMutated: opts.core ? (appId, change) => this.publishToMesh(appId, change) : undefined,
    });
    this.live = new StudioLiveTracker(opts.clock);
    this.jobs = new StudioAskJobs(this.store, opts.clock, this.buildAsk.bind(this), opts.logger, this.live);
  }

  // ---------------------------------------------------------------------------
  // Apps, drafts, history
  // ---------------------------------------------------------------------------

  list(): StudioAppSummary[] {
    return this.store.list().map(summarize);
  }

  get(appId: string): { summary: StudioAppSummary; draft: AppDoc; published: AppDoc | null } {
    const record = this.record(appId);
    return { summary: summarize(record), draft: record.draft, published: record.published };
  }

  /** The current saved draft (e.g. for the assistant). */
  draft(appId: string): AppDoc {
    return this.record(appId).draft;
  }

  create(input: { name: string; description?: string }): { summary: StudioAppSummary; draft: AppDoc } {
    const doc = AppDocSchema.parse(createBlankApp({ name: input.name, ...(input.description ? { description: input.description } : {}) }));
    const record = this.store.create(doc);
    return { summary: summarize(record), draft: record.draft };
  }

  save(input: StudioSaveParams): StudioSaveResult {
    const record = this.record(input.appId);
    const result = applyStudioEdit(record.draft, { baseRevision: input.baseRevision, ops: input.ops }, this.validateContext(record.draft, "draft"));
    if (!result.ok) {
      if (result.reason === "stale_revision") return { ok: false, reason: "stale_revision", message: result.message, draft: record.draft };
      if (result.reason === "op_failed") return { ok: false, reason: "op_failed", message: result.message, opIndex: result.opIndex };
      return { ok: false, reason: "invalid", message: result.message, issues: result.issues };
    }
    const summary = input.ops.length === 1
      ? describeStudioOp(record.draft, input.ops[0]!)
      : `${input.ops.length} changes: ${input.ops.slice(0, 3).map((op) => describeStudioOp(record.draft, op)).join("; ")}${input.ops.length > 3 ? "; …" : ""}`;
    return this.commit(record, input.baseRevision, result.doc, { kind: "save", summary }, result.validation.issues);
  }

  /** Undo / History: save the content of an earlier revision as a new draft revision. */
  restore(input: { appId: string; revision: number; baseRevision: number }): StudioSaveResult {
    const record = this.record(input.appId);
    if (record.draft.revision !== input.baseRevision) {
      return {
        ok: false,
        reason: "stale_revision",
        message: `Draft is at revision ${record.draft.revision}; this restore was made against ${input.baseRevision}.`,
        draft: record.draft,
      };
    }
    const snapshot = this.store.revision(record.id, input.revision);
    if (!snapshot) throw new HelmError("not_found", `Revision ${input.revision} of ${record.id} is not stored.`);
    const parsed = AppDocSchema.safeParse({ ...snapshot, id: record.id, revision: input.baseRevision + 1 });
    if (!parsed.success) {
      const issues: StudioIssue[] = parsed.error.issues.map((i) => ({ severity: "error", code: "schema", message: i.message, path: i.path.map(String).join(".") }));
      return { ok: false, reason: "invalid", message: issues[0]?.message ?? "Invalid document.", issues };
    }
    const validation = validateApp(parsed.data, this.validateContext(parsed.data, "draft"));
    if (!validation.saveable) {
      const issues = validation.issues.filter((i) => i.severity === "error");
      return { ok: false, reason: "invalid", message: issues[0]?.message ?? "Invalid document.", issues };
    }
    return this.commit(record, input.baseRevision, parsed.data, { kind: "restore", restoredFrom: input.revision, summary: `Restored revision ${input.revision}` }, validation.issues);
  }

  history(appId: string, limit = 50): StudioHistoryEntry[] {
    return this.record(appId).history.slice(0, Math.max(1, limit));
  }

  delete(appId: string): boolean {
    this.jobs.cancel(appId);
    return this.store.delete(appId);
  }

  // ---------------------------------------------------------------------------
  // Mesh replication
  // ---------------------------------------------------------------------------

  private publishToMesh(appId: AppId, change: "upsert" | "delete"): void {
    const core = this.opts.core;
    if (!core) return;
    if (change === "delete") {
      putStudioMeshRecord(core, { kind: "deleted", appId, updatedAt: this.opts.clock().toISOString() });
      return;
    }
    const head = this.store.exportMeshHead(appId);
    if (head) putStudioMeshRecord(core, head);
  }

  /**
   * Converge with the mesh: publish local Apps the mesh lacks (or holds an
   * older head of — e.g. Apps created before replication existed), then import
   * every newer head / tombstone from `studio.mesh.*`. Idempotent.
   */
  reconcileFromMesh(): { pushed: number; imported: number; deleted: number } {
    const core = this.opts.core;
    const out = { pushed: 0, imported: 0, deleted: 0 };
    if (!core) return out;
    const entries = core.settings.list(STUDIO_MESH_SETTING_PREFIX);
    const pushed = new Set<string>();
    for (const local of this.store.list()) {
      const remote = parseStudioMeshRecord(entries[studioMeshKey(local.id)]);
      const mine = { updatedAt: local.updatedAt, draftRevision: local.draft.revision, publishedRevision: local.published?.revision ?? null };
      const stale = !remote
        || (remote.kind === "deleted" && Date.parse(local.updatedAt) > Date.parse(remote.updatedAt))
        || (remote.kind === "app" && studioHeadNewer(mine, { updatedAt: remote.updatedAt, draftRevision: remote.draft.revision, publishedRevision: remote.published?.revision ?? null }));
      if (!stale) continue;
      const head = this.store.exportMeshHead(local.id);
      if (head && putStudioMeshRecord(core, head)) out.pushed++;
      pushed.add(local.id);
    }
    for (const [key, value] of Object.entries(entries)) {
      const record = parseStudioMeshRecord(value);
      if (!record || key !== studioMeshKey(record.appId) || pushed.has(record.appId)) continue;
      try {
        const existed = !!this.store.get(record.appId);
        if (!this.store.importMeshHead(record)) continue;
        if (record.kind === "deleted") {
          if (existed) {
            this.jobs.cancel(record.appId);
            out.deleted++;
          }
        } else out.imported++;
      } catch (e) {
        this.opts.logger?.warn("studio: could not import App from mesh", { area: "studio", appId: record.appId, error: errorMessage(e) });
      }
    }
    return out;
  }

  /** Each query keeps its connection. Discover additional sources for new data,
   * while ordinary follow-ups only refresh the App's current connections. */
  private async sources(doc: AppDoc, signal?: AbortSignal, prompt = "", previousPrompt?: string, required?: StudioReadTool, discover = false) {
    const connections = appConnections(doc);
    const bound = connections.filter((id) => id !== SAMPLE_CONNECTION);
    const allowed = this.opts.assistant.connections().filter((s) => s.id !== SAMPLE_CONNECTION);
    const mentioned = namedConnections(this.opts.mcp.list().map(({ id, name }) => ({ id, name: name || id })), prompt);
    const named = allowed.filter((a) => mentioned.some((s) => s.id === a.id));
    if (named.length !== mentioned.length) {
      throw new HelmError("bad_request", "That MCP server is unavailable to this App. Check App Builder access, then try again.");
    }
    const design = !named.length && designOnly(prompt);
    if (!bound.length && design) return [];
    // The starter's linked sample queries and write action form one unit.
    // Adding a different data source must not bind them to that new server.
    const sample = connections.includes(SAMPLE_CONNECTION) && (!prompt ||
      named.some((s) => bindingOnly(s, prompt)) || /\b(connect|bind) (the |this )?(sample|data|app|starter)\b/i.test(prompt));
    const search = sample || !bound.length || (!design && (required || discover));
    const choices = named.length ? named : allowed.filter((s) => search || bound.includes(s.id));
    const hint = named.length && previousPrompt ? `${prompt} ${previousPrompt}` : prompt;
    const probe = async (server: StudioConnection): Promise<Source | null> => {
      const candidate = sample ? bindSample(doc, server.id) : doc;
      const wanted = resourcesUsed(candidate, server.id);
      const needs = includesUsed(candidate, server.id);
      const fresh = await this.refreshMetadata(server.id, wanted, signal, needs, hint, !!named.length);
      const discovery = publishDiscovery(candidate, server.id, wanted, needs, fresh, this.opts.clock());
      if (!discovery.metadata || !fresh.tools) return null;
      const metadata = discovery.metadata;
      const nativeList = metadata.resources.some((r) => r.stripeListTool);
      if (required && !metadata.tools.some((t) => t.name === required) && !(required === STUDIO_READ_TOOLS.list && nativeList)) return null;
      if (sample) {
        const issues = [
          ...validateApp(candidate, { metadata: [metadata] }).issues,
          ...actionArgumentIssues(candidate, new Map([[server.id, fresh.tools]])),
        ];
        if (issues.some((issue) => issue.severity !== "warning" && issueConnections(candidate, issue).includes(server.id))) return null;
      }
      if (!wanted.length && !sample && !nativeList && (!metadata.resources.length || !metadata.tools.some((t) => t.name === STUDIO_READ_TOOLS.list || t.name === STUDIO_READ_TOOLS.get))) return null;
      const matches = matchingResources(metadata.resources.map((r) => r.resource), hint)
        .filter((m) => m.score >= 100).map((m) => m.name);
      if (!sample && !named.length && !bound.includes(server.id) && !matches.length) return null;
      return { server, fresh, metadata, matches, bindsSample: sample };
    };
    const candidates: (Source | null)[] = [];
    for (let i = 0; i < choices.length && !signal?.aborted; i += DESCRIBE_CONCURRENCY) {
      candidates.push(...await Promise.all(choices.slice(i, i + DESCRIBE_CONCURRENCY).map(probe)));
    }
    const usable = candidates.filter((c): c is Source => c !== null);
    if (required && !usable.length) {
      throw new HelmError("unavailable", `No matching MCP server offers ${required} for this data. Name a server and resource in Chat or check the App Builder’s access.`);
    }
    if (named.length && usable.length !== named.length) {
      throw new HelmError("unavailable", "Could not verify every requested MCP server. Check sign-in, access and the required resources.");
    }
    if (sample) {
      if (usable.length > 1) throw new HelmError("bad_request", ambiguous(usable.map((c) => c.server)));
      if (!usable.length) throw new HelmError("unavailable", "No compatible MCP server is available. Check sign-in, App Builder access and the required resources and actions, then retry in Chat.");
    } else if (!named.length && search) {
      // Distinct resources can come from different servers in a single turn.
      // Ask for clarification only when a particular resource is ambiguous.
      for (const resource of new Set(usable.flatMap((c) => c.matches))) {
        const matches = usable.filter((c) => c.matches.includes(resource));
        if (matches.length > 1) throw new HelmError("bad_request", ambiguous(matches.map((c) => c.server)));
      }
    }
    if (usable.length > 10) throw new HelmError("bad_request", "Name the MCP server to use for this edit in Chat.");
    return usable;
  }

  private async buildAsk(doc: AppDoc, input: StudioAskInput, previous: StudioAskTurn[], signal: AbortSignal) {
    // A failed request on a sibling component must not redirect a server choice.
    const last = previous.findLast((turn) => sameAnchor(turn.anchor, input.anchor));
    const ids = studioAttachedIds(input.anchor);
    const id = ids.length === 1 ? ids[0] : undefined;
    const component = id && doc.components[id];
    const needsData = component && !designOnly(input.prompt) && (component.type === "table" || component.type === "detail") && !component.query;
    const required = needsData ? (component.type === "table" ? STUDIO_READ_TOOLS.list : STUDIO_READ_TOOLS.get) : undefined;
    const discover = !ids.length || ids.some((id) => {
      const c = doc.components[id];
      return c && ("query" in c ? !c.query : c.type === "widget" || c.type === "custom");
    }) || /\b(add|join|combine|compare|lookup|from|also)\b/i.test(input.prompt);
    const sources = await this.sources(doc, signal, input.prompt, last?.status === "failed" ? last.prompt : undefined, required, discover);
    const metadata = sources.map((s) => s.metadata);
    const namedConnectionIds = namedConnections(sources.map((s) => s.server), input.prompt).map((s) => s.id);
    const rawTools = new Map(sources.map((s) => [s.server.id, s.fresh.tools ?? []]));
    const binding = sources.find((s) => s.bindsSample)?.server.id;
    const draft = binding ? bindSample(doc, binding) : doc;
    if (signal.aborted) throw new HelmError("unavailable", "Edit cancelled.");
    // After a blocked Publish the only request may be “Use <server>”. There is
    // no design change to generate. If an earlier Ask needs clarification,
    // finish that earlier request against the named schema as well.
    const bindOnly = sources[0] && bindingOnly(sources[0].server, input.prompt) && last?.status !== "failed";
    if (bindOnly && !binding) throw new HelmError("bad_request", "Name the data to display and the component to add or edit. Existing connections stay in place.");
    const proposal = bindOnly ? undefined : await this.opts.assistant.suggest(draft, input, metadata, previous, signal);
    // Synchronous, immediately before the guarded save. A separate edit can
    // introduce a shared query or a grant can be revoked during generation.
    return (current: AppDoc) => {
      const granted = this.opts.assistant.connections().map((s) => s.id);
      const allowedConnectionIds = metadata.map((m) => m.connection);
      if (allowedConnectionIds.some((id) => !granted.includes(id))) {
        throw new HelmError("unavailable", "MCP access changed. Check the App Builder’s permissions and try again.");
      }
      const base = binding ? bindSample(current, binding) : current;
      if (!proposal) {
        if (current.revision !== doc.revision) throw new HelmError("conflict", "The draft changed. Try connecting again.");
        return { doc: { ...base, revision: base.revision + 1 }, summary: `Connected to ${binding}.` };
      }
      checkStudioOps(base, input.anchor, proposal.ops, { metadata, allowedConnectionIds, namedConnectionIds, automatic: true });
      const ctx = { ...this.validateContext(base, "draft"), metadata };
      const applied = applyStudioEdit(base, { baseRevision: base.revision, ops: proposal.ops }, ctx);
      if (!applied.ok) throw new HelmError("bad_request", applied.message);
      const target = id && applied.doc.components[id];
      if (required && (!target || !("query" in target) || !target.query || applied.validation.issues.some((i) => i.componentId === id && i.severity === "blocker"))) {
        throw new HelmError("bad_request", "The edit didn’t connect this component to a usable query. Specify the resource and fields in Chat, then try again.");
      }
      if (canonicalJson({ ...applied.doc, revision: current.revision }) === canonicalJson(current)) {
        throw new HelmError("bad_request", "The proposed edit left the draft unchanged. Describe what should change and try again.");
      }
      // A proposed include can introduce a dependency we didn't know was
      // required when inspecting the original draft. Never trust stale fields.
      for (const { server, fresh } of sources) {
        const wanted = resourcesUsed(applied.doc, server.id);
        const needs = includesUsed(applied.doc, server.id);
        if (!publishDiscovery(applied.doc, server.id, wanted, needs, fresh, this.opts.clock()).metadata) {
          throw new HelmError("bad_request", `Couldn’t verify all required fields on ${server.id}. Check access or simplify the request and try again.`);
        }
      }
      const existing = validateApp(base, ctx).issues;
      const blockers = [...applied.validation.issues, ...actionArgumentIssues(applied.doc, rawTools)]
        .filter((i) => i.severity === "blocker" && !existing.some((e) => e.code === i.code && e.path === i.path && e.message === i.message));
      if (blockers.length) throw new HelmError("bad_request", `${blockers[0]?.message} Revise the request and try again.`);
      const summary = [binding && `Connected to ${binding}.`, proposal.summary.split("\n")[0]].filter(Boolean).join(" ");
      return { doc: applied.doc, summary };
    };
  }

  /**
   * Promote draft `revision` to the published copy. Freshly discovers every
   * connection the App uses (tools, the resources its queries read, and the
   * include targets its paths go through), validates against that fresh
   * metadata only, then re-checks that the draft did not move while those
   * calls ran. Cached metadata never authorizes a publish: a connection that
   * is missing, disabled, down or fails to describe a resource the App needs
   * blocks. Optional discovery (the resource list, unused include targets)
   * only warns.
   */
  async publish(input: { appId: string; revision: number }, signal?: AbortSignal): Promise<StudioPublishResult> {
    const record = this.record(input.appId);
    const stale = (current: number): StudioPublishResult => ({
      ok: false,
      reason: "stale_revision",
      message: `Draft is at revision ${current}; revision ${input.revision} cannot be published.`,
      currentRevision: current,
    });
    if (record.draft.revision !== input.revision) return stale(record.draft.revision);
    let doc = record.draft;
    let binding: Source | undefined;
    if (appConnections(doc).includes(SAMPLE_CONNECTION)) {
      try {
        [binding] = await this.sources(doc, signal);
      } catch (e) {
        if (!(e instanceof HelmError)) throw e;
        const current = this.record(input.appId);
        if (current.draft.revision !== input.revision) return stale(current.draft.revision);
        const issue: StudioIssue = { severity: "blocker", code: "sample_connection", message: e.message, path: "queries" };
        return { ok: false, reason: "blocked", message: issue.message, issues: [issue] };
      }
      if (binding) doc = bindSample(doc, binding.server.id);
    }

    const extra: StudioIssue[] = [];
    const metadata: StudioConnectionMetadata[] = [];
    const rawTools = new Map<string, McpToolInfo[]>();
    /** Connections already reported as blocked by discovery (validation's generic `metadata_missing` is dropped for them). */
    const undiscovered = new Set<string>();
    const connections = appConnections(doc);
    await Promise.all(connections.map(async (connection) => {
      const needs = includesUsed(doc, connection);
      const wanted = resourcesUsed(doc, connection);
      const fresh = connection === binding?.server.id ? binding.fresh : await this.refreshMetadata(connection, wanted, signal, needs);
      const discovery = publishDiscovery(doc, connection, wanted, needs, fresh, this.opts.clock());
      extra.push(...discovery.issues);
      if (!discovery.metadata) {
        undiscovered.add(connection);
        return;
      }
      metadata.push(discovery.metadata);
      if (fresh.tools) rawTools.set(connection, fresh.tools);
    }));
    if (signal?.aborted) throw new HelmError("unavailable", "Publish was cancelled.");

    // The draft may have moved (or the App been deleted) while metadata loaded.
    const current = this.record(input.appId);
    if (current.draft.revision !== input.revision) return stale(current.draft.revision);

    const validation = validateApp(doc, { ...this.validateContext(doc, "published"), metadata, requireMetadata: true });
    const validationIssues = validation.issues.filter((i) => !(i.code === "metadata_missing" && issueConnections(doc, i).some((c) => undiscovered.has(c))));
    const issues = [...extra, ...validationIssues, ...actionArgumentIssues(doc, rawTools)];
    if (binding && !this.opts.assistant.connections().some((s) => s.id === binding?.server.id)) {
      issues.push({ severity: "blocker", code: "sample_connection", message: "MCP access changed. Check the App Builder’s permissions and retry.", path: "queries" });
    }
    if (issues.some((i) => i.severity !== "warning")) {
      const blocking = issues.filter((i) => i.severity !== "warning");
      return { ok: false, reason: "blocked", message: blocking[0]?.message ?? "This draft cannot be published yet.", issues };
    }
    let published: StudioAppRecord;
    if (current.published?.revision === input.revision) published = current;
    else {
      try {
        if (binding) {
          doc = { ...doc, revision: input.revision + 1 };
          this.store.commitDraft(current.id, input.revision, doc, { kind: "save", summary: `Connected sample data to ${binding.server.id}` });
        }
        published = this.store.publish(current.id, doc.revision);
      } catch (e) {
        if (e instanceof StudioStaleError) return stale(e.currentRevision);
        throw e;
      }
    }
    return {
      ok: true,
      summary: summarize(published),
      published: published.published as AppDoc,
      issues,
      disconnectedPageIds: validation.disconnectedPageIds,
    };
  }

  // ---------------------------------------------------------------------------
  // Field discovery (metadata only, never rows)
  // ---------------------------------------------------------------------------

  /**
   * `refresh: false` answers from the cache with no MCP calls. `refresh: true`
   * reads the connection's `tools/list` and its `schema_describe` metadata tool
   * through the registered, enabled MCP config (the viewer's own auth).
   */
  async metadata(input: StudioMetadataParams, signal?: AbortSignal): Promise<StudioMetadataResult> {
    const cached = this.store.getMetadata(input.connection);
    if (!input.refresh) return { metadata: cached?.metadata ?? null, resourceNames: cached?.resourceNames ?? [] };
    const wanted = input.resources ?? this.resourcesUsedByApps(input.connection);
    const fresh = await this.refreshMetadata(input.connection, wanted, signal);
    return { metadata: fresh.metadata, resourceNames: fresh.resourceNames, ...(fresh.error ? { error: fresh.error } : {}) };
  }

  /** `needs` (resource → include names) puts include targets the App reads through ahead of other targets. */
  private async refreshMetadata(
    connection: string,
    wanted: readonly string[],
    signal?: AbortSignal,
    needs?: ReadonlyMap<string, ReadonlySet<string>>,
    prompt?: string,
    explicitlyNamed = false,
  ): Promise<MetadataRefresh> {
    const cached = this.store.getMetadata(connection);
    const fallback = (error: string): MetadataRefresh => ({ metadata: cached?.metadata ?? null, resourceNames: cached?.resourceNames ?? [], error });
    const cfg = this.opts.mcp.get(connection);
    if (!cfg) return fallback(`No MCP connection "${connection}" is registered.`);
    if (!cfg.enabled) return fallback(`MCP connection "${connection}" is disabled.`);

    let tools: McpToolInfo[];
    try {
      tools = (await this.opts.mcp.discoverTools(connection, { refresh: true })).slice(0, MAX_TOOLS);
    } catch (e) {
      return fallback(isSignInError(e) ? `Sign in to "${connection}" first.` : boundedMessage(e));
    }
    if (signal?.aborted) return fallback("Discovery cancelled.");
    const errors: string[] = [];
    let resourceNames: string[] | null = null;
    const described = new Map<string, StudioResourceMeta>();
    const failed = new Map<string, string>();

    const stripe = stripeResources(cfg, tools);
    if (stripe.length) {
      resourceNames = stripe.map((r) => r.resource);
      for (const r of stripe) described.set(r.resource, r);
    } else if (tools.some((t) => t.name === STUDIO_METADATA_TOOL)) {
      const call = async (args: Record<string, unknown>) => {
        const result = await this.opts.mcp.callTool(connection, STUDIO_METADATA_TOOL, args, {
          meta: { trace: { studio: "metadata" } },
          timeoutMs: this.opts.metadataTimeoutMs ?? 15_000,
          ...(signal ? { signal } : {}),
        });
        const value = decodeMcpResult(result);
        if (result.isError) throw new Error(toolErrorText(result, value));
        return value;
      };
      try {
        resourceNames = parseResourceList(await call({}));
      } catch (e) {
        errors.push(`resource list: ${boundedMessage(e)}`);
      }
      const describe = async (names: string[]) => {
        for (let i = 0; i < names.length; i += DESCRIBE_CONCURRENCY) {
          await Promise.all(names.slice(i, i + DESCRIBE_CONCURRENCY).map(async (resource) => {
            let why: string;
            try {
              const meta = normalizeResourceMeta(await call({ resource }), resource);
              if (meta) {
                described.set(resource, meta);
                return;
              }
              why = "unrecognized schema reply";
            } catch (e) {
              why = boundedMessage(e);
            }
            failed.set(resource, why);
            errors.push(`${resource}: ${why}`);
          }));
        }
      };
      const listed = (name: string) => !resourceNames || resourceNames.includes(name);
      const matches = prompt && resourceNames ? matchingResources(resourceNames, prompt).map((r) => r.name) : [];
      if (explicitlyNamed && !wanted.length && !matches.length && resourceNames && resourceNames.length <= 4) matches.push(...resourceNames);
      const first = unique([...wanted, ...matches]).filter((r) => StudioResourceSchema.safeParse(r).success && listed(r)).slice(0, MAX_DESCRIBE);
      await describe(first);
      // One level of include targets, so include.field pickers and checks work.
      // Targets the App reads through go first so the describe cap never drops them.
      const targetsOf = (required: boolean) => [...described].flatMap(([resource, r]) =>
        r.includes.filter((i) => (needs?.get(resource)?.has(i.name) ?? false) === required).map((i) => i.resource));
      const targets = unique([...targetsOf(true), ...targetsOf(false)])
        .filter((r) => !described.has(r) && !failed.has(r) && StudioResourceSchema.safeParse(r).success && listed(r))
        .slice(0, Math.max(0, MAX_DESCRIBE - first.length));
      await describe(targets);
    } else if (wanted.length > 0) {
      const why = `connection does not offer ${STUDIO_METADATA_TOOL}`;
      for (const resource of wanted) failed.set(resource, why);
      errors.push(why);
    }

    if (signal?.aborted) return fallback("Discovery cancelled.");
    const names = resourceNames ?? cached?.resourceNames ?? [];
    const resources = new Map<string, StudioResourceMeta>();
    // Keep earlier descriptions the server still lists; fresh ones replace them.
    for (const r of cached?.metadata.resources ?? []) if (!resourceNames || resourceNames.includes(r.resource)) resources.set(r.resource, r);
    for (const [name, r] of described) resources.set(name, r);
    const metadata = StudioConnectionMetadataSchema.parse({
      connection,
      fetchedAt: this.opts.clock().toISOString(),
      tools: tools.map(toolMeta),
      resources: [...resources.values()].sort((a, b) => a.resource.localeCompare(b.resource)),
    });
    this.store.putMetadata({ metadata, resourceNames: names });
    return {
      metadata,
      resourceNames: [...new Set(names)].sort(),
      tools,
      described,
      failed,
      listed: resourceNames,
      ...(errors.length ? { error: errors.join("; ").slice(0, 1_000) } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Live
  // ---------------------------------------------------------------------------

  /** Run one page of the published copy with the viewer's own MCP identity. */
  async livePage(input: StudioLivePageParams, signal?: AbortSignal): Promise<StudioLivePageResult> {
    const record = this.record(input.appId);
    const doc = record.published;
    if (!doc) throw new HelmError("not_found", `App ${record.id} has not been published yet.`, { reason: "not_published" });
    const page = doc.pages[input.pageId];
    if (!page) throw new HelmError("not_found", `Page ${input.pageId} does not exist in the published App.`);
    const resolved = resolvePageParams(doc, input.pageId, input.params ?? {});
    if (!resolved.ok) throw new HelmError("bad_request", resolved.message);
    const params = resolved.params;
    const state = input.state ?? {};
    const now = this.opts.clock();
    const plan = planPageQueries(doc, input.pageId);
    if (plan.cycle.length > 0) throw new HelmError("bad_request", "The page's queries depend on each other.");
    if (plan.calls > STUDIO_LIMITS.pageCallBudget) throw new HelmError("bad_request", `The page makes ${plan.calls} calls; at most ${STUDIO_LIMITS.pageCallBudget}.`);

    const tables = page.components
      .map((id) => [id, doc.components[id]] as const)
      .filter((entry): entry is readonly [ComponentId, StudioTableComponent] => entry[1]?.type === "table");
    const connections = unique([
      ...plan.stages.flat().map((id) => doc.queries[id]!.connection),
      ...tables.flatMap(([, t]) => (t.batchAction ? [t.batchAction.connection] : [])),
    ]);
    const access = new Map<string, ToolAccess>();
    await Promise.all(connections.map(async (c) => access.set(c, await this.viewerTools(c))));

    const runId = ulid();
    const deadline = Date.now() + (this.opts.pageTimeoutMs ?? 30_000);
    let calls = 0;
    const results: Partial<Record<QueryId, StudioQueryResult>> = {};
    const runQuery = async (queryId: QueryId): Promise<StudioQueryResult> => {
      const q = doc.queries[queryId]!;
      const acc = access.get(q.connection);
      if (!acc || acc.status === "unavailable") {
        return { status: "unavailable", reason: acc?.reason ?? "connection_missing", message: acc?.message ?? `No MCP connection "${q.connection}".` };
      }
      if (acc.status === "error") return { status: "error", message: acc.message };
      let parentRows: readonly StudioRow[] | null | undefined;
      if (q.kind === "lookup" || q.kind === "aggregate") {
        const parent = results[q.via.parent];
        parentRows = parent?.status === "ok" ? parent.rows : null;
      }
      let planned;
      try {
        planned = buildQueryCall(doc, queryId, { params, state, ...(parentRows !== undefined ? { parentRows } : {}) });
      } catch (e) {
        return { status: "error", message: boundedMessage(e) };
      }
      if (planned.kind === "skip") return { status: "skipped", reason: planned.reason };
      const native = q.kind === "list" && !acc.tools.some((t) => t.name === planned.call.tool)
        ? stripeResources(this.opts.mcp.get(q.connection), acc.tools).find((r) => r.resource === q.resource) : undefined;
      if (native && (planned.call.args.page !== 1 || planned.call.args.filters || planned.call.args.sort || planned.call.args.includes || planned.call.args.scopes)) {
        return { status: "error", message: "Stripe lists only support the most recent records." };
      }
      const call = native?.stripeListTool
        ? { connection: q.connection, tool: native.stripeListTool, args: { limit: expectedRowCount(planned.call) } }
        : planned.call;
      if (!acc.tools.some((t) => t.name === call.tool)) {
        return { status: "unavailable", reason: "tool_missing", message: `${call.tool} on "${q.connection}" is not available to you.` };
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return { status: "error", message: "The page took too long to load." };
      if (calls >= plan.calls) return { status: "error", message: "The page call budget is used up." };
      // `remainingCalls` counts this call: the last planned call sends 1, never 0.
      const remainingCalls = plan.calls - calls;
      calls++;
      const expectedRows = expectedRowCount(call);
      let result: McpCallResult;
      try {
        result = await this.opts.mcp.callTool(call.connection, call.tool, call.args, {
          meta: this.callMeta({ appId: doc.id, pageId: input.pageId, runId, revision: doc.revision }, {
            maxRows: expectedRows,
            timeoutMs: Math.max(1, Math.floor(remainingMs)),
            remainingCalls,
          }),
          timeoutMs: Math.max(1, Math.floor(remainingMs)),
          ...(signal ? { signal } : {}),
        });
      } catch (e) {
        if (isSignInError(e)) return { status: "unavailable", reason: "needs_sign_in", message: `Sign in to "${q.connection}" to load this.` };
        return { status: "error", message: boundedMessage(e) };
      }
      const value = decodeMcpResult(result);
      if (result.isError) {
        const message = toolErrorText(result, value);
        const fields = blamedFields(message);
        return { status: "error", message, ...(fields.length ? { fields } : {}) };
      }
      const normalized = normalizeQueryResult(q, native && q.kind === "list"
        ? stripeListResult(native, value, expectedRows, q.fields) : value);
      if (normalized.status !== "ok" || normalized.rows.length <= expectedRows) return normalized;
      // A server that over-delivers never grows the page past what was asked for.
      return { ...normalized, rows: normalized.rows.slice(0, expectedRows), ...(q.kind === "list" ? { hasMore: true } : {}) };
    };

    for (const stage of plan.stages) {
      const settled = await Promise.all(stage.map(async (id) => [id, await runQuery(id)] as const));
      for (const [id, result] of settled) results[id] = result;
      if (signal?.aborted) throw new HelmError("unavailable", "Page load was cancelled.");
    }

    const actions: Record<ComponentId, StudioActionAvailability> = {};
    for (const [componentId, table] of tables) {
      const action = table.batchAction;
      if (!action) continue;
      const acc = access.get(action.connection);
      if (!acc || acc.status !== "ok") {
        actions[componentId] = { available: false, reason: "tool_missing", message: acc?.message ?? `${action.tool} is not available to you.` };
        continue;
      }
      const recordResult = action.record ? results[action.record] : undefined;
      const recordRow = recordResult?.status === "ok" ? recordResult.rows[0] : undefined;
      const availability = actionAvailability(action, { tools: acc.tools.map((t) => t.name), now, ...(recordRow ? { record: recordRow } : {}) });
      if (availability.available) {
        const toolMax = selectionMaxItems(action, acc.tools.find((t) => t.name === action.tool));
        if (toolMax !== undefined) availability.maxSelected = Math.max(1, Math.min(availability.maxSelected, toolMax));
      }
      actions[componentId] = availability;
    }

    return {
      appId: doc.id,
      pageId: input.pageId,
      revision: doc.revision,
      now: now.toISOString(),
      params,
      calls,
      results: results as Record<QueryId, StudioQueryResult>,
      actions,
    };
  }

  /**
   * One confirmed batch action from the published copy. The tool and arguments
   * come only from the document; the selection is re-checked with batched reads
   * (row membership and eligibility, the action's time window), the revision is
   * re-checked after those reads, then exactly one call is sent. Never replayed.
   */
  async liveAction(input: StudioLiveActionParams, signal?: AbortSignal): Promise<StudioLiveActionResult> {
    if (input.confirmed !== true) return { ok: false, reason: "invalid", message: "The action must be confirmed." };
    const key = `${input.appId}:${input.componentId}`;
    if (this.runningActions.has(key)) return { ok: false, reason: "invalid", message: "This action is already running." };
    this.runningActions.add(key);
    try {
      return await this.runAction(input, signal);
    } finally {
      this.runningActions.delete(key);
    }
  }

  private async runAction(input: StudioLiveActionParams, signal?: AbortSignal): Promise<StudioLiveActionResult> {
    const invalid = (message: string): StudioLiveActionResult => ({ ok: false, reason: "invalid", message });
    const unavailable = (message: string): StudioLiveActionResult => ({ ok: false, reason: "unavailable", message });
    const staleCheck = (): StudioLiveActionResult | null => {
      const current = this.store.get(input.appId)?.published;
      if (!current) return unavailable("This App is no longer published.");
      if (current.revision !== input.revision) {
        return { ok: false, reason: "stale_revision", message: `The App was republished (revision ${current.revision}); reload before running this action.` };
      }
      return null;
    };

    const stale = staleCheck();
    if (stale) return stale;
    const doc = this.store.get(input.appId)!.published!;
    const page = doc.pages[input.pageId as PageId];
    if (!page || !page.components.includes(input.componentId as ComponentId)) return invalid("This action is not on that page.");
    const table = doc.components[input.componentId as ComponentId];
    if (table?.type !== "table" || !table.batchAction || !table.selection || !table.query) return invalid("This component has no action.");
    const action = table.batchAction;
    const resolved = resolvePageParams(doc, input.pageId as PageId, input.params ?? {});
    if (!resolved.ok) return invalid(resolved.message);
    const params = resolved.params;
    const planned = buildBatchActionCall(doc, input.componentId as ComponentId, { params, selectedIds: input.selectedIds });
    if (!planned.ok) return invalid(planned.message);
    const ids = planned.call.args[selectionArgument(action) ?? ""] as (string | number)[];

    const acc = await this.viewerTools(action.connection);
    if (acc.status !== "ok") return unavailable(acc.message);
    const tool = acc.tools.find((t) => t.name === action.tool);
    if (!tool) return unavailable(`${action.tool} is not available to you.`);
    const toolMax = selectionMaxItems(action, tool);
    if (toolMax !== undefined && planned.count > toolMax) return invalid(`${action.tool} accepts at most ${toolMax} rows.`);

    const runId = ulid();
    const now = this.opts.clock();
    const trace = { appId: doc.id, pageId: input.pageId, runId, revision: doc.revision };
    // The whole action is at most: the window's record read, the membership read, then the write.
    // `remainingCalls` counts the call it rides on, so the write always sends 1.
    const plannedCalls = (action.window ? 1 : 0) + 2;
    let sent = 0;
    const read = async (call: StudioToolCall): Promise<{ ok: true; value: unknown } | { ok: false; message: string }> => {
      const readAccess = call.connection === action.connection ? acc : await this.viewerTools(call.connection);
      if (readAccess.status !== "ok") return { ok: false, message: readAccess.message };
      if (!readAccess.tools.some((t) => t.name === call.tool)) return { ok: false, message: `${call.tool} is not available to you.` };
      const remainingCalls = plannedCalls - sent++;
      try {
        const result = await this.opts.mcp.callTool(call.connection, call.tool, call.args, {
          meta: this.callMeta(trace, { maxRows: expectedRowCount(call), timeoutMs: 15_000, remainingCalls }),
          timeoutMs: 15_000,
          ...(signal ? { signal } : {}),
        });
        const value = decodeMcpResult(result);
        return result.isError ? { ok: false, message: toolErrorText(result, value) } : { ok: true, value };
      } catch (e) {
        return { ok: false, message: boundedMessage(e) };
      }
    };

    // Re-check gating with at most two batched reads (in parallel), never per row.
    const checks: Promise<StudioLiveActionResult | null>[] = [];
    if (action.window) {
      const recordQuery = action.record ? doc.queries[action.record] : undefined;
      if (!action.record || !recordQuery) return invalid("This action's record is missing.");
      const recordCall = buildQueryCall(doc, action.record, { params });
      if (recordCall.kind === "skip") return invalid("This action's record is missing.");
      const window = action.window;
      checks.push(read(recordCall.call).then((res) => {
        if (!res.ok) return unavailable(`Could not check when this action is open: ${res.message}`);
        const loaded = normalizeQueryResult(recordQuery, res.value);
        const row = loaded.status === "ok" ? loaded.rows[0] : undefined;
        return isWindowOpen(window, row, now) ? null : invalid("Not available at this time.");
      }));
    }
    const listQuery = doc.queries[table.query];
    const listCall = buildQueryCall(doc, table.query, { params, state: {} });
    if (!listQuery || listCall.kind === "skip") return invalid("This table's rows cannot be checked.");
    const rowIdField = table.rowIdField ?? "id";
    const membership: StudioToolCall = {
      ...listCall.call,
      args: {
        ...listCall.call.args,
        filters: [...((listCall.call.args.filters as unknown[] | undefined) ?? []), { field: rowIdField, op: "in", value: ids }],
        page: 1,
        page_size: ids.length,
      },
    };
    checks.push(read(membership).then((res) => {
      if (!res.ok) return unavailable(`Could not re-check the selected rows: ${res.message}`);
      const loaded = normalizeQueryResult(listQuery, res.value);
      if (loaded.status !== "ok") return unavailable(`Could not re-check the selected rows: ${loaded.status === "error" ? loaded.message : "no rows"}`);
      const byId = new Map<string, StudioRow>();
      for (const row of loaded.rows) {
        const id = rowIdOf(table, row);
        if (id !== undefined) byId.set(String(id), row);
      }
      const rejected = ids.filter((id) => {
        const row = byId.get(String(id));
        return !row || !isRowSelectable(table, row);
      });
      if (rejected.length > 0) return invalid(`${rejected.length} selected row${rejected.length === 1 ? " is" : "s are"} no longer eligible. Reload and select again.`);
      return null;
    }));
    for (const failure of await Promise.all(checks)) if (failure) return failure;

    // The published copy may have changed while the reads ran.
    const restale = staleCheck();
    if (restale) return restale;
    if (signal?.aborted) return { ok: false, reason: "tool_error", message: "Cancelled before anything was sent." };

    let result: McpCallResult;
    try {
      result = await this.opts.mcp.callTool(planned.call.connection, planned.call.tool, planned.call.args, {
        meta: this.callMeta(trace, { maxRows: planned.count, timeoutMs: this.opts.actionTimeoutMs ?? 60_000, remainingCalls: plannedCalls - sent }),
        timeoutMs: this.opts.actionTimeoutMs ?? 60_000,
        ...(signal ? { signal } : {}),
      });
    } catch (e) {
      this.opts.logger?.warn("studio action call failed", { area: "studio", appId: doc.id, componentId: input.componentId, tool: action.tool, error: boundedMessage(e) });
      return {
        ok: false,
        reason: "tool_error",
        message: `${action.tool} did not confirm: ${boundedMessage(e)}. It may or may not have applied; reload before trying again.`,
      };
    }
    const value = decodeMcpResult(result);
    if (result.isError) return { ok: false, reason: "tool_error", message: toolErrorText(result, value) };
    const structured = result.structuredContent;
    const body = structured && typeof structured === "object" && !Array.isArray(structured) ? (structured as Record<string, unknown>) : undefined;
    const count = typeof body?.count === "number" && Number.isSafeInteger(body.count) && body.count >= 0 ? body.count : planned.count;
    const message = typeof body?.message === "string" ? body.message.slice(0, 500) : undefined;
    this.opts.logger?.info("studio action applied", { area: "studio", appId: doc.id, componentId: input.componentId, tool: action.tool, selected: planned.count });
    return { ok: true, count, ...(message ? { message } : {}), ...(boundedJson(structured) !== undefined ? { result: structured } : {}) };
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private record(appId: string): StudioAppRecord {
    try {
      return this.store.require(appId);
    } catch (e) {
      if (e instanceof StudioNotFoundError) throw new HelmError("not_found", e.message);
      throw e;
    }
  }

  private commit(
    record: StudioAppRecord,
    baseRevision: number,
    next: AppDoc,
    entry: { kind: "save" | "restore"; summary?: string; restoredFrom?: number },
    issues: StudioIssue[],
  ): StudioSaveResult {
    try {
      const saved = this.store.commitDraft(record.id, baseRevision, next, entry);
      return { ok: true, summary: summarize(saved), draft: saved.draft, issues };
    } catch (e) {
      if (e instanceof StudioStaleError) return { ok: false, reason: "stale_revision", message: e.message, draft: this.record(record.id).draft };
      if (e instanceof StudioNotFoundError) throw new HelmError("not_found", e.message);
      throw e;
    }
  }

  /** Cached metadata, installed Apps (drafts while editing, published copies at publish) and Sites. */
  private validateContext(doc: AppDoc, mode: "draft" | "published"): StudioValidateContext {
    const apps: Record<string, AppDoc> = {};
    for (const r of this.store.list()) {
      const target = mode === "draft" ? r.draft : r.published;
      if (target && r.id !== doc.id) apps[r.id] = target;
    }
    const metadata = appConnections(doc).flatMap((c) => {
      const cached = this.store.getMetadata(c)?.metadata;
      return cached ? [cached] : [];
    });
    let sites: readonly string[] | undefined;
    try {
      sites = this.opts.sites?.();
    } catch {
      sites = undefined;
    }
    return { apps, metadata, ...(sites ? { sites } : {}) };
  }

  private resourcesUsedByApps(connection: string): string[] {
    return unique(this.store.list().flatMap((r) => [...resourcesUsed(r.draft, connection), ...(r.published ? resourcesUsed(r.published, connection) : [])]));
  }

  /** The viewer's cached `tools/list` for a connection, or why it is not usable. */
  private async viewerTools(connection: string): Promise<ToolAccess> {
    const cfg = this.opts.mcp.get(connection);
    if (!cfg) return { status: "unavailable", reason: "connection_missing", message: `No MCP connection "${connection}" is set up in Helm.` };
    if (!cfg.enabled) return { status: "unavailable", reason: "connection_missing", message: `MCP connection "${connection}" is disabled.` };
    try {
      return { status: "ok", tools: await this.opts.mcp.discoverTools(connection) };
    } catch (e) {
      if (isSignInError(e)) return { status: "unavailable", reason: "needs_sign_in", message: `Sign in to "${connection}" to use this App.` };
      return { status: "error", message: boundedMessage(e) };
    }
  }

  private callMeta(
    trace: { appId: AppId; pageId: string; runId: string; revision: number },
    budget: { maxRows: number; timeoutMs: number; remainingCalls: number },
  ): Record<string, unknown> {
    const userId = this.opts.identity?.userId();
    const deviceId = this.opts.identity?.deviceId();
    const traceMeta = { ...trace, ...(userId ? { userId } : {}), ...(deviceId ? { deviceId } : {}) };
    return {
      budget,
      trace: traceMeta,
      [HELM_MCP_META_KEY]: { ...traceMeta, remainingCalls: budget.remainingCalls, budget: { maxRows: budget.maxRows, timeoutMs: budget.timeoutMs } },
    };
  }
}

// -----------------------------------------------------------------------------
// Pure helpers
// -----------------------------------------------------------------------------

function summarize(record: StudioAppRecord): StudioAppSummary {
  return {
    id: record.id,
    name: record.draft.name,
    ...(record.draft.description ? { description: record.draft.description } : {}),
    draftRevision: record.draft.revision,
    publishedRevision: record.published?.revision ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    publishedAt: record.publishedAt,
    hasUnpublishedChanges: record.published?.revision !== record.draft.revision,
  };
}

const unique = <T>(values: Iterable<T>): T[] => [...new Set(values)];

/** Connections an App reads from or acts on. */
export function appConnections(doc: AppDoc): string[] {
  return unique([
    ...Object.values(doc.queries).map((q) => q.connection),
    ...Object.values(doc.components).flatMap((c) => (c.type === "table" && c.batchAction ? [c.batchAction.connection] : [])),
  ]).sort();
}

function resourcesUsed(doc: AppDoc, connection: string): string[] {
  return unique(Object.values(doc.queries).filter((q) => q.connection === connection).map((q) => q.resource));
}

/** Per resource, the includes the App's queries load or filter/join/aggregate through (e.g. `applicant_detail.application_status`). */
function includesUsed(doc: AppDoc, connection: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const q of Object.values(doc.queries)) {
    if (q.connection !== connection) continue;
    const names = out.get(q.resource) ?? new Set<string>();
    const through = (path: string | undefined) => {
      const [head, rest] = (path ?? "").split(".");
      if (head && rest !== undefined) names.add(head);
    };
    for (const name of "includes" in q ? (q.includes ?? []) : []) names.add(name);
    for (const filter of studioQueryFilters(q)) through(filter.field);
    if (q.kind === "lookup" || q.kind === "aggregate") through(q.via.field);
    if (q.kind === "aggregate") for (const metric of q.metrics) through(metric.split(":")[1]);
    if (names.size > 0) out.set(q.resource, names);
  }
  return out;
}

/** Where a publish issue about `connection` (optionally one resource) points: its first query, else its first action. */
function firstUse(doc: AppDoc, connection: string, resource?: string): Pick<StudioIssue, "path" | "queryId" | "componentId"> {
  const query = (Object.entries(doc.queries) as [QueryId, AppDoc["queries"][QueryId]][])
    .find(([, q]) => q.connection === connection && (resource === undefined || q.resource === resource));
  if (query) return { path: `queries.${query[0]}`, queryId: query[0] };
  const action = (Object.entries(doc.components) as [ComponentId, AppDoc["components"][ComponentId]][])
    .find(([, c]) => c.type === "table" && c.batchAction?.connection === connection);
  return action ? { path: `components.${action[0]}.batchAction`, componentId: action[0] } : { path: "queries" };
}

/** Connections a validation issue is about (its query's, or its component's action's). */
function issueConnections(doc: AppDoc, issue: StudioIssue): string[] {
  const query = issue.queryId ? doc.queries[issue.queryId] : undefined;
  const component = issue.componentId ? doc.components[issue.componentId] : undefined;
  return [...(query ? [query.connection] : []), ...(component?.type === "table" && component.batchAction ? [component.batchAction.connection] : [])];
}

/**
 * Publish-time discovery verdict for one connection: metadata built only from
 * this refresh (never the cache), or blockers when the connection, a resource
 * the App queries, or an include target it reads through was not freshly
 * discovered. Optional failures (the resource list, unused include targets)
 * become one warning.
 */
function publishDiscovery(
  doc: AppDoc,
  connection: string,
  wanted: readonly string[],
  needs: ReadonlyMap<string, ReadonlySet<string>>,
  fresh: MetadataRefresh,
  now: Date,
): { metadata: StudioConnectionMetadata | null; issues: StudioIssue[] } {
  if (!fresh.tools) {
    return {
      metadata: null,
      issues: [{ severity: "blocker", code: "metadata_unavailable", message: `Could not check "${connection}" before publishing: ${fresh.error ?? "it did not answer"}`, ...firstUse(doc, connection) }],
    };
  }
  const described = fresh.described ?? new Map<string, StudioResourceMeta>();
  const failed = fresh.failed ?? new Map<string, string>();
  const blockers: StudioIssue[] = [];
  const reported = new Set<string>();
  const block = (resource: string, label: string, why: string, at: string) => {
    if (reported.has(resource)) return;
    reported.add(resource);
    blockers.push({ severity: "blocker", code: "metadata_unavailable", message: `Could not read the fields of ${label} on "${connection}": ${why}`, ...firstUse(doc, connection, at) });
  };
  for (const resource of wanted) {
    const why = failed.get(resource);
    if (why) block(resource, resource, why, resource);
  }
  for (const [resource, names] of needs) {
    for (const include of described.get(resource)?.includes ?? []) {
      if (!names.has(include.name) || described.has(include.resource)) continue;
      const why = failed.get(include.resource)
        ?? (fresh.listed && !fresh.listed.includes(include.resource) ? "the connection does not list it" : "too many resources to check in one publish");
      block(include.resource, `${include.resource} (through ${resource}.${include.name})`, why, resource);
    }
  }
  if (blockers.length > 0) return { metadata: null, issues: blockers };
  const metadata = StudioConnectionMetadataSchema.parse({
    connection,
    fetchedAt: now.toISOString(),
    tools: fresh.tools.map(toolMeta),
    resources: [...described.values()].sort((a, b) => a.resource.localeCompare(b.resource)),
  });
  const issues: StudioIssue[] = fresh.error
    ? [{ severity: "warning", code: "metadata_unavailable", message: `Some optional fields of "${connection}" could not be read: ${fresh.error}`, path: "queries" }]
    : [];
  return { metadata, issues };
}

function selectionArgument(action: StudioBatchAction): string | undefined {
  return Object.entries(action.input).find(([, v]) => "selection" in v)?.[0];
}

/** `maxItems` the tool's input schema declares for the selection argument. */
function selectionMaxItems(action: StudioBatchAction, tool: McpToolInfo | undefined): number | undefined {
  const name = selectionArgument(action);
  return name && tool ? toolMeta(tool).arrayMaxItems?.[name] : undefined;
}

function expectedRowCount(call: StudioToolCall): number {
  const n = typeof call.args.page_size === "number" ? call.args.page_size : typeof call.args.limit === "number" ? call.args.limit : 1;
  return Math.max(1, Math.min(STUDIO_LIMITS.maxPageSize, Math.floor(n)));
}

/** Publish-time checks of batch action arguments against the tool's input schema. */
function actionArgumentIssues(doc: AppDoc, rawTools: ReadonlyMap<string, McpToolInfo[]>): StudioIssue[] {
  const issues: StudioIssue[] = [];
  for (const [componentId, component] of Object.entries(doc.components) as [ComponentId, AppDoc["components"][ComponentId]][]) {
    if (component.type !== "table" || !component.batchAction) continue;
    const action = component.batchAction;
    const tool = rawTools.get(action.connection)?.find((t) => t.name === action.tool);
    const schema = tool?.inputSchema;
    const props = schema && typeof schema.properties === "object" && schema.properties !== null ? (schema.properties as Record<string, Record<string, unknown>>) : undefined;
    if (!tool || !props) continue;
    const path = `components.${componentId}.batchAction.input`;
    const at = { componentId };
    for (const name of Object.keys(action.input)) {
      if (!(name in props) && schema?.additionalProperties === false) {
        issues.push({ severity: "blocker", code: "unknown_argument", message: `${action.tool} has no argument "${name}".`, path, ...at });
      }
    }
    const required = Array.isArray(schema?.required) ? (schema.required as unknown[]).filter((r): r is string => typeof r === "string") : [];
    for (const name of required) {
      if (!(name in action.input)) issues.push({ severity: "blocker", code: "missing_argument", message: `${action.tool} needs argument "${name}".`, path, ...at });
    }
    const selection = selectionArgument(action);
    const selectionType = selection ? props[selection]?.type : undefined;
    if (selection && selectionType !== undefined && !(selectionType === "array" || (Array.isArray(selectionType) && selectionType.includes("array")))) {
      issues.push({ severity: "blocker", code: "invalid_action", message: `${action.tool} argument "${selection}" does not take a list of ids.`, path, ...at });
    }
  }
  return issues;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Safe tool metadata: name, input schema hash, array limits, advisory read-only hint. Never descriptions. */
export function toolMeta(tool: McpToolInfo): StudioToolMeta {
  const schema = tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : {};
  const props = schema.properties && typeof schema.properties === "object" ? (schema.properties as Record<string, unknown>) : {};
  const arrayMaxItems: Record<string, number> = {};
  for (const [name, prop] of Object.entries(props)) {
    if (!prop || typeof prop !== "object") continue;
    const p = prop as { type?: unknown; maxItems?: unknown };
    const isArray = p.type === "array" || (Array.isArray(p.type) && p.type.includes("array"));
    if (isArray && typeof p.maxItems === "number" && Number.isSafeInteger(p.maxItems) && p.maxItems > 0) arrayMaxItems[name] = p.maxItems;
  }
  const readOnly = tool.annotations?.readOnlyHint;
  return {
    name: tool.name,
    inputSchemaHash: createHash("sha256").update(canonicalJson(schema)).digest("hex").slice(0, 32),
    ...(Object.keys(arrayMaxItems).length ? { arrayMaxItems } : {}),
    ...(typeof readOnly === "boolean" ? { readOnlyHint: readOnly } : {}),
  };
}

/** Resource names from a `schema_describe {}` reply: `{ rows|resources|items: [name | { resource|name }] }` or a bare list. */
export function parseResourceList(value: unknown): string[] {
  const body = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  const list = Array.isArray(value) ? value : (["rows", "resources", "items", "data"].map((k) => body?.[k]).find(Array.isArray) as unknown[] | undefined);
  if (!list) throw new Error("reply has no resource list");
  const names: string[] = [];
  for (const entry of list) {
    const name = typeof entry === "string" ? entry
      : entry && typeof entry === "object" ? ((entry as Record<string, unknown>).resource ?? (entry as Record<string, unknown>).name) : undefined;
    if (typeof name === "string" && StudioResourceSchema.safeParse(name).success) names.push(name);
  }
  return unique(names).slice(0, MAX_RESOURCE_NAMES);
}

const asString = (v: unknown, max = 200): string | undefined => (typeof v === "string" && v.length > 0 ? v.slice(0, max) : undefined);

/**
 * Normalize a `schema_describe { resource }` reply to the safe metadata shape:
 * columns, enums, includes, scopes, extra fields. Everything else (action
 * definitions, descriptions, samples) is dropped.
 */
export function normalizeResourceMeta(value: unknown, requested: string): StudioResourceMeta | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  let body = value as Record<string, unknown>;
  if (!Array.isArray(body.columns)) {
    const nested = [body.schema, body.resource, ...(Array.isArray(body.rows) ? body.rows : []), ...(Array.isArray(body.items) ? body.items : [])]
      .find((v) => v && typeof v === "object" && Array.isArray((v as Record<string, unknown>).columns));
    if (!nested) return null;
    body = nested as Record<string, unknown>;
  }
  const columns = (body.columns as unknown[]).flatMap((c) => {
    const name = typeof c === "string" ? c : asString((c as Record<string, unknown> | null)?.name);
    if (!name || !SEGMENT.test(name)) return [];
    const rawType = c && typeof c === "object" ? ((c as Record<string, unknown>).type ?? (c as Record<string, unknown>).sql_type) : undefined;
    return [{ name, type: asString(rawType, 100) ?? "" }];
  }).slice(0, 500);
  const enums: Record<string, string[]> = {};
  if (body.enums && typeof body.enums === "object" && !Array.isArray(body.enums)) {
    for (const [k, v] of Object.entries(body.enums as Record<string, unknown>)) {
      if (!SEGMENT.test(k)) continue;
      const values = Array.isArray(v) ? v : v && typeof v === "object" ? Object.keys(v) : [];
      const strings = values.filter((x) => typeof x === "string" || typeof x === "number").map((x) => String(x).slice(0, 200)).slice(0, 200);
      if (strings.length) enums[k] = strings;
    }
  }
  const includes = (Array.isArray(body.includes) ? body.includes : []).flatMap((i) => {
    const name = typeof i === "string" ? i : asString((i as Record<string, unknown> | null)?.name);
    if (!name || !SEGMENT.test(name)) return [];
    const target = i && typeof i === "object" ? asString((i as Record<string, unknown>).resource ?? (i as Record<string, unknown>).target) : undefined;
    return [{ name, resource: target && StudioResourceSchema.safeParse(target).success ? target : name }];
  }).slice(0, 100);
  const names = (raw: unknown) => (Array.isArray(raw) ? raw : []).flatMap((s) => {
    const name = typeof s === "string" ? s : asString((s as Record<string, unknown> | null)?.name);
    return name && SEGMENT.test(name) ? [name] : [];
  }).slice(0, 200);
  const resource = asString(body.resource) && StudioResourceSchema.safeParse(body.resource).success ? (body.resource as string) : requested;
  const parsed = StudioResourceMetaSchema.safeParse({
    resource,
    columns,
    ...(Object.keys(enums).length ? { enums } : {}),
    includes,
    scopes: names(body.scopes),
    extraFields: names(body.extraFields ?? body.extra_fields),
  });
  return parsed.success ? parsed.data : null;
}

function isSignInError(e: unknown): boolean {
  if (e instanceof McpOAuthError) return true;
  return /OAuth sign-in required|MCP HTTP 401\b/i.test(errorMessage(e));
}

function boundedMessage(e: unknown): string {
  return errorMessage(e).slice(0, 500);
}

/** Message of an `isError` reply: `{ error }`, `{ error: { message } }`, `{ message }`, or the text content. */
function toolErrorText(result: McpCallResult, value: unknown): string {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    if (typeof v.error === "string") return v.error.slice(0, 1_000);
    if (v.error && typeof v.error === "object" && typeof (v.error as Record<string, unknown>).message === "string") return ((v.error as Record<string, unknown>).message as string).slice(0, 1_000);
    if (typeof v.message === "string") return v.message.slice(0, 1_000);
  }
  if (typeof value === "string" && value.trim()) return value.slice(0, 1_000);
  const text = result.content.find((c) => c.type === "text" && typeof c.text === "string")?.text;
  return (text?.trim() || "The tool reported an error.").slice(0, 1_000);
}

/** Field paths a server error blames, e.g. `Unknown or hidden fields: lead_email, phone`. */
export function blamedFields(message: string): string[] {
  const match = /(?:unknown|hidden|forbidden|not allowed)[^:\n]*fields?[^:\n]*:\s*([^\n]+)/i.exec(message);
  if (!match?.[1]) return [];
  return unique(match[1].split(/[,\s]+/).map((s) => s.replace(/^["'`]|["'`.;]$/g, "")).filter((s) => STUDIO_FIELD_PATH_REGEX.test(s))).slice(0, 20);
}

function boundedJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value);
    return text !== undefined && text.length <= MAX_ACTION_RESULT_BYTES ? text : undefined;
  } catch {
    return undefined;
  }
}
