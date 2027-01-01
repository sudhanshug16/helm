import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HelmError, type HelmCore } from "@helm/core";
import {
  DEFAULT_HUB_API_KEY_REF,
  HUB_SETTING_KEY,
  HubAuditEntrySchema,
  HubClipSchema,
  HubInviteAcceptedSchema,
  HubInviteSchema,
  HubCloudPodSchema,
  HubCloudRegionInfoSchema,
  HubConfigSchema,
  HubAgentModeSchema,
  HubDeviceSchema,
  HubIdentitySchema,
  HubInviteLinkSchema,
  HubProviderListSchema,
  HubQueuedEventSchema,
  HubWebhookCreateInputSchema,
  HubWebhookNewSecretInputSchema,
  HubWebhookSchema,
  HubWebhookUpdateInputSchema,
  HubWebhookWithSecretSchema,
  IssueReportInputSchema,
  IssueReportSchema,
  isHubKey,
  mergeHubConfig,
  parseHubJoinLink,
  requestHubJoin,
  ulid,
  type HubAuditEntry,
  type HubClip,
  type HubClipUploadMeta,
  type HubCloudPod,
  type HubCloudRegionInfo,
  type HubInviteForPod,
  type HubJoinLink,
  type HubConfig,
  type HubConfigPatch,
  type HubDevice,
  type HubAgentMode,
  type HubIdentity,
  type HubInviteLink,
  type HubProviderList,
  type HubAutomationRunReport,
  type HubEventsDoneRequest,
  type HubQueuedEvent,
  type HubStatus,
  type HubWebhook,
  type HubWebhookCreateInput,
  type HubWebhookNewSecretInput,
  type HubWebhookUpdateInput,
  type HubWebhookWithSecret,
  type IssueReport,
  HubDebugSnapshotCreatedSchema,
  type HubDebugSnapshotCreated,
  type HubDebugSnapshotUpload,
} from "@helm/protocol";
import type { z } from "zod";
import type { HubAgentProvider, HubAgents, HubAgentType } from "../acp/access";
import type { AutomationHubSync, AutomationSyncResult } from "../automations/store";
import type { HubProxiedDictationProvider } from "../dictation/service";
import type { HubLlm, HubLlmRoute, HubProxiedLlmProvider } from "../llm/router";
import type { Desk } from "../triggers/desk";
import { errorMessage, type Logger } from "../util/log";
import { unseenCommands } from "../apps/mcp-export";

export const HUB_DEVICE_ID_KEY = "local.hub.deviceId";
/** Whose chats and secrets this computer holds: the account it was last connected to. */
const HUB_ACCOUNT_KEY = "local.hub.account";
interface HubAccount { hubId: string; url: string; email: string }
/** The same person on the same Hub. */
const sameAccount = (a: Omit<HubAccount, "url">, b: Omit<HubAccount, "url">): boolean => a.hubId === b.hubId && a.email.toLowerCase() === b.email.toLowerCase();
/** This computer's choice between its own AI logins and the Hub's (`local.`: never synced). */
export const HUB_AGENT_MODE_KEY = "local.hub.agentMode";
/** An event that fails this often is given up, so that it is not tried for ever. */
const EVENT_TRIES = 10;

export interface HubProxyOverride {
  baseUrl: string;
  apiKey: string;
}

export interface HubTestResult {
  ok: boolean;
  identity: HubIdentity | null;
  latencyMs?: number;
  error?: string;
}

export interface HubClientDeps {
  core: Pick<HelmCore, "settings" | "clock" | "issues">;
  secrets: { resolveRef(ref: string | undefined): string | undefined; set(name: string, value: string): void };
  /** What this computer is called in the person's list of devices. */
  deviceName?: () => string;
  /** The keys that `helm hub login` and `helm hub setup` left on this computer. */
  cliKeys?: () => (string | undefined)[];
  /** This computer joined and uses its new key. `before`: the one it had. Finishes before the join does. */
  onNewKey?: (joined: { hubUrl: string; hubId: string; email: string; key: string }, before: string | undefined) => Promise<void>;
  /** The Hub refused this computer's key, and said why. Called once per reason. */
  onSignedOut?: (message: string) => void;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Monotonic-ish ms clock for throttling (tests inject). */
  now?: () => number;
  /** Who gets the events of this person's webhooks, and whether the Hub has what follows from them. */
  desk?: () => Pick<Desk, "hubSetUp" | "leads" | "sync">;
  /** Stores what follows from one event. When it throws, it gets the same event again. */
  onEvent?: (event: HubQueuedEvent) => void;
  /** What the Hub lets this pod's agents use may have changed. */
  onProviders?: () => void;
  /** Git sync hook (`AutomationStore.syncWithHub`). */
  syncAutomations?: (sync: AutomationHubSync) => AutomationSyncResult | Promise<AutomationSyncResult>;
  /** Plain-English notice from automation git sync (e.g. a local file kept alongside the Hub's copy). */
  onSyncNotice?: (message: string) => void;
  /** Called during periodic sync while connected (e.g. company setup & app updates). */
  onPeriodicSync?: () => Promise<void>;
  /** Called when the pod disconnects or leaves its Hub (`enabled: false` or switching Hubs). */
  onDisconnected?: (reason?: string) => void | Promise<void>;
}

