import { z } from "zod";

/**
 * Joining a Hub with a link. The link holds a token that works once and for a short time, never a key: the app that
 * opens it trades the token for a key of its own.
 *
 * - `<hub>/join/<token>`: an invite an admin made (`/api/invites/:token`).
 * - `<hub>/join/device/<token>`: another phone or computer of someone who is signed in (`/api/device-links/:token`).
 *
 * Both answer the same: `GET` says who the link is for, `POST …/accept` gives the key.
 */
export const HubInviteSchema = z.object({
  /** Which Hub this is, whatever address the link has. The same as `HubIdentity.hubId`. */
  hubId: z.string().min(1),
  hubName: z.string().min(1),
  name: z.string(),
  email: z.string(),
  expiresAt: z.string(),
});
export type HubInvite = z.infer<typeof HubInviteSchema>;

/** An invite as `hub.invite` answers it. */
export const HubInviteForPodSchema = HubInviteSchema.extend({
  hubUrl: z.string(),
  /** The account this computer holds the chats and secrets of, when joining gives them to another one. No email: not known. */
  leaves: z.object({ url: z.string(), email: z.string() }).nullable(),
});
export type HubInviteForPod = z.infer<typeof HubInviteForPodSchema>;

export const HubInviteAcceptInputSchema = z.object({ deviceName: z.string().trim().min(1).max(80) });
export const HubInviteAcceptedSchema = z.object({ hubUrl: z.string().min(1), key: z.string().min(1) });
export type HubInviteAccepted = z.infer<typeof HubInviteAcceptedSchema>;

/** A link to join with, and until when it works. */
export const HubDeviceLinkSchema = z.object({ url: z.string().min(1), expiresAt: z.string() });
export type HubDeviceLink = z.infer<typeof HubDeviceLinkSchema>;

export interface HubJoinLink {
  /** Address of the Hub, no trailing slash. */
  hubUrl: string;
  /** The link as a web address. */
  link: string;
  /** Where the Hub answers for this token. */
  apiPath: string;
}

const JOIN = /^(.*)\/join\/(device\/)?([A-Za-z0-9_-]{8,256})\/?$/;

/** Reads a join link, as a web address or as `helm://join?link=…`. Undefined for anything else. */
export function parseHubJoinLink(raw: unknown): HubJoinLink | undefined {
  if (typeof raw !== "string" || raw.length > 2_048) return undefined;
  let url: URL;
  try {
    url = new URL(raw.trim());
    if (url.protocol === "helm:") {
      if (!/^helm:\/\/join\/?\?/i.test(raw.trim())) return undefined;
      url = new URL(url.searchParams.get("link") ?? "");
    }
  } catch {
    return undefined;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return undefined;
  const [, base, device, token] = JOIN.exec(url.pathname) ?? [];
  if (base === undefined || !token) return undefined;
  const hubUrl = `${url.origin}${base}`;
  return { hubUrl, link: `${hubUrl}/join/${device ?? ""}${token}`, apiPath: `/api/${device ? "device-links" : "invites"}/${token}` };
}

/** The address that opens the Helm app with a join link. */
export const helmJoinUri = (link: string): string => `helm://join?link=${encodeURIComponent(link)}`;

/** Asks the Hub about a join link, or with `accept` trades its token for a key. The phone, the daemon and the CLI use this. */
export async function requestHubJoin<S extends z.ZodType>(
  join: HubJoinLink,
  schema: S,
  opts: { accept?: { deviceName: string }; fetch: (url: string, init: RequestInit) => Promise<Response> },
): Promise<z.output<S>> {
  // Not `AbortSignal.timeout`: React Native has none.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 20_000);
  let res: Response;
  try {
    res = await opts.fetch(`${join.hubUrl}${join.apiPath}${opts.accept ? "/accept" : ""}`, {
      ...(opts.accept ? { method: "POST", body: JSON.stringify(opts.accept) } : { method: "GET" }),
      headers: { accept: "application/json", ...(opts.accept ? { "content-type": "application/json" } : {}) },
      signal: abort.signal,
    });
  } catch {
    throw new Error(`${new URL(join.hubUrl).host} did not answer. Check your connection and try again.`);
  } finally {
    clearTimeout(timer);
  }
  // Used, expired and unknown look the same on purpose; a Hub in trouble does not.
  if (res.status >= 500) throw new Error(`${new URL(join.hubUrl).host} has a problem right now. Try again in a minute.`);
  if (res.status === 429) throw new Error("Too many tries. Wait a minute and try again.");
  if (!res.ok) throw new Error("This link no longer works. Ask for a new one.");
  const parsed = schema.safeParse(await res.json().catch(() => undefined));
  if (!parsed.success) throw new Error(`${new URL(join.hubUrl).host} is not a Helm Hub this Helm can talk to.`);
  return parsed.data;
}

/* ------------------------------ who joined ------------------------------ */

/** One person as the admin sees them: when, how much and what it cost. Never what they wrote. */
export const HubPersonSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["member", "admin"]),
  disabled: z.boolean(),
  /** First device or key that was used; null: has not joined yet. */
  joinedAt: z.string().nullable(),
  /** Last time one of their own devices reached the Hub (their container does not count). */
  lastSeenAt: z.string().nullable(),
  /** Last request to an AI model in the last 30 days. */
  lastAgentUseAt: z.string().nullable(),
  requests30d: z.number().int().nonnegative(),
  spend7dUsd: z.number().nonnegative(),
  spend30dUsd: z.number().nonnegative(),
  /** State of their always-on container, null without one. */
  cloudPod: z.string().nullable(),
});
export type HubPerson = z.infer<typeof HubPersonSchema>;
