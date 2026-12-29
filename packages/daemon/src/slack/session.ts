import { SlackSessionSyncInput, type SlackSessionStatus, type SlackWorkspaceSummary } from "@helm/protocol";
import type { z } from "zod";
import type { SecretStore } from "../secrets";

/** Pod-local secret holding the browser session (JSON). Secret names allow `[\w./-]` only, so `.` instead of `:`. */
export const SLACK_SESSION_SECRET = "slack.browser_session";

const TOKEN = /^xox[cbp]-[A-Za-z0-9-]{8,}$/;
const COOKIE_D = /^xoxd-[A-Za-z0-9%+/=_-]{8,}$/;
const TEAM_ID = /^[A-Z0-9]{2,32}$/;

export type SlackCredentialSource = "browser" | "manual" | "bot";

/** Everything needed to call the Slack Web API for one workspace. Never leaves the daemon. */
export interface SlackCredentials {
  teamId: string;
  name?: string;
  domain?: string;
  url?: string;
  token: string;
  cookieD?: string;
  source: SlackCredentialSource;
}

interface StoredWorkspace {
  teamId: string;
  name?: string;
  domain?: string;
  url?: string;
  token: string;
}

interface StoredSession {
  version: 1;
  source: "browser" | "manual";
  cookieD?: string;
  workspaces: StoredWorkspace[];
  updatedAt: string;
}

export class SlackSessionError extends Error {}

const tokenType = (token: string) => token.slice(0, 4) as "xoxc" | "xoxb" | "xoxp";

/** `https://acme.slack.com/` only (never forward credentials to a lookalike host). */
export function normalizeWorkspaceUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !/^[a-z0-9-]+(\.enterprise)?\.slack\.com$/i.test(parsed.hostname)) return undefined;
    return `https://${parsed.hostname.toLowerCase()}/`;
  } catch {
    return undefined;
  }
}

const summary = (w: StoredWorkspace | SlackCredentials): SlackWorkspaceSummary => ({
  teamId: w.teamId,
  ...(w.name ? { name: w.name } : {}),
  ...(w.domain ? { domain: w.domain } : {}),
  ...(w.url ? { url: w.url } : {}),
  tokenType: tokenType(w.token),
});

/** Nothing can sign in any more: that was done in the browser Helm used to have. */
export const SLACK_NOT_CONNECTED = "Slack is not connected, and this version of Helm can't sign in to Slack. A Slack bot token, if the owner sets one, gives these tools what that bot may do.";

/**
 * The owner's Slack credentials for Helm's native Slack tools: the signed-in
 * session (`xoxc-` tokens + the `d` cookie) an older Helm Desktop saved into
 * the pod-local {@link SecretStore} (`secrets.json`, mode 0600, never
 * replicated), falling back to the Events connector's bot token. Only
 * {@link status} — which carries no secret — ever crosses the RPC boundary.
 */
export class SlackSessionStore {
  private cached?: StoredSession | null;

  constructor(
    private readonly secrets: SecretStore,
    private readonly opts: { botToken?: () => string | undefined; clock?: () => Date } = {},
  ) {}

  private now(): string {
    return (this.opts.clock?.() ?? new Date()).toISOString();
  }

  private load(): StoredSession | undefined {
    if (this.cached !== undefined) return this.cached ?? undefined;
    const raw = this.secrets.resolveRef(`secret:${SLACK_SESSION_SECRET}`);
    let parsed: StoredSession | null = null;
    if (raw) {
      try {
        const value = JSON.parse(raw) as StoredSession;
        if (value?.version === 1 && Array.isArray(value.workspaces) && value.workspaces.length) parsed = value;
      } catch {
        parsed = null;
      }
    }
    this.cached = parsed;
    return parsed ?? undefined;
  }

