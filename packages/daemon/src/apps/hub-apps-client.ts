import { HelmError } from "@helm/core";
import {
  HUB_IMAGE_BLOB_PATH_RE,
  HubAppDetailWireSchema,
  HubAppIdSchema,
  HubAppPartRecallSchema,
  HubAppRecalledErrorSchema,
  HubAppReleaseWireSchema,
  HubApprovalItemSchema,
  HubAppsCatalogueWireSchema,
  MAX_APPROVAL_IMAGE_BYTES,
  detectSafeImageMime,
  looksTechnicalError,
  SetupItemKindSchema,
  sha256Hex,
  toPlainError,
  type AppDoc,
  type HubAppDetailWire,
  type HubAppId,
  type HubAppPartRecall,
  type HubAppReleaseWire,
  type HubApprovalItem,
  type HubCatalogueApp,
  type HubRecalledApp,
  type HubUserRole,
  type SetupItemKind,
} from "@helm/protocol";
import { z } from "zod";
import { redactSecrets } from "../hub/client";

/**
 * Typed HTTP client for Helm Hub's Apps Catalogue, Releases, Company Setup,
 * and Approvals endpoints.
 *
 * Uses `ETag` / `If-None-Match` on mutable listing/latest endpoints and caches
 * immutable numbered releases in memory so polling stays cheap and deterministic.
 * Never uses `git` on user pods.
 *
 * All app & recall responses are parsed strictly with the shared schemas from
 * `@helm/protocol` — no `??` field guessing, and malformed answers fail loudly.
 */

export type HubAppRecallSpec = HubAppPartRecall;
export const HubAppRecallSpecSchema = HubAppPartRecallSchema;
export type HubAppReleasePayload = HubAppReleaseWire;
export const HubAppReleasePayloadSchema = HubAppReleaseWireSchema;
export type HubAppDetailResponse = HubAppDetailWire;
export const HubAppDetailResponseSchema = HubAppDetailWireSchema;

export class HubAppRecalledClientError extends HelmError {
  constructor(readonly recall: HubRecalledApp, message?: string) {
    super("forbidden", message || `An admin turned this off: ${recall.reason || "Removed by your company."}`);
  }
}

export const HubAppShareResponseSchema = z.object({
  hubAppId: HubAppIdSchema,
  release: z.number().int().nonnegative(),
  state: z.enum(["waiting", "live"]),
  message: z.string(),
  hash: z.string().optional(),
});
export type HubAppShareResponse = z.infer<typeof HubAppShareResponseSchema>;

export const HubSetupItemSpecSchema = z.object({
  kind: SetupItemKindSchema,
  itemId: z.string().min(1),
  label: z.string().optional(),
  who: z.enum(["everybody", "role"]).default("everybody"),
  role: z.string().optional(),
  must: z.boolean().default(false),
  locked: z.array(z.string()).default([]),
  data: z.unknown(),
});
export type HubSetupItemSpec = z.infer<typeof HubSetupItemSpecSchema>;

export const HubSetupRecallSpecSchema = z.object({
  kind: SetupItemKindSchema,
  itemId: z.string().min(1),
  reason: z.string().default("Removed by your company."),
});
export type HubSetupRecallSpec = z.infer<typeof HubSetupRecallSpecSchema>;

export const HubSetupReleasePayloadSchema = z.object({
  release: z.number().int().nonnegative(),
  latestRelease: z.number().int().nonnegative().optional(),
  at: z.string().default(""),
  author: z.string().default(""),
  words: z.string().default(""),
  role: z.string().nullable().optional(),
  companyName: z.string().optional(),
  companyIcon: z.string().optional(),
  items: z.array(HubSetupItemSpecSchema).default([]),
  recalls: z.array(HubSetupRecallSpecSchema).default([]),
});
export type HubSetupReleasePayload = z.infer<typeof HubSetupReleasePayloadSchema>;

export const HubSetupReleaseSummarySchema = z.object({
  number: z.number().int().nonnegative(),
  at: z.string(),
  author: z.string(),
  words: z.string(),
  itemCount: z.number().int().nonnegative(),
});
export type HubSetupReleaseSummary = z.infer<typeof HubSetupReleaseSummarySchema>;

