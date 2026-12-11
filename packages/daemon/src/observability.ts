/**
 * helmd crash & error reporting. Uses the zero-dependency Sentry envelope
 * reporter from `@helm/protocol` (compiles cleanly into the standalone binary)
 * and is a strict no-op unless a DSN is configured:
 *
 *   HELM_SENTRY_DSN (or SENTRY_DSN)   enable reporting to that Sentry / Bugsink project
 *   HELM_TELEMETRY=0 / DO_NOT_TRACK=1 force it off (Helm Desktop sets this when the user opts out)
 *   HELM_SENTRY_ENVIRONMENT           override `production` / `development`
 *
 * Every event is scrubbed (tokens, transcripts, prompts, URL queries, home-dir
 * usernames) and rate-limited (3 per fingerprint, 30 per process) before it
 * leaves the machine.
 */
import { createSentryReporter, installProcessErrorHandlers, resolveSentryDsn, type SentryFetch, type SentryReporter } from "@helm/protocol";
import { HELMD_RELEASE_BUILD, HELMD_VERSION } from "./config";

export interface DaemonReporterOptions {
  env?: Record<string, string | undefined>;
  fetch?: SentryFetch;
}

export function createDaemonReporter(opts: DaemonReporterOptions = {}): SentryReporter {
  const env = opts.env ?? process.env;
  return createSentryReporter({
    dsn: resolveSentryDsn(env),
    release: `helm@${HELMD_VERSION}`,
    environment: env.HELM_SENTRY_ENVIRONMENT?.trim() || (HELMD_RELEASE_BUILD ? "production" : "development"),
    sdkName: "helm.helmd",
    tags: { service: "helmd", os: process.platform, arch: process.arch },
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
}

/** Create the reporter and, when active, hook uncaught exceptions / unhandled rejections. */
export function installDaemonErrorReporting(opts: DaemonReporterOptions = {}): SentryReporter {
  const reporter = createDaemonReporter(opts);
  installProcessErrorHandlers(reporter, process, { log: (message) => console.error(`helmd: ${message}`) });
  return reporter;
}
