import { HelmError, sourceId, type HelmCore, type SetupItemRecord } from "@helm/core";
import {
  apply,
  canonicalJson,
  describeLockedStayNotice,
  describeSetupExecutionChange,
  DictationPolishProvider,
  DictationProvider,
  enforceLocks,
  formatSetupCommand,
  formatSetupScript,
  hashSetupScript,
  merge,
  normalizeSetupEnv,
  setupCommandsFromItems,
  sha256Hex,
  staticCheckApp,
  ulid,
  When,
  type SetupExecutionSpec,
  type CompanyFirstStep,
  type CompanySetupItemStatus,
  type CompanySetupStatus,
  type Conflict,
  type ConflictAnswer,
  type ConflictResolutionAnswer,
  type DictationConfig,
  type DictationConfigPatch,
  type HubConfig,
  type HubConfigPatch,
  type HubUserRole,
  type McpOAuthState,
  type McpServerConfig,
  type SetupItemKind,
  type TriggerId,
  type TriggerInput,
  type TriggerView,
  type WebApp,
  type WebAppUpsertInput,
} from "@helm/protocol";
import { purgeCompanyDiskCaches } from "./company-caches";
import {
  exportMcpServer,
  normalizeTemplateUrl,
  readAppliedState,
  TEMPLATE_AUTHOR,
  templateSecretRef,
} from "./mcp-export";
import { errorMessage, type Logger } from "../util/log";
import {
  normalizeHubRole,
  type HubAppsClient,
  type HubSetupItemSpec,
  type HubSetupReleasePayload,
} from "./hub-apps-client";
import {
  narrateUpdate,
  scrubPlainWords,
  type TextCompletionRunner,
} from "./update-words";

export const COMPANY_SETUP_AUTHOR = "company-setup";

const COMPANY_SETUP_STATE_KEY = "company.setup.state";
const COMPANY_SETUP_POD_KEY = "local.company.setupPod";
const MAX_NEWS_ENTRIES = 40;
const MAX_ITEM_HISTORY = 25;
const MAX_DICTIONARY = 200;
const MAX_SNIPPETS = 100;

interface SetupItemMeta {
  label: string;
  must: boolean;
  locked: string[];
  who: "everybody" | "role";
  role?: string;
}

interface CompanySetupNewsEntry {
  release: number;
  at: string;
  words: string;
}

interface CompanySetupSharedState {
  companyName?: string;
  companyIcon?: string;
  release: number | null;
  latestRelease: number | null;
  syncedAt: string | null;
  role: HubUserRole | null;
  news: CompanySetupNewsEntry[];
  itemMeta: Record<string, SetupItemMeta>;
}

interface ItemHistorySnapshot {
  release: number;
  at: string;
  data: unknown;
  reason?: string;
}

interface CompanySetupPodState {
  seededFromTemplate: boolean;
  /** Highest company setup release synced directly by THIS pod (non-synced, pod-local). */
  lastSyncedRelease: number | null;
  /** Maps `<kind>:<itemId>` -> local store id when matched to a pre-existing local record. */
  localIds: Record<string, string>;
  /** Per-item execution specs the person explicitly agreed to run on this computer, keyed by `kind:itemId`. */
  agreedSpecs: Record<string, SetupExecutionSpec>;
  /** Per-item snapshots for offline go-back & recall archiving. */
  history: Record<string, ItemHistorySnapshot[]>;
  /** Deduplication map for failed updates: `${key}:${release}:${errHash}` -> iso timestamp. */
  reportedErrors: Record<string, string>;
  /** Setup schedule itemIds that leaving/offboarding explicitly turned off so coming back restores only those. */
  pausedByLeave: { schedules: string[] };
  /** Stable request ids for in-flight `give` calls so retries never create duplicate setup releases. */
  pendingGiveRequests: Record<string, { requestId: string; fingerprint: string }>;
}

