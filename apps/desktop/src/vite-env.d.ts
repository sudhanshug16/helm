/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Sentry DSN for renderer crash & error reporting (set by the release workflow; empty for local builds). */
  readonly VITE_SENTRY_DSN?: string;
  /** Release version for web-mode reporting (Desktop reads it from the main process). */
  readonly VITE_HELM_VERSION?: string;
}
