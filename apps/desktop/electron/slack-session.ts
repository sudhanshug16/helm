/**
 * Pure helpers for reading the owner's signed-in Slack web session out of
 * Helm Desktop's browser (no AppleScript, Keychain or Chrome profile access):
 * the `d` cookie from the browser session's cookie jar plus the per-workspace
 * `xoxc-` tokens Slack's web client keeps in `localStorage.localConfig_v2`.
 *
 * Never log the values these helpers return.
 */
import { createHash } from "node:crypto";
import type { DesktopSlackSession, DesktopSlackWorkspace } from "../src/lib/desktop-bridge";

const XOXC = /^xoxc-[A-Za-z0-9-]{8,}$/;
const XOXD = /^xoxd-[A-Za-z0-9%+/=_-]{8,}$/;
const TEAM_ID = /^[A-Z0-9]{2,32}$/;

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** `app.slack.com` / `<team>.slack.com` pages (where Slack's web client keeps its session). */
export function isSlackUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && /(^|\.)slack\.com$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

/** A valid `d` session cookie value, else undefined. */
export function validSlackCookie(value: unknown): string | undefined {
  return typeof value === "string" && XOXD.test(value.trim()) ? value.trim() : undefined;
}

function workspaceFrom(entry: Raw, key?: string): DesktopSlackWorkspace | undefined {
  const token = text(entry.token) ?? text(entry.api_token);
  const teamId = text(entry.id) ?? text(entry.team_id) ?? key;
  if (!token || !XOXC.test(token) || !teamId || !TEAM_ID.test(teamId)) return undefined;
  const name = text(entry.name) ?? text(entry.team_name);
  const domain = text(entry.domain) ?? text(entry.team_domain);
  const url = text(entry.url) ?? text(entry.team_url);
  return { teamId, token, ...(name ? { name } : {}), ...(domain ? { domain } : {}), ...(url ? { url } : {}) };
}

/**
 * Parse Slack's `localConfig_v2` JSON (`{ teams: { T…: { id, name, domain, url, token } }, lastActiveTeamId }`) into
 * valid `xoxc-` workspaces, the last active workspace first. Malformed input yields `[]`.
 */
export function parseSlackLocalConfig(rawJson: string | null | undefined): DesktopSlackWorkspace[] {
  if (!rawJson) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !isRecord(parsed.teams)) return [];
  const byTeam = new Map<string, DesktopSlackWorkspace>();
  for (const [key, entry] of Object.entries(parsed.teams)) {
    if (!isRecord(entry)) continue;
    const workspace = workspaceFrom(entry, key);
    if (workspace && !byTeam.has(workspace.teamId)) byTeam.set(workspace.teamId, workspace);
  }
  const list = [...byTeam.values()];
  const active = text(parsed.lastActiveTeamId);
  return active ? [...list.filter((w) => w.teamId === active), ...list.filter((w) => w.teamId !== active)] : list;
}

/** Merge workspace lists (earlier lists win per team id). */
export function mergeSlackWorkspaces(...lists: DesktopSlackWorkspace[][]): DesktopSlackWorkspace[] {
  const byTeam = new Map<string, DesktopSlackWorkspace>();
  for (const list of lists) for (const w of list) if (!byTeam.has(w.teamId)) byTeam.set(w.teamId, w);
  return [...byTeam.values()];
}

/**
 * Page script (runs in the Slack tab's main world). Returns a JSON string with the raw `localConfig_v2` and the
 * legacy `TS.boot_data` token, or null. Kept ASCII-only (Bun escapes non-ASCII in inlined strings).
 */
export const SLACK_EXTRACT_SCRIPT = `(() => {
  try {
    var out = { localConfig: null, boot: null };
    try { out.localConfig = window.localStorage.getItem("localConfig_v2"); } catch (e) {}
    try {
      var b = window.TS && window.TS.boot_data;
      if (b && typeof b.api_token === "string") {
        out.boot = { team_id: b.team_id, team_name: b.team_name, team_domain: b.team_domain, team_url: b.team_url, api_token: b.api_token };
      }
    } catch (e) {}
    return JSON.stringify(out);
  } catch (e) { return null; }
})()`;

/** Workspaces from one {@link SLACK_EXTRACT_SCRIPT} result. */
export function parseSlackPageExtract(raw: unknown): DesktopSlackWorkspace[] {
  if (typeof raw !== "string") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const fromConfig = parseSlackLocalConfig(typeof parsed.localConfig === "string" ? parsed.localConfig : undefined);
  const boot = isRecord(parsed.boot) ? workspaceFrom(parsed.boot) : undefined;
  return mergeSlackWorkspaces(fromConfig, boot ? [boot] : []);
}

/** Order-insensitive SHA-256 over the cookie + workspaces: changes on a new login, added workspace or rotated token. */
export function slackSessionFingerprint(session: DesktopSlackSession): string {
  const workspaces = [...session.workspaces]
    .map((w) => ({ teamId: w.teamId, token: w.token, name: w.name ?? "", domain: w.domain ?? "", url: w.url ?? "" }))
    .sort((a, b) => a.teamId.localeCompare(b.teamId));
  return createHash("sha256").update(JSON.stringify({ cookieD: session.cookieD, workspaces })).digest("hex");
}

/** Tracks the last emitted fingerprint so the shell only hears about real changes. */
export class SlackSessionChangeDetector {
  private last?: string;

  /** True when `session` differs from the last one seen (and remembers it). */
  changed(session: DesktopSlackSession): boolean {
    const next = slackSessionFingerprint(session);
    if (next === this.last) return false;
    this.last = next;
    return true;
  }

  reset(): void {
    this.last = undefined;
  }
}