export interface CompanySetupDeps {
  core: HelmCore;
  hubApps: HubAppsClient;
  mcp: {
    list(): McpServerConfig[];
    get(id: string): McpServerConfig | undefined;
    register(input: unknown): McpServerConfig;
    remove(id: string): boolean;
  };
  mcpOAuth?: {
    status(serverId: string): { state: McpOAuthState };
    disconnect(serverId: string): Promise<void>;
    hasTokens(serverId: string): boolean;
  };
  webApps: {
    listApps(): WebApp[];
    upsertApp(input: WebAppUpsertInput): unknown;
    deleteApp(id: string): unknown;
  };
  dictation: {
    getConfig(): DictationConfig;
    setConfig(patch: DictationConfigPatch): unknown;
  };
  triggers: {
    list(): TriggerView[];
    save(input: TriggerInput): TriggerView;
    remove(id: TriggerId): void;
  };
  secrets: {
    has(name: string): boolean;
  };
  hub?: {
    getConfig(): HubConfig;
    configure(patch: HubConfigPatch): Promise<unknown>;
  };
  automations?: {
    has(id: string): boolean;
    get?(id: string): { manifest: { id: string; name?: string; description?: string; kind?: string; entryFile?: string }; code: string } | undefined;
  };
  runtime?: () => TextCompletionRunner | undefined;
  which?: (command: string) => string | null | undefined;
  dataDir?: string;
  purgeAppCache?: () => void | Promise<void>;
  syncAppItem: (
    spec: HubSetupItemSpec,
    release: number,
    opts: { signal?: AbortSignal },
  ) => Promise<{ updated: boolean; conflict: boolean; news?: string }>;
  removeAppItem: (
    itemId: string,
    release: number,
    opts: { recalled: boolean; reason?: string },
  ) => Promise<{ changed: boolean; news?: string }>;
  onNotice?: (message: string) => void;
  logger?: Logger;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const eq = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

const itemKey = (kind: SetupItemKind, itemId: string): string => `${kind}:${itemId}`;

function defaultSharedState(): CompanySetupSharedState {
  return {
    release: null,
    latestRelease: null,
    syncedAt: null,
    role: null,
    news: [],
    itemMeta: {},
  };
}

function defaultPodState(): CompanySetupPodState {
  return {
    seededFromTemplate: false,
    lastSyncedRelease: null,
    localIds: {},
    agreedSpecs: {},
    history: {},
    reportedErrors: {},
    pausedByLeave: { schedules: [] },
    pendingGiveRequests: {},
  };
}

const CREDENTIAL_QUERY_RE = /(token|secret|password|passwd|key|auth|sig|signature|session|code)/i;

function scrubSiteUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.username = "";
    parsed.password = "";
    for (const k of [...parsed.searchParams.keys()]) {
      if (CREDENTIAL_QUERY_RE.test(k)) parsed.searchParams.delete(k);
    }
    if (parsed.hash && CREDENTIAL_QUERY_RE.test(parsed.hash)) parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

function inferItemLabel(kind: SetupItemKind, itemId: string, data: unknown): string {
  if (isObj(data)) {
    for (const k of ["name", "title", "label", "word", "trigger", "slug", "text"]) {
      if (typeof data[k] === "string" && data[k].trim()) {
        return scrubPlainWords(data[k].trim(), 80);
      }
    }
  }
  return scrubPlainWords(itemId, 80) || kind.replace(/_/g, " ");
}

function roleMatches(spec: HubSetupItemSpec, userRole: HubUserRole | null): boolean {
  if (spec.who !== "role" || !spec.role) return true;
  if (!userRole) return false;
  if (userRole === "admin") return true;
  const target = normalizeHubRole(spec.role);
  if (target) return target === userRole;
  return spec.role.toLowerCase() === userRole.toLowerCase();
}

function toProtocolChoice(ans: ConflictResolutionAnswer, conflict: Conflict): ConflictAnswer["answer"] {
  if (ans.choice === "mine") return "mine";
  if (ans.choice === "theirs") return "theirs";
  if (ans.choice === "custom") return { custom: ans.customValue };
  // `"both"`: combine strings or objects when possible; otherwise let customValue override.
  if (ans.customValue !== undefined) return { custom: ans.customValue };
  if (typeof conflict.mine === "string" && typeof conflict.theirs === "string") {
    return { custom: `${conflict.theirs}\n${conflict.mine}` };
  }
  if (isObj(conflict.mine) && isObj(conflict.theirs)) {
    return { custom: { ...conflict.theirs, ...conflict.mine } };
  }
  return "theirs";
}

function carryForwardSetupConflicts(
  previous: readonly Conflict[],
  fresh: readonly Conflict[],
  theirs: unknown,
  remembered: readonly ConflictAnswer[],
): Conflict[] {
  const out = [...fresh];
  const seenFields = new Set(out.map((c) => c.field));
  const answered = new Set(remembered.map((a) => `${a.field}|${a.theirsHash}`));
  for (const prev of previous) {
    if (seenFields.has(prev.field) || answered.has(`${prev.field}|${prev.theirsHash}`) || prev.kind === "locked") continue;
    const segs = prev.field ? prev.field.split(".") : [];
    let cur: unknown = theirs;
    for (const seg of segs) {
      if (Array.isArray(cur)) cur = cur.find((x) => isObj(x) && (x.id === seg || x.key === seg || x.trigger === seg));
      else if (isObj(cur)) cur = cur[seg];
      else { cur = undefined; break; }
    }
    const h = sha256Hex(canonicalJson(cur === undefined ? null : cur));
    if (h === prev.theirsHash) {
      out.push(prev);
      seenFields.add(prev.field);
    }
  }
  return out;
}

/**
 * Manages the pod-side Company Setup lifecycle:
 * - One-time migration seed from legacy `local.hub.templateApplied`
 * - Joining & matching pre-existing local items without duplication or overwrite
 * - Item-by-item 3-way merge for all 13 setup item kinds
 * - `must`, `locked`, `removed_here` vs `removed_upstream`, recalls, and rollbacks
 * - `stdio` command consent checks
 * - Plain-English news & conflict questions
 * - Offline & online `goBack`, `give` (secret-stripped), first-steps checklist, and offboarding purge
 */
function isErrorNewsEntry(words: string): boolean {
  const s = words.trim().toLowerCase();
  if (!s) return true;
  return (
    s.includes("unreadable apps catalogue") ||
    s.includes("service temporarily unavailable") ||
    s.includes("couldn't reach") ||
    s.includes("could not reach") ||
    s.includes("isn't answering") ||
    s.includes("not answering") ||
    s.includes("timed out") ||
    /\bfailed\s*\(\d{3}\)/.test(s) ||
    /\berror\s*[:(]/.test(s)
  );
}

export class CompanySetupEngine {
  constructor(private readonly deps: CompanySetupDeps) {}

  /* ------------------------------ state helpers ------------------------------ */

  private readSharedState(): CompanySetupSharedState {
    const raw = this.deps.core.settings.get<Partial<CompanySetupSharedState> | null>(COMPANY_SETUP_STATE_KEY, null);
    if (!raw || typeof raw !== "object") return defaultSharedState();
    return {
      ...(typeof raw.companyName === "string" && raw.companyName.trim() ? { companyName: raw.companyName.trim() } : {}),
      ...(typeof raw.companyIcon === "string" && raw.companyIcon.trim() ? { companyIcon: raw.companyIcon.trim() } : {}),
      release: typeof raw.release === "number" ? raw.release : null,
      latestRelease: typeof raw.latestRelease === "number" ? raw.latestRelease : null,
      syncedAt: typeof raw.syncedAt === "string" ? raw.syncedAt : null,
      role: normalizeHubRole(raw.role),
      news: Array.isArray(raw.news) ? raw.news.filter((e) => e && typeof e.words === "string" && !isErrorNewsEntry(e.words)) : [],
      itemMeta: isObj(raw.itemMeta) ? (raw.itemMeta as Record<string, SetupItemMeta>) : {},
    };
  }

  private writeSharedState(state: CompanySetupSharedState): void {
    this.deps.core.settings.set(COMPANY_SETUP_STATE_KEY, {
      ...state,
      news: state.news.slice(0, MAX_NEWS_ENTRIES),
    });
  }

  private readPodState(): CompanySetupPodState {
    const raw = this.deps.core.settings.get<Partial<CompanySetupPodState> | null>(COMPANY_SETUP_POD_KEY, null);
    if (!raw || typeof raw !== "object") return defaultPodState();
    return {
      seededFromTemplate: Boolean(raw.seededFromTemplate),
      lastSyncedRelease: typeof raw.lastSyncedRelease === "number" ? raw.lastSyncedRelease : null,
      localIds: isObj(raw.localIds) ? (raw.localIds as Record<string, string>) : {},
      agreedSpecs: isObj(raw.agreedSpecs) ? (raw.agreedSpecs as Record<string, SetupExecutionSpec>) : {},
      history: isObj(raw.history) ? (raw.history as Record<string, ItemHistorySnapshot[]>) : {},
      reportedErrors: isObj(raw.reportedErrors) ? (raw.reportedErrors as Record<string, string>) : {},
      pausedByLeave:
        isObj(raw.pausedByLeave) && Array.isArray((raw.pausedByLeave as { schedules?: unknown }).schedules)
          ? {
              schedules: (raw.pausedByLeave as { schedules: unknown[] }).schedules.filter(
                (x): x is string => typeof x === "string" && x.length > 0,
              ),
            }
          : { schedules: [] },
      pendingGiveRequests: isObj(raw.pendingGiveRequests)
        ? (raw.pendingGiveRequests as Record<string, { requestId: string; fingerprint: string }>)
        : {},
    };
  }

  private writePodState(state: CompanySetupPodState): void {
    this.deps.core.settings.set(COMPANY_SETUP_POD_KEY, state);
  }

  /** Append one plain-English news entry to Settings › Company › What's new. */
  recordCompanyNews(release: number, words: string): void {
    const cleaned = scrubPlainWords(words, 320);
    if (!cleaned) return;
    const shared = this.readSharedState();
    const at = this.deps.core.clock().toISOString();
    // Avoid consecutive exact duplicates at the same release.
    if (shared.news[0]?.release === release && shared.news[0]?.words === cleaned) return;
    shared.news.unshift({ release, at, words: cleaned });
    this.writeSharedState(shared);
  }

  /** Record a failure notice at most once per `(key, release, messageHash)` so repeated syncs never nag. */
  recordErrorOnce(key: string, release: number, plainMessage: string): boolean {
    const pod = this.readPodState();
    const sig = `${key}|${release}|${sha256Hex(plainMessage).slice(0, 12)}`;
    if (pod.reportedErrors[sig]) return false;
    pod.reportedErrors[sig] = this.deps.core.clock().toISOString();
    // Keep error map bounded.
    const keys = Object.keys(pod.reportedErrors);
    if (keys.length > 200) {
      for (const old of keys.slice(0, keys.length - 200)) delete pod.reportedErrors[old];
    }
    this.writePodState(pod);
    const cleaned = scrubPlainWords(plainMessage, 280);
    // Transient sync/catalogue errors must never be recorded as entries of "What's new".
    this.deps.onNotice?.(cleaned);
    return true;
  }

  clearErrorsFor(keyPrefix: string): void {
    const pod = this.readPodState();
    let changed = false;
    for (const k of Object.keys(pod.reportedErrors)) {
      if (k.startsWith(`${keyPrefix}|`)) {
        delete pod.reportedErrors[k];
        changed = true;
      }
    }
    if (changed) this.writePodState(pod);
  }

  private pushHistory(pod: CompanySetupPodState, key: string, release: number, data: unknown, reason?: string): void {
    const list = pod.history[key] ?? [];
    const last = list[0];
    if (last && last.release === release && eq(last.data, data)) return;
    list.unshift({
      release,
      at: this.deps.core.clock().toISOString(),
      data: structuredClone(data),
      ...(reason ? { reason } : {}),
    });
    pod.history[key] = list.slice(0, MAX_ITEM_HISTORY);
  }

  /* ------------------------------ legacy template seed ------------------------------ */

  /**
   * Contract ▸R: On first run, seed `setup_items` from `local.hub.templateApplied`
   * so pods upgrading from Master Template keep their local edits on the first Company Setup sync.
   */
  ensureSeededFromLegacyTemplate(): void {
    const pod = this.readPodState();
    if (pod.seededFromTemplate) return;
    const legacy = readAppliedState(this.deps.core);
    if (!legacy || legacy.appliedIds.length === 0) {
      pod.seededFromTemplate = true;
      this.writePodState(pod);
      return;
    }

    const { core } = this.deps;
    for (const entry of legacy.appliedIds) {
      const colon = entry.indexOf(":");
      if (colon <= 0) continue;
      const prefix = entry.slice(0, colon);
      const id = entry.slice(colon + 1);
      if (!id) continue;

      if (prefix === "webApp") {
        const existing = this.deps.webApps.listApps().find((a) => a.id === id);
        if (existing && !core.setupItems.get("site", id)) {
          core.setupItems.upsert({ kind: "site", itemId: id, base: this.siteToCanonical(existing), release: 0, state: "on" });
        }
      } else if (prefix === "mcp") {
        const existing = this.deps.mcp.get(id);
        if (existing && !core.setupItems.get("connection", id)) {
          core.setupItems.upsert({ kind: "connection", itemId: id, base: this.connectionToCanonical(existing), release: 0, state: "on" });
          if (existing.transport === "stdio" && existing.command) {
            pod.agreedSpecs[itemKey("connection", id)] = {
              kind: "stdio",
              command: existing.command.trim(),
              args: Array.isArray(existing.args) ? existing.args.map((a) => String(a)) : [],
              cwd: typeof existing.cwd === "string" ? existing.cwd.trim() : "",
              env: normalizeSetupEnv(existing.env),
            };
          }
        }
      } else if (prefix === "skill") {
        const existing = core.skills.getBySlug(id);
        if (existing && !core.setupItems.get("skill", id)) {
          core.setupItems.upsert({ kind: "skill", itemId: id, base: this.skillToCanonical(existing), release: 0, state: "on" });
        }
      } else if (prefix === "fact") {
        const matter = core.matters.getMatter(sourceId("matter", `hub-template:fact:${id}`));
        if (matter && !core.setupItems.get("fact", id)) {
          pod.localIds[itemKey("fact", id)] = matter.id;
          core.setupItems.upsert({ kind: "fact", itemId: id, base: this.matterToCanonical(matter.id), release: 0, state: "on" });
        }
      } else if (prefix === "habit") {
        const habit = core.habits.get(sourceId("habit", `hub-template:habit:${id}`));
        if (habit && !core.setupItems.get("habit", id)) {
          pod.localIds[itemKey("habit", id)] = habit.id;
          core.setupItems.upsert({ kind: "habit", itemId: id, base: { text: habit.contextSummary }, release: 0, state: "on" });
        }
      } else if (prefix === "dict") {
        const word = this.deps.dictation.getConfig().dictionary.find((w) => w.toLowerCase() === id.toLowerCase());
        if (word && !core.setupItems.get("dictation_word", id.toLowerCase())) {
          core.setupItems.upsert({ kind: "dictation_word", itemId: id.toLowerCase(), base: { word }, release: 0, state: "on" });
        }
      } else if (prefix === "snippet") {
        const sn = this.deps.dictation.getConfig().snippets.find((s) => s.trigger.toLowerCase() === id.toLowerCase());
        if (sn && !core.setupItems.get("dictation_snippet", id.toLowerCase())) {
          core.setupItems.upsert({
            kind: "dictation_snippet",
            itemId: id.toLowerCase(),
            base: { trigger: sn.trigger, replacement: sn.replacement },
            release: 0,
            state: "on",
          });
        }
      }
    }

    pod.seededFromTemplate = true;
    this.writePodState(pod);
  }

  /* ------------------------------ status & first steps ------------------------------ */

  async getStatus(signal?: AbortSignal): Promise<CompanySetupStatus> {
    this.ensureSeededFromLegacyTemplate();
    const shared = this.readSharedState();
    const connected = Boolean(this.deps.hubApps.active);
    let reachable: boolean | undefined = connected ? true : undefined;
    let lastContactAt: string | null = this.deps.hubApps.lastContactAt ?? shared.syncedAt;
    let error: string | null = null;
    let latestRelease = shared.latestRelease;
    let role = this.deps.hubApps.role ?? shared.role;
    let companyName = this.deps.hubApps.companyName ?? shared.companyName;
    let companyIcon = this.deps.hubApps.companyIcon ?? shared.companyIcon;

    if (connected) {
      try {
        const latest = await this.deps.hubApps.getLatestSetup(signal);
        reachable = true;
        lastContactAt = this.deps.hubApps.lastContactAt ?? new Date().toISOString();
        if (latest) {
          latestRelease = latest.latestRelease ?? latest.release;
          role = normalizeHubRole(latest.role) ?? role;
          if (latest.companyName?.trim()) companyName = latest.companyName.trim();
          if (latest.companyIcon?.trim()) companyIcon = latest.companyIcon.trim();
        }
      } catch (err) {
        // Offline or unreachable: return locally known status cleanly, marked not reachable.
        reachable = false;
        lastContactAt = this.deps.hubApps.lastContactAt ?? shared.syncedAt;
        error = err instanceof Error ? err.message : String(err);
      }
      if (companyName !== shared.companyName || companyIcon !== shared.companyIcon || role !== shared.role) {
        this.writeSharedState({
          ...shared,
          ...(companyName ? { companyName } : {}),
          ...(companyIcon ? { companyIcon } : {}),
          role,
        });
      }
    }

    const pod = this.readPodState();
    const records = this.deps.core.setupItems.list();
    const items: CompanySetupItemStatus[] = records.map((rec) => {
      const key = itemKey(rec.kind, rec.itemId);
      const meta = shared.itemMeta[key];
      const hist = pod.history[key] ?? [];
      const currentLocal = this.readLocalItem(rec.kind, rec.itemId, pod);
      const hasDifferentPrior = hist.some((h) => !eq(h.data, currentLocal));
      const differsFromBase = rec.base !== undefined && currentLocal !== undefined && !eq(currentLocal, rec.base);
      const canGoBack = rec.state === "removed_here" || rec.state === "conflict" || hasDifferentPrior || differsFromBase;
      return {
        id: rec.id,
        kind: rec.kind,
        itemId: rec.itemId,
        label: meta?.label ?? inferItemLabel(rec.kind, rec.itemId, rec.base),
        state: rec.state,
        release: rec.release,
        must: meta?.must ?? false,
        canGoBack,
        conflicts: rec.conflicts,
      };
    });

    return {
      connected,
      ...(reachable !== undefined ? { reachable } : {}),
      lastContactAt,
      ...(error ? { error } : {}),
      ...(companyName ? { companyName } : {}),
      ...(companyIcon ? { companyIcon } : {}),
      role,
      release: shared.release,
      latestRelease,
      syncedAt: shared.syncedAt,
      items,
      firstSteps: this.evaluateFirstSteps(records),
      news: shared.news,
    };
  }

  private evaluateFirstSteps(records: readonly SetupItemRecord[]): CompanyFirstStep[] {
    const steps: CompanyFirstStep[] = [];
    const seen = new Set<string>();
    const pod = this.readPodState();
    const which = (cmd: string): boolean => {
      try {
        return Boolean((this.deps.which ?? ((c: string) => Bun.which(c)))(cmd));
      } catch {
        return false;
      }
    };

    for (const rec of records) {
      if (rec.state === "removed_upstream" || rec.state === "removed_here") continue;
      if (rec.kind === "first_step" && isObj(rec.base)) {
        const id = typeof rec.base.id === "string" ? rec.base.id : rec.itemId;
        if (seen.has(id)) continue;
        seen.add(id);
        const kind = rec.base.kind === "signin" || rec.base.kind === "secret" || rec.base.kind === "harness" || rec.base.kind === "connection"
          ? rec.base.kind
          : "connection";
        const target = typeof rec.base.target === "string" ? rec.base.target : undefined;
        let done = false;
        if (kind === "secret" && target) done = this.deps.secrets.has(target);
        else if (kind === "harness" && target) done = which(target);
        else if (kind === "signin" && target) done = this.deps.mcpOAuth?.status(target).state === "authorized";
        else if (kind === "connection" && target) done = Boolean(this.deps.mcp.get(target));
        const rawStepLabel =
          (typeof rec.base.label === "string" && rec.base.label.trim())
            ? rec.base.label.trim()
            : (typeof rec.base.title === "string" && rec.base.title.trim())
              ? rec.base.title.trim()
              : (typeof rec.base.name === "string" && rec.base.name.trim())
                ? rec.base.name.trim()
                : rec.itemId.replace(/[_-]+/g, " ").replace(/^\w/, (ch) => ch.toUpperCase());
        steps.push({
          id,
          label: scrubPlainWords(rawStepLabel, 120),
          done,
          kind,
          ...(target ? { target } : {}),
        });
      }
    }

    for (const rec of records) {
      if (rec.state === "removed_upstream" || rec.state === "removed_here") continue;
      if (rec.kind === "connection" && isObj(rec.base)) {
        const localId = pod.localIds[itemKey("connection", rec.itemId)] ?? rec.itemId;
        const name = typeof rec.base.name === "string" ? rec.base.name : rec.itemId;
        const oauth = isObj(rec.base.oauth) && rec.base.oauth.enabled !== false && rec.base.transport === "http";
        if (oauth) {
          const stepId = `signin:${localId}`;
          if (!seen.has(stepId)) {
            seen.add(stepId);
            const state = this.deps.mcpOAuth?.status(localId).state ?? "disconnected";
            steps.push({
              id: stepId,
              label: `Sign in to ${scrubPlainWords(name, 80)}`,
              done: state === "authorized",
              kind: "signin",
              target: localId,
            });
          }
        }
        const reqSecrets = Array.isArray(rec.base.requiredSecrets) ? rec.base.requiredSecrets : [];
        for (const sec of reqSecrets) {
          if (!isObj(sec) || typeof sec.key !== "string") continue;
          const stepId = `secret:${sec.key}`;
          if (seen.has(stepId)) continue;
          seen.add(stepId);
          steps.push({
            id: stepId,
            label: `Add ${scrubPlainWords(typeof sec.label === "string" ? sec.label : sec.key, 80)}`,
            done: this.deps.secrets.has(sec.key),
            kind: "secret",
            target: sec.key,
          });
        }
      } else if (rec.kind === "harness" && isObj(rec.base)) {
        const cmd = typeof rec.base.command === "string" ? rec.base.command : rec.itemId;
        const name = typeof rec.base.name === "string" ? rec.base.name : cmd;
        const stepId = `harness:${rec.itemId}`;
        if (seen.has(stepId)) continue;
        seen.add(stepId);
        steps.push({
          id: stepId,
          label: `Install ${scrubPlainWords(name, 80)}`,
          done: which(cmd),
          kind: "harness",
          target: cmd,
        });
      }
    }

    return steps;
  }

  /* ------------------------------ sync ------------------------------ */

  async sync(opts: { agreed?: readonly string[]; signal?: AbortSignal } = {}): Promise<{
    status: CompanySetupStatus;
    updatedCount: number;
    conflictCount: number;
    needsAgreement?: string[];
  }> {
    this.ensureSeededFromLegacyTemplate();
    const releasePayload = await this.deps.hubApps.getLatestSetup(opts.signal);
    if (!releasePayload) {
      const status = await this.getStatus(opts.signal);
      return { status, updatedCount: 0, conflictCount: status.items.reduce((n, i) => n + i.conflicts.length, 0) };
    }
    return this.applyRelease(releasePayload, opts);
  }

  /**
   * Check whole-spec per-item execution consent for a local `stdio` connection or script `automation`.
   * Agreement belongs strictly to one `(kind, itemId)` — never reused across items.
   */
  private checkExecutionConsent(
    kind: SetupItemKind,
    itemId: string,
    label: string,
    data: unknown,
    pod: CompanySetupPodState,
    callAgreedSet: ReadonlySet<string>,
    opts: { requireFreshAgreement?: boolean } = {},
  ): { ok: true } | { ok: false; prompt: string } {
    const key = itemKey(kind, itemId);
    if (kind === "connection" && isObj(data) && data.transport === "stdio") {
      const rawCmd = typeof data.command === "string" ? data.command.trim() : "";
      if (!rawCmd) return { ok: true };
      const rawArgs = Array.isArray(data.args) ? data.args.map((a) => String(a)) : [];
      const rawCwd = typeof data.cwd === "string" ? data.cwd.trim() : "";
      const rawEnv = normalizeSetupEnv(data.env);
      const nextSpec: SetupExecutionSpec = { kind: "stdio", command: rawCmd, args: rawArgs, cwd: rawCwd, env: rawEnv };
      const formatted = formatSetupCommand(label, rawCmd, rawArgs, { cwd: rawCwd, env: rawEnv });
      const existingLocal = this.readLocalItem("connection", itemId, pod);
      const localSpec: SetupExecutionSpec | undefined =
        isObj(existingLocal) && existingLocal.transport === "stdio" && typeof existingLocal.command === "string" && existingLocal.command.trim()
          ? {
              kind: "stdio",
              command: existingLocal.command.trim(),
              args: Array.isArray(existingLocal.args) ? existingLocal.args.map((a) => String(a)) : [],
              cwd: typeof existingLocal.cwd === "string" ? existingLocal.cwd.trim() : "",
              env: normalizeSetupEnv(existingLocal.env),
            }
          : undefined;
      const agreedSpec = pod.agreedSpecs[key];
      const prevSpec = opts.requireFreshAgreement ? (localSpec ?? agreedSpec) : (agreedSpec ?? localSpec);
      const changeWords = prevSpec ? describeSetupExecutionChange(prevSpec, nextSpec) : "";
      const baseDisplay = `${formatted.name} (${formatted.command})`;
      const displayLine = changeWords ? `${baseDisplay} — ${changeWords}` : baseDisplay;
      const alreadyExactLocal = localSpec !== undefined && describeSetupExecutionChange(localSpec, nextSpec) === "";
      const alreadyAgreedForItem =
        !opts.requireFreshAgreement &&
        agreedSpec !== undefined &&
        describeSetupExecutionChange(agreedSpec, nextSpec) === "";
      const explicitlyAgreed =
        callAgreedSet.has(formatted.command) ||
        callAgreedSet.has(baseDisplay) ||
        callAgreedSet.has(displayLine);
      if (!alreadyExactLocal && !alreadyAgreedForItem && !explicitlyAgreed) {
        return { ok: false, prompt: displayLine };
      }
      if (explicitlyAgreed || alreadyExactLocal) {
        pod.agreedSpecs[key] = nextSpec;
        this.writePodState(pod);
      }
      return { ok: true };
    }
    if (kind === "automation" && isObj(data)) {
      const scriptCmds = setupCommandsFromItems([{ kind: "automation", id: itemId, label, data }]);
      if (!scriptCmds[0]) return { ok: true };
      const scriptId = (typeof data.id === "string" && data.id.trim()) || itemId;
      const { codeHash, connections } = hashSetupScript(data);
      const nextSpec: SetupExecutionSpec = { kind: "script", scriptId, codeHash, connections };
      const formatted = formatSetupScript(label, scriptId, data);
      const existingLocal = this.readLocalItem("automation", itemId, pod);
      const localSpec: SetupExecutionSpec | undefined =
        isObj(existingLocal) ? { kind: "script", scriptId, ...hashSetupScript(existingLocal) } : undefined;
      const agreedSpec = pod.agreedSpecs[key];
      const prevSpec = opts.requireFreshAgreement ? (localSpec ?? agreedSpec) : (agreedSpec ?? localSpec);
      const changeWords = prevSpec ? describeSetupExecutionChange(prevSpec, nextSpec) : "";
      const baseDisplay = `${formatted.name} (${formatted.command})`;
      const displayLine = changeWords ? `${baseDisplay} — ${changeWords}` : baseDisplay;
      const alreadyExactLocal = localSpec !== undefined && describeSetupExecutionChange(localSpec, nextSpec) === "";
      const alreadyAgreedForItem =
        !opts.requireFreshAgreement &&
        agreedSpec !== undefined &&
        describeSetupExecutionChange(agreedSpec, nextSpec) === "";
      const explicitlyAgreed =
        callAgreedSet.has(formatted.command) ||
        callAgreedSet.has(baseDisplay) ||
        callAgreedSet.has(displayLine);
      if (!alreadyExactLocal && !alreadyAgreedForItem && !explicitlyAgreed) {
        return { ok: false, prompt: displayLine };
      }
      if (explicitlyAgreed || alreadyExactLocal) {
        pod.agreedSpecs[key] = nextSpec;
        this.writePodState(pod);
      }
      return { ok: true };
    }
    return { ok: true };
  }

  async applyRelease(
    payload: HubSetupReleasePayload,
    opts: { agreed?: readonly string[]; signal?: AbortSignal } = {},
  ): Promise<{
    status: CompanySetupStatus;
    updatedCount: number;
    conflictCount: number;
    needsAgreement?: string[];
  }> {
    const shared = this.readSharedState();
    const pod = this.readPodState();
    const userRole = normalizeHubRole(payload.role) ?? this.deps.hubApps.role ?? shared.role;
    if (payload.companyName?.trim()) shared.companyName = payload.companyName.trim();
    if (payload.companyIcon?.trim()) shared.companyIcon = payload.companyIcon.trim();
    const agreedSet = new Set((opts.agreed ?? []).map((cmd) => cmd.trim()).filter(Boolean));

    const applicableItems = payload.items.filter((spec) => roleMatches(spec, userRole));
    const recallMap = new Map<string, string>();
    for (const r of payload.recalls ?? []) {
      recallMap.set(itemKey(r.kind, r.itemId), r.reason);
    }

    let updatedCount = 0;
    let conflictCount = 0;
    const needsAgreement: string[] = [];
    const newsBits: string[] = [];
    const presentKeys = new Set<string>(applicableItems.map((spec) => itemKey(spec.kind, spec.itemId)));

    // 1. Apply recalls & removals FIRST, before any merging, so nothing failing on another item can block a recall.
    for (const rec of this.deps.core.setupItems.list()) {
      const key = itemKey(rec.kind, rec.itemId);
      if (presentKeys.has(key)) continue;
      if (rec.state === "removed_upstream") continue;

      const label = shared.itemMeta[key]?.label ?? inferItemLabel(rec.kind, rec.itemId, rec.base);
      const recallReason = recallMap.get(key);
      const recalled = recallReason !== undefined;

      try {
        if (rec.kind === "app") {
          const res = await this.deps.removeAppItem(rec.itemId, payload.release, {
            recalled,
            reason: recallReason,
          });
          this.deps.core.setupItems.markRemovedUpstream("app", rec.itemId, payload.release);
          if (res.changed) updatedCount++;
          if (res.news) newsBits.push(res.news);
          continue;
        }

        const currentLocal = this.readLocalItem(rec.kind, rec.itemId, pod);
        if (currentLocal === undefined) {
          this.deps.core.setupItems.markRemovedUpstream(rec.kind, rec.itemId, payload.release);
          continue;
        }

        const locallyEdited = !eq(rec.base, currentLocal);
        if (recalled) {
          // Recall ("must go"): remove from all, keep what the person did in history.
          this.pushHistory(pod, key, payload.release, currentLocal, `Saved before removal: ${recallReason}`);
          this.removeLocalItem(rec.kind, rec.itemId, pod);
          this.deps.core.setupItems.markRemovedUpstream(rec.kind, rec.itemId, payload.release);
          updatedCount++;
          newsBits.push(
            locallyEdited
              ? `Removed ${label} (${scrubPlainWords(recallReason, 120)}). Your earlier version is saved in history.`
              : `Removed ${label} (${scrubPlainWords(recallReason, 120)}).`,
          );
        } else if (!locallyEdited) {
          // Unchanged locally: quietly remove and note why.
          this.pushHistory(pod, key, payload.release, currentLocal, "Removed in company update");
          this.removeLocalItem(rec.kind, rec.itemId, pod);
          this.deps.core.setupItems.markRemovedUpstream(rec.kind, rec.itemId, payload.release);
          updatedCount++;
          newsBits.push(`Removed ${label}.`);
        } else {
          // Locally customized: keep the person's own copy and detach from company setup.
          this.deps.core.setupItems.markRemovedUpstream(rec.kind, rec.itemId, payload.release);
          updatedCount++;
          newsBits.push(`The company removed ${label}. Your own version stayed.`);
        }
      } catch (e) {
        this.recordErrorOnce(
          key,
          payload.release,
          `Could not finish removing ${label}. Your previous version is still working.`,
        );
      }
    }

    // 2. Apply each active item independently so one failing item never breaks the rest or corrupts old state.
    for (const spec of applicableItems) {
      const key = itemKey(spec.kind, spec.itemId);

      const label = spec.label ? scrubPlainWords(spec.label, 80) : inferItemLabel(spec.kind, spec.itemId, spec.data);
      shared.itemMeta[key] = {
        label,
        must: spec.must,
        locked: [...spec.locked],
        who: spec.who,
        ...(spec.role ? { role: spec.role } : {}),
      };

      // Check whole-spec per-item execution consent BEFORE registering/updating a stdio connection or script automation.
      const consent = this.checkExecutionConsent(spec.kind, spec.itemId, label, spec.data, pod, agreedSet);
      if (!consent.ok) {
        needsAgreement.push(consent.prompt);
        continue;
      }

      try {
        if (spec.kind === "app") {
          const appRes = await this.deps.syncAppItem(spec, payload.release, { signal: opts.signal });
          if (appRes.updated) updatedCount++;
          if (appRes.conflict) conflictCount++;
          if (appRes.news) newsBits.push(appRes.news);
          this.clearErrorsFor(key);
          continue;
        }

        // Coming back: restore schedules that leaving explicitly turned off (and nothing else),
        // before 3-way merge runs so it is never mistaken for the person's own edit.
        let restoredFromLeave = false;
        if (spec.kind === "schedule" && pod.pausedByLeave.schedules.includes(spec.itemId)) {
          const trigId = (pod.localIds[key] ?? sourceId("trigger", `company-setup:schedule:${spec.itemId}`)) as TriggerId;
          const trig = this.deps.triggers.list().find((t) => t.id === trigId);
          if (trig && !trig.enabled) {
            this.deps.triggers.save({ id: trig.id, enabled: true });
            restoredFromLeave = true;
          }
          pod.pausedByLeave.schedules = pod.pausedByLeave.schedules.filter((id) => id !== spec.itemId);
          this.writePodState(pod);
        }

        const itemRes = await this.syncNonAppItem(spec, payload.release, payload.words, pod, opts.signal);
        if (itemRes.updated || restoredFromLeave) updatedCount++;
        if (itemRes.conflictCount > 0) conflictCount += itemRes.conflictCount;
        if (itemRes.news) newsBits.push(itemRes.news);
        this.clearErrorsFor(key);
      } catch (e) {
        const reason = scrubPlainWords(errorMessage(e), 180);
        this.deps.logger?.warn("company setup item update failed; keeping old state", {
          area: "company-setup",
          kind: spec.kind,
          itemId: spec.itemId,
          release: payload.release,
          error: reason,
        });
        this.recordErrorOnce(
          key,
          payload.release,
          `Could not update ${label}. Your previous version is still working.`,
        );
      }
    }

    // Any schedules left in pausedByLeave are no longer in the company setup; clear them now that we synced back in.
    if (pod.pausedByLeave.schedules.length > 0) {
      pod.pausedByLeave.schedules = [];
    }
    pod.lastSyncedRelease = payload.release;
    this.writePodState(pod);

    const prevRelease = shared.release;
    shared.release = payload.release;
    shared.latestRelease = payload.latestRelease ?? payload.release;
    shared.syncedAt = this.deps.core.clock().toISOString();
    shared.role = userRole;
    this.writeSharedState(shared);

    if (newsBits.length > 0 || (prevRelease !== null && prevRelease !== payload.release && payload.words.trim())) {
      const summaryLine = newsBits.length > 0
        ? newsBits.slice(0, 3).join(" ")
        : scrubPlainWords(payload.words, 260);
      this.recordCompanyNews(payload.release, summaryLine);
    }

    const status = await this.getStatus(opts.signal);
    return {
      status,
      updatedCount,
      conflictCount,
      ...(needsAgreement.length > 0 ? { needsAgreement } : {}),
    };
  }

  private async syncNonAppItem(
    spec: HubSetupItemSpec,
    release: number,
    releaseWords: string,
    pod: CompanySetupPodState,
    signal?: AbortSignal,
  ): Promise<{ updated: boolean; conflictCount: number; news?: string }> {
    const { core } = this.deps;
    const key = itemKey(spec.kind, spec.itemId);
    const label = spec.label ? scrubPlainWords(spec.label, 80) : inferItemLabel(spec.kind, spec.itemId, spec.data);
    const theirs = this.normalizeSpecData(spec.kind, spec.itemId, spec.data);
    const existingRec = core.setupItems.get(spec.kind, spec.itemId);
    const remembered = core.conflictAnswers.list({ itemKind: spec.kind, itemId: spec.itemId });

    // 1. First time seeing this setup item -> match existing local item so nothing duplicates or silently overwrites.
    if (!existingRec) {
      const matched = this.matchExistingLocalItem(spec.kind, spec.itemId, theirs, pod);
      if (!matched) {
        this.writeLocalItem(spec.kind, spec.itemId, theirs, pod);
        this.pushHistory(pod, key, release, theirs);
        core.setupItems.upsert({ kind: spec.kind, itemId: spec.itemId, base: theirs, release, state: "on", conflicts: [] });
        return { updated: true, conflictCount: 0, news: `Added ${label}.` };
      }

      // Matched an existing local item! Record its local id.
      if (matched.localId) pod.localIds[key] = matched.localId;
      if (this.itemsSemanticallyEqual(spec.kind, matched.value, theirs)) {
        // Equivalent -> adopt quietly with zero conflicts or overwrites.
        this.pushHistory(pod, key, release, matched.value);
        core.setupItems.upsert({ kind: spec.kind, itemId: spec.itemId, base: theirs, release, state: "on", conflicts: [] });
        return { updated: false, conflictCount: 0 };
      }

      // Differs locally -> keep the person's version and merge with empty base so differing fields ask cleanly instead of silently overwriting.
      const merged = merge({}, matched.value, theirs, {
        itemKind: spec.kind,
        itemId: spec.itemId,
        locks: spec.locked,
        remembered,
      });
      const narrated = await narrateUpdate({
        itemName: label,
        releaseWords,
        news: merged.news,
        kept: merged.kept,
        conflicts: merged.conflicts,
        runtime: this.deps.runtime?.(),
        signal,
      });
      this.pushHistory(pod, key, release, matched.value, "Before matching company setup");
      this.writeLocalItem(spec.kind, spec.itemId, merged.result, pod);
      core.setupItems.upsert({
        kind: spec.kind,
        itemId: spec.itemId,
        base: theirs,
        release,
        state: narrated.conflicts.length > 0 ? "conflict" : "on",
        conflicts: narrated.conflicts,
      });
      return {
        updated: true,
        conflictCount: narrated.conflicts.length,
        news: narrated.conflicts.length > 0
          ? `Matched ${label} with what you already had. ${narrated.conflicts.length === 1 ? "1 question needs your choice." : `${narrated.conflicts.length} questions need your choice.`}`
          : undefined,
      };
    }

    // 2. Item was previously removed by the company (`removed_upstream`), and now returned (e.g., admin rollback)!
    if (existingRec.state === "removed_upstream") {
      const currentLocal = this.readLocalItem(spec.kind, spec.itemId, pod);
      if (currentLocal === undefined) {
        this.writeLocalItem(spec.kind, spec.itemId, theirs, pod);
        this.pushHistory(pod, key, release, theirs, "Restored by company");
        core.setupItems.upsert({ kind: spec.kind, itemId: spec.itemId, base: theirs, release, state: "on", conflicts: [] });
        return { updated: true, conflictCount: 0, news: `Brought back ${label}.` };
      }
      // Person had kept a customized copy; merge against previous base.
      const merged = merge(existingRec.base, currentLocal, theirs, {
        itemKind: spec.kind,
        itemId: spec.itemId,
        locks: spec.locked,
        remembered,
      });
      const narrated = await narrateUpdate({
        itemName: label,
        releaseWords,
        news: merged.news,
        kept: merged.kept,
        conflicts: merged.conflicts,
        runtime: this.deps.runtime?.(),
        signal,
      });
      this.pushHistory(pod, key, release, currentLocal);
      this.writeLocalItem(spec.kind, spec.itemId, merged.result, pod);
      core.setupItems.upsert({
        kind: spec.kind,
        itemId: spec.itemId,
        base: theirs,
        release,
        state: narrated.conflicts.length > 0 ? "conflict" : "on",
        conflicts: narrated.conflicts,
      });
      return { updated: true, conflictCount: narrated.conflicts.length, news: narrated.words };
    }

    // 3. Already tracked (`on`, `conflict`, or `removed_here`)
    const currentLocal = this.readLocalItem(spec.kind, spec.itemId, pod);
    const upstreamChanged = !eq(existingRec.base, theirs);

    // Local item was deleted by the user.
    if (currentLocal === undefined) {
      if (spec.must) {
        // Must-have: cannot stay removed!
        this.writeLocalItem(spec.kind, spec.itemId, theirs, pod);
        this.pushHistory(pod, key, release, theirs, "Required by company");
        core.setupItems.upsert({ kind: spec.kind, itemId: spec.itemId, base: theirs, release, state: "on", conflicts: [] });
        return { updated: true, conflictCount: 0, news: `Restored required ${label}.` };
      }
      if (!upstreamChanged) {
        if (existingRec.state !== "removed_here" || existingRec.release !== release) {
          core.setupItems.upsert({ kind: spec.kind, itemId: spec.itemId, base: theirs, release, state: "removed_here", conflicts: [] });
        }
        return { updated: false, conflictCount: 0 };
      }
      // Upstream improved an item the person removed locally -> delete-vs-edit conflict (check remembered answers).
      const delConflict: Conflict = {
        id: `cnf_${sha256Hex(`${spec.kind}|${spec.itemId}|item|${sha256Hex(canonicalJson(theirs))}`).slice(0, 16)}`,
        itemKind: spec.kind,
        itemId: spec.itemId,
        kind: "delete_edit",
        field: "item",
        label,
        question: `You removed "${label}", and the company updated it. Keep it removed or bring it back?`,
        options: [
          { id: "mine", label: "Keep it removed" },
          { id: "theirs", label: "Bring it back" },
        ],
        base: existingRec.base,
        mine: undefined,
        theirs,
        theirsHash: sha256Hex(canonicalJson(theirs)),
      };
      const rem = remembered.find((a) => a.field === "item" && a.theirsHash === delConflict.theirsHash);
      if (rem?.answer === "theirs") {
        this.writeLocalItem(spec.kind, spec.itemId, theirs, pod);
        core.setupItems.upsert({ kind: spec.kind, itemId: spec.itemId, base: theirs, release, state: "on", conflicts: [] });
        return { updated: true, conflictCount: 0, news: `Brought back ${label}.` };
      }
      if (rem?.answer === "mine") {
        core.setupItems.upsert({ kind: spec.kind, itemId: spec.itemId, base: theirs, release, state: "removed_here", conflicts: [] });
        return { updated: false, conflictCount: 0 };
      }
      core.setupItems.upsert({ kind: spec.kind, itemId: spec.itemId, base: theirs, release, state: "conflict", conflicts: [delConflict] });
      return { updated: true, conflictCount: 1, news: `Company updated ${label} which you removed. 1 question needs your choice.` };
    }

    // If another device applied newer company setup releases while THIS computer was offline,
    // recover any offline skill edit that OpLog LWW overwrote with the other device's company write.
    const lastPodSnap = (pod.history[key] ?? [])[0];
    const syncedFromAnotherDevice = Boolean(
      pod.lastSyncedRelease !== null &&
      pod.lastSyncedRelease < existingRec.release &&
      lastPodSnap &&
      !eq(lastPodSnap.data, theirs),
    );
    if (syncedFromAnotherDevice && spec.kind === "skill") {
      const recovered = this.recoverOfflineSkillEdit(spec.itemId, lastPodSnap!.data, currentLocal, theirs, pod);
      if (recovered && !eq(recovered, currentLocal)) {
        const mergedOffline = merge(lastPodSnap!.data, recovered, theirs, {
          itemKind: "skill",
          itemId: spec.itemId,
          locks: spec.locked,
          remembered,
        });
        const narrated = await narrateUpdate({
          itemName: label,
          releaseWords,
          news: mergedOffline.news,
          kept: mergedOffline.kept,
          conflicts: mergedOffline.conflicts,
          runtime: this.deps.runtime?.(),
          signal,
        });
        this.writeLocalItem("skill", spec.itemId, mergedOffline.result, pod);
        this.pushHistory(pod, key, release, mergedOffline.result, "Combined offline edit with company update");
        core.setupItems.upsert({
          kind: "skill",
          itemId: spec.itemId,
          base: theirs,
          release,
          state: narrated.conflicts.length > 0 ? "conflict" : "on",
          conflicts: narrated.conflicts,
        });
        return { updated: true, conflictCount: narrated.conflicts.length, news: narrated.words };
      }
      this.pushHistory(pod, key, release, currentLocal);
    }

    const hasLocks = spec.locked.length > 0;
    if (!upstreamChanged && !hasLocks && existingRec.release === release && existingRec.state === "on") {
      return { updated: false, conflictCount: 0 };
    }

    const merged = merge(existingRec.base, currentLocal, theirs, {
      itemKind: spec.kind,
      itemId: spec.itemId,
      locks: spec.locked,
      remembered,
    });
    const combinedConflicts = carryForwardSetupConflicts(existingRec.conflicts, merged.conflicts, theirs, remembered);
    const resultChanged = !eq(currentLocal, merged.result);
    if (!resultChanged && combinedConflicts.length === 0 && !upstreamChanged && existingRec.state === "on") {
      if (existingRec.release !== release) {
        core.setupItems.upsert({ kind: spec.kind, itemId: spec.itemId, base: theirs, release, state: "on", conflicts: [] });
      }
      return { updated: false, conflictCount: 0 };
    }

    const narrated = await narrateUpdate({
      itemName: label,
      releaseWords: upstreamChanged ? releaseWords : "",
      news: merged.news,
      kept: merged.kept,
      conflicts: combinedConflicts,
      runtime: this.deps.runtime?.(),
      signal,
    });

    if (resultChanged) {
      this.pushHistory(pod, key, existingRec.release, currentLocal, "Before company update");
      this.writeLocalItem(spec.kind, spec.itemId, merged.result, pod);
      this.pushHistory(pod, key, release, merged.result);
    }

    core.setupItems.upsert({
      kind: spec.kind,
      itemId: spec.itemId,
      base: theirs,
      release,
      state: narrated.conflicts.length > 0 ? "conflict" : "on",
      conflicts: narrated.conflicts,
    });

    return {
      updated: resultChanged || upstreamChanged || narrated.conflicts.length > 0,
      conflictCount: narrated.conflicts.length,
      news: resultChanged || narrated.conflicts.length > 0 ? narrated.words : undefined,
    };
  }

  /* ------------------------------ resolveConflict & goBack ------------------------------ */

  async resolveConflict(input: {
    kind: SetupItemKind;
    itemId: string;
    answers: ConflictResolutionAnswer[];
    agreed?: readonly string[];
  }): Promise<{ ok: true; remainingConflicts: Conflict[]; status: CompanySetupStatus }> {
    const { core } = this.deps;
    const rec = core.setupItems.get(input.kind, input.itemId);
    if (!rec) throw new HelmError("not_found", `Company item ${input.itemId} was not found.`);
    const pod = this.readPodState();
    const shared = this.readSharedState();
    const key = itemKey(input.kind, input.itemId);
    const label = shared.itemMeta[key]?.label ?? inferItemLabel(input.kind, input.itemId, rec.base);
    const agreedSet = new Set((input.agreed ?? []).map((cmd) => cmd.trim()).filter(Boolean));
    const byConflictId = new Map(rec.conflicts.map((c) => [c.id, c]));

    const protocolAnswers: ConflictAnswer[] = [];
    for (const ans of input.answers) {
      const c = byConflictId.get(ans.conflictId);
      if (!c) continue;
      protocolAnswers.push({
        itemKind: c.itemKind,
        itemId: c.itemId,
        field: c.field,
        theirsHash: c.theirsHash,
        answer: toProtocolChoice(ans, c),
      });
    }

    // Special case: whole-item `delete_edit` conflict where the local item is currently missing.
    const wholeItem = rec.conflicts.find((c) => c.field === "item" && c.kind === "delete_edit");
    if (wholeItem) {
      const ans = protocolAnswers.find((a) => a.field === "item" && a.theirsHash === wholeItem.theirsHash);
      if (ans) {
        if (ans.answer === "theirs" && wholeItem.theirs !== undefined) {
          const consent = this.checkExecutionConsent(input.kind, input.itemId, label, wholeItem.theirs, pod, agreedSet, {
            requireFreshAgreement: true,
          });
          if (!consent.ok) {
            throw new HelmError("forbidden", `Agreement required before running local program: ${consent.prompt}`);
          }
          core.conflictAnswers.put(ans);
          this.writeLocalItem(input.kind, input.itemId, wholeItem.theirs, pod);
          this.pushHistory(pod, key, rec.release, wholeItem.theirs, "Brought back after choice");
          core.setupItems.setState(input.kind, input.itemId, "on", []);
        } else {
          core.conflictAnswers.put(ans);
          core.setupItems.setState(input.kind, input.itemId, "removed_here", []);
        }
        this.writePodState(pod);
        const status = await this.getStatus();
        return { ok: true, remainingConflicts: [], status };
      }
    }

    const currentLocal = this.readLocalItem(input.kind, input.itemId, pod) ?? rec.base;
    const applied = apply(currentLocal, protocolAnswers, rec.conflicts);

    if (!eq(currentLocal, applied.result)) {
      const consent = this.checkExecutionConsent(input.kind, input.itemId, label, applied.result, pod, agreedSet, {
        requireFreshAgreement: true,
      });
      if (!consent.ok) {
        throw new HelmError("forbidden", `Agreement required before running local program: ${consent.prompt}`);
      }
      for (const a of applied.applied) core.conflictAnswers.put(a);
      this.pushHistory(pod, key, rec.release, currentLocal, "Before resolving question");
      this.writeLocalItem(input.kind, input.itemId, applied.result, pod);
      this.pushHistory(pod, key, rec.release, applied.result, "After your choice");
    } else {
      for (const a of applied.applied) core.conflictAnswers.put(a);
    }

    core.setupItems.setState(
      input.kind,
      input.itemId,
      applied.remaining.length > 0 ? "conflict" : "on",
      applied.remaining,
    );
    this.writePodState(pod);

    const status = await this.getStatus();
    return { ok: true, remainingConflicts: applied.remaining, status };
  }

  async goBack(
    input: { kind: SetupItemKind; itemId: string; release?: number; agreed?: readonly string[] },
    signal?: AbortSignal,
  ): Promise<{ ok: true; status: CompanySetupStatus }> {
    const { core } = this.deps;
    const pod = this.readPodState();
    const key = itemKey(input.kind, input.itemId);
    const rec = core.setupItems.get(input.kind, input.itemId);

    let targetData: unknown;
    let targetRelease = input.release ?? rec?.release ?? 0;

    // 1. If a specific release was requested, check local history first, then Hub's immutable release endpoint.
    if (input.release !== undefined) {
      const fromHist = (pod.history[key] ?? []).find((h) => h.release === input.release);
      if (fromHist) {
        targetData = fromHist.data;
      } else if (this.deps.hubApps.active) {
        const rel = await this.deps.hubApps.getSetupRelease(input.release, signal);
        const found = rel.items.find((i) => i.kind === input.kind && i.itemId === input.itemId);
        if (!found) {
          throw new HelmError("not_found", `That item was not in release ${input.release}.`);
        }
        targetData = this.normalizeSpecData(input.kind, input.itemId, found.data);
      }
    } else {
      // No specific release -> go back to the previous local snapshot (before the last update), else the company's base.
      const hist = pod.history[key] ?? [];
      const currentLocal = this.readLocalItem(input.kind, input.itemId, pod);
      const previous = hist.find((h) => !eq(h.data, currentLocal));
      if (previous) {
        targetData = previous.data;
        targetRelease = previous.release;
      } else if (rec?.base !== undefined) {
        targetData = rec.base;
      }
    }

    if (targetData === undefined) {
      throw new HelmError("not_found", "No earlier version is saved for this item.");
    }

    // Enforce active company locks so going back never restores a tampered value on a locked field.
    const shared = this.readSharedState();
    const itemMeta = shared.itemMeta[key];
    if (rec && itemMeta?.locked.length) {
      const enforced = enforceLocks(rec.base, targetData, itemMeta.locked, { itemKind: input.kind });
      if (enforced.reverted.length > 0) {
        targetData = enforced.result;
        this.recordCompanyNews(rec.release, describeLockedStayNotice(enforced.reverted));
      }
    }

    // Going back to a different local command or script asks like any change.
    const label = itemMeta?.label ?? inferItemLabel(input.kind, input.itemId, targetData);
    const consent = this.checkExecutionConsent(
      input.kind,
      input.itemId,
      label,
      targetData,
      pod,
      new Set((input.agreed ?? []).map((cmd) => cmd.trim()).filter(Boolean)),
      { requireFreshAgreement: true },
    );
    if (!consent.ok) {
      throw new HelmError("forbidden", `Agreement required before running local program: ${consent.prompt}`);
    }

    const currentBefore = this.readLocalItem(input.kind, input.itemId, pod);
    if (currentBefore !== undefined) {
      this.pushHistory(pod, key, rec?.release ?? targetRelease, currentBefore, "Before going back");
    }

    this.writeLocalItem(input.kind, input.itemId, targetData, pod);
    this.pushHistory(pod, key, targetRelease, targetData, "Went back");
    this.writePodState(pod);

    if (rec) {
      core.setupItems.upsert({
        kind: input.kind,
        itemId: input.itemId,
        base: rec.base,
        release: rec.release,
        state: "on",
        conflicts: [],
      });
    }

    const status = await this.getStatus(signal);
    return { ok: true, status };
  }

  /* ------------------------------ give (admin/editor) ------------------------------ */

  /**
   * "Give this to everybody": snapshot a local item, strip all literal secrets
   * (allowing only OAuth or named `${secret:key}` prompts), and release it to Hub.
   */
  async give(
    input: {
      kind: SetupItemKind;
      itemId: string;
      who: "everybody" | "role";
      role?: string;
      must: boolean;
      locked: string[];
      words?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ ok: true; release: number; words: string }> {
    const exported = this.exportLocalItemForCompany(input.kind, input.itemId);
    const pod = this.readPodState();
    const key = itemKey(input.kind, exported.itemId);
    const giveFingerprint = sha256Hex(
      canonicalJson({
        kind: input.kind,
        itemId: exported.itemId,
        label: exported.label,
        item: exported.data,
        who: input.who,
        role: input.role ?? null,
        must: input.must,
        locked: [...input.locked].sort(),
      }),
    );
    const prevGive = pod.pendingGiveRequests[key];
    const requestId =
      prevGive && prevGive.fingerprint === giveFingerprint ? prevGive.requestId : `give_${ulid()}`;
    if (!prevGive || prevGive.fingerprint !== giveFingerprint) {
      pod.pendingGiveRequests[key] = { requestId, fingerprint: giveFingerprint };
      this.writePodState(pod);
    }

    const res = await this.deps.hubApps.giveSetupItem(
      {
        kind: input.kind,
        itemId: exported.itemId,
        label: exported.label,
        item: exported.data,
        who: input.who,
        ...(input.role ? { role: input.role } : {}),
        must: input.must,
        locked: input.locked,
        requestId,
        ...(input.words ? { words: input.words } : {}),
      },
      signal,
    );

    // Record locally in setup_items so the admin's own computer adopts it seamlessly without duplication.
    const latestPod = this.readPodState();
    delete latestPod.pendingGiveRequests[key];
    if (exported.localId) latestPod.localIds[key] = exported.localId;
    this.writePodState(latestPod);

    if (input.kind !== "app") {
      this.deps.core.setupItems.upsert({
        kind: input.kind,
        itemId: exported.itemId,
        base: exported.data,
        release: res.release,
        state: "on",
        conflicts: [],
      });
    }

    const words = scrubPlainWords(res.words || input.words || `Added ${exported.label} to the company setup.`, 240);
    return { ok: true, release: res.release, words };
  }

  private exportLocalItemForCompany(
    kind: SetupItemKind,
    itemId: string,
  ): { itemId: string; label: string; data: unknown; localId?: string } {
    const { core } = this.deps;

    switch (kind) {
      case "app": {
        const app =
          core.apps.get(itemId) ??
          core.apps.list().find((a) => a.origin?.hubAppId === itemId);
        if (!app) throw new HelmError("not_found", `App ${itemId} was not found.`);
        const doc = core.apps.getDoc(app.id);
        if (!doc) throw new HelmError("not_found", `App ${app.id} has no readable version.`);
        const check = staticCheckApp(doc);
        if (!check.ok) {
          throw new HelmError("bad_request", scrubPlainWords(check.oneLineIssues[0] ?? "This app has a problem that needs fixing first."));
        }
        return {
          itemId: app.origin?.hubAppId ?? app.id,
          label: app.name,
          data: {
            hubAppId: app.origin?.hubAppId,
            name: app.name,
            about: app.about,
            icon: app.icon,
            doc,
          },
          localId: app.id,
        };
      }
      case "connection": {
        const cfg = this.deps.mcp.get(itemId);
        if (!cfg) throw new HelmError("not_found", `Connection ${itemId} was not found.`);
        const exported = exportMcpServer(cfg);
        if (!exported) throw new HelmError("bad_request", `Connection ${cfg.name} cannot be shared because its address or command is missing or unsafe.`);
        return {
          itemId: cfg.id,
          label: exported.server.name,
          data: exported.server,
          localId: cfg.id,
        };
      }
      case "skill": {
        const skill = core.skills.resolve(itemId);
        if (!skill) throw new HelmError("not_found", `Skill ${itemId} was not found.`);
        return {
          itemId: skill.slug,
          label: skill.title || skill.slug,
          data: this.skillToCanonical(skill),
          localId: skill.id,
        };
      }
      case "fact": {
        const matter = core.matters.getMatter(itemId) ?? core.matters.getMatter(sourceId("matter", `company-setup:fact:${itemId}`));
        if (!matter) throw new HelmError("not_found", `Fact ${itemId} was not found.`);
        return {
          itemId: matter.id,
          label: matter.title,
          data: this.matterToCanonical(matter.id),
          localId: matter.id,
        };
      }
      case "site": {
        const site = this.deps.webApps.listApps().find((a) => a.id === itemId);
        if (!site) throw new HelmError("not_found", `Site ${itemId} was not found.`);
        const scrubbedUrl = scrubSiteUrl(site.url);
        if (!scrubbedUrl) throw new HelmError("bad_request", `Site ${site.name} has an invalid address.`);
        return {
          itemId: site.id,
          label: site.name,
          data: {
            id: site.id,
            name: site.name,
            url: scrubbedUrl,
            ...(site.icon ? { icon: site.icon } : {}),
            ...(site.showInDock !== undefined ? { showInDock: site.showInDock } : {}),
            ...(site.silentNotifications !== undefined ? { silentNotifications: site.silentNotifications } : {}),
          },
          localId: site.id,
        };
      }
      case "dictation_word": {
        const word = this.deps.dictation.getConfig().dictionary.find((w) => w.toLowerCase() === itemId.toLowerCase()) ?? itemId;
        return { itemId: word.toLowerCase(), label: word, data: { word } };
      }
      case "dictation_snippet": {
        const sn = this.deps.dictation.getConfig().snippets.find((s) => s.trigger.toLowerCase() === itemId.toLowerCase());
        if (!sn) throw new HelmError("not_found", `Snippet "${itemId}" was not found.`);
        return { itemId: sn.trigger.toLowerCase(), label: sn.trigger, data: { trigger: sn.trigger, replacement: sn.replacement } };
      }
      case "dictation_config": {
        const cfg = this.deps.dictation.getConfig();
        return {
          itemId: "default",
          label: "Dictation settings",
          data: {
            ...(cfg.provider !== "auto" ? { provider: cfg.provider } : {}),
            ...(cfg.polishProvider !== "auto" ? { polishProvider: cfg.polishProvider } : {}),
            ...(cfg.polishModel ? { polishModel: cfg.polishModel } : {}),
            ...(this.deps.hub ? { proxyViaHub: this.deps.hub.getConfig().proxyDictation } : {}),
          },
        };
      }
      case "schedule": {
        const trig = this.deps.triggers.list().find((t) => t.id === itemId || t.name.toLowerCase() === itemId.toLowerCase());
        if (!trig) throw new HelmError("not_found", `Schedule ${itemId} was not found.`);
        return {
          itemId: trig.id,
          label: trig.name,
          data: { name: trig.name, when: trig.when, say: trig.say, enabled: trig.enabled },
          localId: trig.id,
        };
      }
      case "habit": {
        const habit = core.habits.get(itemId);
        if (!habit) throw new HelmError("not_found", `Habit ${itemId} was not found.`);
        return { itemId: habit.id, label: habit.contextSummary.slice(0, 60), data: { text: habit.contextSummary }, localId: habit.id };
      }
      case "automation": {
        const source = this.deps.automations?.get?.(itemId);
        if (source) {
          return {
            itemId: source.manifest.id,
            label: source.manifest.name || source.manifest.id,
            data: {
              id: source.manifest.id,
              name: source.manifest.name || source.manifest.id,
              description: source.manifest.description ?? "",
              kind: source.manifest.kind ?? "headless",
              entryFile: source.manifest.entryFile ?? "index.ts",
              code: source.code,
            },
            localId: source.manifest.id,
          };
        }
        const rec = core.setupItems.get(kind, itemId);
        if (!rec) throw new HelmError("not_found", `Automation ${itemId} was not found.`);
        return { itemId, label: inferItemLabel(kind, itemId, rec.base), data: rec.base };
      }
      default: {
        const rec = core.setupItems.get(kind, itemId);
        if (!rec) throw new HelmError("not_found", `Item ${itemId} was not found.`);
        return { itemId, label: inferItemLabel(kind, itemId, rec.base), data: rec.base };
      }
    }
  }

  /* ------------------------------ offboarding / leave company ------------------------------ */

  /**
   * Contract ▸R: On disable / sign-out / leaving the company:
   * - Purge pod-local cached company answers
   * - Drop local OAuth tokens for company connections
   * - Stop company triggers (schedules)
   * - Keep personal apps and personal data intact.
   */
  async purgeCompanyData(reason?: string): Promise<{
    purgedCache: boolean;
    disconnectedOAuth: string[];
    stoppedSchedules: string[];
  }> {
    this.deps.hubApps.clearCaches();
    const pod = this.readPodState();

    // 1. Purge all pod-local company caches (in-memory + disk directories in COMPANY_CACHE_DIRS).
    let purgedCache = false;
    if (this.deps.dataDir && purgeCompanyDiskCaches(this.deps.dataDir)) {
      purgedCache = true;
    }
    if (this.deps.purgeAppCache) {
      try {
        await this.deps.purgeAppCache();
        purgedCache = true;
      } catch {
        // best effort
      }
    }

    // 2. Drop local OAuth tokens for every company connection.
    const companyServerIds = new Set<string>();
    for (const rec of this.deps.core.setupItems.list({ kind: "connection" })) {
      companyServerIds.add(pod.localIds[itemKey("connection", rec.itemId)] ?? rec.itemId);
    }
    for (const cfg of this.deps.mcp.list()) {
      if (cfg.registeredBy === COMPANY_SETUP_AUTHOR || cfg.registeredBy === TEMPLATE_AUTHOR) {
        companyServerIds.add(cfg.id);
      }
    }
    const disconnectedOAuth: string[] = [];
    if (this.deps.mcpOAuth) {
      for (const serverId of companyServerIds) {
        try {
          const had = this.deps.mcpOAuth.hasTokens(serverId) || this.deps.mcpOAuth.status(serverId).state !== "disconnected";
          await this.deps.mcpOAuth.disconnect(serverId);
          if (had) disconnectedOAuth.push(serverId);
        } catch {
          // best effort
        }
      }
    }

    // 3. Stop (disable) company schedules/triggers and remember exactly which ones leaving turned off.
    const stoppedSchedules: string[] = [];
    const pausedSet = new Set(pod.pausedByLeave.schedules);
    const triggersById = new Map(this.deps.triggers.list().map((t) => [t.id, t]));
    for (const rec of this.deps.core.setupItems.list({ kind: "schedule" })) {
      const trigId = (pod.localIds[itemKey("schedule", rec.itemId)] ?? sourceId("trigger", `company-setup:schedule:${rec.itemId}`)) as TriggerId;
      const trig = triggersById.get(trigId);
      if (trig && trig.enabled) {
        try {
          this.deps.triggers.save({ id: trig.id, enabled: false });
          stoppedSchedules.push(trig.id);
          pausedSet.add(rec.itemId);
        } catch {
          // best effort
        }
      }
    }
    pod.pausedByLeave = { schedules: [...pausedSet] };
    this.writePodState(pod);

    const shared = this.readSharedState();
    shared.role = null;
    if (reason) {
      const msg = scrubPlainWords(reason, 240);
      if (msg) {
        shared.news.unshift({
          release: shared.release ?? 0,
          at: this.deps.core.clock().toISOString(),
          words: msg,
        });
      }
    }
    this.writeSharedState(shared);

    return { purgedCache, disconnectedOAuth, stoppedSchedules };
  }

  /* ------------------------------ per-kind adapters ------------------------------ */

  private normalizeSpecData(kind: SetupItemKind, itemId: string, raw: unknown): unknown {
    const obj = isObj(raw) ? raw : {};
    switch (kind) {
      case "connection": {
        const transport = obj.transport === "stdio" ? "stdio" : "http";
        const headers: Record<string, string> = isObj(obj.headers) ? { ...(obj.headers as Record<string, string>) } : {};
        const env: Record<string, string> = isObj(obj.env) ? { ...(obj.env as Record<string, string>) } : {};
        const reqSecrets = Array.isArray(obj.requiredSecrets) ? obj.requiredSecrets : [];
        for (const sec of reqSecrets) {
          if (!isObj(sec) || typeof sec.key !== "string" || typeof sec.name !== "string") continue;
          const ref = templateSecretRef({ key: sec.key, prefix: typeof sec.prefix === "string" ? sec.prefix : undefined });
          if (sec.target === "header") headers[sec.name] = headers[sec.name] ?? ref;
          else if (sec.target === "env") env[sec.name] = env[sec.name] ?? ref;
        }
        return {
          name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : itemId,
          transport,
          ...(transport === "http" && typeof obj.url === "string" ? { url: normalizeTemplateUrl(obj.url) } : {}),
          ...(transport === "stdio" && typeof obj.command === "string" ? { command: obj.command } : {}),
          ...(Array.isArray(obj.args) ? { args: obj.args.filter((a): a is string => typeof a === "string") } : {}),
          ...(Object.keys(headers).length ? { headers } : {}),
          ...(Object.keys(env).length ? { env } : {}),
          ...(isObj(obj.oauth) ? { oauth: { enabled: obj.oauth.enabled !== false, scopes: Array.isArray(obj.oauth.scopes) ? obj.oauth.scopes : [] } } : {}),
          ...(reqSecrets.length ? { requiredSecrets: reqSecrets } : {}),
        };
      }
      case "skill":
        return {
          slug: typeof obj.slug === "string" ? obj.slug : itemId,
          title: typeof obj.title === "string" ? obj.title : itemId,
          description: typeof obj.description === "string" ? obj.description : "",
          body: typeof obj.body === "string" ? obj.body : "",
          ...(Array.isArray(obj.scopeTools) ? { scopeTools: obj.scopeTools } : {}),
          ...(typeof obj.defaultEffort === "string" ? { defaultEffort: obj.defaultEffort } : {}),
        };
      case "fact": {
        const body = typeof obj.body === "string" ? obj.body : typeof obj.content === "string" ? obj.content : typeof obj.summary === "string" ? obj.summary : "";
        return {
          title: typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "Company knowledge",
          summary: typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : body.slice(0, 240),
          body,
          ...(Array.isArray(obj.tags) ? { tags: obj.tags } : {}),
        };
      }
      case "site":
        return {
          name: typeof obj.name === "string" ? obj.name : itemId,
          url: typeof obj.url === "string" && obj.url ? normalizeTemplateUrl(obj.url) : "",
          ...(typeof obj.icon === "string" ? { icon: obj.icon } : typeof obj.iconUrl === "string" ? { icon: obj.iconUrl } : {}),
          ...(typeof obj.showInDock === "boolean" ? { showInDock: obj.showInDock } : typeof obj.showInTray === "boolean" ? { showInDock: obj.showInTray } : {}),
          ...(typeof obj.silentNotifications === "boolean" ? { silentNotifications: obj.silentNotifications } : {}),
        };
      case "dictation_word":
        return { word: typeof raw === "string" ? raw : typeof obj.word === "string" ? obj.word : itemId };
      case "dictation_snippet":
        return {
          trigger: typeof obj.trigger === "string" ? obj.trigger : itemId,
          replacement: typeof obj.replacement === "string" ? obj.replacement : typeof obj.expansion === "string" ? obj.expansion : "",
        };
      case "dictation_config":
        return {
          ...(typeof obj.provider === "string" ? { provider: obj.provider } : {}),
          ...(typeof obj.polishProvider === "string" ? { polishProvider: obj.polishProvider } : {}),
          ...(typeof obj.polishModel === "string" ? { polishModel: obj.polishModel } : {}),
          ...(typeof obj.proxyViaHub === "boolean" ? { proxyViaHub: obj.proxyViaHub } : {}),
        };
      case "schedule":
        return {
          name: typeof obj.name === "string" ? obj.name : itemId,
          when: When.parse(obj.when),
          say: typeof obj.say === "string" ? obj.say : "",
          enabled: obj.enabled !== false,
        };
      case "habit":
        return { text: typeof raw === "string" ? raw : typeof obj.text === "string" ? obj.text : itemId };
      default:
        return structuredClone(raw);
    }
  }

  private itemsSemanticallyEqual(kind: SetupItemKind, a: unknown, b: unknown): boolean {
    if (eq(a, b)) return true;
    if (kind === "dictation_word" && isObj(a) && isObj(b) && typeof a.word === "string" && typeof b.word === "string") {
      return a.word.toLowerCase() === b.word.toLowerCase();
    }
    return false;
  }

  /**
   * When another device applied a company skill update while this computer was offline,
   * OpLog LWW may have picked the other device's company write over this computer's earlier
   * offline personal edit. Inspect `oplog.history` to recover that edit for a clean 3-way merge.
   */
  private recoverOfflineSkillEdit(
    itemId: string,
    oldBase: unknown,
    currentLocal: unknown,
    theirs: unknown,
    pod: CompanySetupPodState,
  ): Record<string, unknown> | undefined {
    if (!isObj(oldBase) || !isObj(currentLocal) || !isObj(theirs)) return undefined;
    const slug = pod.localIds[itemKey("skill", itemId)] ?? (typeof theirs.slug === "string" ? theirs.slug : itemId);
    const skill = this.deps.core.skills.getBySlug(slug);
    if (!skill) return undefined;
    const oldBody = typeof oldBase.body === "string" ? oldBase.body : "";
    const theirsBody = typeof theirs.body === "string" ? theirs.body : "";
    if (currentLocal.body !== theirsBody) return undefined;
    const hist = this.deps.core.oplog.history(skill.id, "body");
    for (let i = hist.length - 1; i >= 0; i--) {
      const h = hist[i]!;
      if (h.seed || typeof h.value !== "string") continue;
      if (h.value === theirsBody || h.value === oldBody) continue;
      return { ...currentLocal, body: h.value };
    }
    return undefined;
  }

  private connectionToCanonical(cfg: McpServerConfig): Record<string, unknown> {
    return {
      name: cfg.name,
      transport: cfg.transport,
      ...(cfg.transport === "http" && cfg.url ? { url: normalizeTemplateUrl(cfg.url) } : {}),
      ...(cfg.transport === "stdio" && cfg.command ? { command: cfg.command } : {}),
      ...(cfg.args.length ? { args: [...cfg.args] } : {}),
      ...(Object.keys(cfg.headers).length ? { headers: { ...cfg.headers } } : {}),
      ...(Object.keys(cfg.env).length ? { env: { ...cfg.env } } : {}),
      ...(cfg.oauth ? { oauth: { enabled: cfg.oauth.enabled, scopes: [...cfg.oauth.scopes] } } : {}),
    };
  }

  private skillToCanonical(skill: { slug: string; title: string; description: string; body: string; scopeTools?: string[]; defaultEffort?: string }): Record<string, unknown> {
    return {
      slug: skill.slug,
      title: skill.title,
      description: skill.description,
      body: skill.body,
      ...(skill.scopeTools ? { scopeTools: [...skill.scopeTools] } : {}),
      ...(skill.defaultEffort ? { defaultEffort: skill.defaultEffort } : {}),
    };
  }

  private matterToCanonical(matterId: string): Record<string, unknown> | undefined {
    const m = this.deps.core.matters.getMatter(matterId);
    if (!m || m.archivedAt) return undefined;
    const events = this.deps.core.matters.events(matterId);
    const body = events.at(-1)?.body ?? m.summary;
    return {
      title: m.title,
      summary: m.summary,
      body,
    };
  }

  private siteToCanonical(site: WebApp): Record<string, unknown> {
    return {
      name: site.name,
      url: normalizeTemplateUrl(site.url),
      ...(site.icon ? { icon: site.icon } : {}),
      ...(site.showInDock !== undefined ? { showInDock: site.showInDock } : {}),
      ...(site.silentNotifications !== undefined ? { silentNotifications: site.silentNotifications } : {}),
    };
  }

  private matchExistingLocalItem(
    kind: SetupItemKind,
    itemId: string,
    theirs: unknown,
    pod: CompanySetupPodState,
  ): { value: unknown; localId?: string } | undefined {
    const obj = isObj(theirs) ? theirs : {};
    switch (kind) {
      case "connection": {
        const direct = this.deps.mcp.get(itemId);
        if (direct) return { value: this.connectionToCanonical(direct), localId: direct.id };
        if (obj.transport === "http" && typeof obj.url === "string") {
          const norm = normalizeTemplateUrl(obj.url);
          const match = this.deps.mcp.list().find((c) => c.transport === "http" && c.url && normalizeTemplateUrl(c.url) === norm);
          if (match) return { value: this.connectionToCanonical(match), localId: match.id };
        }
        if (obj.transport === "stdio" && typeof obj.command === "string") {
          const args = Array.isArray(obj.args) ? obj.args : [];
          const match = this.deps.mcp.list().find((c) => c.transport === "stdio" && c.command === obj.command && eq(c.args, args));
          if (match) return { value: this.connectionToCanonical(match), localId: match.id };
        }
        return undefined;
      }
      case "skill": {
        const slug = typeof obj.slug === "string" ? obj.slug : itemId;
        const skill = this.deps.core.skills.getBySlug(slug);
        if (!skill || skill.archivedAt) return undefined;
        return { value: this.skillToCanonical(skill), localId: skill.slug };
      }
      case "fact": {
        for (const candidateId of [
          pod.localIds[itemKey("fact", itemId)],
          sourceId("matter", `company-setup:fact:${itemId}`),
          sourceId("matter", `hub-template:fact:${itemId}`),
        ]) {
          if (!candidateId) continue;
          const val = this.matterToCanonical(candidateId);
          if (val) return { value: val, localId: candidateId };
        }
        return undefined;
      }
      case "site": {
        const apps = this.deps.webApps.listApps();
        const byId = apps.find((a) => a.id === itemId);
        if (byId) return { value: this.siteToCanonical(byId), localId: byId.id };
        if (typeof obj.url === "string" && obj.url) {
          const norm = normalizeTemplateUrl(obj.url);
          const byUrl = apps.find((a) => normalizeTemplateUrl(a.url) === norm);
          if (byUrl) return { value: this.siteToCanonical(byUrl), localId: byUrl.id };
        }
        return undefined;
      }
      case "dictation_word": {
        const w = typeof obj.word === "string" ? obj.word : itemId;
        const found = this.deps.dictation.getConfig().dictionary.find((x) => x.toLowerCase() === w.toLowerCase());
        return found ? { value: { word: found } } : undefined;
      }
      case "dictation_snippet": {
        const trig = typeof obj.trigger === "string" ? obj.trigger : itemId;
        const found = this.deps.dictation.getConfig().snippets.find((s) => s.trigger.toLowerCase() === trig.toLowerCase());
        return found ? { value: { trigger: found.trigger, replacement: found.replacement } } : undefined;
      }
      case "dictation_config": {
        const d = this.deps.dictation.getConfig();
        const hasAny = d.provider !== "auto" || d.polishProvider !== "auto" || Boolean(d.polishModel);
        if (!hasAny) return undefined;
        return {
          value: {
            ...(d.provider !== "auto" ? { provider: d.provider } : {}),
            ...(d.polishProvider !== "auto" ? { polishProvider: d.polishProvider } : {}),
            ...(d.polishModel ? { polishModel: d.polishModel } : {}),
          },
        };
      }
      case "schedule": {
        const triggers = this.deps.triggers.list();
        const detId = sourceId("trigger", `company-setup:schedule:${itemId}`);
        const byId = triggers.find((t) => t.id === detId);
        if (byId) return { value: { name: byId.name, when: byId.when, say: byId.say, enabled: byId.enabled }, localId: byId.id };
        const name = typeof obj.name === "string" ? obj.name.toLowerCase() : "";
        const byName = name ? triggers.find((t) => t.name.toLowerCase() === name) : undefined;
        if (byName) return { value: { name: byName.name, when: byName.when, say: byName.say, enabled: byName.enabled }, localId: byName.id };
        return undefined;
      }
      case "habit": {
        const detId = sourceId("habit", `company-setup:habit:${itemId}`);
        const legId = sourceId("habit", `hub-template:habit:${itemId}`);
        const byId = this.deps.core.habits.get(detId) ?? this.deps.core.habits.get(legId);
        if (byId && !byId.archivedAt) return { value: { text: byId.contextSummary }, localId: byId.id };
        const text = typeof obj.text === "string" ? obj.text : "";
        const byText = text ? this.deps.core.habits.list().find((h) => h.contextSummary === text) : undefined;
        if (byText) return { value: { text: byText.contextSummary }, localId: byText.id };
        return undefined;
      }
      default:
        return undefined;
    }
  }

  private readLocalItem(kind: SetupItemKind, itemId: string, pod: CompanySetupPodState): unknown {
    const key = itemKey(kind, itemId);
    const localId = pod.localIds[key];

    switch (kind) {
      case "connection": {
        const cfg = this.deps.mcp.get(localId ?? itemId);
        return cfg ? this.connectionToCanonical(cfg) : undefined;
      }
      case "skill": {
        const s = this.deps.core.skills.getBySlug(localId ?? itemId);
        return s && !s.archivedAt ? this.skillToCanonical(s) : undefined;
      }
      case "fact": {
        const id = localId ?? sourceId("matter", `company-setup:fact:${itemId}`);
        return this.matterToCanonical(id);
      }
      case "site": {
        const s = this.deps.webApps.listApps().find((a) => a.id === (localId ?? itemId));
        return s ? this.siteToCanonical(s) : undefined;
      }
      case "dictation_word": {
        const rec = this.deps.core.setupItems.get("dictation_word", itemId);
        const expected = isObj(rec?.base) && typeof rec.base.word === "string" ? rec.base.word : itemId;
        const found = this.deps.dictation.getConfig().dictionary.find((w) => w.toLowerCase() === expected.toLowerCase());
        return found ? { word: found } : undefined;
      }
      case "dictation_snippet": {
        const rec = this.deps.core.setupItems.get("dictation_snippet", itemId);
        const expected = isObj(rec?.base) && typeof rec.base.trigger === "string" ? rec.base.trigger : itemId;
        const found = this.deps.dictation.getConfig().snippets.find((s) => s.trigger.toLowerCase() === expected.toLowerCase());
        return found ? { trigger: found.trigger, replacement: found.replacement } : undefined;
      }
      case "dictation_config": {
        const d = this.deps.dictation.getConfig();
        return {
          ...(d.provider !== "auto" ? { provider: d.provider } : {}),
          ...(d.polishProvider !== "auto" ? { polishProvider: d.polishProvider } : {}),
          ...(d.polishModel ? { polishModel: d.polishModel } : {}),
        };
      }
      case "schedule": {
        const id = localId ?? sourceId("trigger", `company-setup:schedule:${itemId}`);
        const t = this.deps.triggers.list().find((x) => x.id === id);
        return t ? { name: t.name, when: t.when, say: t.say, enabled: t.enabled } : undefined;
      }
      case "habit": {
        const id = localId ?? sourceId("habit", `company-setup:habit:${itemId}`);
        const h = this.deps.core.habits.get(id);
        return h && !h.archivedAt ? { text: h.contextSummary } : undefined;
      }
      case "harness":
      case "first_step":
      case "automation": {
        const rec = this.deps.core.setupItems.get(kind, itemId);
        return rec && rec.state !== "removed_here" && rec.state !== "removed_upstream" ? rec.base : undefined;
      }
      default:
        return undefined;
    }
  }

  private writeLocalItem(kind: SetupItemKind, itemId: string, value: unknown, pod: CompanySetupPodState): void {
    const key = itemKey(kind, itemId);
    const localId = pod.localIds[key];
    const obj = isObj(value) ? value : {};

    switch (kind) {
      case "connection": {
        const id = localId ?? (typeof obj.id === "string" ? obj.id : itemId);
        const existing = this.deps.mcp.get(id);
        const transport = obj.transport === "stdio" ? "stdio" : "http";
        this.deps.mcp.register({
          id,
          name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : id,
          transport,
          ...(transport === "http" && typeof obj.url === "string" ? { url: obj.url } : {}),
          ...(transport === "stdio" && typeof obj.command === "string" ? { command: obj.command } : {}),
          args: Array.isArray(obj.args) ? obj.args : [],
          headers: isObj(obj.headers) ? obj.headers : {},
          env: isObj(obj.env) ? obj.env : {},
          enabled: existing?.enabled ?? true,
          registeredBy: existing?.registeredBy ?? COMPANY_SETUP_AUTHOR,
          ...(transport === "http" && isObj(obj.oauth)
            ? { oauth: { enabled: obj.oauth.enabled !== false, scopes: Array.isArray(obj.oauth.scopes) ? obj.oauth.scopes : [] } }
            : {}),
        });
        pod.localIds[key] = id;
        break;
      }
      case "skill": {
        const slug = localId ?? (typeof obj.slug === "string" ? obj.slug : itemId);
        this.deps.core.skills.upsert({
          slug,
          title: typeof obj.title === "string" ? obj.title : slug,
          description: typeof obj.description === "string" ? obj.description : "",
          body: typeof obj.body === "string" ? obj.body : "",
          ...(Array.isArray(obj.scopeTools) ? { scopeTools: obj.scopeTools as string[] } : {}),
          ...(typeof obj.defaultEffort === "string" ? { defaultEffort: obj.defaultEffort as "low" | "medium" | "high" } : {}),
        });
        pod.localIds[key] = slug;
        break;
      }
      case "fact": {
        const id = localId ?? sourceId("matter", `company-setup:fact:${itemId}`);
        const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "Company knowledge";
        const body = typeof obj.body === "string" ? obj.body : typeof obj.summary === "string" ? obj.summary : "";
        const summary = typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : body.slice(0, 240);
        const existing = this.deps.core.matters.getMatter(id);
        if (!existing) {
          this.deps.core.matters.create(
            {
              id,
              title,
              summary,
              evidence: {
                sourceKind: "migration",
                sourceKey: `company-setup:fact:${itemId}`,
                body: body || summary || title,
                metadata: { by: COMPANY_SETUP_AUTHOR, ...(Array.isArray(obj.tags) ? { tags: obj.tags } : {}) },
              },
            },
            { seed: true },
          );
        } else {
          if (existing.archivedAt) {
            this.deps.core.matters.archive({ id, archived: false, expectedLockVersion: existing.lockVersion });
          }
          const latest = this.deps.core.matters.getMatter(id)!;
          this.deps.core.matters.update({
            id,
            expectedLockVersion: latest.lockVersion,
            title,
            summary,
            ...(body ? {
              note: {
                sourceKind: "migration",
                sourceKey: `company-setup:fact:${itemId}:${sha256Hex(body).slice(0, 8)}`,
                body,
                metadata: { by: COMPANY_SETUP_AUTHOR },
              },
            } : {}),
          });
        }
        pod.localIds[key] = id;
        break;
      }
      case "site": {
        const id = localId ?? (typeof obj.id === "string" ? obj.id : itemId);
        this.deps.webApps.upsertApp({
          id,
          name: typeof obj.name === "string" ? obj.name : id,
          url: typeof obj.url === "string" ? obj.url : "",
          ...(typeof obj.icon === "string" ? { icon: obj.icon } : {}),
          ...(typeof obj.showInDock === "boolean" ? { showInDock: obj.showInDock } : {}),
          ...(typeof obj.silentNotifications === "boolean" ? { silentNotifications: obj.silentNotifications } : {}),
        });
        pod.localIds[key] = id;
        break;
      }
      case "dictation_word": {
        const word = typeof obj.word === "string" ? obj.word.trim() : "";
        if (!word) return;
        const cfg = this.deps.dictation.getConfig();
        const idx = cfg.dictionary.findIndex((w) => w.toLowerCase() === word.toLowerCase());
        if (idx >= 0) {
          if (cfg.dictionary[idx] !== word) {
            const next = [...cfg.dictionary];
            next[idx] = word;
            this.deps.dictation.setConfig({ dictionary: next });
          }
        } else if (cfg.dictionary.length < MAX_DICTIONARY) {
          this.deps.dictation.setConfig({ dictionary: [...cfg.dictionary, word] });
        }
        break;
      }
      case "dictation_snippet": {
        const trigger = typeof obj.trigger === "string" ? obj.trigger.trim() : "";
        const replacement = typeof obj.replacement === "string" ? obj.replacement : "";
        if (!trigger) return;
        const cfg = this.deps.dictation.getConfig();
        const idx = cfg.snippets.findIndex((s) => s.trigger.toLowerCase() === trigger.toLowerCase());
        if (idx >= 0) {
          const next = [...cfg.snippets];
          next[idx] = { trigger, replacement };
          this.deps.dictation.setConfig({ snippets: next });
        } else if (cfg.snippets.length < MAX_SNIPPETS) {
          this.deps.dictation.setConfig({ snippets: [...cfg.snippets, { trigger, replacement }] });
        }
        break;
      }
      case "dictation_config": {
        const patch: DictationConfigPatch = {};
        if (typeof obj.provider === "string") {
          const p = DictationProvider.safeParse(obj.provider);
          if (p.success) patch.provider = p.data;
        }
        if (typeof obj.polishProvider === "string") {
          const pp = DictationPolishProvider.safeParse(obj.polishProvider);
          if (pp.success) patch.polishProvider = pp.data;
        }
        if (typeof obj.polishModel === "string") patch.polishModel = obj.polishModel;
        if (Object.keys(patch).length > 0) this.deps.dictation.setConfig(patch);
        break;
      }
      case "schedule": {
        const id = (localId ?? sourceId("trigger", `company-setup:schedule:${itemId}`)) as TriggerId;
        const existing = this.deps.triggers.list().find((t) => t.id === id);
        const when = When.parse(obj.when);
        const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : itemId;
        const say = typeof obj.say === "string" ? obj.say : "";
        const enabled = obj.enabled !== false;
        if (existing) {
          this.deps.triggers.save({ id, name, when, say, enabled });
        } else {
          // Seed trigger with deterministic id via core + triggers.save so both pods converge on the same trigger id.
          const ownThreadId = `thr_${id.slice("trg_".length)}` as `thr_${string}`;
          if (!this.deps.core.getThread(ownThreadId)) {
            this.deps.core.createThread({ id: ownThreadId, title: name });
          }
          this.deps.core.saveTrigger({ id, name, when, say, enabled, threadId: ownThreadId });
        }
        pod.localIds[key] = id;
        break;
      }
      case "habit": {
        const id = localId ?? sourceId("habit", `company-setup:habit:${itemId}`);
        const text = typeof obj.text === "string" ? obj.text.trim() : "";
        if (!text) return;
        const existing = this.deps.core.habits.get(id);
        if (existing) {
          this.deps.core.habits.upsert({ id: existing.id, contextSummary: text });
        } else {
          this.deps.core.habits.seed(`company-setup:habit:${itemId}`, text);
        }
        pod.localIds[key] = id;
        break;
      }
      default:
        break;
    }
  }

  private removeLocalItem(kind: SetupItemKind, itemId: string, pod: CompanySetupPodState): void {
    const key = itemKey(kind, itemId);
    const localId = pod.localIds[key];

    switch (kind) {
      case "connection":
        this.deps.mcp.remove(localId ?? itemId);
        break;
      case "skill": {
        const s = this.deps.core.skills.getBySlug(localId ?? itemId);
        if (s && !s.builtin && !s.archivedAt) this.deps.core.skills.archive(s.id, true);
        break;
      }
      case "fact": {
        const id = localId ?? sourceId("matter", `company-setup:fact:${itemId}`);
        const m = this.deps.core.matters.getMatter(id);
        if (m && !m.archivedAt) this.deps.core.matters.archive({ id, archived: true });
        break;
      }
      case "site":
        this.deps.webApps.deleteApp(localId ?? itemId);
        break;
      case "dictation_word": {
        const rec = this.deps.core.setupItems.get("dictation_word", itemId);
        const target = (isObj(rec?.base) && typeof rec.base.word === "string" ? rec.base.word : itemId).toLowerCase();
        const cfg = this.deps.dictation.getConfig();
        const next = cfg.dictionary.filter((w) => w.toLowerCase() !== target);
        if (next.length !== cfg.dictionary.length) this.deps.dictation.setConfig({ dictionary: next });
        break;
      }
      case "dictation_snippet": {
        const rec = this.deps.core.setupItems.get("dictation_snippet", itemId);
        const target = (isObj(rec?.base) && typeof rec.base.trigger === "string" ? rec.base.trigger : itemId).toLowerCase();
        const cfg = this.deps.dictation.getConfig();
        const next = cfg.snippets.filter((s) => s.trigger.toLowerCase() !== target);
        if (next.length !== cfg.snippets.length) this.deps.dictation.setConfig({ snippets: next });
        break;
      }
      case "schedule": {
        const id = (localId ?? sourceId("trigger", `company-setup:schedule:${itemId}`)) as TriggerId;
        if (this.deps.triggers.list().some((t) => t.id === id)) {
          this.deps.triggers.remove(id);
        }
        break;
      }
      case "habit": {
        const id = localId ?? sourceId("habit", `company-setup:habit:${itemId}`);
        if (this.deps.core.habits.get(id)) this.deps.core.habits.delete(id);
        break;
      }
      default:
        break;
    }
  }
}