export function normalizeHubRole(raw: unknown): HubUserRole | null {
  if (raw === "admin") return "admin";
  if (raw === "editor") return "editor";
  if (raw === "person" || raw === "member") return "person";
  return null;
}

export interface HubConnectionSource {
  getActiveConnection(): { url: string; apiKey: string } | undefined;
  readonly identity?: {
    role?: string;
    userId?: string;
    email?: string;
    name?: string;
    companyName?: string;
    companyIcon?: string;
  } | null;
  readonly lastContactAt?: string | null;
  deviceId?(): string;
  /** Optional callback when Hub rejects the key with 401 + `{ code, error }`. */
  onAuthRefused?(message: string): void;
}

interface EtagEntry {
  etag: string;
  body: unknown;
}

const MAX_CACHE_ENTRIES = 256;
const DEFAULT_TIMEOUT_MS = 15_000;

function trimCache<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

function refusalMessage(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: unknown; code?: unknown };
    if (typeof parsed.code === "string" && typeof parsed.error === "string") {
      return parsed.error.slice(0, 300);
    }
  } catch {
    // not JSON
  }
  return undefined;
}

function mapHttpError(status: number, body: string, lastContactAt?: string | null): HelmError {
  const refused = status === 401 ? refusalMessage(body) : undefined;
  if (refused) return new HelmError("forbidden", refused);
  if (status === 403) {
    try {
      const parsed = HubAppRecalledErrorSchema.safeParse(JSON.parse(body));
      if (parsed.success) {
        return new HubAppRecalledClientError(parsed.data.recall, parsed.data.error);
      }
    } catch {
      // fall through to generic 403 handling
    }
  }
  let detail = "";
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    const msg = typeof parsed.error === "string" ? parsed.error : typeof parsed.message === "string" ? parsed.message : "";
    if (msg) detail = redactSecrets(msg.slice(0, 300));
  } catch {
    detail = redactSecrets(body.slice(0, 200).trim());
  }
  const plainDetail = detail && !looksTechnicalError(detail) ? detail : "";
  if (status === 400 || status === 422) return new HelmError("bad_request", plainDetail || "Your company's server could not accept that change.");
  if (status === 401 || status === 403) return new HelmError("forbidden", plainDetail || "You do not have permission for this in your company.");
  if (status === 404) return new HelmError("not_found", plainDetail || "Not found on your company's server.");
  if (status === 409) return new HelmError("conflict", plainDetail || "Someone else updated this first. Try again.");
  // 502/503/504 and other server-unavailable statuses always use the canonical company-server-down wording.
  if (status >= 500) {
    return new HelmError("unavailable", toPlainError(detail || `HTTP ${status}`, { isHub: true, kind: "server_away", lastContactAt }).message);
  }
  return new HelmError("unavailable", plainDetail || toPlainError(detail || `HTTP ${status}`, { isHub: true, lastContactAt }).message);
}

export class HubAppsClient {
  private readonly fetchImpl: typeof fetch;
  private readonly etagCache = new Map<string, EtagEntry>();
  private readonly immutableCache = new Map<string, unknown>();
  private lastOkAt: string | null = null;

  constructor(
    private readonly hub: HubConnectionSource,
    opts: { fetch?: typeof fetch } = {},
  ) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  get active(): { url: string; apiKey: string } | undefined {
    return this.hub.getActiveConnection();
  }

  get lastContactAt(): string | null {
    return this.lastOkAt ?? this.hub.lastContactAt ?? null;
  }

  get role(): HubUserRole | null {
    return normalizeHubRole(this.hub.identity?.role);
  }

  get companyName(): string | undefined {
    const n = this.hub.identity?.companyName?.trim();
    return n || undefined;
  }

  get companyIcon(): string | undefined {
    const i = this.hub.identity?.companyIcon?.trim();
    return i || undefined;
  }

  clearCaches(): void {
    this.etagCache.clear();
    this.immutableCache.clear();
  }

  private requireConn(): { url: string; apiKey: string } {
    const conn = this.hub.getActiveConnection();
    if (!conn) throw new HelmError("unavailable", "Connect to your company first.");
    return conn;
  }

