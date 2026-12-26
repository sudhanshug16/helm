import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "bun";
import { Hono } from "hono";
import { HubAuth, resolveAdminKey, resolveOrgHookToken, type HubEnv } from "./auth";
import { resolveCliProxy } from "./cliproxy";
import { HUB_VERSION, PROXY_PROVIDERS, type CliProxyConfig, type FetchLike, type HubContext, type ProxyProvider } from "./context";
import { renderDashboardHtml } from "./dashboard";
import { HubStore } from "./db";
import { adminRoutes } from "./routes/admin";
import { clipRoutes, DEFAULT_MAX_CLIP_BYTES } from "./routes/clips";
import { debugRoutes } from "./routes/debug";
import { eventRoutes } from "./routes/events";
import { ensureBareRepo, gitRoutes, orgRepoPath } from "./routes/git";
import { providerRoutes } from "./routes/providers";
import { proxyRoutes, UPSTREAM_KEY_ENV } from "./routes/proxy";
import { telemetryRoutes } from "./routes/telemetry";
import { templateRoutes } from "./routes/template";
import { webhookRoutes } from "./routes/webhooks";

export interface HubServerOptions {
  /** Directory for the database, bootstrap secrets, and git repos. */
  dataDir: string;
  /** SQLite path; defaults to `<dataDir>/hub.db`. `":memory:"` works for tests. */
  dbPath?: string;
  /** Public base URL used in webhook / git URLs. Defaults to the bound address once `listen()` runs. */
  publicUrl?: string;
  /** Bootstrap admin key; otherwise read from / generated into `<dataDir>/admin-key.txt`. */
  adminKey?: string;
  /** Org-wide webhook token; otherwise read from / generated into `<dataDir>/org-hook-token.txt`. */
  orgHookToken?: string;
  /** Upstream provider secrets; falls back to `env` (`ANTHROPIC_API_KEY`, …) for any not given. */
  upstreamKeys?: Partial<Record<ProxyProvider, string>>;
  /** Override upstream base URLs (tests point these at a fake). */
  upstreamBases?: Partial<Record<ProxyProvider, string>>;
  /**
   * CLIProxyAPI upstream for LLM providers; each field falls back to `env`
   * (`HELM_HUB_CLIPROXY_URL`, `_KEY`, `_MANAGEMENT_KEY`, `_PROVIDERS`).
   */
  cliProxy?: CliProxyConfig;
  /** Fetch used for upstream proxy calls. */
  fetch?: FetchLike;
  /** Environment to read provider keys from (default `process.env`). */
  env?: Record<string, string | undefined>;
  /** Allow members to push to `org/shared.git` (default true). */
  orgRepoWritable?: boolean;
  /** Max webhook body size in bytes (default 1 MiB). */
  maxWebhookBytes?: number;
  /** Max clip video upload in bytes (default 1 GiB, or `HELM_HUB_MAX_CLIP_BYTES`). */
  maxClipBytes?: number;
  log?: (message: string) => void;
  /** Report an unhandled route error (HTTP 500) to crash reporting (`observability.ts`). */
  reportError?: (error: unknown, context: { method: string; path: string }) => void;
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
  orgHookToken: string;
  /** Start listening; `port: 0` picks a free port. Fills `publicUrl` from the bound address if it wasn't set. */
  listen(port?: number, hostname?: string): Server<undefined>;
  close(): Promise<void>;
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
  const orgHook = resolveOrgHookToken(opts.orgHookToken, dataDir);
  const auth = new HubAuth(store, admin.value);
  const log = opts.log ?? ((m: string) => console.error(`[helm-hub] ${m}`));
  const cliProxy = resolveCliProxy(opts.cliProxy, env, log);
  const publicUrlFixed = opts.publicUrl !== undefined && opts.publicUrl.trim() !== "";

  const ctx: HubContext = {
    store,
    auth,
    dataDir,
    reposDir,
    publicUrl: (opts.publicUrl ?? "http://127.0.0.1:4343").replace(/\/+$/, ""),
    orgHookToken: orgHook.value,
    upstreamKeys,
    upstreamBases: opts.upstreamBases ?? {},
    cliProxy,
    fetch: opts.fetch ?? ((req) => fetch(req)),
    orgRepoWritable: opts.orgRepoWritable ?? true,
    maxWebhookBytes: opts.maxWebhookBytes ?? 1024 * 1024,
    maxClipBytes: opts.maxClipBytes ?? (Number(env.HELM_HUB_MAX_CLIP_BYTES) > 0 ? Number(env.HELM_HUB_MAX_CLIP_BYTES) : DEFAULT_MAX_CLIP_BYTES),
    log,
  };

  try {
    ensureBareRepo(orgRepoPath(ctx));
  } catch (err) {
    ctx.log(`could not initialise org repo: ${err instanceof Error ? err.message : String(err)}`);
  }

  const app = new Hono<HubEnv>();
  app.onError((err, c) => {
    const path = new URL(c.req.url).pathname;
    ctx.log(`unhandled error on ${c.req.method} ${path}: ${err.stack ?? err.message}`);
    try { opts.reportError?.(err, { method: c.req.method, path }); } catch { /* reporting must never fail a request */ }
    return c.json({ error: "internal error" }, 500);
  });
  app.notFound((c) => c.json({ error: "not found" }, 404));

  app.get("/", (c) => c.redirect("/dashboard"));
  app.get("/healthz", (c) => c.json({ ok: true, service: "helm-hub", version: HUB_VERSION }));
  app.get("/dashboard", (c) => {
    c.header("Cache-Control", "no-store");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    return c.html(renderDashboardHtml());
  });

  app.route("/", adminRoutes(ctx));
  app.route("/", eventRoutes(ctx));
  app.route("/", webhookRoutes(ctx));
  app.route("/", providerRoutes(ctx));
  app.route("/", proxyRoutes(ctx));
  app.route("/", telemetryRoutes(ctx));
  app.route("/", templateRoutes(ctx));
  app.route("/", gitRoutes(ctx));
  app.route("/", clipRoutes(ctx));
  app.route("/", debugRoutes(ctx));

  let server: Server<undefined> | null = null;

  return {
    app,
    fetch: (req) => app.fetch(req),
    store,
    ctx,
    adminKey: admin.value,
    adminKeyGenerated: admin.generated,
    adminKeyPath: admin.path,
    orgHookToken: orgHook.value,
    listen(port = 4343, hostname = "127.0.0.1") {
      // Clip uploads are large multipart bodies; allow them (plus thumbnail/meta headroom) past Bun's 128 MiB default.
      server = Bun.serve({ port, hostname, fetch: (req) => app.fetch(req), idleTimeout: 255, maxRequestBodySize: ctx.maxClipBytes + 16 * 1024 * 1024 });
      if (!publicUrlFixed) {
        const host = hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname.includes(":") ? `[${hostname}]` : hostname;
        ctx.publicUrl = `http://${host}:${server.port}`;
      }
      return server;
    },
    async close() {
      if (server) await server.stop(true);
      server = null;
      store.close();
    },
  };
}
