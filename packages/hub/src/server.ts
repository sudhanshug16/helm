import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { MAX_SYNC_FILE_BYTES } from "@helm/protocol";
import { Hono, type MiddlewareHandler } from "hono";
import { sweepAccounts } from "./accounts";
import { reconcileAllAppRepos } from "./apps-git";
import { HubAuth, resolveAdminKey, type HubEnv } from "./auth";
import { resolveBlobStore, type HubBlobStore } from "./blob-store";
import { HUB_VERSION, PROXY_PROVIDERS, type FetchLike, type HubContext, type ProxyProvider } from "./context";
import * as dashboardModule from "./dashboard";
import { HubStore } from "./db";
import { cleanAllReposArtifacts, cleanLeftoverDataDirTemps } from "./repo-hygiene";
import { RunKeepers } from "./run-keeper";
import { adminRoutes } from "./routes/admin";
import { appRoutes } from "./routes/apps";
import { approvalRoutes } from "./routes/approvals";
import { clipRoutes, DEFAULT_MAX_CLIP_BYTES } from "./routes/clips";
import {
  CLOUD_AGENT_TOKEN_HEADER,
  cloudRoutes,
  extractProxyHubKey,
  proxyTarget,
} from "./routes/cloud";
import { debugRoutes } from "./routes/debug";
import { eventRoutes } from "./routes/events";
import { gitAppRoutes } from "./routes/git-apps";
import { providerRoutes } from "./routes/providers";
import { joinRoutes } from "./routes/join";
import { proxyRoutes, UPSTREAM_KEY_ENV } from "./routes/proxy";
import { setupRoutes } from "./routes/setup";
import { syncRoutes } from "./routes/sync";
import { telemetryRoutes } from "./routes/telemetry";
import { webhookRoutes } from "./routes/webhooks";
import { migrateLegacyTemplateAndSharedRepo, reconcileSetupRepoUnlocked } from "./setup-git";

interface ProxyWsData {
  upstreamUrl: string;
  agentToken: string;
  ownerToken: string;
  /** The key it was opened with. */
  keyId: string;
  forget?: () => void;
  upstream?: WebSocket;
  pending: (string | Uint8Array)[];
}

export interface HubServerOptions {
  /** Directory for the database, bootstrap secrets, and git repos. */
  dataDir: string;
  /** SQLite path; defaults to `<dataDir>/hub.db`. `":memory:"` works for tests. */
  dbPath?: string;
  /** Public base URL used in webhook / git URLs. Defaults to the bound address once `listen()` runs. */
  publicUrl?: string;
  /** Bootstrap admin key; otherwise read from / generated into `<dataDir>/admin-key.txt`. */
  adminKey?: string;
  /** Upstream provider secrets; falls back to `env` (`ANTHROPIC_API_KEY`, …) for any not given. */
  upstreamKeys?: Partial<Record<ProxyProvider, string>>;
  /** Override upstream base URLs (tests point these at a fake). */
  upstreamBases?: Partial<Record<ProxyProvider, string>>;
  /** Fetch used for upstream proxy calls. */
  fetch?: FetchLike;
  /** Environment to read provider keys from (default `process.env`). */
  env?: Record<string, string | undefined>;
  /** Max webhook body size in bytes (default 1 MiB). */
  maxWebhookBytes?: number;
  /** Max clip video upload in bytes (default 1 GiB, or `HELM_HUB_MAX_CLIP_BYTES`). */
  maxClipBytes?: number;
  /** Max synced file upload in bytes (default 2 GiB, or `HELM_HUB_MAX_SYNC_FILE_BYTES`). */
  maxSyncFileBytes?: number;
  /** See `HubContext.finishAnswersMs` (default 10 minutes). */
  finishAnswersMs?: number;
  /** Override blob storage backend (defaults to S3 when `HELM_HUB_S3_BUCKET` is set, else local disk). */
  blobStore?: HubBlobStore;
  log?: (message: string) => void;
  /** Report an unhandled route error (HTTP 500) to crash reporting (`observability.ts`). */
  reportError?: (error: unknown, context: { method: string; path: string }) => void;
  /** Optional extra Hono routes mounted on the Hub (hook for dashboard / extensions without editing `server.ts`). */
  extraRoutes?: (ctx: HubContext) => Hono<HubEnv>;
}

export interface HubServer {
  app: Hono<HubEnv>;
  fetch: (req: Request) => Response | Promise<Response>;
  store: HubStore;
  ctx: HubContext;
  adminKey: string;
  /** True when this boot generated the admin key (written to `adminKeyPath`). */
  adminKeyGenerated: boolean;
  adminKeyPath: string | null;
  /** Start listening; `port: 0` picks a free port. Fills `publicUrl` from the bound address if it wasn't set. */
  listen(port?: number, hostname?: string): Server<ProxyWsData>;
  close(): Promise<void>;
}

