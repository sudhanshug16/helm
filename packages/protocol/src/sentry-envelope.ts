/**
 * Zero-dependency Sentry reporter for `helmd` and Helm Hub.
 *
 * Speaks Sentry's standard envelope protocol (`POST /api/<project>/envelope/`),
 * so it works with Sentry Cloud, self-hosted Sentry, and Bugsink, and compiles
 * cleanly into the standalone `helmd` binary (`bun build --compile`) on every
 * platform — unlike `@sentry/bun`, which needs a preload / bundler plugin for
 * its diagnostics-channel integrations and pulls in OpenTelemetry.
 *
 * Every event passes through `scrubSentryEvent` and a per-session
 * `createEventRateLimiter` before it is sent; when no DSN is configured the
 * reporter is a no-op that never touches the network.
 */
import { createEventRateLimiter, scrubSensitiveText, scrubSentryEvent, type EventRateLimiter } from "./observability";

export interface ParsedSentryDsn {
  /** Full envelope endpoint: `https://host[:port]/[path/]api/<project>/envelope/`. */
  envelopeUrl: string;
  publicKey: string;
  projectId: string;
  /** DSN without its secret part (safe for the envelope header). */
  dsn: string;
}

/** Parse `https://<key>@<host>[/<path>]/<project>`; `undefined` for anything malformed. */
export function parseSentryDsn(raw: string | undefined): ParsedSentryDsn | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    const publicKey = decodeURIComponent(url.username);
    const segments = url.pathname.split("/").filter(Boolean);
    const projectId = segments.pop();
    if (!publicKey || !projectId) return undefined;
    const prefix = segments.length ? `/${segments.join("/")}` : "";
    const base = `${url.protocol}//${url.host}${prefix}`;
    return {
      envelopeUrl: `${base}/api/${projectId}/envelope/`,
      publicKey,
      projectId,
      dsn: `${url.protocol}//${publicKey}@${url.host}${prefix}/${projectId}`,
    };
  } catch {
    return undefined;
  }
}

export interface SentryStackFrame {
  filename?: string;
  abs_path?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
}

const V8_FRAME = /^\s*at (?:(.+?) \((.+?):(\d+):(\d+)\)|(.+?):(\d+):(\d+))\s*$/;
const V8_NATIVE = /^\s*at (?:(.+?) \((native|<anonymous>)\)|(native))\s*$/;

/** Parse a V8 / JSC (Bun) `error.stack` into Sentry frames, oldest call first. */
export function parseStackFrames(stack: string | undefined, maxFrames = 50): SentryStackFrame[] {
  if (!stack) return [];
  const frames: SentryStackFrame[] = [];
  for (const line of stack.split("\n")) {
    const m = V8_FRAME.exec(line);
    if (m) {
      const fn = m[1];
      const file = m[2] ?? m[5] ?? "";
      const lineno = Number(m[3] ?? m[6]);
      const colno = Number(m[4] ?? m[7]);
      frames.push(frameFor(file, fn, lineno, colno));
      continue;
    }
    const native = V8_NATIVE.exec(line);
    if (native) frames.push({ function: native[1] ?? "<native>", filename: "native", in_app: false });
  }
  return frames.slice(0, maxFrames).reverse();
}

function frameFor(file: string, fn: string | undefined, lineno: number, colno: number): SentryStackFrame {
  const filename = scrubSensitiveText(file);
  const inApp = !/node_modules|^node:|^native$|^internal[:/]|\$bunfs\/root\/node_modules/.test(file);
  return {
    filename,
    abs_path: filename,
    ...(fn ? { function: fn.replace(/^async /, "") } : {}),
    ...(Number.isFinite(lineno) ? { lineno } : {}),
    ...(Number.isFinite(colno) ? { colno } : {}),
    in_app: inApp,
  };
}

export interface SentryException {
  type: string;
  value: string;
  stacktrace?: { frames: SentryStackFrame[] };
  mechanism?: { type: string; handled: boolean };
}

/** Convert any thrown value (and its `cause` chain) to Sentry exception values, outermost last. */
export function errorToSentryExceptions(error: unknown, mechanism: { type: string; handled: boolean } = { type: "generic", handled: true }): SentryException[] {
  const out: SentryException[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof Error) {
      const frames = parseStackFrames(current.stack);
      out.unshift({
        type: current.name || "Error",
        value: current.message || String(current),
        ...(frames.length ? { stacktrace: { frames } } : {}),
        ...(depth === 0 ? { mechanism } : {}),
      });
      current = (current as { cause?: unknown }).cause;
    } else {
      out.unshift({ type: "Error", value: typeof current === "string" ? current : safeJson(current), ...(depth === 0 ? { mechanism } : {}) });
      break;
    }
  }
  return out;
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}

