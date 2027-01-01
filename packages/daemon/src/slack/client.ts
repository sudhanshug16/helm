import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import {
  blocksToText,
  compactFile,
  compactJson,
  formatCompactMessage,
  htmlToMarkdown,
  messageUserIds,
  num,
  parseSlackCanvasId,
  parseSlackTarget,
  safeFileSegment,
  str,
  textToRichTextBlocks,
  toSlackMrkdwn,
  type CompactSlackFile,
  type SlackTarget,
} from "./compact";
import type { SlackCredentials, SlackSessionStore } from "./session";

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const records = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRecord) : []);

export const SLACK_MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const TEXT_PREVIEW_BYTES = 8 * 1024;
const USER_TTL_MS = 5 * 60_000;
const CHANNEL_TTL_MS = 60_000;
const AUTH_ERRORS = new Set(["invalid_auth", "token_revoked", "not_authed", "token_expired", "account_inactive"]);

/** A Slack Web API failure. `message` is actionable and never contains credentials. */
export class SlackApiError extends Error {
  constructor(readonly method: string, readonly code: string, message: string) {
    super(message);
  }
}

export interface SlackWorkspaceClientOptions {
  session: SlackSessionStore;
  /** Where `slack_file_download` writes (`<dataDir>/slack-files`). */
  filesDir: string;
  fetch?: typeof fetch;
  /** Default `https://slack.com/api`. */
  apiBaseUrl?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Called right before sending a message so Socket Mode echoes arriving mid-request are recognized as Helm's own. */
  onMessageSending?: (channel: string, text: string) => () => void;
  /** Called after posting or scheduling a message so Helm never treats its own Slack post as written by the owner. */
  onMessagePosted?: (msg: { channel: string; ts?: string; text?: string; postAt?: number }) => void;
}

export interface SlackDownloadedFile {
  id?: string;
  path: string;
  name: string;
  mimeType?: string;
  sizeBytes: number;
  textPreview?: string;
}

interface CallOptions {
  multipart?: boolean;
}

/** Only Slack's own hosts (`slack.com` / `*.slack.com`) ever see the token / `d` cookie. */
export const isSlackHost = (host: string): boolean => /(^|\.)slack\.com$/i.test(host);

/**
 * A downloadable Slack file URL (`files.slack.com/…`, `<team>.slack.com/files-pri/…`). Anything else — notably
 * `/api/…`, which accepts GET for write methods — is refused so a read-only download can never cause side effects.
 */
export function isSlackFileUrl(url: URL): boolean {
  if (url.protocol !== "https:" || !isSlackHost(url.hostname)) return false;
  if (/^\/api\//i.test(url.pathname)) return false;
  return url.hostname.toLowerCase() === "files.slack.com" || /^\/(files-pri|files-tmb|files)\//i.test(url.pathname);
}

const encodeCookie = (value: string) => (/%[0-9A-Fa-f]{2}/.test(value) ? value : encodeURIComponent(value));

const TEXT_MIME = /^(text\/|application\/(json|xml|javascript|x-javascript|typescript|x-sh|x-yaml|yaml|csv|sql|x-python|graphql))/i;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|xml|log|js|jsx|ts|tsx|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|sql|toml|ini|cfg|conf|env\.example|html?|css|scss)$/i;

/** Parse `postAt` (unix seconds, ms, or ISO date) to unix seconds. */
export function parsePostAt(value: string | number, nowMs: number): number {
  let seconds: number;
  if (typeof value === "number" || /^\d+(\.\d+)?$/.test(String(value).trim())) {
    const n = Number(value);
    seconds = n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
  } else {
    const ms = Date.parse(String(value));
    if (!Number.isFinite(ms)) throw new Error(`Invalid postAt "${value}" (use an ISO date or unix seconds)`);
    seconds = Math.floor(ms / 1000);
  }
  if (seconds <= Math.floor(nowMs / 1000)) throw new Error("postAt must be in the future");
  if (seconds > Math.floor(nowMs / 1000) + 120 * 24 * 3600) throw new Error("Slack can only schedule messages up to 120 days ahead");
  return seconds;
}

/**
 * Native Slack Web API client for Helm's Slack tools. Works with the owner's
 * saved personal session (`xoxc-` token + `d` cookie, posted to the
 * workspace host like Slack's own web client) or a bot/user token. Zero
 * dependencies: injectable `fetch`, one 429 retry, short-TTL user / channel
 * caches for name resolution, and credential-safe downloads.
 */