/** An answer that is still being given, such as a model's or a container's stream, ends when the key it was asked with stops. */
function endWithKey(auth: HubAuth): MiddlewareHandler<HubEnv> {
  return async (c, next) => {
    await next();
    const principal = c.get("principal");
    const { body } = c.res;
    if (principal?.kind !== "user" || !body) return;
    const { keyId } = principal;
    // That the key has stopped is an answer it still gets.
    if (c.res.status === 401 && !auth.isActive(keyId)) return;
    const reader = body.getReader();
    let forget = () => {};
    const guarded = new ReadableStream<Uint8Array>({
      start(controller) {
        forget = auth.whenStopped(keyId, () => {
          controller.close();
          void reader.cancel().catch(() => undefined);
        });
      },
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (!done) return controller.enqueue(value);
          forget();
          controller.close();
        } catch (err) {
          forget();
          try { controller.error(err); } catch { /* it has ended */ }
        }
      },
      cancel(reason) {
        forget();
        return reader.cancel(reason);
      },
    });
    const { status, statusText, headers } = c.res;
    c.res = undefined;
    c.res = new Response(guarded, { status, statusText, headers });
  };
}

export function createHubServer(opts: HubServerOptions): HubServer {
  const dataDir = opts.dataDir;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const reposDir = join(dataDir, "repos");
  mkdirSync(reposDir, { recursive: true });

  const env = opts.env ?? process.env;
  const upstreamKeys: Partial<Record<ProxyProvider, string>> = {};
  for (const p of PROXY_PROVIDERS) {
    const value = opts.upstreamKeys?.[p] ?? env[UPSTREAM_KEY_ENV[p]];
    if (value?.trim()) upstreamKeys[p] = value.trim();
  }

  const store = new HubStore(opts.dbPath ?? join(dataDir, "hub.db"));
  const admin = resolveAdminKey(opts.adminKey, dataDir);
  const auth = new HubAuth(store, admin.value);
  const log = opts.log ?? ((m: string) => console.error(`[helm-hub] ${m}`));
  const publicUrlFixed = opts.publicUrl !== undefined && opts.publicUrl.trim() !== "";

  const ctx: HubContext = {
    store,
    auth,
    dataDir,
    reposDir,
    publicUrl: (opts.publicUrl ?? "http://127.0.0.1:4343").replace(/\/+$/, ""),
    upstreamKeys,
    upstreamBases: opts.upstreamBases ?? {},
    fetch: opts.fetch ?? ((req, init) => fetch(req, init)),
    maxWebhookBytes: opts.maxWebhookBytes ?? 1024 * 1024,
    maxClipBytes: opts.maxClipBytes ?? (Number(env.HELM_HUB_MAX_CLIP_BYTES) > 0 ? Number(env.HELM_HUB_MAX_CLIP_BYTES) : DEFAULT_MAX_CLIP_BYTES),
    finishAnswersMs: opts.finishAnswersMs ?? 10 * 60_000,
    maxSyncFileBytes: opts.maxSyncFileBytes ?? (Number(env.HELM_HUB_MAX_SYNC_FILE_BYTES) > 0 ? Number(env.HELM_HUB_MAX_SYNC_FILE_BYTES) : MAX_SYNC_FILE_BYTES),
    blobStore: opts.blobStore ?? resolveBlobStore(dataDir, env),
    activeTransfers: new Map(),
    // As in helmd: a simulation shortens it.
    runKeepers: new RunKeepers(store, undefined, env.HELM_RUN_TIMING ? (JSON.parse(env.HELM_RUN_TIMING) as { silentMs?: number }).silentMs : undefined),
    ensuringPods: new Map(),
    deletingAccounts: new Map(),
    sweepErrors: new Map(),
    startupIssues: [],
    log,
  };

  const runStartupStep = (step: string, summary: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      ctx.startupIssues.push({ step, summary, detail, at: new Date().toISOString() });
      ctx.log(`Hub startup check failed (${step}): ${detail}`);
    }
  };

  // Startup crash recovery & verified migration: clean leftover temp files, stale unheld
  // git locks and staging refs, reconcile git -> SQLite with read-back verification, and
  // finish moving legacy `master_template` + `org/shared.git` until verified equal.
  // Any failure is logged and surfaced on `/healthz` (503) and the admin dashboard while
  // keeping other Hub functions running.
  runStartupStep("temp_cleanup", "Could not clean leftover temporary files from an earlier shutdown.", () => {
    cleanLeftoverDataDirTemps(dataDir);
  });
  runStartupStep("repo_cleanup", "Could not clear leftover locks or staging data in the app and setup stores.", () => {
    cleanAllReposArtifacts(reposDir, log);
  });
  runStartupStep("apps_reconcile", "Could not verify all company apps against their saved history.", () => {
    reconcileAllAppRepos(ctx);
  });
  runStartupStep("setup_reconcile", "Could not verify Company Setup against its saved history.", () => {
    reconcileSetupRepoUnlocked(ctx);
  });
  runStartupStep("legacy_migration", "Could not finish moving the older company template and shared apps.", () => {
    migrateLegacyTemplateAndSharedRepo(ctx);
  });

  const app = new Hono<HubEnv>();
  app.onError((err, c) => {
    // A webhook's address is for its owner and its sender only.
    const path = new URL(c.req.url).pathname.replace(/^\/webhooks\/.*/, "/webhooks/…");
    ctx.log(`unhandled error on ${c.req.method} ${path}: ${err.stack ?? err.message}`);
    try { opts.reportError?.(err, { method: c.req.method, path }); } catch { /* reporting must never fail a request */ }
    return c.json({ error: "internal error" }, 500);
  });
  app.notFound((c) => c.json({ error: "not found" }, 404));

  // The dashboard keeps its user's key where any page of this origin can read it. So only the Hub's own pages, which say
  // what they need, run here: nothing that somebody uploaded, or that a provider answered.
  app.use(async (c, next) => {
    await next();
    if (!c.res.headers.has("content-security-policy")) c.res.headers.set("content-security-policy", "sandbox");
  });

  app.get("/", (c) => c.redirect("/dashboard"));
  app.get("/healthz", (c) => {
    if (ctx.startupIssues.length > 0) {
      return c.json(
        {
          ok: false,
          service: "helm-hub",
          version: HUB_VERSION,
          status: "degraded",
          reason: ctx.startupIssues.map((i) => i.summary).join(" "),
          issues: ctx.startupIssues.map((i) => ({ step: i.step, summary: i.summary, at: i.at })),
        },
        503,
      );
    }
    return c.json({ ok: true, service: "helm-hub", version: HUB_VERSION });
  });
  app.get("/dashboard", (c) => {
    c.header("Cache-Control", "no-store");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    return c.html(dashboardModule.renderDashboardHtml());
  });

  const maybeDashboardRoutes = (dashboardModule as { dashboardRoutes?: (ctx: HubContext) => Hono<HubEnv> }).dashboardRoutes;
  if (typeof maybeDashboardRoutes === "function") {
    app.route("/", maybeDashboardRoutes(ctx));
  }
  if (opts.extraRoutes) {
    app.route("/", opts.extraRoutes(ctx));
  }

  for (const path of ["/pods/me", "/pods/me/*", "/p/*", "/proxy/*", "/git/*"]) app.use(path, endWithKey(auth));

  app.route("/", adminRoutes(ctx));
  app.route("/", joinRoutes(ctx));
  app.route("/", eventRoutes(ctx));
  app.route("/", webhookRoutes(ctx));
  app.route("/", providerRoutes(ctx));
  app.route("/", proxyRoutes(ctx));
  app.route("/", syncRoutes(ctx));
  app.route("/", cloudRoutes(ctx));
  app.route("/", telemetryRoutes(ctx));
  app.route("/", appRoutes(ctx));
  app.route("/", approvalRoutes(ctx));
  app.route("/", setupRoutes(ctx));
  app.route("/", gitAppRoutes(ctx));
  app.route("/", clipRoutes(ctx));
  app.route("/", debugRoutes(ctx));

  let server: Server<ProxyWsData> | null = null;
  let sweeping: ReturnType<typeof setInterval> | undefined;
  let sweep: Promise<void> | undefined;
  const sweepOnce = () => {
    try {
      (ctx.runBackgroundPoolChecks ?? ctx.recheckRestingAccounts)?.();
    } catch {
      /* background pool checks are best-effort */
    }
    sweep ??= sweepAccounts(ctx).catch((err: unknown) => log(`account sweep failed: ${err instanceof Error ? err.message : String(err)}`)).finally(() => { sweep = undefined; });
  };

  return {
    app,
    fetch: (req) => app.fetch(req),
    store,
    ctx,
    adminKey: admin.value,
    adminKeyGenerated: admin.generated,
    adminKeyPath: admin.path,
    listen(port = 4343, hostname = "127.0.0.1") {
      sweepOnce();
      sweeping = setInterval(sweepOnce, 60_000);
      // Clips and synced files are large; allow them (plus thumbnail/meta headroom) past Bun's 128 MiB default.
      server = Bun.serve<ProxyWsData>({
        port,
        hostname,
        idleTimeout: 255,
        maxRequestBodySize: Math.max(ctx.maxClipBytes, ctx.maxSyncFileBytes ?? 0) + 16 * 1024 * 1024,
        async fetch(req, srv) {
          if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
            const reqUrl = new URL(req.url);
            if (reqUrl.pathname === "/pods/me/ws" || reqUrl.pathname.startsWith("/pods/me/ws/")) {
              const rawKey = extractProxyHubKey(req);
              const principal = rawKey ? ctx.auth.resolve(rawKey) : null;
              if (!principal || principal.kind !== "user") {
                return new Response(JSON.stringify(principal ? { error: "unauthorized" } : ctx.auth.refusal(rawKey)), { status: 401, headers: { "content-type": "application/json" } });
              }
              let target: Awaited<ReturnType<typeof proxyTarget>>;
              try {
                target = await proxyTarget(ctx, principal.user, req.headers);
              } catch (err) {
                return new Response(JSON.stringify({ error: err instanceof Error ? err.message : "cloud pod unavailable" }), {
                  status: 503,
                  headers: { "content-type": "application/json" },
                });
              }
              const suffix = reqUrl.pathname.replace(/^\/pods\/me/, "") || "/ws";
              const fwdSearch = new URLSearchParams(reqUrl.search);
              fwdSearch.delete("token");
              const qs = fwdSearch.toString();
              const baseWs = target.host.endpointUrl.replace(/\/+$/, "").replace(/^http/, "ws");
              const upstreamUrl = `${baseWs}/agent/proxy/${encodeURIComponent(principal.user.id)}${suffix}${qs ? `?${qs}` : ""}`;
              const ok = srv.upgrade(req, {
                data: {
                  upstreamUrl,
                  agentToken: target.host.agentToken,
                  ownerToken: target.pod.ownerToken,
                  keyId: principal.keyId,
                  pending: [],
                },
              });
              if (ok) return undefined;
              return new Response("websocket upgrade failed", { status: 400 });
            }
          }
          return app.fetch(req);
        },
        websocket: {
          open(ws: ServerWebSocket<ProxyWsData>) {
            const data = ws.data;
            data.forget = ctx.auth.whenStopped(data.keyId, () => {
              try { ws.close(1008, "signed out"); } catch { /* closing */ }
              try { data.upstream?.close(); } catch { /* closing */ }
            });
            if (!ctx.auth.isActive(data.keyId)) return;
            const NativeWs = WebSocket as unknown as new (url: string, options?: { headers?: Record<string, string> }) => WebSocket;
            const upstream = new NativeWs(data.upstreamUrl, {
              headers: {
                [CLOUD_AGENT_TOKEN_HEADER]: data.agentToken,
                authorization: `Bearer ${data.ownerToken}`,
              },
            });
            data.upstream = upstream;
            upstream.binaryType = "arraybuffer";
            upstream.addEventListener("open", () => {
              while (data.pending.length > 0 && upstream.readyState === WebSocket.OPEN) {
                const msg = data.pending.shift()!;
                upstream.send(msg);
              }
            });
            upstream.addEventListener("message", (ev) => {
              try {
                if (typeof ev.data === "string") ws.send(ev.data);
                else if (ev.data instanceof ArrayBuffer) ws.send(new Uint8Array(ev.data));
              } catch {
                /* client already closed */
              }
            });
            upstream.addEventListener("close", (ev) => {
              try {
                ws.close(ev.code || 1000, ev.reason || "");
              } catch {
                /* ignore */
              }
            });
            upstream.addEventListener("error", () => {
              try {
                ws.close(1011, "cloud pod upstream error");
              } catch {
                /* ignore */
              }
            });
          },
          message(ws: ServerWebSocket<ProxyWsData>, message: string | Buffer) {
            const data = ws.data;
            const payload = typeof message === "string" ? message : new Uint8Array(message);
            if (data.upstream && data.upstream.readyState === WebSocket.OPEN) {
              data.upstream.send(payload);
            } else if (data.pending.length < 256) {
              data.pending.push(payload);
            }
          },
          close(ws: ServerWebSocket<ProxyWsData>) {
            ws.data.forget?.();
            try {
              ws.data.upstream?.close();
            } catch {
              /* ignore */
            }
            ws.data.upstream = undefined;
            ws.data.pending.length = 0;
          },
        },
      });
      if (!publicUrlFixed) {
        const host = hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname.includes(":") ? `[${hostname}]` : hostname;
        ctx.publicUrl = `http://${host}:${server.port}`;
      }
      return server;
    },
    async close() {
      clearInterval(sweeping);
      if (server) await server.stop(true);
      server = null;
      await sweep;
      store.close();
    },
  };
}