export interface SentryBreadcrumb {
  timestamp?: number;
  category?: string;
  message?: string;
  level?: "debug" | "info" | "warning" | "error" | "fatal";
  data?: Record<string, unknown>;
}

export interface CaptureContext {
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  level?: "fatal" | "error" | "warning" | "info";
  /** Override the default `{ type: "generic", handled: true }` mechanism. */
  mechanism?: { type: string; handled: boolean };
}

export type SentryFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; headers?: { get(name: string): string | null } }>;

export interface SentryReporterOptions {
  dsn: string | undefined;
  /** e.g. `helmd@0.4.1`. */
  release: string;
  environment?: string;
  /** Sentry `platform` (default `node`). */
  platform?: string;
  /** Reported as the SDK name, e.g. `helm.helmd`. */
  sdkName?: string;
  /** Tags on every event (e.g. `{ service: "helmd" }`). */
  tags?: Record<string, string>;
  /** Live opt-out check, evaluated per event. */
  enabled?: () => boolean;
  /** Defaults to the global `fetch`. */
  fetch?: SentryFetch;
  rateLimiter?: EventRateLimiter;
  /** Extra filter / mutation after scrubbing; return `null` to drop. */
  beforeSend?: (event: Record<string, unknown>) => Record<string, unknown> | null;
  maxBreadcrumbs?: number;
  /** Clock + id hooks for tests. */
  now?: () => number;
  randomId?: () => string;
}

export interface SentryReporter {
  /** False when no (valid) DSN is configured: every call is a no-op. */
  readonly active: boolean;
  captureException(error: unknown, context?: CaptureContext): string | undefined;
  captureMessage(message: string, context?: CaptureContext): string | undefined;
  addBreadcrumb(breadcrumb: SentryBreadcrumb): void;
  /** Wait (bounded) for in-flight sends. Resolves `true` when everything finished. */
  flush(timeoutMs?: number): Promise<boolean>;
}

const SDK_VERSION = "1.0.0";

function defaultRandomId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Seconds to back off after a 429 / `X-Sentry-Rate-Limits` response. */
export function retryAfterSeconds(status: number, headers?: { get(name: string): string | null }): number {
  const limits = headers?.get("x-sentry-rate-limits");
  if (limits) {
    // `60:error;transaction:key, 2700:default:organization` — honour the longest that covers errors.
    let max = 0;
    for (const group of limits.split(",")) {
      const [secs, categories = ""] = group.trim().split(":");
      const n = Number(secs);
      if (Number.isFinite(n) && (categories === "" || categories.split(";").some((c) => c === "error" || c === "default"))) max = Math.max(max, n);
    }
    if (max > 0) return max;
  }
  if (status === 429) {
    const header = Number(headers?.get("retry-after"));
    return Number.isFinite(header) && header > 0 ? header : 60;
  }
  return 0;
}