  private async requestJson<T>(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      signal?: AbortSignal;
      useEtag?: boolean;
      immutable?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const conn = this.requireConn();
    const method = opts.method ?? "GET";
    const cacheKey = `${conn.url}|${path}`;

    if (method === "GET" && opts.immutable && this.immutableCache.has(cacheKey)) {
      return structuredClone(this.immutableCache.get(cacheKey)) as T;
    }

    const cachedEtag = method === "GET" && opts.useEtag ? this.etagCache.get(cacheKey) : undefined;
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

    const headers: Record<string, string> = {
      authorization: `Bearer ${conn.apiKey}`,
      accept: "application/json",
    };
    if (cachedEtag) headers["if-none-match"] = cachedEtag.etag;
    if (opts.body !== undefined) headers["content-type"] = "application/json";

    let res: Response;
    try {
      res = await this.fetchImpl(`${conn.url}${path}`, {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal,
      });
    } catch (e) {
      if (opts.signal?.aborted) throw new HelmError("unavailable", "Cancelled.");
      const plain = toPlainError(e, { isHub: true, kind: "server_away", lastContactAt: this.lastContactAt });
      throw new HelmError("unavailable", plain.message);
    }

    if (res.status === 304 && cachedEtag) {
      this.lastOkAt = new Date().toISOString();
      return structuredClone(cachedEtag.body) as T;
    }

    const text = await res.text().catch(() => "");
    if (!res.ok) {
      if (res.status === 401) {
        const refused = refusalMessage(text);
        if (refused) this.hub.onAuthRefused?.(refused);
      }
      throw mapHttpError(res.status, text, this.lastContactAt);
    }

    this.lastOkAt = new Date().toISOString();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new HelmError("unavailable", "Your company's server sent an unreadable answer.");
    }

    if (method === "GET") {
      if (opts.immutable) {
        this.immutableCache.set(cacheKey, structuredClone(parsed));
        trimCache(this.immutableCache, MAX_CACHE_ENTRIES);
      } else if (opts.useEtag) {
        const etag = res.headers.get("etag");
        if (etag) {
          this.etagCache.set(cacheKey, { etag, body: structuredClone(parsed) });
          trimCache(this.etagCache, MAX_CACHE_ENTRIES);
        }
      }
    }

