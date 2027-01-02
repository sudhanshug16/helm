import { z } from "zod";
import { cleanDeviceName, ClientProofSchema } from "./device-name";

/**
 * Joining a Hub with a link, `<hub>/join#<token>`. The token works once and for a limited time, and is never a key: the
 * app that opens the link trades it for a key of its own. It is behind the `#`, so it is in no server's or proxy's log.
 * An admin makes one for somebody new, and everybody for their own next phone or computer.
 */

/** What `POST /api/invites/read` says about a link. Reading does not use it up. */
/** A tool of the company's template that runs as a program on each computer that takes the template. */
export const HubTemplateCommandSchema = z.object({ name: z.string(), command: z.string() });
export type HubTemplateCommand = z.infer<typeof HubTemplateCommandSchema>;

export const HubInviteSchema = z.object({
  /** Which Hub this is, whatever address the link has. The same as `HubIdentity.hubId`. */
  hubId: z.string().min(1),
  hubName: z.string().min(1),
  hubIcon: z.string().optional(),
  name: z.string(),
  email: z.string(),
  expiresAt: z.string(),
  /** What joining sets up to run on the computer, for the person to see before they agree. */
  commands: z.array(HubTemplateCommandSchema),
});
export type HubInvite = z.infer<typeof HubInviteSchema>;

/** An invite as `hub.invite` answers it. */
export const HubInviteForPodSchema = HubInviteSchema.extend({
  hubUrl: z.string(),
  /** The account this computer holds the chats and secrets of, when joining gives them to another one. No email: not known. */
  leaves: z.object({ url: z.string(), email: z.string() }).nullable(),
});
export type HubInviteForPod = z.infer<typeof HubInviteForPodSchema>;

export const HubDeviceKindSchema = z.enum(["phone", "computer"]);
export type HubDeviceKind = z.infer<typeof HubDeviceKindSchema>;

export const HubInviteReadInputSchema = z.object({ token: z.string().min(20).max(200) });
export const HubInviteAcceptInputSchema = HubInviteReadInputSchema.extend({
  deviceName: z.string().transform((v) => cleanDeviceName(v)).pipe(z.string().min(1).max(80)),
  kind: HubDeviceKindSchema.optional(),
  clientId: z.string().trim().min(1).max(120).optional(),
  clientProof: ClientProofSchema.optional(),
});
/** What `POST /api/invites/accept` answers. The key is shown this once. */
export const HubInviteAcceptedSchema = z.object({ hubUrl: z.string(), email: z.string(), name: z.string(), apiKey: z.object({ key: z.string().min(1) }) });

/** A link to join with, and until when it works. */
export const HubInviteLinkSchema = z.object({ url: z.string().min(1), expiresAt: z.string() });
export type HubInviteLink = z.infer<typeof HubInviteLinkSchema>;

export interface HubJoinLink {
  /** Address of the Hub, no trailing slash. */
  hubUrl: string;
  /** The link as a web address. */
  link: string;
  token: string;
}

export const hubJoinLink = (hubUrl: string, token: string): HubJoinLink => ({ hubUrl, link: `${hubUrl}/join#${token}`, token });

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
  const base = /^(.*)\/join\/?$/.exec(url.pathname)?.[1], token = /^#([A-Za-z0-9_-]{20,200})$/.exec(url.hash)?.[1];
  return base === undefined || !token ? undefined : hubJoinLink(`${url.origin}${base}`, token);
}

/** The address that opens the Helm app with a join link. */
export const helmJoinUri = (link: string): string => `helm://join?link=${encodeURIComponent(link)}`;

/** Asks the Hub about a join link, or with `accept` trades its token for a key. The phone, the daemon and the CLI use this. */
export async function requestHubJoin<S extends z.ZodType>(
  join: HubJoinLink,
  schema: S,
  opts: { accept?: { deviceName: string; kind?: HubDeviceKind; clientId?: string; clientProof?: string }; fetch: (url: string, init: RequestInit) => Promise<Response> },
): Promise<z.output<S>> {
  const host = new URL(join.hubUrl).host;
  // Not `AbortSignal.timeout`: React Native has none.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 20_000);
  let res: Response;
  try {
    res = await opts.fetch(`${join.hubUrl}/api/invites/${opts.accept ? "accept" : "read"}`, {
      method: "POST", body: JSON.stringify({ token: join.token, ...opts.accept }), headers: { accept: "application/json", "content-type": "application/json" }, signal: abort.signal,
    });
  } catch {
    throw new Error(`${host} did not answer. Check your connection and try again.`);
  } finally {
    clearTimeout(timer);
  }
  if (res.status >= 500) throw new Error(`${host} has a problem right now. Try again in a minute.`);
  if (res.status === 429) throw new Error("Too many tries. Wait a minute and try again.");
  const body: unknown = await res.json().catch(() => undefined);
  if (res.status === 410) {
    // Used, expired or unknown: the Hub says which. That it was used already can mean that somebody else has the account.
    const { error } = (body ?? {}) as { error?: unknown };
    throw new Error(typeof error === "string" && error ? error.slice(0, 300) : "This link no longer works. Ask for a new one.");
  }
  const parsed = res.ok ? schema.safeParse(body) : undefined;
  if (!parsed?.success) throw new Error(`${host} is not a Helm Hub this Helm can talk to.`);
  return parsed.data;
}

/* ------------------------------ who joined ------------------------------ */

/** One person as the admin sees them: when, how much and what it cost. Never what they wrote. */
export const HubPersonSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["member", "person", "editor", "admin"]),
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