  /** Validate and store a session. Throws {@link SlackSessionError} on malformed credentials (never echoing them). */
  sync(raw: z.input<typeof SlackSessionSyncInput>): { workspaces: SlackWorkspaceSummary[]; updatedAt: string } {
    const input = SlackSessionSyncInput.parse(raw);
    const byTeam = new Map<string, StoredWorkspace>();
    for (const w of input.workspaces) {
      if (!TEAM_ID.test(w.teamId)) throw new SlackSessionError(`Invalid Slack team id for workspace ${w.name ?? "(unnamed)"}`);
      if (!TOKEN.test(w.token)) throw new SlackSessionError(`Workspace ${w.name ?? w.teamId} has no valid xoxc-/xoxb-/xoxp- token`);
      const url = normalizeWorkspaceUrl(w.url) ?? (w.domain && /^[a-z0-9-]+$/i.test(w.domain) ? `https://${w.domain.toLowerCase()}.slack.com/` : undefined);
      byTeam.set(w.teamId, {
        teamId: w.teamId,
        token: w.token,
        ...(w.name ? { name: w.name } : {}),
        ...(w.domain ? { domain: w.domain.toLowerCase() } : {}),
        ...(url ? { url } : {}),
      });
    }
    const workspaces = [...byTeam.values()];
    const cookieD = input.cookieD.trim();
    if (cookieD && !COOKIE_D.test(cookieD)) throw new SlackSessionError("The Slack d cookie must start with xoxd-");
    if (!cookieD && workspaces.some((w) => w.token.startsWith("xoxc-"))) {
      throw new SlackSessionError("Slack browser tokens (xoxc-) need the d session cookie");
    }
    const session: StoredSession = {
      version: 1,
      source: input.source,
      ...(cookieD ? { cookieD } : {}),
      workspaces,
      updatedAt: this.now(),
    };
    this.secrets.set(SLACK_SESSION_SECRET, JSON.stringify(session));
    this.cached = session;
    return { workspaces: workspaces.map(summary), updatedAt: session.updatedAt };
  }

  clear(): void {
    if (this.secrets.has(SLACK_SESSION_SECRET)) this.secrets.delete(SLACK_SESSION_SECRET);
    this.cached = null;
  }

  /** True when a browser session is synced (not counting the bot fallback). */
  get hasSession(): boolean {
    return !!this.load();
  }

  /** True when any credentials (session or bot token) can reach Slack. */
  get available(): boolean {
    return this.hasSession || !!this.opts.botToken?.();
  }

  /** Non-secret summary for Settings and RPC. */
  status(): SlackSessionStatus {
    const session = this.load();
    if (session) {
      return {
        connected: true,
        source: session.source,
        cookiePresent: !!session.cookieD,
        updatedAt: session.updatedAt,
        workspaces: session.workspaces.map(summary),
      };
    }
    const bot = this.opts.botToken?.();
    return bot
      ? { connected: true, source: "bot", cookiePresent: false, workspaces: [] }
      : { connected: false, cookiePresent: false, workspaces: [] };
  }

  /** Every workspace's credentials (bot fallback: one pseudo workspace). */
  all(): SlackCredentials[] {
    const session = this.load();
    if (session) return session.workspaces.map((w) => this.creds(session, w));
    const bot = this.opts.botToken?.();
    return bot ? [{ teamId: "bot", name: "Slack bot", token: bot, source: "bot" }] : [];
  }

  /**
   * Credentials for `workspace` (team id, domain, workspace URL host, or case-insensitive name);
   * the first (most recently active) workspace when omitted, else the Events connector's bot token.
   */
  resolve(workspace?: string): SlackCredentials {
    const session = this.load();
    if (!session) {
      const bot = this.opts.botToken?.();
      if (bot) return { teamId: "bot", name: "Slack bot", token: bot, source: "bot" };
      throw new SlackSessionError(SLACK_NOT_CONNECTED);
    }
    const pick = workspace?.trim() ? findWorkspace(session.workspaces, workspace.trim()) : session.workspaces[0];
    if (!pick) {
      const names = session.workspaces.map((w) => w.name ?? w.domain ?? w.teamId).join(", ");
      throw new SlackSessionError(`No synced Slack workspace matches "${workspace}". Available: ${names}`);
    }
    return this.creds(session, pick);
  }

  private creds(session: StoredSession, w: StoredWorkspace): SlackCredentials {
    return { ...w, ...(session.cookieD ? { cookieD: session.cookieD } : {}), source: session.source };
  }
}

function hostOf(value: string): string | undefined {
  try {
    return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function findWorkspace(list: StoredWorkspace[], selector: string): StoredWorkspace | undefined {
  const lower = selector.toLowerCase();
  const host = selector.includes(".") || selector.includes("/") ? hostOf(selector) : undefined;
  return list.find((w) => w.teamId === selector)
    ?? list.find((w) => w.domain === lower)
    ?? (host ? list.find((w) => (w.url && hostOf(w.url) === host) || (w.domain && host === `${w.domain}.slack.com`)) : undefined)
    ?? list.find((w) => w.name?.toLowerCase() === lower);
}
