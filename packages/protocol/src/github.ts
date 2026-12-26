import { z } from "zod";
import { Timestamp } from "./common";

/**
 * First-party GitHub PR integration settings (synced setting `integration.github`).
 *
 * Disabled by default (Developer Mode). Supports both Hub-relayed durable webhooks
 * (`hubWebhookSlug`) and optional pod-side REST polling via a PAT or local `gh` CLI.
 * Raw tokens never travel in this synced setting; they live in the pod's secret store.
 */
export const GITHUB_INTEGRATION_SETTING_KEY = "integration.github";
/** Default secret reference for a personal access token stored in the pod's secret store. */
export const DEFAULT_GITHUB_TOKEN_REF = "secret:github_pat";

export const GithubAuthMode = z.enum(["auto", "pat", "gh"]);
export type GithubAuthMode = z.infer<typeof GithubAuthMode>;

export const GithubAuthSource = z.enum(["none", "pat", "env", "gh"]);
export type GithubAuthSource = z.infer<typeof GithubAuthSource>;

export const GithubIntegrationConfig = z.object({
  /** Opt-in switch. False by default so non-technical workspaces never require GitHub. */
  enabled: z.boolean().default(false),
  /** How the pod resolves a GitHub API token for testing and optional fallback polling. */
  authMode: GithubAuthMode.default("auto"),
  /** Secret reference (`secret:github_pat` / `env:GITHUB_TOKEN`), never a raw token. */
  tokenRef: z.string().trim().min(1).optional(),
  /** Fallback poll cadence in seconds when polling is enabled. */
  pollIntervalSec: z.number().int().min(15).max(3600).default(45),
  /** Wake the linked chat's agent when a new PR event arrives. */
  autoWake: z.boolean().default(true),
  /** Automatically move linked tasks to `shipped` when their PR merges. */
  autoShipOnMerge: z.boolean().default(true),
  /** Post a merge notification into the linked chat (waking if `autoWake` is true). */
  wakeOnMerge: z.boolean().default(true),
  watchIssueComments: z.boolean().default(true),
  watchReviewComments: z.boolean().default(true),
  watchReviews: z.boolean().default(true),
  /** GitHub logins whose comments/reviews are ignored (bots, noisy automation, etc.). */
  ignoreLogins: z.array(z.string().trim().min(1)).default([]),
  /** Ignore comments/reviews authored by the authenticated GitHub user to avoid self-echo loops. */
  ignoreSelf: z.boolean().default(true),
  /** Optional Helm Hub webhook source slug (e.g. `github`) backing durable webhook delivery. */
  hubWebhookSlug: z.string().trim().min(1).max(64).optional(),
});
export type GithubIntegrationConfig = z.infer<typeof GithubIntegrationConfig>;

/** Partial patch for `integrations.github.set`; `null` clears optional overrides (`tokenRef`, `hubWebhookSlug`). */
export const GithubIntegrationConfigPatch = z.object({
  enabled: z.boolean().optional(),
  authMode: GithubAuthMode.optional(),
  tokenRef: z.string().trim().min(1).nullish(),
  pollIntervalSec: z.number().int().min(15).max(3600).optional(),
  autoWake: z.boolean().optional(),
  autoShipOnMerge: z.boolean().optional(),
  wakeOnMerge: z.boolean().optional(),
  watchIssueComments: z.boolean().optional(),
  watchReviewComments: z.boolean().optional(),
  watchReviews: z.boolean().optional(),
  ignoreLogins: z.array(z.string().trim().min(1)).optional(),
  ignoreSelf: z.boolean().optional(),
  hubWebhookSlug: z.string().trim().min(1).max(64).nullish(),
});
export type GithubIntegrationConfigPatch = z.infer<typeof GithubIntegrationConfigPatch>;

/** Apply a partial GitHub integration patch without clobbering untouched keys. */
export function mergeGithubIntegrationConfig(
  current: GithubIntegrationConfig,
  patch: GithubIntegrationConfigPatch,
): GithubIntegrationConfig {
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return GithubIntegrationConfig.parse(next);
}

/** Live GitHub integration status snapshot returned by `integrations.github.get/set`. */
export const GithubIntegrationStatus = z.object({
  configured: z.boolean(),
  enabled: z.boolean(),
  authSource: GithubAuthSource.default("none"),
  login: z.string().optional(),
  lastPollAt: Timestamp.optional(),
  lastError: z.string().optional(),
  watchedPrCount: z.number().int().nonnegative().default(0),
  hubWebhookUrl: z.string().optional(),
});
export type GithubIntegrationStatus = z.infer<typeof GithubIntegrationStatus>;
