/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Sentry DSN for renderer crash & error reporting (set by the release workflow; empty for local builds). */
  readonly VITE_SENTRY_DSN?: string;
}
