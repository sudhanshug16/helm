/**
 * Sentry for the Electron main process: Crashpad native minidumps (main,
 * renderer, GPU and utility process crashes / OOMs), uncaught exceptions,
 * unhandled rejections, renderer hang (ANR) detection, and renderer errors
 * forwarded over IPC.
 *
 * Only initialized when a DSN is configured (`HELM_SENTRY_DSN` env, else the
 * DSN baked in at build time) AND the user hasn't turned off "Crash & error
 * reporting". Every event passes the shared scrubber + per-session rate
 * limiter, and both `beforeSend` and the transport re-check the live
 * preference, so turning it off stops all outgoing traffic immediately.
 */
import * as Sentry from "@sentry/electron/main";
import { createEventRateLimiter, resolveSentryDsn, scrubSentryEvent } from "@helm/protocol";
import { app } from "electron";
import { TelemetryController } from "./telemetry";

/** Replaced at bundle time by `scripts/build-electron-main.ts` with release DSNs (empty for local builds). */
declare const __HELM_SENTRY_DSN__: string | undefined;
declare const __HELM_BACKEND_SENTRY_DSN__: string | undefined;
const BUILD_SENTRY_DSN = typeof __HELM_SENTRY_DSN__ === "string" ? __HELM_SENTRY_DSN__ : "";
const BUILD_BACKEND_SENTRY_DSN = typeof __HELM_BACKEND_SENTRY_DSN__ === "string" ? __HELM_BACKEND_SENTRY_DSN__ : "";

/**
 * Integrations dropped for privacy / stability:
 * - LocalVariables*: would attach local variable values (tokens, transcripts) to frames.
 * - Console: console output can contain anything; never sent as breadcrumbs.
 * - Screenshots: never capture the screen (Web Apps, Slack, admin consoles).
 * - PreloadInjection: we wire Sentry's IPC into the shell preload ourselves and
 *   never inject a preload into other sessions / pages.
 * - SpanStreaming: main-process tracing is off.
 */
const DROPPED_INTEGRATIONS = new Set(["LocalVariables", "LocalVariablesAsync", "Console", "Screenshots", "PreloadInjection", "SpanStreaming"]);

/** Strict data collection: no user info, cookies, headers, bodies, query params, or local variables. */
export const STRICT_DATA_COLLECTION: NonNullable<Sentry.ElectronMainOptions["dataCollection"]> = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
};

let controller: TelemetryController | undefined;
let initialized = false;

function environment(): "development" | "production" {
  return app.isPackaged ? "production" : "development";
}

function init(ctrl: TelemetryController): void {
  if (initialized || !ctrl.active || !ctrl.dsn) return;
  initialized = true;
  const limiter = createEventRateLimiter({ maxPerFingerprint: 3, maxPerSession: 30 });
  try {
    Sentry.init({
      dsn: ctrl.dsn,
      release: ctrl.status().release,
      environment: environment(),
      // Classic IPC only: no privileged `sentry-ipc://` scheme, no CSP changes.
      ipcMode: Sentry.IPCMode.Classic,
      dataCollection: STRICT_DATA_COLLECTION,
      tracesSampleRate: 0,
      // Spans (if any) as whole transactions, so `beforeSendTransaction` applies.
      traceLifecycle: "static",
      maxBreadcrumbs: 30,
      attachScreenshot: false,
      integrations: (defaults) => defaults.filter((integration) => !DROPPED_INTEGRATIONS.has(integration.name)),
      // Live opt-out gate at the transport: covers renderer envelopes, minidumps, and sessions too.
      transport: (options) => {
        const inner = Sentry.makeElectronTransport(options);
        return {
          send: (envelope) => (controller?.active ? inner.send(envelope) : Promise.resolve({})),
          flush: (timeout) => inner.flush(timeout),
        };
      },
      beforeSend(event) {
        if (!controller?.active) return null;
        const scrubbed = scrubSentryEvent(event);
        return limiter.shouldSend(scrubbed) ? scrubbed : null;
      },
      beforeSendTransaction(event) {
        return controller?.active ? scrubSentryEvent(event) : null;
      },
      beforeBreadcrumb(breadcrumb) {
        return breadcrumb.category === "console" ? null : breadcrumb;
      },
    });
  } catch (error) {
    // Telemetry must never take the app down.
    initialized = false;
    console.error("[helm] Sentry init failed:", error instanceof Error ? error.message : error);
  }
}

/**
 * Call at the very top of `main.ts`, before `app.whenReady()`. Returns the
 * telemetry controller (status / toggle / sidecar env) either way.
 */
export function initMainSentry(env: Record<string, string | undefined> = process.env): TelemetryController {
  if (controller) return controller;
  const ctrl = new TelemetryController({
    userDataDir: app.getPath("userData"),
    dsn: resolveSentryDsn(env, BUILD_SENTRY_DSN),
    sidecarDsn: resolveSentryDsn({ ...env, HELM_SENTRY_DSN: env.HELM_BACKEND_SENTRY_DSN, SENTRY_DSN: undefined }, BUILD_BACKEND_SENTRY_DSN),
    release: `helm@${app.getVersion()}`,
    environment: environment(),
    onActivate: () => init(ctrl),
  });
  controller = ctrl;
  init(ctrl);
  return ctrl;
}

/** Flush pending events (bounded) before the app exits. */
export async function flushMainSentry(timeoutMs = 1500): Promise<void> {
  if (!initialized) return;
  try { await Sentry.flush(timeoutMs); } catch { /* ignore */ }
}