/** Secret-looking substrings scrubbed from issue reports before they are stored or uploaded. */
const SECRET_PATTERNS: [RegExp, string][] = [
  [/\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}/g, "sk-[redacted]"],
  [/\bhk_[A-Za-z0-9_-]{6,}/g, "hk_[redacted]"],
  [/\bxoxd-[A-Za-z0-9%+/=_-]{6,}/g, "[redacted]"],
  [/\b(?:xox[a-z]|xapp)-[A-Za-z0-9-]{6,}/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, "[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, "[redacted]"],
  [/((?:api[_-]?key|secret|password|token)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi, "$1[redacted]"],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
  return out;
}

/** A non-2xx hub response; the message is already redacted. */
class HubHttpError extends Error {
  /** `signedOut`: the Hub knows this computer's key and has stopped it; the message is for the person. */
  constructor(readonly status: number, message: string, readonly signedOut = false) {
    super(message);
  }
}

const joinFailed = (e: unknown): never => { throw new HelmError("unavailable", errorMessage(e)); };

/** Token bucket: `capacity` tokens refilled evenly over one minute. */
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(private capacity: number, private readonly now: () => number) {
    this.tokens = capacity;
    this.last = now();
  }

  setCapacity(capacity: number): void {
    if (capacity === this.capacity) return;
    this.refill();
    this.capacity = capacity;
    this.tokens = Math.min(this.tokens, capacity);
  }

  private refill(): void {
    const t = this.now();
    const elapsed = Math.max(0, t - this.last);
    this.last = t;
    this.tokens = Math.min(this.capacity, this.tokens + (elapsed * this.capacity) / 60_000);
  }

  available(): number {
    this.refill();
    return Math.floor(this.tokens + 1e-9);
  }

  take(n = 1): boolean {
    this.refill();
    if (this.tokens + 1e-9 < n) return false;
    this.tokens -= n;
    return true;
  }
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Pod-side client for Helm Hub: identity (`/api/me`), the events of the person's webhooks, telemetry and issue upload,
 * git sync of the automation workspace, and LLM / dictation proxy overrides.
 */

/** Host only, never a path or query: for messages and diagnostic logs. */
const hostOf = (url: string): string => {
  try { return new URL(url).host; } catch { return "(invalid url)"; }
};
/** Why the Hub refused this computer's key, when it says so (`{ error, code }`). An unknown key gets no reason. */
function refusalOf(body: string): string | undefined {
  try {
    const { error, code } = JSON.parse(body) as { error?: unknown; code?: unknown };
    return typeof code === "string" && typeof error === "string" ? error.slice(0, 300) : undefined;
  } catch {
    return undefined;
  }
}
/** A Hub answers at several ports, and with a dot at the end of its name too. */
const nameOf = (url: string): string => {
  try { return new URL(url).hostname.replace(/\.$/, ""); } catch { return ""; }
};
const originOf = (url: string): string => {
  try { return new URL(url).origin; } catch { return url; }
};
/** LLM vendor of a direct API call → the Hub provider with the same wire format, and the version prefix its adapter expects. */
const LLM_ROUTES: Record<HubProxiedLlmProvider, { type?: HubAgentType; suffix: string }> = {
  anthropic: { type: "claude", suffix: "" },
  openai: { type: "codex", suffix: "/v1" },
  gemini: { type: "antigravity", suffix: "/v1beta" },
  openrouter: { suffix: "/v1" },
};
const AGENT_LABEL: Record<HubAgentType, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };

/** "Try again after 14:05", with the day when that is not today. */
function whenAgain(resetAt: string | null, now: Date): string {
  if (!resetAt) return "";
  const at = new Date(resetAt);
  if (Number.isNaN(at.getTime())) return "";
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const day = at.toDateString() === now.toDateString() ? "" : `${at.toLocaleDateString("en-GB", { day: "numeric", month: "long" })}, `;
  return ` Try again after ${day}${time}.`;
}

export class HubClient implements HubAgents, HubLlm {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly bucket: TokenBucket;
  private identityCache: HubIdentity | null = null;
  private connected = false;
  /** The Hub's last answer about providers, or why there is none. */
  private providers?: { at: number; list?: HubProviderList; error?: string };
  private providersLoading?: Promise<void>;
  private lastError: string | null = null;
  private lastGitSyncError: string | null = null;
  private signedOut: string | null = null;
  private lastSyncAt: string | null = null;
  private lastEventPollAt: string | null = null;
  private processed = 0;
  /** How often an event failed here, by its id. */
  private readonly failures = new Map<string, number>();
  private pollTimer?: ReturnType<typeof setInterval>;
  private syncTimer?: ReturnType<typeof setInterval>;
  private polling?: Promise<number>;
  private syncing?: Promise<void>;
  private running = false;
  /** A Cloud Pod's Hub and its own key for it (`bootstrapFromEnv`). */
  private envConnection?: { url: string; apiKey: string };
  /** Every Hub key this computer had while this process runs. Its environment may still have an old one. */
  private readonly ownKeys = new Set<string>();

  constructor(private readonly deps: HubClientDeps) {
    this.fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = deps.now ?? (() => Date.now());
    this.bucket = new TokenBucket(this.getConfig().maxEventsPerMinute, this.now);
  }

  /* ------------------------------ config ------------------------------ */

  /** The settings all of the owner's computers share. */
  private savedConfig(): HubConfig {
    const parsed = HubConfigSchema.safeParse(this.deps.core.settings.get<unknown>(HUB_SETTING_KEY, undefined) ?? {});
    return parsed.success ? parsed.data : HubConfigSchema.parse({});
  }

  /** Saved config with what is this pod's own filled in: its `deviceId` and `agentMode`, and in a Cloud Pod its Hub. */
  getConfig(): HubConfig {
    const config = this.savedConfig();
    return { ...config, ...(this.envConnection && { url: this.envConnection.url, enabled: true }), deviceId: this.deviceId(config.deviceId), agentMode: this.savedAgentMode() };
  }

  /** Whether agents on this computer use its own AI logins first, the Hub first, or never the Hub (`never` while no Hub is connected). */
  agentMode(): HubAgentMode {
    return this.active() ? this.savedAgentMode() : "never";
  }

  private savedAgentMode(): HubAgentMode {
    return HubAgentModeSchema.catch("own_first").parse(this.deps.core.settings.get<unknown>(HUB_AGENT_MODE_KEY, undefined));
  }

  /** Stable per-pod device id (`dev_<ULID>`), kept in local (non-replicated) settings. */
  deviceId(seed?: string): string {
    const existing = this.deps.core.settings.get<string | null>(HUB_DEVICE_ID_KEY, null);
    if (typeof existing === "string" && existing) return existing;
    const id = seed ?? `dev_${ulid(this.deps.core.clock().getTime())}`;
    this.deps.core.settings.set(HUB_DEVICE_ID_KEY, id);
    return id;
  }

  get identity(): HubIdentity | null {
    return this.identityCache;
  }

  get isConnected(): boolean {
    return this.connected && !!this.identityCache;
  }

  /** Whether a Hub URL and API key are currently configured and enabled. */
  isConfigured(): boolean {
    return Boolean(this.active());
  }

  private apiKey(config: HubConfig = this.getConfig()): string | undefined {
    if (this.envConnection && normalizeUrl(config.url) === this.envConnection.url) return this.envConnection.apiKey;
    try {
      return this.deps.secrets.resolveRef(config.apiKeyRef);
    } catch {
      return undefined;
    }
  }

