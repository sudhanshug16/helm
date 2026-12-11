/**
 * Renderer crash & error reporting.
 *
 * Initialized only when this build has `VITE_SENTRY_DSN` AND reporting is on
 * (Helm Desktop: the main process's "Crash & error reporting" preference;
 * plain browser: a localStorage preference). In Helm Desktop the
 * `@sentry/electron/renderer` SDK forwards events over IPC to the main
 * process (which adds native crash context); in a plain browser
 * `@sentry/browser` sends them directly. Both SDKs are lazy-loaded, so a build
 * without a DSN never downloads or runs them.
 *
 * Privacy: no Session Replay (ever), no console / DOM breadcrumbs, no trace
 * headers on outgoing requests, and every event / transaction passes the
 * shared scrubber + per-session rate limiter.
 */
import { createEventRateLimiter, scrubSentryEvent, type EventRateLimiter } from "@helm/protocol";
import { getDesktopBridge, type DesktopTelemetryStatus } from "./desktop-bridge";

export const RENDERER_SENTRY_DSN: string = (import.meta.env?.VITE_SENTRY_DSN ?? "").trim();
const WEB_PREF_KEY = "helm.telemetry";

type SentryLike = {
  captureException(error: unknown, hint?: unknown): string;
};

let sdk: SentryLike | undefined;
let initializing: Promise<boolean> | undefined;
let enabled = false;

/** Live gate consulted by every `beforeSend`. */
export function rendererTelemetryEnabled(): boolean {
  return enabled;
}

/** Web-mode preference (default on). */
export function readWebTelemetryPref(): boolean {
  try { return globalThis.localStorage?.getItem(WEB_PREF_KEY) !== "off"; } catch { return true; }
}

function writeWebTelemetryPref(value: boolean): void {
  try { globalThis.localStorage?.setItem(WEB_PREF_KEY, value ? "on" : "off"); } catch { /* storage blocked */ }
}

type MinimalEvent = object;

/**
 * Options shared by both renderer SDKs (exported for tests). Session Replay
 * stays at 0, traces at 10%, and all events pass scrub + rate limit + the
 * live opt-out flag.
 */
export function rendererSentryOptions(input: {
  release: string;
  environment: string;
  isEnabled?: () => boolean;
  limiter?: EventRateLimiter;
  transactionLimiter?: EventRateLimiter;
}) {
  const isEnabled = input.isEnabled ?? rendererTelemetryEnabled;
  const limiter = input.limiter ?? createEventRateLimiter({ maxPerFingerprint: 3, maxPerSession: 30 });
  // Transactions get their own small budget (never counted against errors).
  const transactionLimiter = input.transactionLimiter ?? createEventRateLimiter({ maxPerFingerprint: 2, maxPerSession: 20, keepNoisy: true });
  return {
    release: input.release,
    environment: input.environment,
    // No user info / IP, cookies, headers, bodies, or query params.
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false, stackFrameVariables: false },
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    tracesSampleRate: 0.1,
    // Whole transactions (not streamed spans) so `beforeSendTransaction` scrubs and rate-limits every span.
    traceLifecycle: "static" as const,
    // Never add `sentry-trace` / `baggage` headers to helmd, Hub, or third-party requests.
    tracePropagationTargets: [] as string[],
    maxBreadcrumbs: 30,
    beforeSend<E extends MinimalEvent>(event: E): E | null {
      if (!isEnabled()) return null;
      const scrubbed = scrubSentryEvent(event);
      return limiter.shouldSend(scrubbed) ? scrubbed : null;
    },
    beforeSendTransaction<E extends MinimalEvent>(event: E): E | null {
      if (!isEnabled()) return null;
      const scrubbed = scrubSentryEvent(event);
      return transactionLimiter.shouldSend({ message: String((scrubbed as { transaction?: unknown }).transaction ?? "") }) ? scrubbed : null;
    },
    beforeBreadcrumb<B extends { category?: string }>(breadcrumb: B): B | null {
      return breadcrumb.category === "console" || breadcrumb.category?.startsWith("ui.") ? null : breadcrumb;
    },
  };
}

