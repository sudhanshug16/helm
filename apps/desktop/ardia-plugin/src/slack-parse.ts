/**
 * Pure helpers for Connect Slack: which addresses are Slack's, and what the Slack page returns, as xoxc- workspaces.
 * Addresses are read as text: Ardia's plugin runtime has no complete `URL`. The `d` cookie and tokens are the person's whole Slack
 * account; nothing here logs or returns them anywhere but to {@link connectSlack}'s one call to helmd.
 */
export type Workspace = { teamId: string; token: string; name?: string; domain?: string; url?: string };

const XOXC = /^xoxc-[A-Za-z0-9-]{8,}$/;
const TEAM = /^[A-Z0-9]{2,32}$/;
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined);

/** Slack's web app, the one place that keeps the sign-in. */
export function isSlack(url: string | undefined): boolean {
  return /^https:\/\/app\.slack\.com(:443)?([/?#]|$)/i.test(url ?? "");
}

function workspaceFrom(entry: Record<string, unknown>, key?: string): Workspace | undefined {
  const token = text(entry.token) ?? text(entry.api_token);
  const teamId = text(entry.id) ?? text(entry.team_id) ?? key;
  if (!token || !XOXC.test(token) || !teamId || !TEAM.test(teamId)) return undefined;
  return { teamId, token, ...(text(entry.name) ?? text(entry.team_name) ? { name: text(entry.name) ?? text(entry.team_name) } : {}),
    ...(text(entry.domain) ?? text(entry.team_domain) ? { domain: text(entry.domain) ?? text(entry.team_domain) } : {}),
    ...(text(entry.url) ?? text(entry.team_url) ? { url: text(entry.url) ?? text(entry.team_url) } : {}) };
}

/** Slack's `localConfig_v2` as workspaces with a usable token, the one last used first: helmd takes it when none is named. */
export function parseWorkspaces(raw: unknown): Workspace[] {
  let config: Record<string, unknown> | undefined;
  try { config = record(JSON.parse(String(raw))); } catch { return []; }
  const found = new Map<string, Workspace>();
  for (const [key, entry] of Object.entries(record(config?.teams) ?? {})) {
    const workspace = record(entry) && workspaceFrom(entry as Record<string, unknown>, key);
    if (workspace && !found.has(workspace.teamId)) found.set(workspace.teamId, workspace);
  }
  const last = text(config?.lastActiveTeamId);
  return [...found.values()].sort((a, b) => Number(b.teamId === last) - Number(a.teamId === last));
}

/**
 * Runs beside the Slack page, in a world of its own: the page's code can't change what this relies on, and it sees no more
 * than that site's storage. It looks at the address in the same step, so a tab that has moved on gives nothing. ASCII only.
 */
export const EXTRACT = `(() => location.protocol === "https:" && location.hostname === "app.slack.com" ? localStorage.getItem("localConfig_v2") : null)()`;

/** helmd on this computer, by the address the plugin uses for it. The account values go nowhere else. */
export function isThisComputer(base: string): boolean {
  return /^http:\/\/(127\.0\.0\.1|\[::1\]|(helm\.)?localhost)(:\d+)?\/?$/.test(base);
}

/** Helm's own Settings page, at the address this plugin was given. */
export function isSettings(url: string, base: string): boolean {
  const start = `${base}/app/?`;
  return url.startsWith(start) && url.slice(start.length).split("#")[0]!.split("&").includes("popout=section:settings");
}