  private storeKey(apiKey: string): void {
    this.rememberKeys();
    this.deps.secrets.set(DEFAULT_HUB_API_KEY_REF.replace(/^secret:/, ""), apiKey);
  }

  private rememberKeys(): void {
    for (const key of [this.apiKey(), ...(this.deps.cliKeys?.() ?? [])]) if (key) this.ownKeys.add(key);
  }

  /**
   * A key that opens somebody's Hub account: it is no vendor's and must not be sent to one. `helm hub setup` puts this
   * computer's in OPENAI_API_KEY and GEMINI_API_KEY. Older Hubs let people choose theirs, so it can look like anything.
   */
  isHubKey(value: string): boolean {
    this.rememberKeys();
    return isHubKey(value) || this.ownKeys.has(value.trim());
  }

  private active(config: HubConfig = this.getConfig()): { url: string; apiKey: string } | undefined {
    if (!config.enabled || !config.url) return undefined;
    const apiKey = this.apiKey(config);
    return apiKey ? { url: normalizeUrl(config.url), apiKey } : undefined;
  }

  /** Active Hub URL + resolved API key (for HubSyncRelay & Cloud Pod operations). */
  getActiveConnection(): { url: string; apiKey: string } | undefined {
    return this.active();
  }

  /**
   * Zero-config Cloud Pod bootstrap: `HELM_HUB_URL` + `HELM_HUB_API_KEY` connect this pod, whatever its data says. Neither
   * is stored: settings and secrets are shared with the owner's other computers, which have a connection of their own.
   */
  bootstrapFromEnv(env: Record<string, string | undefined>): boolean {
    const url = env.HELM_HUB_URL?.trim();
    const apiKey = env.HELM_HUB_API_KEY?.trim();
    if (!url || !apiKey) return false;
    this.envConnection = { url: normalizeUrl(url), apiKey };
    return true;
  }

