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
  readonly identity?: { role?: string; userId?: string; email?: string; name?: string } | null;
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

  async listCatalogue(signal?: AbortSignal): Promise<{ items: HubCatalogueApp[]; role: HubUserRole | null }> {
    const raw = await this.requestJson<{ items?: unknown; role?: unknown }>("/api/apps", { useEtag: true, signal });
    const list = Array.isArray(raw.items) ? raw.items : [];
    const items: HubCatalogueApp[] = [];
    for (const entry of list) {
      const parsed = HubCatalogueAppSchema.safeParse(entry);
      if (parsed.success) items.push(parsed.data);
    }
    return {
      items,
      role: normalizeHubRole(raw.role) ?? this.role,
    };
  }

  async getAppDetail(hubAppId: HubAppId, signal?: AbortSignal): Promise<HubAppDetailResponse> {
    const raw = await this.requestJson<unknown>(`/api/apps/${encodeURIComponent(hubAppId)}`, { useEtag: true, signal });
    return HubAppDetailResponseSchema.parse(raw);
  }

  async getAppRelease(hubAppId: HubAppId, release: number, signal?: AbortSignal): Promise<HubAppReleasePayload> {
    const raw = await this.requestJson<unknown>(
      `/api/apps/${encodeURIComponent(hubAppId)}/releases/${release}`,
      { immutable: true, signal },
    );
    return HubAppReleasePayloadSchema.parse(raw);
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

  async recordInstall(hubAppId: HubAppId, release: number, signal?: AbortSignal): Promise<void> {
    try {
      await this.requestJson(`/api/apps/${encodeURIComponent(hubAppId)}/installs`, {
        method: "POST",
        body: { release, ...(this.hub.deviceId ? { deviceId: this.hub.deviceId() } : {}) },
        signal,
        timeoutMs: 5_000,
      });
    } catch {
      // Best-effort install telemetry; never fails the install.
    }
  }

  /* ------------------------------ Company Setup ------------------------------ */

  async getLatestSetup(signal?: AbortSignal): Promise<HubSetupReleasePayload | null> {
    try {
      const raw = await this.requestJson<unknown>("/api/setup", { useEtag: true, signal });
      if (!raw || (typeof raw === "object" && (raw as { setup?: unknown }).setup === null)) return null;
      const body = typeof raw === "object" && raw !== null && "setup" in raw && (raw as { setup?: unknown }).setup
        ? (raw as { setup: unknown }).setup
        : raw;
      return HubSetupReleasePayloadSchema.parse(body);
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
    return HubSetupReleasePayloadSchema.parse(body);
  }

  async listSetupReleases(limit = 25, signal?: AbortSignal): Promise<HubSetupReleaseSummary[]> {
    const raw = await this.requestJson<{ releases?: unknown }>(`/api/setup/releases?limit=${encodeURIComponent(String(limit))}`, {
      useEtag: true,
      signal,
    });
    const list = Array.isArray(raw.releases) ? raw.releases : [];
    return list.flatMap((entry) => {
      const parsed = HubSetupReleaseSummarySchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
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
    const raw = await this.requestJson<{ release: number; words?: string }>("/api/setup/give", {
      method: "POST",
      body: input,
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
