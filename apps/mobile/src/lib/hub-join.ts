import { HubInviteAcceptedSchema, HubInviteSchema, parseHubJoinLink, requestHubJoin, type HubInvite, type HubJoinLink } from "@helm/protocol";

/** `fetch` with a call of its own, so tests can replace the global one. */
const send = (url: string, init: RequestInit) => fetch(url, init);

/**
 * Joining a Hub with the link a QR code or an invite opened. The phone works through the person's always-on container
 * on the Hub, so joining is done once that container answers.
 */
export class HubJoin {
  readonly link: HubJoinLink;
  /** This phone's own key. The link works once, so a container that is not ready must not cost a new link. */
  private key?: string;

  constructor(raw: string) {
    const link = parseHubJoinLink(raw);
    if (!link) throw new Error("That is not an invite link. Open the link again, or scan the code on your computer.");
    this.link = link;
  }

  get host(): string { return new URL(this.link.hubUrl).host; }

  /** Who the link is for. Reading it does not use it up. */
  read(): Promise<HubInvite> { return requestHubJoin(this.link, HubInviteSchema, { fetch: send }); }

  /** Address, token and name of the pod this phone talks to from now on. */
  async join(deviceName: string, opts: { clientId?: string; clientProof?: string } = {}): Promise<{ url: string; token: string; name: string }> {
    this.key ??= (await requestHubJoin(this.link, HubInviteAcceptedSchema, {
      accept: {
        deviceName: deviceName.trim().slice(0, 80) || "Phone",
        kind: "phone",
        ...(opts.clientId ? { clientId: opts.clientId } : {}),
        ...(opts.clientProof ? { clientProof: opts.clientProof } : {}),
      },
      fetch: send,
    })).apiKey.key;
    const timezone = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; } })();
    const res = await send(`${this.link.hubUrl}/api/cloud/pod/ensure`, {
      method: "POST", headers: { authorization: `Bearer ${this.key}`, "content-type": "application/json" }, body: JSON.stringify(timezone ? { timezone } : {}),
    }).catch(() => undefined);
    const body = res?.ok ? await res.json().catch(() => undefined) as { pod?: { proxyUrl?: string } } | undefined : undefined;
    if (!body?.pod?.proxyUrl) {
      throw new Error("You joined, but your always-on container is not ready. Try again in a minute. If it stays like this, ask your admin whether the Hub has a server for containers.");
    }
    return { url: body.pod.proxyUrl, token: this.key, name: this.host };
  }
}