  /**
   * Auto-bootstrap Hub from `<dataDir>/hub-cli.json` (written by `helm hub login`) when this computer has no key yet:
   * the settings may have come from another one, the key never does. Never overrides a key or a Hub that is switched off,
   * and never gives what this pod holds of one account to another one.
   */
  bootstrapFromCliCredentials(
    dataDir: string,
    secretWriter: { set(name: string, value: string): unknown },
  ): boolean {
    const cur = this.getConfig();
    if (cur.url && (!cur.enabled || this.apiKey(cur))) return false;
    const file = join(dataDir, "hub-cli.json");
    if (!existsSync(file)) return false;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { url?: unknown; apiKey?: unknown; account?: Partial<HubAccount> } | null;
      const url = typeof raw?.url === "string" ? raw.url.trim() : "";
      const apiKey = typeof raw?.apiKey === "string" ? raw.apiKey.trim() : "";
      if (!url || !apiKey) return false;
      const holds = this.savedAccount();
      const same = holds ? sameAccount(holds, { hubId: raw?.account?.hubId ?? "", email: raw?.account?.email ?? "" })
        // Settings that came from another computer say which Hub its chats are on, not whose they are.
        : !cur.url || normalizeUrl(cur.url) === normalizeUrl(url);
      if (!same) {
        this.deps.logger?.warn("`helm hub login` not taken over: it is for another account than the chats here. Join with a new link while helmd runs", { area: "hub", host: hostOf(url) });
        return false;
      }
      const secretName = (cur.apiKeyRef || DEFAULT_HUB_API_KEY_REF).replace(/^secret:/, "") || "hub_api_key";
      secretWriter.set(secretName, apiKey);
      const next = mergeHubConfig(cur, {
        url: normalizeUrl(url),
        apiKeyRef: `secret:${secretName}`,
        enabled: true,
      });
      this.deps.core.settings.set(HUB_SETTING_KEY, next);
      return true;
    } catch {
      return false;
    }
  }

  getStatus(): HubStatus {
    const config = this.getConfig();
    return {
      configured: !!config.url && !!this.apiKey(config),
      connected: config.enabled && this.isConnected,
      url: config.url,
      identity: this.identityCache,
      lastSyncAt: this.lastSyncAt,
      lastEventPollAt: this.lastEventPollAt,
      queuedEventsProcessed: this.processed,
      error: this.lastError,
      config,
    };
  }

  /** A saved key belongs to the Hub it was saved for. Another address comes with its own `apiKeyRef`, or is refused. */
  private needsNewKey(current: HubConfig, patch?: HubConfigPatch): string | undefined {
    if (!patch?.url || patch.apiKeyRef || originOf(patch.url) === originOf(current.url) || !this.apiKey(current)) return undefined;
    return `Enter the API key for ${hostOf(patch.url)}. The saved key belongs to ${current.url ? hostOf(current.url) : "another Hub"} and is not sent there.`;
  }

  /**
   * Apply a settings patch (deviceId goes to local settings), then reconnect. `apiKey`: a new key for this pod. It is
   * saved in the same step as the address it is for, so that it never goes to the Hub of before.
   */
  async configure(patch: HubConfigPatch, apiKey?: string): Promise<HubStatus> {
    const current = this.getConfig();
    if (apiKey) patch = { ...patch, apiKeyRef: DEFAULT_HUB_API_KEY_REF };
    const needsKey = this.needsNewKey(current, patch);
    if (needsKey) throw new HelmError("bad_request", needsKey);
    if (patch.deviceId === null) this.deps.core.settings.set(HUB_DEVICE_ID_KEY, null);
    else if (patch.deviceId) this.deps.core.settings.set(HUB_DEVICE_ID_KEY, patch.deviceId);
    if (patch.agentMode) this.deps.core.settings.set(HUB_AGENT_MODE_KEY, patch.agentMode);
    const { deviceId: _local, agentMode: _mode, ...shared } = mergeHubConfig(this.savedConfig(), patch);
    if (apiKey) this.storeKey(apiKey);
    this.deps.core.settings.set(HUB_SETTING_KEY, shared);
    const next = this.getConfig();
    this.bucket.setCapacity(next.maxEventsPerMinute);
    const wasActive = current.enabled && Boolean(current.url);
    const changedEndpoint = normalizeUrl(current.url) !== normalizeUrl(next.url) || current.apiKeyRef !== next.apiKeyRef || !!apiKey;
    if (changedEndpoint) {
      this.identityCache = null;
      this.connected = false;
      this.providers = undefined;
    }
    this.lastError = null;
    if (next.enabled && next.url) await this.refreshIdentity();
    else {
      this.connected = false;
      this.identityCache = next.enabled ? this.identityCache : null;
      if (wasActive) {
        await Promise.resolve(this.deps.onDisconnected?.("Disconnected from your company Hub.")).catch(() => undefined);
      }
    }
    if (this.running) this.schedule();
    this.deps.onProviders?.();
    return this.getStatus();
  }

  /* ------------------------------ joining ------------------------------ */

  private savedAccount(): HubAccount | null {
    return this.deps.core.settings.get<HubAccount | null>(HUB_ACCOUNT_KEY, null);
  }

  private saveAccount(account: HubAccount): void {
    if (!Bun.deepEquals(this.savedAccount(), account)) this.deps.core.settings.set(HUB_ACCOUNT_KEY, account);
  }

  /**
   * Who a join link is for, and which account this computer would leave. Reading it does not use it up. Refuses a link
   * of another person on the same Hub: this computer would send them everything it holds, and anyone can put their own
   * link on a page. The Hub says which one it is, since it can be reached at many addresses.
   */
  async readJoinLink(raw: string): Promise<HubInviteForPod> {
    const link = this.joinLink(raw);
    if (!this.savedAccount()) await this.refreshIdentity();
    const { url } = this.getConfig();
    // Without an answer from its Hub yet, this computer knows only where that is.
    const account = this.savedAccount() ?? (url ? { hubId: "", url, email: "" } : null);
    const refuseHttp = () => {
      if (account?.url.startsWith("https:") && link.hubUrl.startsWith("http:")) {
        throw new HelmError("conflict", `This link starts with http://, but this Helm reaches ${hostOf(account.url)} over https://. Ask for a new link.`);
      }
    };
    // Before anything is asked over http.
    if (account && nameOf(account.url) === nameOf(link.hubUrl)) refuseHttp();
    const invite = await requestHubJoin(link, HubInviteSchema, { fetch: this.fetchImpl }).catch(joinFailed);
    if (account?.hubId === invite.hubId) {
      if (!sameAccount(account, invite)) {
        throw new HelmError("conflict", `This link is for ${invite.email}, but this Helm holds the chats and secrets of ${account.email}. Ask for a link of your own. If someone else uses this computer too, they need their own user account on it.`);
      }
      refuseHttp();
    }
    return { ...invite, hubUrl: link.hubUrl, leaves: account && !sameAccount(account, invite) ? { url: account.url, email: account.email } : null };
  }

  /**
   * Trades a join link for a key of this computer, and connects with it. `agreed`: the commands the person was shown that
   * the company's template runs here. An admin may have added one since, and then the person has to see it first.
   */
  async join(raw: string, agreed: readonly string[] = []): Promise<HubStatus> {
    const { hubId, email, commands } = await this.readJoinLink(raw);
    const unseen = unseenCommands(commands, agreed);
    if (unseen) throw new HelmError("conflict", `Joining also sets up commands on this computer that you have not been shown: ${unseen}. Open the link again if you agree.`);
    const link = this.joinLink(raw);
    const deviceName = (this.deps.deviceName?.() || "Helm").slice(0, 80);
    const { apiKey } = await requestHubJoin(link, HubInviteAcceptedSchema, { accept: { deviceName }, fetch: this.fetchImpl }).catch(joinFailed);
    const before = this.apiKey();
    // Now, not at the first connection: a Hub that does not answer at once has this computer all the same.
    this.saveAccount({ hubId, url: link.hubUrl, email });
    // The address the person saw and agreed to, which just answered, not the one the reply names. In one step with the
    // key, and before anything is waited for: what runs in the meantime must not send the new key to the Hub of before.
    const status = await this.configure({ url: link.hubUrl, enabled: true }, apiKey.key);
    // A container goes on with the key it was started with.
    if (!this.envConnection) await this.deps.onNewKey?.({ hubUrl: link.hubUrl, hubId, email, key: apiKey.key }, before);
    return status;
  }

  private joinLink(raw: string): HubJoinLink {
    const link = parseHubJoinLink(raw);
    if (!link) throw new HelmError("bad_request", "That is not an invite link. It looks like https://hub.example.com/join#…, with all that comes after the #.");
    return link;
  }

  /* ----------------------------- account ------------------------------ */

  async account(): Promise<{ devices: HubDevice[]; log: HubAuditEntry[] }> {
    return this.asHelmError(async () => {
      const [keys, audit] = await Promise.all([this.requestJson<{ keys: unknown }>("/api/me/keys"), this.requestJson<{ entries: unknown }>("/api/me/audit")]);
      return { devices: HubDeviceSchema.array().parse(keys.keys), log: HubAuditEntrySchema.array().parse(audit.entries) };
    });
  }

  async signOutDevice(id: string): Promise<{ ok: true }> {
    return this.asHelmError(async () => {
      await this.requestJson(`/api/me/keys/${encodeURIComponent(id)}`, { method: "DELETE" });
      return { ok: true };
    });
  }

  /** For another device of the same person. */
  inviteDevice(): Promise<HubInviteLink> {
    return this.asHelmError(async () => HubInviteLinkSchema.parse((await this.requestJson<{ invite: unknown }>("/api/me/invites", { method: "POST", body: {} })).invite));
  }

  /** The company's AI accounts that agents can use through the Hub, and why one can't be used right now. */
  async aiAccounts(): Promise<{ name: string; ready: boolean; message: string }[]> {
    await this.loadProviders(0);
    return (this.providers?.list?.items ?? []).flatMap(({ name, type, access }) => !access || !(type in AGENT_LABEL) ? [] : [{
      name, ready: access.state === "ready", message: access.state === "ready" ? "" : `${access.message}${whenAgain(access.resetAt, new Date(this.now()))}`,
    }]);
  }

  /* ------------------------------ HTTP ------------------------------ */

  private async request<T>(base: { url: string; apiKey: string }, path: string, init: { method?: string; body?: unknown; timeout?: { ms: number; message: string } } = {}): Promise<T> {
    const controller = new AbortController();
    const { ms, message } = init.timeout ?? { ms: 15_000, message: "hub request timed out" };
    const timer = setTimeout(() => controller.abort(new Error(message)), ms);
    const isForm = init.body instanceof FormData;
    try {
      const res = await this.fetchImpl(`${base.url}${path}`, {
        method: init.method ?? "GET",
        headers: {
          authorization: `Bearer ${base.apiKey}`,
          accept: "application/json",
          ...(init.body !== undefined && !isForm ? { "content-type": "application/json" } : {}),
        },
        ...(init.body !== undefined ? { body: isForm ? (init.body as FormData) : JSON.stringify(init.body) } : {}),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const told = res.status === 401 ? refusalOf(text) : undefined;
        if (told) throw new HubHttpError(401, told, true);
        const detail = redactSecrets(text.slice(0, 300));
        throw new HubHttpError(res.status, `hub ${init.method ?? "GET"} ${path} failed (${res.status})${detail ? `: ${detail}` : ""}`);
      }
      const text = await res.text();
      return (text ? JSON.parse(text) : {}) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Authenticated JSON request against the saved hub; throws `unavailable` when the hub is not configured. */
  async requestJson<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const base = this.active();
    if (!base) throw new HelmError("unavailable", "Helm Hub is not connected");
    return this.request<T>(base, path, init);
  }

  /** `GET /api/me` against saved or patched settings, and a typed key, without saving anything. */
  async testConnection(patch?: HubConfigPatch, typedKey?: string): Promise<HubTestResult> {
    const current = this.getConfig();
    const needsKey = typedKey ? undefined : this.needsNewKey(current, patch);
    if (needsKey) return { ok: false, identity: null, error: needsKey };
    const config = patch ? mergeHubConfig(current, patch) : current;
    if (!config.url) return { ok: false, identity: null, error: "Hub URL is not set" };
    const apiKey = typedKey ?? this.apiKey(config);
    if (!apiKey) return { ok: false, identity: null, error: `Hub API key ${config.apiKeyRef} is not set` };
    const started = this.now();
    try {
      const identity = HubIdentitySchema.parse(await this.request<unknown>({ url: normalizeUrl(config.url), apiKey }, "/api/me"));
      return { ok: true, identity, latencyMs: Math.max(0, Math.round(this.now() - started)) };
    } catch (e) {
      return { ok: false, identity: null, latencyMs: Math.max(0, Math.round(this.now() - started)), error: redactSecrets(errorMessage(e)) };
    }
  }

  async refreshIdentity(): Promise<HubIdentity | null> {
    const base = this.active();
    if (!base) {
      this.connected = false;
      return null;
    }
    const wasConnected = this.connected;
    // This computer may have moved to another Hub while the old one answered. Its git address must not get the new key.
    const moved = () => {
      const now = this.active();
      return now?.url !== base.url || now.apiKey !== base.apiKey;
    };
    try {
      const [, identity] = await Promise.all([this.loadProviders(0), this.request<unknown>(base, "/api/me")]);
      if (moved()) return this.identityCache;
      this.identityCache = HubIdentitySchema.parse(identity);
      this.connected = true;
      this.lastError = this.signedOut = null;
      this.saveAccount({ hubId: this.identityCache.hubId, url: base.url, email: this.identityCache.email });
      if (!wasConnected) this.deps.logger?.info("hub connected", { area: "hub", host: hostOf(base.url) });
    } catch (e) {
      if (moved()) return this.identityCache;
      this.connected = false;
      const error = redactSecrets(errorMessage(e));
      if (e instanceof HubHttpError && e.signedOut) {
        this.identityCache = null;
        if (this.signedOut !== error) this.deps.onSignedOut?.(error);
        this.signedOut = error;
      }
      if (wasConnected || this.lastError !== error) this.deps.logger?.warn(wasConnected ? "hub disconnected" : "hub connect failed", { area: "hub", host: hostOf(base.url), error });
      this.lastError = error;
    }
    return this.identityCache;
  }

  /* ------------------------------ lifecycle ------------------------------ */

  start(): void {
    this.running = true;
    this.schedule();
    if (this.active()) void this.syncNow().catch(() => undefined);
  }

  stop(): void {
    this.running = false;
    clearInterval(this.pollTimer);
    clearInterval(this.syncTimer);
    this.pollTimer = this.syncTimer = undefined;
  }

  private schedule(): void {
    clearInterval(this.pollTimer);
    clearInterval(this.syncTimer);
    this.pollTimer = this.syncTimer = undefined;
    const config = this.getConfig();
    if (!config.enabled || !config.url) return;
    this.pollTimer = setInterval(() => void this.pollEvents().catch(() => undefined), config.eventPollIntervalSec * 1000);
    this.syncTimer = setInterval(() => void this.periodicSync().catch(() => undefined), config.syncIntervalSec * 1000);
    (this.pollTimer as { unref?: () => void }).unref?.();
    (this.syncTimer as { unref?: () => void }).unref?.();
  }

  private async periodicSync(): Promise<void> {
    if (this.syncing) return this.syncing;
    this.syncing = (async () => {
      await this.refreshIdentity();
      if (!this.isConnected) return;
      await this.syncUnsyncedIssues();
      await this.syncGit();
      await this.deps.onPeriodicSync?.().catch(() => undefined);
      this.lastSyncAt = this.deps.core.clock().toISOString();
    })().finally(() => {
      this.syncing = undefined;
    });
    return this.syncing;
  }

  private async syncGit(): Promise<void> {
    const base = this.active();
    if (!base || !this.identityCache || !this.deps.syncAutomations) return;
    try {
      const res = await this.deps.syncAutomations({ config: this.getConfig(), apiKey: base.apiKey, identity: this.identityCache });
      if (res.notices?.length) {
        for (const message of res.notices) {
          this.deps.logger?.info("hub automation git sync notice", { area: "hub", message });
          this.deps.onSyncNotice?.(message);
        }
      }
      if (!res.ok) {
        if (this.lastGitSyncError === null) {
          this.lastGitSyncError = JSON.stringify([res.personal.error ?? null, res.shared.error ?? null]);
          this.deps.logger?.warn("hub automation git sync incomplete", { area: "hub", personal: res.personal.error, shared: res.shared.error });
        }
      } else if (this.lastGitSyncError !== null) {
        this.lastGitSyncError = null;
        this.deps.logger?.info("hub automation git sync recovered", { area: "hub" });
      }
    } catch (e) {
      const error = redactSecrets(errorMessage(e));
      if (this.lastGitSyncError === null) {
        this.lastGitSyncError = error;
        this.deps.logger?.warn("hub automation git sync failed", { area: "hub", error });
      }
    }
  }

  /** Credentials + identity for git operations (publish), when connected. */
  gitSync(): AutomationHubSync | undefined {
    const base = this.active();
    if (!base || !this.identityCache) return undefined;
    return { config: this.getConfig(), apiKey: base.apiKey, identity: this.identityCache };
  }

  /** Identity refresh, issue upload, git sync and one event poll, right now. */
  async syncNow(): Promise<{ status: HubStatus; eventsProcessed: number }> {
    if (!this.active()) {
      const status = this.getStatus();
      return { status, eventsProcessed: 0 };
    }
    await this.periodicSync();
    const eventsProcessed = this.isConnected ? await this.pollEvents() : 0;
    return { status: this.getStatus(), eventsProcessed };
  }

  /* ------------------------------ events ------------------------------ */

  /** Take what waits at the Hub, as much as `maxEventsPerMinute` lets through. Returns how many events are done. */
  async pollEvents(): Promise<number> {
    if (this.polling) return this.polling;
    this.polling = this.pollOnce().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  /**
   * An event stays at the Hub until the Hub also has what follows from it. A computer that goes away before that leaves it
   * to the next one, which writes the same rows.
   */
  private async pollOnce(): Promise<number> {
    const { onEvent, core, logger } = this.deps;
    const config = this.getConfig();
    const base = this.active(config), desk = this.deps.desk?.();
    if (!base || !desk || !onEvent) return 0;
    // With a Hub that holds no chats, this computer's are its own, and there is nothing to wait for.
    const shared = desk.hubSetUp();
    if (!desk.leads(shared ? "hub" : undefined)) return 0;
    this.bucket.setCapacity(config.maxEventsPerMinute);
    const limit = Math.min(config.maxEventsPerBatch, this.bucket.available());
    if (limit < 1) return 0;
    try {
      const { events = [] } = await this.request<{ events?: unknown[] }>(base, `/api/events/poll?limit=${limit}`);
      this.lastEventPollAt = core.clock().toISOString();
      this.connected = true;
      // A trigger that was made or changed on another computer counts.
      if (!events.length || (shared && !(await desk.sync()))) return 0;
      const ids: string[] = [];
      for (const raw of events.slice(0, 100)) {
        this.bucket.take();
        const id = (raw as { id?: unknown } | null)?.id;
        if (typeof id !== "string") continue;
        try {
          onEvent(HubQueuedEventSchema.parse(raw));
        } catch (e) {
          // A full disk or a busy database says nothing about the event.
          if (/^SQLITE_(FULL|IOERR|BUSY)/.test(String((e as { code?: unknown }).code))) throw e;
          const tries = (this.failures.get(id) ?? 0) + 1;
          this.failures.set(id, tries);
          const about = { area: "hub", eventId: id, tries, error: redactSecrets(errorMessage(e)) };
          if (tries < EVENT_TRIES) {
            logger?.warn("a hub event failed; it is tried again", about);
            continue;
          }
          logger?.error("a hub event failed too often and is given up", about);
        }
        ids.push(id);
      }
      if (!ids.length || (shared && !(await desk.sync())) || this.active()?.url !== base.url) return 0;
      await this.request(base, "/api/events/done", { method: "POST", body: { ids } satisfies HubEventsDoneRequest });
      for (const id of ids) this.failures.delete(id);
      this.processed += ids.length;
      return ids.length;
    } catch (e) {
      const error = redactSecrets(errorMessage(e));
      if (this.lastError !== error) logger?.warn("hub event poll failed", { area: "hub", error });
      this.lastError = error;
      return 0;
    }
  }

  /* ------------------------------ telemetry + issues ------------------------------ */

  /** Best-effort upload of an automation run report; never throws. */
  async reportAutomationRun(report: HubAutomationRunReport): Promise<void> {
    const base = this.active();
    if (!base || !this.isConnected) return;
    try {
      await this.request(base, "/api/telemetry/runs", { method: "POST", body: report });
    } catch (e) {
      this.deps.logger?.debug("hub telemetry upload failed", { error: redactSecrets(errorMessage(e)) });
    }
  }

  /** Redact, store, and (when connected) upload an issue report. */
  async createIssue(input: z.input<typeof IssueReportInputSchema>): Promise<IssueReport> {
    const parsed = IssueReportInputSchema.parse(input);
    const clean = {
      ...parsed,
      title: redactSecrets(parsed.title),
      description: redactSecrets(parsed.description),
      attachments: parsed.attachments.map((a) => ({ ...a, name: redactSecrets(a.name), content: redactSecrets(a.content) })),
    };
    const issue = this.deps.core.issues.create(clean, {
      ...(this.identityCache ? { userId: this.identityCache.userId } : {}),
      deviceId: this.getConfig().deviceId,
    });
    if (this.active()) {
      await this.syncUnsyncedIssues();
      return this.deps.core.issues.require(issue.id);
    }
    return issue;
  }

  /** Fetch issues visible to this user from Helm Hub (their own, apps they own, or all for admins). */
  async listHubIssues(opts: { status?: "open" | "acknowledged" | "resolved"; limit?: number } = {}): Promise<IssueReport[]> {
    const base = this.active();
    if (!base) return [];
    const params = new URLSearchParams();
    if (opts.status) params.set("status", opts.status);
    if (opts.limit) params.set("limit", String(opts.limit));
    const qs = params.toString();
    try {
      const body = await this.request<{ issues?: unknown }>(base, `/api/issues${qs ? `?${qs}` : ""}`, {
        timeout: { ms: 8_000, message: "hub issues fetch timed out" },
      });
      const rawList = Array.isArray(body?.issues) ? body.issues : [];
      const out: IssueReport[] = [];
      for (const item of rawList) {
        const parsed = IssueReportSchema.safeParse(item);
        if (parsed.success) out.push(parsed.data);
      }
      return out;
    } catch (e) {
      this.deps.logger?.debug("hub issues fetch failed", { error: redactSecrets(errorMessage(e)) });
      return [];
    }
  }

  /** Update an issue's status on Helm Hub (e.g. an app owner marking a teammate's report resolved). */
  async updateHubIssueStatus(id: string, status: "open" | "acknowledged" | "resolved"): Promise<IssueReport | null> {
    const base = this.active();
    if (!base) return null;
    const body = await this.request<{ issue?: unknown }>(base, `/api/issues/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: { status },
      timeout: { ms: 8_000, message: "hub issue update timed out" },
    });
    const parsed = IssueReportSchema.safeParse(body?.issue);
    return parsed.success ? parsed.data : null;
  }

  /** Upload unsynced issue reports oldest-first; returns how many were uploaded. */
  async syncUnsyncedIssues(): Promise<number> {
    const base = this.active();
    if (!base) return 0;
    let uploaded = 0;
    for (const issue of this.deps.core.issues.listUnsynced()) {
      try {
        await this.request(base, "/api/issues", { method: "POST", body: issue });
        this.deps.core.issues.markSynced([issue.id]);
        uploaded++;
      } catch (e) {
        this.deps.logger?.warn("hub issue upload failed", { issueId: issue.id, error: redactSecrets(errorMessage(e)) });
        break;
      }
    }
    return uploaded;
  }

  /* ------------------------------ clips ------------------------------ */

  /**
   * Publish a pod clip to the hub (`POST /api/clips`, multipart `meta` + `video` + optional `thumb`).
   * Idempotent per `podClipId`: re-publishing replaces the hub copy and keeps its share link.
   * Throws `unavailable` when the hub is not configured.
   */
  async publishClip(input: { meta: HubClipUploadMeta; video: Blob; thumb?: Blob }): Promise<{ clip: HubClip; hubUrl: string }> {
    const base = this.active();
    if (!base) throw new HelmError("unavailable", "Helm Hub is not connected");
    const form = new FormData();
    form.set("meta", JSON.stringify({ ...input.meta, deviceId: input.meta.deviceId ?? this.getConfig().deviceId }));
    form.set("video", input.video, "video.webm");
    if (input.thumb) form.set("thumb", input.thumb, "thumb.png");
    try {
      const body = await this.request<{ clip?: unknown }>(base, "/api/clips", {
        method: "POST",
        body: form,
        // Uploads scale with clip size; give them far longer than JSON calls.
        timeout: { ms: 10 * 60_000, message: "hub clip upload timed out" },
      });
      return { clip: HubClipSchema.parse(body.clip), hubUrl: base.url };
    } catch (e) {
      throw new Error(redactSecrets(errorMessage(e)));
    }
  }

  /**
   * Publish a redacted chat debug snapshot (`POST /api/debug-snapshots`, same auth as clips) and
   * return its shareable links. Throws `precondition_failed` when no Hub is configured.
   */
  async publishDebugSnapshot(input: HubDebugSnapshotUpload): Promise<HubDebugSnapshotCreated & { hubUrl: string }> {
    const base = this.active();
    if (!base) throw new HelmError("precondition_failed", "Helm Hub is not configured. Connect a Hub in Settings → Hub, or share the local helm:// link instead.");
    try {
      const body = await this.request<unknown>(base, "/api/debug-snapshots", {
        method: "POST",
        body: input,
        timeout: { ms: 30_000, message: "hub debug snapshot upload timed out" },
      });
      return { ...HubDebugSnapshotCreatedSchema.parse(body), hubUrl: base.url };
    } catch (e) {
      const code = e instanceof HubHttpError && e.status === 413 ? "bad_request" : "unavailable";
      throw new HelmError(code, redactSecrets(errorMessage(e)));
    }
  }

  /* ------------------------------ proxies ------------------------------ */

  /** Ask the Hub which providers this person may use, unless the last answer is younger than `maxAgeMs`. */
  private loadProviders(maxAgeMs: number): Promise<void> {
    const now = this.now();
    if (this.providers && this.providers.at <= now && now - this.providers.at < maxAgeMs) return Promise.resolve();
    return (this.providersLoading ??= (async () => {
      const base = this.active();
      if (!base) return;
      const before = JSON.stringify(this.providers?.list?.items.map((p) => [p.slug, p.type, p.access?.state]));
      try {
        const list = HubProviderListSchema.parse(await this.request<unknown>(base, "/api/providers", { timeout: { ms: 5_000, message: "Helm Hub did not answer in time" } }));
        this.providers = { at: this.now(), list };
      } catch (e) {
        const refused = e instanceof HubHttpError && (e.status === 401 || e.status === 403);
        const error = e instanceof HubHttpError && e.signedOut ? e.message : refused ? "Helm Hub no longer accepts this computer's key. Connect again in Settings, Helm Hub." : "Helm Hub cannot be reached right now.";
        // A Hub that is away for a moment has not changed its mind about anything.
        this.providers = { at: this.now(), error, ...(!refused && this.providers?.list ? { list: this.providers.list } : {}) };
        this.deps.logger?.debug("hub providers unavailable", { area: "hub", error: redactSecrets(errorMessage(e)) });
      }
      if (JSON.stringify(this.providers.list?.items.map((p) => [p.slug, p.type, p.access?.state])) !== before) this.deps.onProviders?.();
    })().finally(() => (this.providersLoading = undefined)));
  }

  async agentProvider(type: HubAgentType, maxAgeMs: number, prefer?: string): Promise<HubAgentProvider | undefined> {
    if (!this.active()) return undefined;
    await this.loadProviders(maxAgeMs);
    return this.knownProvider(type, prefer);
  }

  /** Pick by type from the Hub's last answer: the first provider that is ready, `prefer` before others, else why the first one is not. */
  private knownProvider(type: HubAgentType, prefer?: string): HubAgentProvider | undefined {
    const base = this.active();
    if (!base) return undefined;
    const items = (this.providers?.list?.items ?? []).filter((p) => p.type === type && p.access)
      .sort((a, b) => Number(b.slug === prefer) - Number(a.slug === prefer));
    const at = (slug: string) => ({ url: `${base.url}/p/${slug}`, apiKey: base.apiKey });
    const ready = items.find((p) => p.access!.state === "ready");
    if (ready) return { ready: true, ...at(ready.slug), unreachable: this.providers?.error };
    if (items[0]) return { ready: false, message: `${items[0].access!.message}${whenAgain(items[0].access!.resetAt, new Date(this.now()))}`, at: at(items[0].slug) };
    if (!this.providers?.list) return { ready: false, message: this.providers?.error ?? "Helm Hub has not answered yet." };
    return { ready: false, message: `Your Hub has no ${AGENT_LABEL[type]} for you. Whoever runs the Hub can add it.`, absent: true };
  }

  /** Where a direct API call to `provider` goes on the Hub, from its last answer (`undefined`: no Hub for it). */
  llmRoute(provider: HubProxiedLlmProvider): HubLlmRoute | undefined {
    const base = this.active();
    if (!base) return undefined;
    const { type, suffix } = LLM_ROUTES[provider];
    const known = type && this.knownProvider(type);
    if (known?.ready) return { ready: true, baseUrl: `${known.url}${suffix}`, apiKey: known.apiKey, unreachable: known.unreachable };
    if (this.providers?.list?.vendors.includes(provider)) return { ready: true, baseUrl: `${base.url}/proxy/llm/${provider}${suffix}`, apiKey: base.apiKey, unreachable: this.providers.error };
    return known ?? { ready: false, message: `Your Hub has no ${provider} for you. Whoever runs the Hub can add it.`, absent: true };
  }

  async refreshLlm(maxAgeMs: number): Promise<void> {
    if (this.active()) await this.loadProviders(maxAgeMs);
  }

  /** Route dictation through `${url}/proxy/dictation/<provider>` (with version prefix expected by each adapter). */
  getDictationProxyOverride(provider: HubProxiedDictationProvider): HubProxyOverride | undefined {
    const config = this.getConfig();
    if (!config.proxyDictation) return undefined;
    const base = this.active(config);
    if (!base) return undefined;
    const suffix = provider === "groq" || provider === "openai" ? "/v1" : "";
    return { baseUrl: `${base.url}/proxy/dictation/${provider}${suffix}`, apiKey: base.apiKey };
  }

  /* ------------------------------ webhooks ------------------------------ */

  private toHelmError(e: unknown): HelmError {
    if (e instanceof HelmError) return e;
    if (e instanceof HubHttpError) {
      const code =
        e.status === 400
          ? "bad_request"
          : e.status === 401 || e.status === 403
            ? "forbidden"
            : e.status === 404
              ? "not_found"
              : e.status === 409
                ? "conflict"
                : "unavailable";
      return new HelmError(code, redactSecrets(e.message));
    }
    return new HelmError("unavailable", redactSecrets(errorMessage(e)));
  }

  private async asHelmError<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      throw this.toHelmError(e);
    }
  }

  /** The signed-in user's own webhooks. */
  listWebhooks(): Promise<{ webhooks: HubWebhook[] }> {
    return this.asHelmError(async () => ({ webhooks: HubWebhookSchema.array().parse((await this.requestJson<{ webhooks: unknown }>("/api/webhooks")).webhooks) }));
  }

  createWebhook(input: HubWebhookCreateInput): Promise<HubWebhookWithSecret> {
    const body = HubWebhookCreateInputSchema.parse(input);
    return this.asHelmError(async () => HubWebhookWithSecretSchema.parse(await this.requestJson("/api/webhooks", { method: "POST", body })));
  }

  updateWebhook(input: HubWebhookUpdateInput): Promise<{ webhook: HubWebhook }> {
    const { id, ...body } = HubWebhookUpdateInputSchema.parse(input);
    return this.asHelmError(async () => ({ webhook: HubWebhookSchema.parse((await this.requestJson<{ webhook: unknown }>(`/api/webhooks/${id}`, { method: "PATCH", body })).webhook) }));
  }

  /** A new secret at the same address. The old one stops at once. */
  newWebhookSecret(input: HubWebhookNewSecretInput): Promise<HubWebhookWithSecret> {
    const { id, ...body } = HubWebhookNewSecretInputSchema.parse(input);
    return this.asHelmError(async () => HubWebhookWithSecretSchema.parse(await this.requestJson(`/api/webhooks/${id}/secret`, { method: "POST", body })));
  }

  async deleteWebhook(id: string): Promise<{ deleted: boolean }> {
    try {
      await this.requestJson(`/api/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" });
      return { deleted: true };
    } catch (e) {
      if (e instanceof HubHttpError && e.status === 404) return { deleted: false };
      throw this.toHelmError(e);
    }
  }

  /* ---------------------------- Cloud Pods ---------------------------- */

  async getCloudPodStatus(): Promise<{
    pod: HubCloudPod | null;
    regions: HubCloudRegionInfo[];
    preferredRegion: string | null;
    error?: string;
  }> {
    if (!this.active()) {
      return { pod: null, regions: [], preferredRegion: this.getConfig().preferredRegion ?? null };
    }
    try {
      const body = await this.requestJson<{ pod?: unknown; regions?: unknown[]; preferredRegion?: string | null }>("/api/cloud/pod");
      return {
        pod: body.pod ? HubCloudPodSchema.parse(body.pod) : null,
        regions: Array.isArray(body.regions) ? body.regions.map((r) => HubCloudRegionInfoSchema.parse(r)) : [],
        preferredRegion: body.preferredRegion ?? null,
      };
    } catch (e) {
      return {
        pod: null,
        regions: [],
        preferredRegion: this.getConfig().preferredRegion ?? null,
        error: redactSecrets(errorMessage(e)),
      };
    }
  }

  async ensureCloudPod(input: { region?: string; timezone?: string } = {}): Promise<{ pod: HubCloudPod; provisioned: boolean }> {
    const timezone = input.timezone ?? (() => {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; }
    })();
    const region = input.region ?? this.getConfig().preferredRegion;
    try {
      const body = await this.requestJson<{ pod: unknown; provisioned?: boolean }>("/api/cloud/pod/ensure", {
        method: "POST",
        body: { ...(region ? { region } : {}), ...(timezone ? { timezone } : {}) },
      });
      return {
        pod: HubCloudPodSchema.parse(body.pod),
        provisioned: Boolean(body.provisioned),
      };
    } catch (e) {
      throw this.toHelmError(e);
    }
  }

  async restartCloudPod(): Promise<{ pod: HubCloudPod }> {
    try {
      const body = await this.requestJson<{ pod: unknown }>("/api/cloud/pod/restart", {
        method: "POST",
        body: {},
      });
      return { pod: HubCloudPodSchema.parse(body.pod) };
    } catch (e) {
      throw this.toHelmError(e);
    }
  }
}
