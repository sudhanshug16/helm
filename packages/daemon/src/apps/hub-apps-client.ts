import { HelmError } from "@helm/core";
import {
  AppDocSchema,
  HubAppIdSchema,
  HubApprovalItemSchema,
  HubCatalogueAppSchema,
  SetupItemKindSchema,
  type AppDoc,
  type HubAppId,
  type HubApprovalItem,
  type HubCatalogueApp,
  type HubUserRole,
  type SetupItemKind,
} from "@helm/protocol";
import { z } from "zod";
import { redactSecrets } from "../hub/client";
import { errorMessage } from "../util/log";

/**
 * Typed HTTP client for Helm Hub's Apps Catalogue, Releases, Company Setup,
 * and Approvals endpoints.
 *
 * Uses `ETag` / `If-None-Match` on mutable listing/latest endpoints and caches
 * immutable numbered releases in memory so polling stays cheap and deterministic.
 * Never uses `git` on user pods.
 */

export const HubAppRecallSpecSchema = z.object({
  targetId: z.string().min(1),
  kind: z.enum(["app", "page", "component", "action"]).default("component"),
  mode: z.enum(["remove", "replace"]).default("remove"),
  replacementId: z.string().min(1).optional(),
  reason: z.string().default("Removed by your company."),
});
export type HubAppRecallSpec = z.infer<typeof HubAppRecallSpecSchema>;

export const HubAppReleasePayloadSchema = z.object({
  hubAppId: HubAppIdSchema,
  number: z.number().int().nonnegative(),
  hash: z.string().min(1),
  words: z.string().default(""),
  author: z.string().default(""),
  approvedBy: z.string().nullable().optional(),
  at: z.string().default(""),
  state: z.enum(["waiting", "live", "withdrawn", "recalled"]).default("live"),
  doc: AppDocSchema.optional(),
  locks: z.array(z.string()).default([]),
  recalls: z.array(HubAppRecallSpecSchema).default([]),
  withdrawnReason: z.string().optional(),
  recallReason: z.string().optional(),
});
export type HubAppReleasePayload = z.infer<typeof HubAppReleasePayloadSchema>;

export const HubAppDetailResponseSchema = z.object({
  app: HubCatalogueAppSchema.extend({
    state: z.enum(["waiting", "live", "withdrawn", "recalled"]),
    withdrawnReason: z.string().optional(),
    recallReason: z.string().optional(),
    activeRecalls: z.array(HubAppRecallSpecSchema).optional(),
  }),
  latestRelease: HubAppReleasePayloadSchema.optional(),
});
export type HubAppDetailResponse = z.infer<typeof HubAppDetailResponseSchema>;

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

function mapHttpError(status: number, body: string, path: string): HelmError {
  const refused = status === 401 ? refusalMessage(body) : undefined;
  if (refused) return new HelmError("forbidden", refused);
  let detail = "";
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    const msg = typeof parsed.error === "string" ? parsed.error : typeof parsed.message === "string" ? parsed.message : "";
    if (msg) detail = redactSecrets(msg.slice(0, 300));
  } catch {
    detail = redactSecrets(body.slice(0, 200).trim());
  }
  if (status === 400 || status === 422) return new HelmError("bad_request", detail || "Your company Hub could not accept that change.");
  if (status === 401 || status === 403) return new HelmError("forbidden", detail || "You do not have permission for this on your company Hub.");
  if (status === 404) return new HelmError("not_found", detail || `Not found on your company Hub (${path}).`);
  if (status === 409) return new HelmError("conflict", detail || "Someone else updated this first. Try again.");
  return new HelmError("unavailable", detail || "Your company Hub could not be reached right now.");
}

export class HubAppsClient {
  private readonly fetchImpl: typeof fetch;
  private readonly etagCache = new Map<string, EtagEntry>();
  private readonly immutableCache = new Map<string, unknown>();

  constructor(
    private readonly hub: HubConnectionSource,
    opts: { fetch?: typeof fetch } = {},
  ) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  get active(): { url: string; apiKey: string } | undefined {
    return this.hub.getActiveConnection();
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
    if (!conn) throw new HelmError("unavailable", "Connect to your company Hub first.");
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
      throw new HelmError("unavailable", `Could not reach your company Hub right now (${redactSecrets(errorMessage(e))}).`);
    }

    if (res.status === 304 && cachedEtag) {
      return structuredClone(cachedEtag.body) as T;
    }

