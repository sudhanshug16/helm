/**
 * Helm Hub crash & error reporting: uncaught exceptions, unhandled rejections,
 * and HTTP 5xx route errors, sent with the zero-dependency Sentry envelope
 * reporter from `@helm/protocol`. A strict no-op unless `HELM_SENTRY_DSN` /
 * `SENTRY_DSN` is set (`HELM_TELEMETRY=0` / `DO_NOT_TRACK=1` force it off).
 * Events are scrubbed (tokens, prompts, URL queries, request bodies) and
 * rate-limited before they leave the server.
 */
import { createSentryReporter, installProcessErrorHandlers, resolveSentryDsn, type SentryFetch, type SentryReporter } from "@helm/protocol";
import { HUB_VERSION } from "./context";

export interface HubReporterOptions {
  env?: Record<string, string | undefined>;
  fetch?: SentryFetch;
}

export function createHubReporter(opts: HubReporterOptions = {}): SentryReporter {
  const env = opts.env ?? process.env;
  return createSentryReporter({
    dsn: resolveSentryDsn(env),
    release: `helm-hub@${HUB_VERSION}`,
    environment: env.HELM_SENTRY_ENVIRONMENT?.trim() || "production",
    sdkName: "helm.hub",
    tags: { service: "helm-hub", os: process.platform, arch: process.arch },
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
}

/** Create the reporter and, when active, hook uncaught exceptions / unhandled rejections. */
export function installHubErrorReporting(opts: HubReporterOptions = {}): SentryReporter {
  const reporter = createHubReporter(opts);
  installProcessErrorHandlers(reporter, process, { log: (message) => console.error(`[helm-hub] ${message}`) });
  return reporter;
}
