import {
  DEFAULT_CLIPROXY_PROVIDERS,
  isProxyProvider,
  type CliProxyConfig,
  type HubContext,
  type ProxyProvider,
  type ResolvedCliProxy,
} from "./context";

/**
 * CLIProxyAPI (`router-for-me/CLIProxyAPI`) upstream: config resolution and
 * the admin status probe. Request forwarding lives in `routes/proxy.ts`.
 */

export const CLIPROXY_ENV = {
  url: "HELM_HUB_CLIPROXY_URL",
  apiKey: "HELM_HUB_CLIPROXY_KEY",
  managementKey: "HELM_HUB_CLIPROXY_MANAGEMENT_KEY",
  providers: "HELM_HUB_CLIPROXY_PROVIDERS",
} as const;

export const CLIPROXY_PROBE_TIMEOUT_MS = 3000;

const clean = (v: string | undefined): string | undefined => {
  const t = v?.trim();
  return t ? t : undefined;
};

/** Merge explicit options over env, validate the URL, and parse the provider list. */
export function resolveCliProxy(
  opts: CliProxyConfig | undefined,
  env: Record<string, string | undefined>,
  log: (message: string) => void,
): ResolvedCliProxy {
  const rawUrl = clean(opts?.url ?? env[CLIPROXY_ENV.url]);
  let url: string | undefined;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("must be http(s)");
      url = rawUrl.replace(/\/+$/, "");
    } catch (err) {
      log(`ignoring ${CLIPROXY_ENV.url}: not a valid http(s) URL (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  let providers: ProxyProvider[];
  if (opts?.providers) {
    providers = [...new Set(opts.providers)];
  } else {
    const raw = clean(env[CLIPROXY_ENV.providers]);
    if (raw) {
      const names = raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      const unknown = names.filter((n) => !isProxyProvider(n));
      if (unknown.length) log(`${CLIPROXY_ENV.providers}: ignoring unknown provider(s) ${unknown.join(", ")}`);
      providers = [...new Set(names.filter(isProxyProvider))];
    } else {
      providers = [...DEFAULT_CLIPROXY_PROVIDERS];
    }
  }

  return {
    url,
    apiKey: clean(opts?.apiKey ?? env[CLIPROXY_ENV.apiKey]),
    managementKey: clean(opts?.managementKey ?? env[CLIPROXY_ENV.managementKey]),
    providers,
  };
}

/** The CLIProxyAPI URL safe to show admins: no userinfo, query, or fragment. */
export function displayCliProxyUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export interface CliProxySummary {
  /** Models listed by `GET /v1/models` (with the hub's client key). */
  models?: number;
  /** HTTP status of `GET /v1/models` when it was not 2xx (e.g. 401 → wrong `HELM_HUB_CLIPROXY_KEY`). */
  modelsStatus?: number;
  /** OAuth / auth files known to CLIProxyAPI (management API only). */
  authFiles?: number;
  /** Auth files that are neither disabled nor unavailable. */
  activeAuthFiles?: number;
  /** Auth-file count per CLIProxyAPI provider (`claude`, `codex`, `gemini-cli`, …). */
  authProviders?: Record<string, number>;
}

export interface CliProxyStatus {
  enabled: boolean;
  url: string | null;
  providers: ProxyProvider[];
  reachable: boolean;
  managementConfigured: boolean;
  managementOk?: boolean;
  summary?: CliProxySummary;
  error?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Scrub configured secrets (and the raw URL, which may carry userinfo) out of an error message. */
function redactor(ctx: HubContext): (text: string) => string {
  const secrets = [ctx.cliProxy.apiKey, ctx.cliProxy.managementKey, ctx.cliProxy.url].filter((s): s is string => !!s);
  const shown = displayCliProxyUrl(ctx.cliProxy.url) ?? "[cliproxy]";
  return (text) => {
    let out = text;
    for (const s of secrets) out = out.split(s).join(s === ctx.cliProxy.url ? shown : "[redacted]");
    return out;
  };
}

async function probe(ctx: HubContext, path: string, headers: Record<string, string>): Promise<Response> {
  const signal = AbortSignal.timeout(CLIPROXY_PROBE_TIMEOUT_MS);
  const req = new Request(`${ctx.cliProxy.url}${path}`, { method: "GET", headers, signal, redirect: "manual" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${CLIPROXY_PROBE_TIMEOUT_MS}ms`)), CLIPROXY_PROBE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([ctx.fetch(req), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Probe CLIProxyAPI: `GET /v1/models` with the client key (reachability +
 * key check), plus `GET /v0/management/auth-files` with `X-Management-Key`
 * when a management key is configured. Never returns any key material.
 */
export async function cliProxyStatus(ctx: HubContext): Promise<CliProxyStatus> {
  const cp = ctx.cliProxy;
  const managementConfigured = cp.managementKey !== undefined;
  if (!cp.url) {
    return { enabled: false, url: null, providers: [], reachable: false, managementConfigured };
  }
  const redact = redactor(ctx);
  const status: CliProxyStatus = {
    enabled: true,
    url: displayCliProxyUrl(cp.url),
    providers: [...cp.providers],
    reachable: false,
    managementConfigured,
  };
  const summary: CliProxySummary = {};
  const errors: string[] = [];

  const modelsTask = (async () => {
    try {
      const res = await probe(ctx, "/v1/models", cp.apiKey ? { authorization: `Bearer ${cp.apiKey}` } : {});
      status.reachable = true;
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as unknown;
        const data = isRecord(body) && Array.isArray(body.data) ? body.data : null;
        if (data) summary.models = data.length;
      } else {
        summary.modelsStatus = res.status;
        await res.body?.cancel().catch(() => {});
        errors.push(res.status === 401 || res.status === 403 ? `client key rejected (HTTP ${res.status})` : `/v1/models returned HTTP ${res.status}`);
      }
    } catch (err) {
      errors.push(`unreachable: ${errText(err)}`);
    }
  })();

  const managementTask = managementConfigured
    ? (async () => {
        try {
          const res = await probe(ctx, "/v0/management/auth-files", { "x-management-key": cp.managementKey as string });
          status.reachable = true;
          status.managementOk = res.ok;
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            errors.push(
              res.status === 404
                ? "management API disabled (set remote-management secret-key / MANAGEMENT_PASSWORD)"
                : `management API returned HTTP ${res.status}`,
            );
            return;
          }
          const body = (await res.json().catch(() => null)) as unknown;
          const files = isRecord(body) && Array.isArray(body.files) ? body.files.filter(isRecord) : [];
          summary.authFiles = files.length;
          summary.activeAuthFiles = files.filter((f) => f.disabled !== true && f.unavailable !== true).length;
          const byProvider: Record<string, number> = {};
          for (const f of files) {
            const p = typeof f.provider === "string" && f.provider ? f.provider : typeof f.type === "string" && f.type ? f.type : "unknown";
            byProvider[p] = (byProvider[p] ?? 0) + 1;
          }
          summary.authProviders = byProvider;
        } catch (err) {
          status.managementOk = false;
          errors.push(`management API unreachable: ${errText(err)}`);
        }
      })()
    : Promise.resolve();

  await Promise.all([modelsTask, managementTask]);
  if (Object.keys(summary).length) status.summary = summary;
  if (errors.length) status.error = redact([...new Set(errors)].join("; "));
  return status;
}