    const text = await res.text().catch(() => "");
    if (!res.ok) {
      if (res.status === 401) {
        const refused = refusalMessage(text);
        if (refused) this.hub.onAuthRefused?.(refused);
      }
      throw mapHttpError(res.status, text, path);
    }

    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new HelmError("unavailable", "Your company Hub sent an unreadable answer.");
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
    recalledApps: { appId: string; name: string; reason: string; updatedAt: string }[];
  }> {
    const raw = await this.requestJson<{ items?: unknown; role?: unknown; recalls?: unknown }>("/api/apps", { useEtag: true, signal });
    const list = Array.isArray(raw.items) ? raw.items : [];
    const items: HubCatalogueApp[] = [];
    for (const entry of list) {
      const parsed = HubCatalogueAppSchema.safeParse(entry);
      if (parsed.success) items.push(parsed.data);
    }
    const rawRecalls = Array.isArray(raw.recalls) ? raw.recalls : [];
    const recalledApps: { appId: string; name: string; reason: string; updatedAt: string }[] = [];
    for (const r of rawRecalls) {
      if (r && typeof r === "object" && typeof (r as { appId?: unknown }).appId === "string") {
        const rec = r as { appId: string; name?: unknown; reason?: unknown; updatedAt?: unknown };
        recalledApps.push({
          appId: rec.appId,
          name: typeof rec.name === "string" ? rec.name : rec.appId,
          reason: typeof rec.reason === "string" ? rec.reason : "Removed by your company.",
          updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : "",
        });
      }
    }
    return {
      items,
      role: normalizeHubRole(raw.role) ?? this.role,
      recalledApps,
    };
  }

  private normalizeRecallSpecs(raw: unknown): unknown[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const obj = entry as Record<string, unknown>;
      return {
        targetId: obj.targetId,
        kind: obj.kind ?? (typeof obj.targetId === "string" && obj.targetId.startsWith("pg_") ? "page" : "component"),
        mode: obj.mode ?? "remove",
        ...(obj.replacementId ? { replacementId: obj.replacementId } : {}),
        reason: typeof obj.reason === "string" && obj.reason ? obj.reason : "Removed by your company.",
      };
    });
  }

  private normalizeAppRelease(raw: unknown): HubAppReleasePayload {
    const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const recalled = obj.recalled === true || obj.state === "recalled";
    const state = recalled ? "recalled" : (obj.state ?? "live");
    const stateReason = typeof obj.stateReason === "string" && obj.stateReason ? obj.stateReason : undefined;
    return HubAppReleasePayloadSchema.parse({
      ...obj,
      number: obj.number ?? obj.release,
      author: obj.author ?? obj.authorName ?? "",
      state,
      recalls: this.normalizeRecallSpecs(obj.recalls),
      ...(recalled ? { recallReason: obj.recallReason ?? stateReason } : {}),
      ...(!recalled && state === "withdrawn" ? { withdrawnReason: obj.withdrawnReason ?? stateReason } : {}),
    });
  }

  async getAppDetail(hubAppId: HubAppId, signal?: AbortSignal): Promise<HubAppDetailResponse> {
    const raw = await this.requestJson<unknown>(`/api/apps/${encodeURIComponent(hubAppId)}`, { useEtag: true, signal });
    if (raw && typeof raw === "object" && "app" in raw) {
      const wrapped = raw as { app: Record<string, unknown>; latestRelease?: unknown };
      return HubAppDetailResponseSchema.parse({
        app: wrapped.app,
        ...(wrapped.latestRelease ? { latestRelease: this.normalizeAppRelease(wrapped.latestRelease) } : {}),
      });
    }
    const flat = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const recalled = flat.recalled === true || flat.state === "recalled";
    const state = recalled ? "recalled" : (flat.state ?? "live");
    const stateReason = typeof flat.stateReason === "string" && flat.stateReason ? flat.stateReason : undefined;
    const activeRecalls = this.normalizeRecallSpecs(flat.activeRecalls ?? flat.recalls);
    return HubAppDetailResponseSchema.parse({
      app: {
        hubAppId: flat.hubAppId,
        name: flat.name,
        about: flat.about ?? "",
        icon: flat.icon ?? "",
        ownerName: flat.ownerName ?? "Company",
        state,
        release: flat.release ?? 0,
        audience: flat.audience ?? "opt_in",
        ...(flat.installedRelease !== undefined ? { installedRelease: flat.installedRelease } : {}),
        updatedAt: flat.updatedAt ?? "",
        ...(recalled ? { recallReason: flat.recallReason ?? stateReason } : {}),
        ...(!recalled && state === "withdrawn" ? { withdrawnReason: flat.withdrawnReason ?? stateReason } : {}),
        ...(activeRecalls.length > 0 ? { activeRecalls } : {}),
      },
      ...(typeof flat.latestHash === "string" && flat.latestHash
        ? {
            latestRelease: this.normalizeAppRelease({
              hubAppId: flat.hubAppId,
              number: flat.release ?? 0,
              hash: flat.latestHash,
              words: "",
              author: flat.ownerName ?? "",
              at: flat.updatedAt ?? "",
              state,
              recalled,
              stateReason,
              locks: Array.isArray(flat.locks) ? flat.locks : [],
              recalls: flat.recalls ?? [],
            }),
          }
        : {}),
    });
  }

  async getAppRelease(hubAppId: HubAppId, release: number, signal?: AbortSignal): Promise<HubAppReleasePayload> {
    const raw = await this.requestJson<unknown>(
      `/api/apps/${encodeURIComponent(hubAppId)}/releases/${release}`,
      { immutable: true, signal },
    );
    return this.normalizeAppRelease(raw);
  }

  async shareApp(
    input: {
      hubAppId?: HubAppId;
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
      await this.requestJson(`/api/apps/${encodeURIComponent(hubAppId)}/install`, {
        method: "POST",
        body: { release },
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
        ...(input.words ? { words: input.words } : {}),
      },
      signal,
    });
    const parsed = z.object({ release: z.number().int().nonnegative(), words: z.string().default("") }).parse(raw);
    return parsed;
  }

  /* ------------------------------ Approvals ------------------------------ */

  async listApprovals(signal?: AbortSignal): Promise<HubApprovalItem[]> {
    const raw = await this.requestJson<{ items?: unknown }>("/api/approvals", { signal });
    const list = Array.isArray(raw.items) ? raw.items : [];
    return list.flatMap((entry) => {
      const parsed = HubApprovalItemSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
  }

  async decideApproval(
    input: { id: string; approve: boolean; word?: string; trustAuthor?: boolean },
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
        },
        signal,
      },
    );
    const parsed = z.object({ state: z.enum(["live", "rejected"]) }).parse(raw);
    return { ok: true, state: parsed.state };
  }
}