/** A Sentry reporter that sends scrubbed, rate-limited envelopes over `fetch`. */
export function createSentryReporter(options: SentryReporterOptions): SentryReporter {
  const parsed = parseSentryDsn(options.dsn);
  const noop: SentryReporter = {
    active: false,
    captureException: () => undefined,
    captureMessage: () => undefined,
    addBreadcrumb: () => {},
    flush: async () => true,
  };
  if (!parsed) return noop;

  const send = options.fetch ?? ((url, init) => fetch(url, init));
  const limiter = options.rateLimiter ?? createEventRateLimiter();
  const now = options.now ?? (() => Date.now());
  const randomId = options.randomId ?? defaultRandomId;
  const maxBreadcrumbs = options.maxBreadcrumbs ?? 30;
  const sdk = { name: options.sdkName ?? "helm.envelope", version: SDK_VERSION, settings: { infer_ip: "never" } };
  const breadcrumbs: SentryBreadcrumb[] = [];
  const inFlight = new Set<Promise<void>>();
  let blockedUntil = 0;

  const capture = (partial: Record<string, unknown>, context: CaptureContext | undefined): string | undefined => {
    try {
      if (options.enabled && !options.enabled()) return undefined;
      if (now() < blockedUntil) return undefined;
      const eventId = randomId();
      const raw: Record<string, unknown> = {
        event_id: eventId,
        timestamp: now() / 1000,
        platform: options.platform ?? "node",
        level: context?.level ?? "error",
        release: options.release,
        environment: options.environment ?? "production",
        sdk,
        tags: { ...options.tags, ...context?.tags },
        ...(context?.extra ? { extra: context.extra } : {}),
        ...(breadcrumbs.length ? { breadcrumbs: { values: [...breadcrumbs] } } : {}),
        contexts: { runtime: runtimeContext() },
        ...partial,
      };
      let event: Record<string, unknown> | null = scrubSentryEvent(raw);
      if (!limiter.shouldSend(event)) return undefined;
      if (options.beforeSend) event = options.beforeSend(event);
      if (!event) return undefined;
      const body = [
        JSON.stringify({ event_id: eventId, sent_at: new Date(now()).toISOString(), dsn: parsed.dsn, sdk: { name: sdk.name, version: sdk.version } }),
        JSON.stringify({ type: "event", content_type: "application/json" }),
        JSON.stringify(event),
      ].join("\n");
      const task = send(parsed.envelopeUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-sentry-envelope",
          "X-Sentry-Auth": `Sentry sentry_version=7, sentry_key=${parsed.publicKey}, sentry_client=${sdk.name}/${sdk.version}`,
        },
        body,
      }).then((res) => {
        const backoff = retryAfterSeconds(res.status, res.headers);
        if (backoff > 0) blockedUntil = now() + backoff * 1000;
      }, () => { /* offline: telemetry must never throw or retry-loop */ });
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
      return eventId;
    } catch {
      return undefined;
    }
  };

  return {
    active: true,
    captureException(error, context) {
      const mechanism = context?.mechanism ?? { type: "generic", handled: true };
      return capture({ exception: { values: errorToSentryExceptions(error, mechanism) } }, context);
    },
    captureMessage(message, context) {
      return capture({ message: { formatted: message } }, { level: "info", ...context });
    },
    addBreadcrumb(breadcrumb) {
      breadcrumbs.push({ timestamp: now() / 1000, ...breadcrumb });
      if (breadcrumbs.length > maxBreadcrumbs) breadcrumbs.splice(0, breadcrumbs.length - maxBreadcrumbs);
    },
    async flush(timeoutMs = 2000) {
      if (!inFlight.size) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
      const done = Promise.allSettled([...inFlight]).then(() => true);
      const result = await Promise.race([done, timeout]);
      if (timer) clearTimeout(timer);
      return result;
    },
  };
}

function runtimeContext(): Record<string, string> {
  const g = globalThis as { Bun?: { version?: string }; process?: { version?: string; platform?: string; arch?: string } };
  if (g.Bun?.version) return { name: "bun", version: g.Bun.version };
  if (g.process?.version) return { name: "node", version: g.process.version };
  return { name: "unknown" };
}

/** The subset of `process` the global handlers need (keeps this module free of Node typings). */
export interface ProcessLike {
  on(event: "uncaughtException", listener: (error: unknown) => void): unknown;
  on(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
  exit(code?: number): never | void;
}

/**
 * Report uncaught exceptions and unhandled rejections, then keep the runtime's
 * default "crash" semantics: print the error and exit 1 after a bounded flush.
 * Only call this for an active reporter, so a build without a DSN behaves
 * exactly as before.
 */
export function installProcessErrorHandlers(
  reporter: SentryReporter,
  proc: ProcessLike,
  opts: { log?: (message: string) => void; flushTimeoutMs?: number; exit?: boolean } = {},
): void {
  if (!reporter.active) return;
  const log = opts.log ?? ((message: string) => console.error(message));
  let exiting = false;
  const fatal = (kind: "uncaughtException" | "unhandledRejection", error: unknown) => {
    reporter.captureException(error, { level: "fatal", mechanism: { type: `onUncaught${kind === "uncaughtException" ? "Exception" : "Rejection"}`, handled: false } });
    log(`${kind}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    if (opts.exit === false || exiting) return;
    exiting = true;
    void reporter.flush(opts.flushTimeoutMs ?? 2000).finally(() => proc.exit(1));
  };
  proc.on("uncaughtException", (error) => fatal("uncaughtException", error));
  proc.on("unhandledRejection", (reason) => fatal("unhandledRejection", reason));
}