    return parsed as T;
  }

  /* ------------------------------ Catalogue & Apps ------------------------------ */

  async listCatalogue(signal?: AbortSignal): Promise<{
    items: HubCatalogueApp[];
    role: HubUserRole | null;
    recalls: HubRecalledApp[];
  }> {
    const raw = await this.requestJson<unknown>("/api/apps", { useEtag: true, signal });
    const parsed = HubAppsCatalogueWireSchema.safeParse(raw);
    if (!parsed.success) {
      throw new HelmError(
        "unavailable",
        "Your company Hub returned an unreadable apps catalogue response.",
      );
    }
    return {
      items: parsed.data.items,
      role: normalizeHubRole(parsed.data.role) ?? this.role,
      recalls: parsed.data.recalls,
    };
  }

  async getAppDetail(hubAppId: HubAppId, signal?: AbortSignal): Promise<HubAppDetailResponse> {
    let raw: unknown;
    try {
      raw = await this.requestJson<unknown>(`/api/apps/${encodeURIComponent(hubAppId)}`, { useEtag: true, signal });
    } catch (e) {
      if (e instanceof HubAppRecalledClientError) {
        return {
          hubAppId: e.recall.hubAppId,
          name: e.recall.name,
          about: "",
          icon: "",
          ownerName: "Company",
          state: "recalled",
          recalled: true,
          stateReason: e.recall.reason,
          release: 0,
          audience: "opt_in",
          latestCommit: null,
          latestHash: null,
          locks: [],
          recalls: [],
          updatedAt: e.recall.at,
        };
      }
      throw e;
    }
    const parsed = HubAppDetailWireSchema.safeParse(raw);
    if (!parsed.success) {
      throw new HelmError(
        "unavailable",
        `Your company Hub returned an unreadable response for app "${hubAppId}".`,
      );
    }
    return parsed.data;
  }

  async getAppRelease(hubAppId: HubAppId, release: number, signal?: AbortSignal): Promise<HubAppReleasePayload> {
    const raw = await this.requestJson<unknown>(
      `/api/apps/${encodeURIComponent(hubAppId)}/releases/${release}`,
      { immutable: true, signal },
    );
    const parsed = HubAppReleaseWireSchema.safeParse(raw);
    if (!parsed.success) {
      throw new HelmError(
        "unavailable",
        `Your company Hub returned an unreadable release for app "${hubAppId}".`,
      );
    }
    return parsed.data;
  }

  async shareApp(
    input: {
      hubAppId?: HubAppId;
      requestId?: string;
      name: string;
      about: string;
      icon: string;
      audience: "everybody" | "opt_in";
      words?: string;
      doc: AppDoc;
      screenshots?: string[];
    },
    signal?: AbortSignal,
  ): Promise<HubAppShareResponse> {
    const raw = await this.requestJson<unknown>("/api/apps/share", {
      method: "POST",
      body: input,
      signal,
    });
    return HubAppShareResponseSchema.parse(raw);
  }

  async recordInstall(hubAppId: HubAppId, release: number, signal?: AbortSignal): Promise<boolean> {
    try {
      const requestId = `inst_${sha256Hex(`${hubAppId}|${release}`).slice(0, 20)}`;
      await this.requestJson(`/api/apps/${encodeURIComponent(hubAppId)}/install`, {
        method: "POST",
        body: { release, requestId },
        signal,
        timeoutMs: 5_000,
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Report this computer's full set of installed company apps to Hub at sync time. */
  async syncInstalls(
    installed: readonly { hubAppId: HubAppId; release: number }[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      await this.requestJson("/api/apps/sync-installs", {
        method: "POST",
        body: { installed },
        signal,
        timeoutMs: 5_000,
      });
      return true;
    } catch {
      return false;
    }
  }

  /* ------------------------------ Company Setup ------------------------------ */

  private normalizeSetupPayload(raw: unknown): HubSetupReleasePayload {
    const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const rawItems = Array.isArray(obj.items) ? obj.items : [];
    const items = rawItems.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const item = entry as Record<string, unknown>;
      const whoObj = item.who && typeof item.who === "object" ? (item.who as { role?: unknown }) : null;
      const who = whoObj && typeof whoObj.role === "string" ? "role" : item.who === "role" ? "role" : "everybody";
      const role = who === "role" ? (typeof whoObj?.role === "string" ? whoObj.role : typeof item.role === "string" ? item.role : undefined) : undefined;
      return {
        kind: item.kind,
        itemId: item.itemId ?? item.id,
        ...(typeof item.label === "string" ? { label: item.label } : {}),
        who,
        ...(role ? { role } : {}),
        must: Boolean(item.must),
        locked: Array.isArray(item.locked) ? item.locked : [],
        data: item.data,
      };
    });
    return HubSetupReleasePayloadSchema.parse({
      ...obj,
      at: typeof obj.at === "string" ? obj.at : "",
      author: typeof obj.author === "string" ? obj.author : typeof obj.authorName === "string" ? obj.authorName : "",
      words: typeof obj.words === "string" ? obj.words : "",
      items,
    });
  }

  async getLatestSetup(signal?: AbortSignal): Promise<HubSetupReleasePayload | null> {
    try {
      const raw = await this.requestJson<unknown>("/api/setup", { useEtag: true, signal });
      if (!raw || (typeof raw === "object" && (raw as { setup?: unknown }).setup === null)) return null;
      const body = typeof raw === "object" && raw !== null && "setup" in raw && (raw as { setup?: unknown }).setup
        ? (raw as { setup: unknown }).setup
        : raw;
      const payload = this.normalizeSetupPayload(body);
      if (payload.release === 0 && payload.items.length === 0 && !payload.companyName && !payload.companyIcon) return null;
      return payload;
    } catch (e) {
      if (e instanceof HelmError && e.code === "not_found") return null;
      throw e;
    }
  }

  async getSetupRelease(release: number, signal?: AbortSignal): Promise<HubSetupReleasePayload> {
    const raw = await this.requestJson<unknown>(`/api/setup/releases/${release}`, { immutable: true, signal });
    const body = typeof raw === "object" && raw !== null && "setup" in raw && (raw as { setup?: unknown }).setup
      ? (raw as { setup: unknown }).setup
      : raw;
    return this.normalizeSetupPayload(body);
  }

  async listSetupReleases(limit = 25, signal?: AbortSignal): Promise<HubSetupReleaseSummary[]> {
    const raw = await this.requestJson<{ releases?: unknown }>(`/api/setup/releases?limit=${encodeURIComponent(String(limit))}`, {
      useEtag: true,
      signal,
    });
    const list = Array.isArray(raw.releases) ? raw.releases : [];
    return list.flatMap((entry) => {
      if (entry && typeof entry === "object") {
        const obj = entry as Record<string, unknown>;
        const parsed = HubSetupReleaseSummarySchema.safeParse({
          ...obj,
          author: obj.author ?? obj.authorName ?? "",
        });
        return parsed.success ? [parsed.data] : [];
      }
      return [];
    });
  }

  async giveSetupItem(
    input: {
      kind: SetupItemKind;
      itemId: string;
      label: string;
      item: unknown;
      who: "everybody" | "role";
      role?: string;
      must: boolean;
      locked: string[];
      requestId?: string;
      words?: string;
    },
    signal?: AbortSignal,
  ): Promise<{ release: number; words: string }> {
    const whoWire = input.who === "role"
      ? { role: (input.role === "admin" || input.role === "editor" || input.role === "person" ? input.role : "editor") }
      : "everybody";
    const dataWire: Record<string, unknown> =
      input.item && typeof input.item === "object" && !Array.isArray(input.item)
        ? (input.item as Record<string, unknown>)
        : { value: input.item };
    const raw = await this.requestJson<{ release: number; words?: string }>("/api/setup/give", {
      method: "POST",
      body: {
        kind: input.kind,
        id: input.itemId,
        label: input.label,
        who: whoWire,
        must: input.must,
        locked: input.locked,
        data: dataWire,
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.words ? { words: input.words } : {}),
      },
      signal,
    });
    const parsed = z.object({ release: z.number().int().nonnegative(), words: z.string().default("") }).parse(raw);
    return parsed;
  }

  /* ------------------------------ Approvals ------------------------------ */

  private async hydrateAuthenticatedImage(src: string, signal?: AbortSignal): Promise<string | null> {
    if (!HUB_IMAGE_BLOB_PATH_RE.test(src)) return src;
    const conn = this.hub.getActiveConnection();
    if (!conn) return null;
    try {
      const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
      const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await this.fetchImpl(`${conn.url}${src}`, {
        method: "GET",
        headers: { authorization: `Bearer ${conn.apiKey}` },
        signal: reqSignal,
      });
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_APPROVAL_IMAGE_BYTES) return null;
      const mime = detectSafeImageMime(bytes);
      if (!mime) return null;
      return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
    } catch {
      return null;
    }
  }

  async listApprovals(signal?: AbortSignal): Promise<HubApprovalItem[]> {
    const raw = await this.requestJson<{ items?: unknown }>("/api/approvals", { signal });
    const list = Array.isArray(raw.items) ? raw.items : [];
    const parsedItems = list.flatMap((entry) => {
      const parsed = HubApprovalItemSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
    return Promise.all(
      parsedItems.map(async (item) => {
        if (!item.screenshots.some((s) => HUB_IMAGE_BLOB_PATH_RE.test(s))) return item;
        const resolved = await Promise.all(item.screenshots.map((s) => this.hydrateAuthenticatedImage(s, signal)));
        return { ...item, screenshots: resolved.filter((s): s is string => Boolean(s)) };
      }),
    );
  }

  async decideApproval(
    input: { id: string; approve: boolean; word?: string; trustAuthor?: boolean; requestId?: string },
    signal?: AbortSignal,
  ): Promise<{ ok: true; state: "live" | "rejected" }> {
    const raw = await this.requestJson<{ ok?: boolean; state?: unknown }>(
      `/api/approvals/${encodeURIComponent(input.id)}/decide`,
      {
        method: "POST",
        body: {
          approve: input.approve,
          ...(input.word ? { word: input.word } : {}),
          ...(input.trustAuthor !== undefined ? { trustAuthor: input.trustAuthor } : {}),
          ...(input.requestId ? { requestId: input.requestId } : {}),
        },
        signal,
      },
    );
    const parsed = z.object({ state: z.enum(["live", "rejected"]) }).parse(raw);
    return { ok: true, state: parsed.state };
  }
}