export class SlackWorkspaceClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly users = new Map<string, { at: number; byId: Map<string, Raw>; full: boolean }>();
  private readonly channels = new Map<string, { at: number; list: Raw[] }>();

  constructor(private readonly opts: SlackWorkspaceClientOptions) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
  }

  get session(): SlackSessionStore {
    return this.opts.session;
  }

  private get apiBase(): string {
    return (this.opts.apiBaseUrl ?? "https://slack.com/api").replace(/\/$/, "");
  }

  private endpoint(creds: SlackCredentials, method: string): string {
    // Browser tokens are bound to their workspace host (Slack's web client posts to https://<team>.slack.com/api/…).
    if (creds.token.startsWith("xoxc-") && creds.url && !this.opts.apiBaseUrl) return `${creds.url.replace(/\/$/, "")}/api/${method}`;
    return `${this.apiBase}/${method}`;
  }

  /** Auth headers for Slack hosts only. */
  authHeaders(creds: SlackCredentials): Record<string, string> {
    const headers: Record<string, string> = { authorization: `Bearer ${creds.token}` };
    if (creds.token.startsWith("xoxc-") && creds.cookieD) {
      headers.cookie = `d=${encodeCookie(creds.cookieD)}`;
      headers.origin = "https://app.slack.com";
    }
    return headers;
  }

  /** Call one Web API method (form-encoded POST; objects JSON-encoded). Retries a 429 once (≤ 5 s). */
  async call(creds: SlackCredentials, method: string, params: Record<string, unknown> = {}, opts: CallOptions = {}): Promise<Raw> {
    const entries = Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, typeof v === "object" ? JSON.stringify(v) : String(v)] as [string, string]);
    if (creds.token.startsWith("xoxc-")) entries.unshift(["token", creds.token]);
    for (let attempt = 0; ; attempt++) {
      let body: URLSearchParams | FormData;
      const headers: Record<string, string> = this.authHeaders(creds);
      if (opts.multipart) {
        const form = new FormData();
        for (const [k, v] of entries) form.append(k, v);
        body = form;
      } else {
        body = new URLSearchParams(entries);
        headers["content-type"] = "application/x-www-form-urlencoded";
      }
      let res: Response;
      try {
        res = await this.fetchImpl(this.endpoint(creds, method), {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(20_000),
        });
      } catch (e) {
        const name = (e as { name?: string })?.name;
        throw new SlackApiError(method, "network", name === "TimeoutError" || name === "AbortError"
          ? `Slack ${method} timed out` : `Slack ${method} failed: network error`);
      }
      if (res.status === 429 && attempt === 0) {
        const retryAfter = Number(res.headers.get("retry-after") ?? "1");
        await this.sleep(Math.min(5_000, Math.max(0, Number.isFinite(retryAfter) ? retryAfter : 1) * 1000));
        continue;
      }
      const data = (await res.json().catch(() => undefined)) as Raw | undefined;
      if (res.status === 429) throw new SlackApiError(method, "ratelimited", `Slack rate-limited ${method}; try again shortly`);
      if (!data) throw new SlackApiError(method, `http_${res.status}`, `Slack ${method} failed: HTTP ${res.status}`);
      if (data.ok !== true) throw this.apiError(creds, method, data);
      return data;
    }
  }

  private apiError(creds: SlackCredentials, method: string, data: Raw): SlackApiError {
    const code = str(data.error) ?? "unknown_error";
    if (AUTH_ERRORS.has(code)) {
      const hint = creds.source === "bot"
        ? "Slack rejected the bot token — check the Slack connector in Settings → Integrations"
        : "Slack has ended the saved sign-in — the owner can connect Slack again in Settings → Integrations, or disconnect it there to fall back to a Slack bot token if one is set";
      return new SlackApiError(method, code, `${hint} (${method}: ${code})`);
    }
    if (code === "missing_scope") {
      return new SlackApiError(method, code, `Slack ${method} failed: missing_scope${str(data.needed) ? ` (needs ${String(data.needed)})` : ""}`);
    }
    if (code === "not_allowed_token_type" || code === "unknown_method") {
      return new SlackApiError(method, code, `Slack ${method} is not available with this ${creds.source === "bot" ? "bot token" : "token"} (${code})`);
    }
    return new SlackApiError(method, code, `Slack ${method} failed: ${code}`);
  }

  private creds(workspace?: string): SlackCredentials {
    return this.opts.session.resolve(workspace);
  }

  private label(creds: SlackCredentials) {
    return compactJson({ teamId: creds.teamId === "bot" ? undefined : creds.teamId, name: creds.name, domain: creds.domain });
  }

  /** The `key` records of each result page, fetched one page at a time until the cursor ends or `maxPages` is reached. */
  private async *pages(creds: SlackCredentials, method: string, key: string, params: Raw, maxPages: number): AsyncGenerator<Raw[]> {
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const res = await this.call(creds, method, { ...params, limit: 200, cursor });
      yield records(res[key]);
      cursor = str(isRecord(res.response_metadata) ? res.response_metadata.next_cursor : undefined);
      if (!cursor) return;
    }
  }

  /* ------------------------------ users ------------------------------ */

  private userCache(teamId: string) {
    let entry = this.users.get(teamId);
    if (!entry || this.now() - entry.at > USER_TTL_MS) {
      entry = { at: this.now(), byId: new Map(), full: false };
      this.users.set(teamId, entry);
    }
    return entry;
  }

  private async directory(creds: SlackCredentials): Promise<Raw[]> {
    const cache = this.userCache(creds.teamId);
    if (cache.full) return [...cache.byId.values()];
    for await (const members of this.pages(creds, "users.list", "members", {}, 15)) {
      for (const u of members) if (str(u.id)) cache.byId.set(String(u.id), u);
    }
    cache.full = true;
    return [...cache.byId.values()];
  }

  private async userById(creds: SlackCredentials, id: string): Promise<Raw | undefined> {
    const cache = this.userCache(creds.teamId);
    const hit = cache.byId.get(id);
    if (hit) return hit;
    try {
      const res = await this.call(creds, "users.info", { user: id });
      if (isRecord(res.user)) {
        cache.byId.set(id, res.user);
        return res.user;
      }
    } catch (e) {
      if (e instanceof SlackApiError && AUTH_ERRORS.has(e.code)) throw e;
    }
    return undefined;
  }

  /** Best-effort id → display name resolution for Slack user IDs (uses cached `users.info`; never throws). */
  async lookupUserNames(ids: Iterable<string>, workspace?: string): Promise<Map<string, string>> {
    try {
      const creds = this.opts.session.resolve(workspace);
      return await this.userNames(creds, ids);
    } catch {
      return new Map();
    }
  }

  /** id → readable name for every id (cache, then up to 40 `users.info` lookups). */
  private async userNames(creds: SlackCredentials, ids: Iterable<string>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    let lookups = 0;
    for (const id of new Set(ids)) {
      const cached = this.userCache(creds.teamId).byId.get(id);
      const user = cached ?? (lookups++ < 40 ? await this.userById(creds, id) : undefined);
      const name = user && displayName(user);
      if (name) out.set(id, name);
    }
    return out;
  }

  private async resolveUserId(creds: SlackCredentials, ref: string): Promise<string> {
    const value = ref.trim().replace(/^@/, "");
    const mention = /^<@([UW][A-Z0-9]+)/.exec(value);
    if (mention) return mention[1]!;
    if (/^[UW][A-Z0-9]{6,}$/.test(value)) return value;
    if (value.includes("@")) {
      const res = await this.call(creds, "users.lookupByEmail", { email: value });
      const id = isRecord(res.user) ? str(res.user.id) : undefined;
      if (!id) throw new Error(`No Slack user with email ${value}`);
      if (isRecord(res.user)) this.userCache(creds.teamId).byId.set(id, res.user);
      return id;
    }
    const lower = value.toLowerCase();
    const users = await this.directory(creds);
    const match = users.find((u) => String(u.name ?? "").toLowerCase() === lower)
      ?? users.find((u) => isRecord(u.profile) && String(u.profile.display_name ?? "").toLowerCase() === lower)
      ?? users.find((u) => String(u.real_name ?? "").toLowerCase() === lower)
      ?? users.find((u) => isRecord(u.profile) && String(u.profile.real_name ?? "").toLowerCase() === lower);
    const id = match && str(match.id);
    if (!id) throw new Error(`No Slack user matches @${value}`);
    return id;
  }

  async listUsers(input: { workspace?: string; query?: string; limit?: number } = {}) {
    const creds = this.creds(input.workspace);
    const q = input.query?.trim().toLowerCase();
    const users = (await this.directory(creds))
      .filter((u) => !u.deleted && str(u.id) !== "USLACKBOT")
      .filter((u) => !q || [u.name, u.real_name, isRecord(u.profile) ? u.profile.display_name : "", isRecord(u.profile) ? u.profile.email : "", isRecord(u.profile) ? u.profile.title : ""]
        .some((v) => String(v ?? "").toLowerCase().includes(q)))
      .slice(0, input.limit ?? 50)
      .map(compactUser);
    return { workspace: this.label(creds), users };
  }

  async getUser(input: { workspace?: string; user: string }) {
    const creds = this.creds(input.workspace);
    const id = await this.resolveUserId(creds, input.user);
    const user = await this.userById(creds, id);
    if (!user) throw new Error(`Slack user ${id} not found`);
    return { workspace: this.label(creds), user: compactUser(user) };
  }

  /* ------------------------------ channels ------------------------------ */

  private async memberChannels(creds: SlackCredentials, types = "public_channel,private_channel,mpim,im", excludeArchived = true): Promise<Raw[]> {
    const key = `${creds.teamId}:${types}:${excludeArchived}`;
    const hit = this.channels.get(key);
    if (hit && this.now() - hit.at < CHANNEL_TTL_MS) return hit.list;
    const list: Raw[] = [];
    for await (const channels of this.pages(creds, "users.conversations", "channels", { types, exclude_archived: excludeArchived }, 10)) list.push(...channels);
    this.channels.set(key, { at: this.now(), list });
    return list;
  }

  async listChannels(input: { workspace?: string; query?: string; types?: string; limit?: number; includeArchived?: boolean } = {}) {
    const creds = this.creds(input.workspace);
    const types = input.types?.trim() || "public_channel,private_channel";
    const q = input.query?.trim().replace(/^#/, "").toLowerCase();
    const list = (await this.memberChannels(creds, types, !input.includeArchived))
      .filter((c) => !q || String(c.name ?? "").toLowerCase().includes(q) || String(isRecord(c.topic) ? c.topic.value : "").toLowerCase().includes(q))
      .slice(0, input.limit ?? 100);
    const names = await this.userNames(creds, list.map((c) => str(c.user)).filter((u): u is string => !!u));
    return {
      workspace: this.label(creds),
      channels: list.map((c) => compactJson({
        id: str(c.id),
        name: str(c.name) ?? (str(c.user) ? `@${names.get(String(c.user)) ?? c.user}` : undefined),
        private: c.is_private === true || undefined,
        im: c.is_im === true || undefined,
        archived: c.is_archived === true || undefined,
        members: num(c.num_members),
        topic: isRecord(c.topic) ? str(c.topic.value) : undefined,
        purpose: isRecord(c.purpose) ? str(c.purpose.value)?.slice(0, 200) : undefined,
      })),
    };
  }

  private async channelIdByName(creds: SlackCredentials, name: string): Promise<string> {
    const lower = name.replace(/^#/, "").toLowerCase();
    const find = (list: Raw[]) => list.find((c) => String(c.name ?? "").toLowerCase() === lower || String(c.name_normalized ?? "").toLowerCase() === lower);
    let hit = find(await this.memberChannels(creds, "public_channel,private_channel"));
    if (!hit) {
      // Public channels the user has not joined.
      const key = `${creds.teamId}:all-public`;
      let cached = this.channels.get(key);
      if (!cached || this.now() - cached.at > CHANNEL_TTL_MS) {
        const list: Raw[] = [];
        for await (const channels of this.pages(creds, "conversations.list", "channels", { types: "public_channel", exclude_archived: true }, 10)) {
          list.push(...channels);
          if (find(list)) break;
        }
        cached = { at: this.now(), list };
        this.channels.set(key, cached);
      }
      hit = find(cached.list);
    }
    const id = hit && str(hit.id);
    if (!id) throw new Error(`No Slack channel named #${lower}`);
    return id;
  }

  /** Channel id for any target (`#name` lookup, `@user` / user id → DM via `conversations.open`). */
  private async channelFor(creds: SlackCredentials, target: SlackTarget): Promise<string> {
    switch (target.kind) {
      case "message":
      case "channel":
        return target.channel;
      case "channel_name":
        return this.channelIdByName(creds, target.name);
      case "user":
      case "user_handle": {
        const userId = target.kind === "user" ? target.userId : await this.resolveUserId(creds, target.handle);
        const res = await this.call(creds, "conversations.open", { users: userId, return_im: true });
        const id = isRecord(res.channel) ? str(res.channel.id) : undefined;
        if (!id) throw new Error(`Could not open a DM with ${userId}`);
        return id;
      }
    }
  }

  private async messageRef(creds: SlackCredentials, targetText: string, ts?: string): Promise<{ channel: string; ts: string }> {
    const target = parseSlackTarget(targetText);
    const channel = await this.channelFor(creds, target);
    const msgTs = ts ?? (target.kind === "message" ? target.ts : undefined);
    if (!msgTs) throw new Error("Pass a Slack message URL as target, or a channel plus ts");
    return { channel, ts: msgTs };
  }

  /* ------------------------------ reading ------------------------------ */

  async authTest(workspace?: string) {
    const creds = this.creds(workspace);
    const res = await this.call(creds, "auth.test");
    return compactJson({
      teamId: str(res.team_id) ?? creds.teamId,
      team: str(res.team) ?? creds.name,
      url: str(res.url),
      user: str(res.user),
      userId: str(res.user_id),
      source: creds.source,
    });
  }

  /** Test every workspace's credentials (Settings → Test). */
  async testAll(workspace?: string) {
    const targets = workspace ? [this.creds(workspace)] : this.opts.session.all();
    const results = [];
    for (const creds of targets) {
      try {
        const res = await this.call(creds, "auth.test");
        results.push(compactJson({ teamId: str(res.team_id) ?? creds.teamId, name: str(res.team) ?? creds.name, ok: true, user: str(res.user), userId: str(res.user_id) }));
      } catch (e) {
        results.push(compactJson({ teamId: creds.teamId, name: creds.name, ok: false, error: (e as Error).message }));
      }
    }
    return { ok: results.length > 0 && results.every((r) => r.ok), results };
  }

  /**
   * Smart reader: a thread URL / `threadTs` reads the whole thread; a single message URL reads that message
   * (and its thread when it has replies, unless `single`); a channel, `#name`, `@user` or DM reads recent history.
   */
  async readMessages(input: {
    workspace?: string; target: string; ts?: string; threadTs?: string; limit?: number; oldest?: string; latest?: string;
    single?: boolean; downloadFiles?: boolean;
  }) {
    const creds = this.creds(input.workspace);
    const target = parseSlackTarget(input.target);
    const channel = await this.channelFor(creds, target);
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const msgTs = input.ts ?? (target.kind === "message" ? target.ts : undefined);
    let threadTs = input.threadTs ?? ("threadTs" in target ? target.threadTs : undefined);
    let mode: "thread" | "message" | "history";
    let raw: Raw[];
    let hasMore = false;
    if (!threadTs && msgTs) {
      const res = await this.call(creds, "conversations.history", { channel, latest: msgTs, oldest: msgTs, inclusive: true, limit: 1 });
      let message = records(res.messages).find((m) => m.ts === msgTs);
      if (!message) {
        // A thread reply is not in channel history: find it through replies.
        const replies = await this.call(creds, "conversations.replies", { channel, ts: msgTs, latest: msgTs, inclusive: true, limit: 1 });
        message = records(replies.messages).find((m) => m.ts === msgTs);
      }
      if (!message) throw new Error(`Slack message ${msgTs} not found in ${channel}`);
      if (!input.single && (num(message.reply_count) ?? 0) > 0) threadTs = msgTs;
      else {
        mode = "message";
        raw = [message];
        return this.finishRead(creds, { channel, mode, raw, hasMore, downloadFiles: input.downloadFiles });
      }
    }
    if (threadTs) {
      mode = "thread";
      const res = await this.call(creds, "conversations.replies", { channel, ts: threadTs, limit, oldest: input.oldest, latest: input.latest });
      raw = records(res.messages);
      hasMore = res.has_more === true;
    } else {
      mode = "history";
      const res = await this.call(creds, "conversations.history", { channel, limit, oldest: input.oldest, latest: input.latest });
      raw = records(res.messages).reverse();
      hasMore = res.has_more === true;
    }
    return this.finishRead(creds, { channel, mode, raw, hasMore, threadTs, downloadFiles: input.downloadFiles });
  }

  private async finishRead(creds: SlackCredentials, r: {
    channel: string; mode: "thread" | "message" | "history"; raw: Raw[]; hasMore: boolean; threadTs?: string; downloadFiles?: boolean;
  }) {
    const names = await this.userNames(creds, r.raw.flatMap(messageUserIds));
    const messages = r.raw.map((m) => formatCompactMessage(m, names));
    if (r.downloadFiles) await this.attachDownloads(creds, r.raw, messages);
    return compactJson({ workspace: this.label(creds), channel: r.channel, mode: r.mode, threadTs: r.threadTs, hasMore: r.hasMore || undefined, messages });
  }

  private async attachDownloads(creds: SlackCredentials, raw: Raw[], messages: { files?: CompactSlackFile[] }[]): Promise<void> {
    let budget = 8;
    for (let i = 0; i < raw.length && budget > 0; i++) {
      for (const file of records(raw[i]!.files)) {
        if (budget-- <= 0) break;
        const entry = messages[i]?.files?.find((f) => f.id === file.id);
        if (!entry) continue;
        try {
          const got = await this.downloadFor(creds, file);
          entry.path = got.path;
          if (got.textPreview) entry.textPreview = got.textPreview;
        } catch (e) {
          (entry as CompactSlackFile & { error?: string }).error = (e as Error).message;
        }
      }
    }
  }

  async search(input: {
    workspace?: string; query: string; scope?: "all" | "messages" | "files"; channel?: string; from?: string;
    limit?: number; sort?: "timestamp" | "score"; downloadFiles?: boolean;
  }) {
    const creds = this.creds(input.workspace);
    let query = input.query.trim();
    if (input.channel) {
      const c = input.channel.trim();
      query += /^[CGD][A-Z0-9]{6,}$/.test(c) ? ` in:<#${c}>` : ` in:#${c.replace(/^#/, "")}`;
    }
    if (input.from) {
      const f = input.from.trim();
      query += /^[UW][A-Z0-9]{6,}$/.test(f) ? ` from:<@${f}>` : ` from:@${f.replace(/^@/, "")}`;
    }
    const scope = input.scope ?? "messages";
    const method = scope === "all" ? "search.all" : scope === "files" ? "search.files" : "search.messages";
    const count = Math.min(Math.max(input.limit ?? 20, 1), 100);
    const res = await this.call(creds, method, { query, count, sort: input.sort ?? "timestamp", sort_dir: "desc", highlight: false });
    const msgMatches = isRecord(res.messages) ? records(res.messages.matches) : [];
    const fileMatches = isRecord(res.files) ? records(res.files.matches) : [];
    const names = await this.userNames(creds, msgMatches.flatMap(messageUserIds));
    const messages = msgMatches.map((m) => {
      const ch = isRecord(m.channel) ? m.channel : {};
      return compactJson({
        channel: str(ch.name) ? `#${String(ch.name)}` : undefined,
        channelId: str(ch.id),
        ...formatCompactMessage(m, names),
        permalink: str(m.permalink),
      });
    });
    const files = fileMatches.map((f) => compactJson({ ...compactFile(f), permalink: str(f.permalink), user: str(f.user), created: num(f.created) }));
    if (input.downloadFiles && fileMatches.length) {
      for (const [i, f] of fileMatches.slice(0, 5).entries()) {
        try {
          const got = await this.downloadFor(creds, f);
          Object.assign(files[i]!, { path: got.path, ...(got.textPreview ? { textPreview: got.textPreview } : {}) });
        } catch (e) {
          Object.assign(files[i]!, { error: (e as Error).message });
        }
      }
    }
    const total = (isRecord(res.messages) && isRecord(res.messages.paging) ? num(res.messages.paging.total) : undefined)
      ?? (isRecord(res.messages) ? num(res.messages.total) : undefined);
    return compactJson({ workspace: this.label(creds), query, total, messages, files });
  }

  /** Unread channels / DMs with their newest unread messages (`client.counts` for browser sessions). */
  async listUnreads(input: { workspace?: string; limit?: number; messagesPerChannel?: number } = {}) {
    const creds = this.creds(input.workspace);
    const limit = Math.min(Math.max(input.limit ?? 15, 1), 50);
    const perChannel = Math.min(Math.max(input.messagesPerChannel ?? 3, 0), 20);
    type Entry = { id: string; lastRead?: string; mentions?: number; count?: number; kind?: string };
    let entries: Entry[] | undefined;
    if (creds.token.startsWith("xoxc-")) {
      try {
        const res = await this.call(creds, "client.counts", { thread_count_by_channel: true });
        entries = [
          ...records(res.channels).map((c): Raw => ({ ...c, kind: "channel" })),
          ...records(res.mpims).map((c): Raw => ({ ...c, kind: "group_dm" })),
          ...records(res.ims).map((c): Raw => ({ ...c, kind: "dm" })),
        ].filter((c) => c.has_unreads === true && str(c.id))
          .map((c) => ({ id: String(c.id), lastRead: str(c.last_read), mentions: num(c.mention_count), count: num(c.unread_count_display) ?? num(c.unread_count), kind: str(c.kind) }));
      } catch (e) {
        if (e instanceof SlackApiError && AUTH_ERRORS.has(e.code)) throw e;
      }
    }
    if (!entries) {
      entries = [];
      for (const c of (await this.memberChannels(creds)).slice(0, 60)) {
        if (entries.length >= limit) break;
        const res = await this.call(creds, "conversations.info", { channel: c.id }).catch(() => undefined);
        const info = res && isRecord(res.channel) ? res.channel : undefined;
        const unread = info ? (num(info.unread_count_display) ?? num(info.unread_count) ?? 0) : 0;
        if (unread > 0 && info) entries.push({ id: String(c.id), lastRead: str(info.last_read), count: unread, kind: info.is_im ? "dm" : info.is_mpim ? "group_dm" : "channel" });
      }
    }
    // Mentions and DMs first.
    entries.sort((a, b) => (b.mentions ?? 0) - (a.mentions ?? 0) || Number(b.kind === "dm") - Number(a.kind === "dm"));
    const out = [];
    for (const entry of entries.slice(0, limit)) {
      const infoRes = await this.call(creds, "conversations.info", { channel: entry.id }).catch(() => undefined);
      const info = infoRes && isRecord(infoRes.channel) ? infoRes.channel : {};
      const dmUser = str(info.user);
      let raw: Raw[] = [];
      if (perChannel > 0) {
        const res = await this.call(creds, "conversations.history", { channel: entry.id, oldest: entry.lastRead, limit: perChannel, inclusive: false }).catch(() => undefined);
        raw = res ? records(res.messages).filter((m) => !str(m.subtype) || m.subtype === "thread_broadcast" || m.subtype === "file_share").reverse() : [];
      }
      const names = await this.userNames(creds, [...(dmUser ? [dmUser] : []), ...raw.flatMap(messageUserIds)]);
      out.push(compactJson({
        channelId: entry.id,
        name: str(info.name) ? `#${String(info.name)}` : dmUser ? `@${names.get(dmUser) ?? dmUser}` : undefined,
        kind: entry.kind,
        unread: entry.count,
        mentions: entry.mentions || undefined,
        messages: raw.map((m) => formatCompactMessage(m, names)),
      }));
    }
    return { workspace: this.label(creds), unreads: out, totalChannelsWithUnreads: entries.length };
  }

  /* ------------------------------ files ------------------------------ */

  /** Fetch a Slack-hosted URL with credentials, following redirects but never forwarding auth off Slack hosts. */
  async fetchAuthed(creds: SlackCredentials, rawUrl: string, maxBytes = SLACK_MAX_DOWNLOAD_BYTES): Promise<{ bytes: Uint8Array; contentType?: string; finalUrl: string }> {
    let url = new URL(rawUrl);
    if (!isSlackFileUrl(url)) throw new Error(`Refusing to download a URL that is not a Slack file (${url.hostname}${url.pathname.slice(0, 40)})`);
    for (let hop = 0; hop < 6; hop++) {
      const headers: Record<string, string> = isSlackHost(url.hostname)
        ? { ...this.authHeaders(creds), referer: "https://app.slack.com/" }
        : {};
      const res = await this.fetchImpl(url.toString(), { headers, redirect: "manual", signal: AbortSignal.timeout(60_000) });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) throw new Error(`Slack download redirect without a location (HTTP ${res.status})`);
        const next = new URL(location, url);
        if (next.protocol !== "https:") throw new Error("Refusing a non-HTTPS download redirect");
        url = next;
        continue;
      }
      if (!res.ok) throw new Error(`Slack file download failed: HTTP ${res.status}`);
      const length = Number(res.headers.get("content-length") ?? "0");
      if (length > maxBytes) throw new Error(`Slack file is too large (${Math.round(length / 1024 / 1024)} MB; limit ${Math.round(maxBytes / 1024 / 1024)} MB)`);
      const bytes = await readCapped(res, maxBytes);
      return { bytes, contentType: res.headers.get("content-type") ?? undefined, finalUrl: url.toString() };
    }
    throw new Error("Too many redirects downloading a Slack file");
  }

  private async downloadFor(creds: SlackCredentials, file: Raw, filename?: string): Promise<SlackDownloadedFile> {
    const url = str(file.url_private_download) ?? str(file.url_private);
    if (!url) throw new Error(`Slack file ${str(file.id) ?? ""} has no downloadable URL`);
    const declared = num(file.size);
    if (declared && declared > SLACK_MAX_DOWNLOAD_BYTES) throw new Error(`Slack file is too large (${Math.round(declared / 1024 / 1024)} MB; limit 25 MB)`);
    const name = filename ?? str(file.name) ?? str(file.title) ?? basename(new URL(url).pathname);
    const mimeType = str(file.mimetype);
    const { bytes, contentType } = await this.fetchAuthed(creds, url);
    if (/text\/html/i.test(contentType ?? "") && !/html/i.test(mimeType ?? "") && !/\.html?$/i.test(name)) {
      throw new Error("Slack returned a sign-in page instead of the file: it may have ended the saved sign-in. The owner can connect Slack again in Settings → Integrations");
    }
    const dir = resolve(this.opts.filesDir, safeFileSegment(creds.teamId, 40));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const id = str(file.id);
    const path = resolve(dir, `${id ? `${safeFileSegment(id, 40)}-` : ""}${safeFileSegment(name)}`);
    if (!path.startsWith(dir + sep)) throw new Error("Unsafe Slack file name");
    writeFileSync(path, bytes, { mode: 0o600 });
    const type = mimeType ?? contentType?.split(";")[0];
    const isText = (type && TEXT_MIME.test(type)) || TEXT_EXT.test(name) || ["text", "csv", "json", "javascript", "python", "markdown", "yaml", "xml", "shell"].includes(String(file.filetype ?? ""));
    return compactJson({
      ...(id ? { id } : {}),
      path,
      name,
      mimeType: type,
      sizeBytes: bytes.byteLength,
      textPreview: isText ? new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, TEXT_PREVIEW_BYTES)) : undefined,
    }) as SlackDownloadedFile;
  }

  async downloadFile(input: { workspace?: string; fileId?: string; urlPrivate?: string; filename?: string }) {
    const creds = this.creds(input.workspace);
    let file: Raw;
    if (input.fileId) {
      const res = await this.call(creds, "files.info", { file: input.fileId });
      if (!isRecord(res.file)) throw new Error(`Slack file ${input.fileId} not found`);
      file = res.file;
    } else if (input.urlPrivate) {
      file = { url_private_download: input.urlPrivate };
    } else {
      throw new Error("Pass fileId or urlPrivate");
    }
    return { workspace: this.label(creds), file: await this.downloadFor(creds, file, input.filename) };
  }

  /* ------------------------------ writing ------------------------------ */

  async sendMessage(input: {
    workspace?: string; target: string; text: string; threadTs?: string; replyBroadcast?: boolean;
    postAt?: string | number; attachments?: string[]; blocks?: unknown[]; unfurlLinks?: boolean;
  }) {
    const creds = this.creds(input.workspace);
    const target = parseSlackTarget(input.target);
    const channel = await this.channelFor(creds, target);
    const threadTs = input.threadTs ?? (target.kind === "message" ? target.threadTs ?? target.ts : "threadTs" in target ? target.threadTs : undefined);
    const text = toSlackMrkdwn(input.text);
    if (input.attachments?.length) {
      if (input.postAt !== undefined) throw new Error("Slack cannot schedule messages with file attachments");
      const files = [];
      for (const path of input.attachments) files.push(await this.stageUpload(creds, path));
      const done = text.trim() ? this.opts.onMessageSending?.(channel, text) : undefined;
      try {
        const res = await this.call(creds, "files.completeUploadExternal", {
          files: files.map((f) => ({ id: f.id, title: f.name })),
          channel_id: channel,
          thread_ts: threadTs,
          initial_comment: text.trim() || undefined,
        });
        for (const f of records(res.files)) {
          const shares = isRecord(f.shares) ? f.shares : undefined;
          for (const bucket of [shares?.public, shares?.private]) {
            if (!isRecord(bucket)) continue;
            for (const entry of records(bucket[channel])) {
              const ts = str(entry.ts);
              if (ts) this.opts.onMessagePosted?.({ channel, ts });
            }
          }
        }
      } finally {
        done?.();
      }
      return compactJson({ workspace: this.label(creds), ok: true, channel, threadTs, files: files.map((f) => ({ id: f.id, name: f.name })) });
    }
    const common = {
      channel,
      text,
      thread_ts: threadTs,
      reply_broadcast: threadTs && input.replyBroadcast ? true : undefined,
      blocks: input.blocks?.length ? input.blocks : undefined,
      unfurl_links: input.unfurlLinks,
    };
    if (input.postAt !== undefined) {
      const postAt = parsePostAt(input.postAt, this.now());
      const res = await this.call(creds, "chat.scheduleMessage", { ...common, post_at: postAt });
      const ch = str(res.channel) ?? channel;
      this.opts.onMessagePosted?.({ channel: ch, text, postAt });
      return compactJson({
        workspace: this.label(creds), ok: true, channel: ch, scheduledMessageId: str(res.scheduled_message_id),
        postAt: new Date(postAt * 1000).toISOString(), threadTs,
      });
    }
    const done = this.opts.onMessageSending?.(channel, text);
    try {
      const res = await this.call(creds, "chat.postMessage", common);
      const ch = str(res.channel) ?? channel;
      const ts = str(res.ts);
      if (ts) this.opts.onMessagePosted?.({ channel: ch, ts });
      return compactJson({ workspace: this.label(creds), ok: true, channel: ch, ts, threadTs });
    } finally {
      done?.();
    }
  }

  private async stageUpload(creds: SlackCredentials, rawPath: string): Promise<{ id: string; name: string }> {
    const path = resolve(rawPath);
    const stats = statSync(path, { throwIfNoEntry: false });
    if (!stats?.isFile()) throw new Error(`Attachment not found: ${basename(path)}`);
    if (stats.size > MAX_UPLOAD_BYTES) throw new Error(`Attachment ${basename(path)} is too large (Slack allows up to 100 MB)`);
    const bytes = readFileSync(path);
    const name = basename(path);
    const init = await this.call(creds, "files.getUploadURLExternal", { filename: name, length: bytes.byteLength });
    const uploadUrl = str(init.upload_url);
    const id = str(init.file_id);
    if (!uploadUrl || !id) throw new Error("Slack did not return an upload URL");
    const target = new URL(uploadUrl);
    if (target.protocol !== "https:" || !isSlackHost(target.hostname)) throw new Error("Slack returned an unexpected upload host");
    const res = await this.fetchImpl(uploadUrl, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: bytes });
    if (!res.ok) throw new Error(`Slack file upload failed: HTTP ${res.status}`);
    return { id, name };
  }

  async editMessage(input: { workspace?: string; target: string; ts?: string; text: string }) {
    const creds = this.creds(input.workspace);
    const ref = await this.messageRef(creds, input.target, input.ts);
    const res = await this.call(creds, "chat.update", { channel: ref.channel, ts: ref.ts, text: toSlackMrkdwn(input.text) });
    return compactJson({ workspace: this.label(creds), ok: true, channel: str(res.channel) ?? ref.channel, ts: str(res.ts) ?? ref.ts });
  }

  async deleteMessage(input: { workspace?: string; target: string; ts?: string }) {
    const creds = this.creds(input.workspace);
    const ref = await this.messageRef(creds, input.target, input.ts);
    await this.call(creds, "chat.delete", { channel: ref.channel, ts: ref.ts });
    return { workspace: this.label(creds), ok: true, channel: ref.channel, ts: ref.ts };
  }

  async react(input: { workspace?: string; target: string; ts?: string; emoji: string; action?: "add" | "remove" }) {
    const creds = this.creds(input.workspace);
    const ref = await this.messageRef(creds, input.target, input.ts);
    const name = input.emoji.trim().replace(/^:|:$/g, "");
    if (!name) throw new Error("emoji is empty");
    const action = input.action ?? "add";
    await this.call(creds, action === "remove" ? "reactions.remove" : "reactions.add", { channel: ref.channel, timestamp: ref.ts, name });
    return { workspace: this.label(creds), ok: true, action, emoji: name, channel: ref.channel, ts: ref.ts };
  }

  /* ------------------------------ drafts (browser sessions) ------------------------------ */

  private async rawDrafts(creds: SlackCredentials, activeOnly = true, limit?: number): Promise<Raw[]> {
    const res = await this.call(creds, "drafts.list", { is_active: activeOnly ? true : undefined, limit });
    return records(res.drafts);
  }

  async listDrafts(input: { workspace?: string; limit?: number } = {}) {
    const creds = this.creds(input.workspace);
    const drafts = (await this.rawDrafts(creds, true, input.limit ?? 50)).filter((d) => d.is_deleted !== true && d.is_sent !== true);
    return {
      workspace: this.label(creds),
      drafts: drafts.slice(0, input.limit ?? 50).map((d) => {
        const dest = records(d.destinations)[0] ?? {};
        return compactJson({
          id: str(d.id),
          channel: str(dest.channel_id),
          threadTs: str(dest.thread_ts),
          text: blocksToText(d.blocks),
          updatedTs: str(d.last_updated_ts),
          scheduledAt: num(d.date_scheduled) ? new Date(Number(d.date_scheduled) * 1000).toISOString() : undefined,
        });
      }),
    };
  }

  async manageDraft(input: { workspace?: string; action: "create" | "update" | "delete"; target?: string; threadTs?: string; draftId?: string; text?: string }) {
    const creds = this.creds(input.workspace);
    if (!creds.token.startsWith("xoxc-")) throw new Error("Slack drafts need the owner's personal Slack sign-in, not a bot or app token. The owner can connect Slack in Settings → Integrations");
    const pad = (ts: string) => (ts.includes(".") ? `${ts.split(".")[0]}.${ts.split(".")[1]!.padEnd(7, "0")}` : ts);
    const find = async (id: string) => {
      const draft = (await this.rawDrafts(creds, false)).filter((d) => d.id === id).sort((a, b) => Number(!!b.last_updated_ts) - Number(!!a.last_updated_ts))[0];
      if (!draft) throw new Error(`Slack draft ${id} not found`);
      return draft;
    };
    if (input.action === "delete") {
      if (!input.draftId) throw new Error("draftId is required");
      const draft = await find(input.draftId);
      const ts = str(draft.last_updated_ts);
      if (!ts) throw new Error(`Slack draft ${input.draftId} has no last_updated_ts`);
      await this.call(creds, "drafts.delete", { draft_id: input.draftId, client_last_updated_ts: pad(ts) });
      return { workspace: this.label(creds), ok: true, action: "delete", draftId: input.draftId };
    }
    if (!input.text?.trim()) throw new Error("text is required");
    let channel: string;
    let threadTs = input.threadTs;
    let existing: Raw | undefined;
    if (input.action === "update") {
      if (!input.draftId) throw new Error("draftId is required");
      existing = await find(input.draftId);
    }
    if (input.target) {
      const target = parseSlackTarget(input.target);
      channel = await this.channelFor(creds, target);
      threadTs ??= target.kind === "message" ? target.threadTs ?? target.ts : undefined;
    } else if (existing) {
      const dest = records(existing.destinations)[0] ?? {};
      channel = str(dest.channel_id) ?? "";
      threadTs ??= str(dest.thread_ts);
      if (!channel) throw new Error("The draft has no destination; pass target");
    } else {
      throw new Error("target is required");
    }
    const body = {
      blocks: textToRichTextBlocks(input.text),
      destinations: [{ channel_id: channel, ...(threadTs ? { thread_ts: threadTs, broadcast: false } : {}) }],
      client_msg_id: crypto.randomUUID(),
      file_ids: [],
    };
    const res = input.action === "create"
      ? await this.call(creds, "drafts.create", { ...body, is_from_composer: true })
      : await this.call(creds, "drafts.update", { ...body, draft_id: input.draftId, client_last_updated_ts: pad(str(existing?.last_updated_ts) ?? "") });
    const draft = isRecord(res.draft) ? res.draft : {};
    return compactJson({ workspace: this.label(creds), ok: true, action: input.action, draftId: str(draft.id) ?? input.draftId, channel, threadTs });
  }

  /* ------------------------------ scheduled messages ------------------------------ */

  async listScheduled(input: { workspace?: string; channel?: string; limit?: number } = {}) {
    const creds = this.creds(input.workspace);
    const channel = input.channel ? await this.channelFor(creds, parseSlackTarget(input.channel)) : undefined;
    const res = await this.call(creds, "chat.scheduledMessages.list", { channel, limit: input.limit ?? 50 });
    return {
      workspace: this.label(creds),
      scheduled: records(res.scheduled_messages).map((m) => compactJson({
        id: str(m.id),
        channel: str(m.channel_id),
        postAt: num(m.post_at) ? new Date(Number(m.post_at) * 1000).toISOString() : undefined,
        text: str(m.text),
      })),
    };
  }

  async cancelScheduled(input: { workspace?: string; channel: string; scheduledMessageId: string }) {
    const creds = this.creds(input.workspace);
    const channel = await this.channelFor(creds, parseSlackTarget(input.channel));
    await this.call(creds, "chat.deleteScheduledMessage", { channel, scheduled_message_id: input.scheduledMessageId });
    return { workspace: this.label(creds), ok: true, channel, scheduledMessageId: input.scheduledMessageId };
  }

  /* ------------------------------ channels (admin) ------------------------------ */

  async manageChannel(input: { workspace?: string; action: "create" | "invite"; name?: string; isPrivate?: boolean; channel?: string; users?: string[] }) {
    const creds = this.creds(input.workspace);
    let channel: string;
    let name: string | undefined;
    if (input.action === "create") {
      name = input.name?.trim().replace(/^#/, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 80);
      if (!name) throw new Error("name is required");
      const res = await this.call(creds, "conversations.create", { name, is_private: !!input.isPrivate });
      channel = isRecord(res.channel) ? str(res.channel.id) ?? "" : "";
      if (!channel) throw new Error("Slack did not return the new channel");
      this.channels.clear();
    } else {
      if (!input.channel) throw new Error("channel is required");
      channel = await this.channelFor(creds, parseSlackTarget(input.channel));
    }
    let invited: string[] = [];
    if (input.users?.length) {
      for (const u of input.users) invited.push(await this.resolveUserId(creds, u));
      await this.call(creds, "conversations.invite", { channel, users: invited.join(",") });
    } else if (input.action === "invite") {
      throw new Error("users is required");
    }
    return compactJson({ workspace: this.label(creds), ok: true, action: input.action, channel, name, invited });
  }

  /* ------------------------------ canvases ------------------------------ */

  async readCanvas(input: { workspace?: string; canvas: string; maxChars?: number }) {
    const creds = this.creds(input.workspace);
    const id = parseSlackCanvasId(input.canvas);
    const res = await this.call(creds, "files.info", { file: id });
    const file = isRecord(res.file) ? res.file : undefined;
    if (!file) throw new Error(`Slack canvas ${id} not found`);
    const url = str(file.url_private_download) ?? str(file.url_private);
    if (!url) throw new Error("This canvas has no downloadable content");
    const { bytes } = await this.fetchAuthed(creds, url, 5 * 1024 * 1024);
    const markdown = htmlToMarkdown(new TextDecoder().decode(bytes));
    const max = input.maxChars ?? 20_000;
    return compactJson({
      workspace: this.label(creds),
      canvas: { id, title: str(file.title) ?? str(file.name), markdown: markdown.length > max ? `${markdown.slice(0, max)}\n…` : markdown, truncated: markdown.length > max || undefined },
    });
  }

  async writeCanvas(input: {
    workspace?: string; action: "create" | "edit"; title?: string; markdown?: string; canvas?: string;
    operation?: "insert_at_end" | "insert_at_start" | "insert_after" | "insert_before" | "replace" | "delete" | "rename"; sectionId?: string; channel?: string;
  }) {
    const creds = this.creds(input.workspace);
    const browser = creds.token.startsWith("xoxc-");
    if (input.action === "create") {
      const markdown = input.markdown ?? "";
      if (input.channel) {
        if (browser) throw new Error("Channel canvases need a Slack app token with canvases:write; the browser session can create standalone canvases only");
        const channel = await this.channelFor(creds, parseSlackTarget(input.channel));
        const res = await this.call(creds, "conversations.canvases.create", { channel_id: channel, document_content: { type: "markdown", markdown }, title: input.title });
        return compactJson({ workspace: this.label(creds), ok: true, canvasId: str(res.canvas_id), channel });
      }
      if (browser) {
        const res = await this.call(creds, "files.createCanvas", { title: input.title?.trim() || "Untitled", markdown, loosenValidation: true }, { multipart: true });
        return compactJson({ workspace: this.label(creds), ok: true, canvasId: str(res.file_id) ?? str(res.canvas_id) });
      }
      const res = await this.call(creds, "canvases.create", { title: input.title, document_content: { type: "markdown", markdown } });
      return compactJson({ workspace: this.label(creds), ok: true, canvasId: str(res.canvas_id) });
    }
    if (!input.canvas) throw new Error("canvas is required");
    const id = parseSlackCanvasId(input.canvas);
    const operation = input.operation ?? "insert_at_end";
    const change: Raw = { operation };
    if (input.sectionId) change.section_id = input.sectionId;
    if (operation === "rename") {
      if (!input.title) throw new Error("title is required to rename");
      change.title_content = { type: "markdown", markdown: input.title };
    } else if (operation !== "delete") {
      if (input.markdown === undefined) throw new Error("markdown is required");
      change.document_content = { type: "markdown", markdown: input.markdown };
    }
    if ((operation === "insert_after" || operation === "insert_before" || operation === "delete") && !input.sectionId) {
      throw new Error(`sectionId is required for ${operation}`);
    }
    await this.call(creds, "canvases.edit", { canvas_id: id, changes: [change] });
    return { workspace: this.label(creds), ok: true, canvasId: id, operation };
  }
}

function displayName(u: Raw): string | undefined {
  const profile = isRecord(u.profile) ? u.profile : {};
  return str(profile.display_name) ?? str(u.real_name) ?? str(profile.real_name) ?? str(u.name);
}

function compactUser(u: Raw) {
  const profile = isRecord(u.profile) ? u.profile : {};
  return compactJson({
    id: str(u.id),
    handle: str(u.name),
    name: displayName(u),
    realName: str(u.real_name) ?? str(profile.real_name),
    title: str(profile.title),
    email: str(profile.email),
    tz: str(u.tz),
    bot: u.is_bot === true || undefined,
    deleted: u.deleted === true || undefined,
  });
}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error(`Slack file is too large (limit ${Math.round(maxBytes / 1024 / 1024)} MB)`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`Slack file is too large (limit ${Math.round(maxBytes / 1024 / 1024)} MB)`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

export const slackFilesDir = (dataDir: string) => join(dataDir, "slack-files");