/** Integration names never allowed in the renderer. */
const BLOCKED_INTEGRATIONS = new Set(["Replay", "ReplayCanvas", "Feedback", "BrowserSession", "Console"]);

async function start(status: { release: string; environment: string }, electron: boolean): Promise<void> {
  const base = rendererSentryOptions({ release: status.release, environment: status.environment });
  if (electron) {
    const Sentry = await import("@sentry/electron/renderer");
    Sentry.init({
      ...base,
      integrations: (defaults) => [
        ...defaults.filter((integration) => !BLOCKED_INTEGRATIONS.has(integration.name) && integration.name !== "Breadcrumbs"),
        Sentry.breadcrumbsIntegration({ dom: false }),
        Sentry.browserTracingIntegration(),
        // Renderer hang (ANR) detection; no debugger attach for stack capture.
        Sentry.eventLoopBlockIntegration({ threshold: 5000, captureStackTrace: false }),
      ],
    });
    sdk = Sentry;
  } else {
    const Sentry = await import("@sentry/browser");
    Sentry.init({
      ...base,
      dsn: RENDERER_SENTRY_DSN,
      integrations: (defaults) => [
        ...defaults.filter((integration) => !BLOCKED_INTEGRATIONS.has(integration.name) && integration.name !== "Breadcrumbs"),
        Sentry.breadcrumbsIntegration({ dom: false }),
        Sentry.browserTracingIntegration(),
      ],
    });
    sdk = Sentry;
  }
}

/**
 * Initialize renderer reporting if this build has a DSN and reporting is on.
 * Safe to call repeatedly; resolves `true` once the SDK is running.
 */
export function initRendererSentry(): Promise<boolean> {
  if (sdk) return Promise.resolve(true);
  if (!RENDERER_SENTRY_DSN) return Promise.resolve(false);
  initializing ??= (async () => {
    try {
      const bridge = getDesktopBridge();
      if (bridge) {
        if (!bridge.telemetry) return false;
        const status = await bridge.telemetry.get();
        enabled = status.active;
        if (!status.active) return false;
        await start(status, true);
      } else {
        enabled = readWebTelemetryPref();
        if (!enabled) return false;
        await start({ release: `helm@${import.meta.env?.VITE_HELM_VERSION || "web"}`, environment: import.meta.env?.PROD ? "production" : "development" }, false);
      }
      return true;
    } catch (error) {
      console.warn("[helm] crash reporting unavailable:", error instanceof Error ? error.message : error);
      return false;
    } finally {
      initializing = undefined;
    }
  })();
  return initializing;
}

/** Read the current reporting status (Desktop: from the main process). */
export async function getTelemetryStatus(): Promise<DesktopTelemetryStatus> {
  const bridge = getDesktopBridge();
  if (bridge?.telemetry) return bridge.telemetry.get();
  const configured = !!RENDERER_SENTRY_DSN;
  const pref = readWebTelemetryPref();
  return { configured, enabled: pref, active: configured && pref, environment: import.meta.env?.PROD ? "production" : "development", release: "web" };
}

/** Turn reporting on / off. Takes effect immediately for every queued and future event. */
export async function setTelemetryEnabled(value: boolean): Promise<DesktopTelemetryStatus> {
  const bridge = getDesktopBridge();
  let status: DesktopTelemetryStatus;
  if (bridge?.telemetry) status = await bridge.telemetry.set(value);
  else {
    writeWebTelemetryPref(value);
    status = await getTelemetryStatus();
  }
  enabled = status.active;
  if (status.active) void initRendererSentry();
  return status;
}

/** Report a render crash from the top-level `ErrorBoundary` (no-op when reporting is off). */
export function captureRendererException(error: unknown, componentStack?: string): void {
  if (!sdk || !enabled) return;
  try {
    sdk.captureException(error, { tags: { boundary: "app" }, ...(componentStack ? { contexts: { react: { componentStack } } } : {}) });
  } catch { /* never throw from the error path */ }
}
