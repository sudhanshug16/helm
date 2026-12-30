import type { HelmCore } from "@helm/core";
import { HUB_EVENT_HANDLERS, type HubEventClaimResponse, type HubQueuedEvent, type ThreadLink } from "@helm/protocol";
import type { EventBus } from "../events/bus";
import type { GithubConnector } from "../events/connectors/github";
import type { SlackConnector } from "../events/connectors/slack";
import { errorMessage, type Logger } from "../util/log";

export interface HubEventClaimer {
  claimEvent(eventId: string, handler: string): Promise<HubEventClaimResponse>;
  releaseEventClaim(eventId: string, handler: string): Promise<{ ok: boolean; released: boolean }>;
}

export interface HubEventRouterDeps {
  core: HelmCore;
  bus: EventBus;
  hubClient: HubEventClaimer;
  github: Pick<GithubConnector, "handleParsedEvent">;
  slack: Pick<SlackConnector, "parseEnvelope" | "handleEnvelope">;
  logger?: Logger;
}

export interface HubRouteOutcome {
  route: "github" | "slack" | "generic";
  skipped?: "claimed_elsewhere" | "suppressed";
  deliveredLinks?: number;
}

const MAX_GENERIC_PAYLOAD_CHARS = 4_000;

function getHeader(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      const trimmed = v.trim();
      return trimmed || undefined;
    }
  }
  return undefined;
}

function deriveGithubEventName(event: HubQueuedEvent): string {
  const fromHeader = getHeader(event.headers, "x-github-event");
  if (fromHeader) return fromHeader.toLowerCase();
  // e.g. `github.pull_request.merged` -> `pull_request`
  const parts = event.topic.split(".");
  if (parts[0] === "github" && parts[1]) return parts[1].toLowerCase();
  return "unknown";
}

function summarizeGenericPayload(topic: string, payload: Record<string, unknown>): string {
  for (const key of ["summary", "title", "message", "text", "event", "type"] as const) {
    const v = payload[key];
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 500);
  }
  return topic.slice(0, 500);
}

function formatGenericWebhookMessage(
  event: HubQueuedEvent,
  name: string,
  linkKind: string,
  externalId: string | undefined,
): string {
  const summary = summarizeGenericPayload(event.topic, event.payload);
  const tag = externalId ? ` (${linkKind}: ${externalId})` : "";
  const header = `[webhook ${name}] ${event.topic}${tag}`;
  const rawJson = JSON.stringify(event.payload, null, 2);
  const clipped =
    rawJson.length > MAX_GENERIC_PAYLOAD_CHARS
      ? `${rawJson.slice(0, MAX_GENERIC_PAYLOAD_CHARS)}\n…`
      : rawJson;
  const parts = [header];
  if (summary && summary !== event.topic) parts.push(summary);
  if (rawJson && rawJson !== "{}") parts.push(`\`\`\`json\n${clipped}\n\`\`\``);
  return parts.join("\n\n");
}

/** A chat gets what came after it was linked. A computer that catches up must not post old events into it. */
const linkedInTime = (event: HubQueuedEvent) => (link: ThreadLink) => Date.parse(link.createdAt) <= Date.parse(event.receivedAt) + 60_000;

/**
 * Hands what the user's Hub webhooks took in (`HubClient.pollOnce`) to Helm's own handlers, for GitHub, Slack and any other
 * sender.
 *
 * A person can have several computers that don't share their chats, and each of them gets the event. Telling chats and
 * running the routing rules, which can wake an agent, is for one of them: the first with a chat linked to the event
 * (`linked`), or else the first without (`unlinked`). A `linked` one still gets it after an `unlinked` one had it.
 * Bringing tasks and links up to date is for every computer.
 *
 * When a handler throws, the claim is let go and the error stops the poll, so the event is tried again.
 */
export class HubEventRouter {
  constructor(private readonly deps: HubEventRouterDeps) {}

  handleEvent(event: HubQueuedEvent): Promise<HubRouteOutcome> {
    const kind = getHeader(event.headers, "x-helm-webhook-kind");
    return kind === "github" ? this.routeGithub(event) : kind === "slack" ? this.routeSlack(event) : this.routeGeneric(event);
  }

  /** `run` learns whether this computer has the event. */
  private async once(event: HubQueuedEvent, linked: boolean, run: (mine: boolean) => HubRouteOutcome): Promise<HubRouteOutcome> {
    const handler = linked ? HUB_EVENT_HANDLERS.linked : HUB_EVENT_HANDLERS.unlinked;
    const id = getHeader(event.headers, "x-helm-same-as") ?? event.id;
    const { claimed } = await this.deps.hubClient.claimEvent(id, handler);
    try {
      return { ...run(claimed), ...(!claimed && { skipped: "claimed_elsewhere" as const }) };
    } catch (e) {
      if (claimed) {
        try {
          await this.deps.hubClient.releaseEventClaim(id, handler);
        } catch (releaseErr) {
          this.deps.logger?.warn("could not release hub event claim after failure", { area: "hub", eventId: event.id, handler, error: errorMessage(releaseErr) });
        }
      }
      throw e;
    }
  }

  private routeGithub(event: HubQueuedEvent): Promise<HubRouteOutcome> {
    const pr = getHeader(event.headers, "x-helm-external-id"), only = linkedInTime(event);
    const linked = !!pr && this.deps.core.threadLinks.findWatchedByKind("github_pr", pr).some(only);
    return this.once(event, linked, (mine) => {
      const res = this.deps.github.handleParsedEvent(deriveGithubEventName(event), event.dedupeKey ?? event.id, event.payload, { only, quiet: !mine });
      return { route: "github", deliveredLinks: res.prDelivery?.delivered ?? 0 };
    });
  }

  private routeSlack(event: HubQueuedEvent): Promise<HubRouteOutcome> {
    const parsed = this.deps.slack.parseEnvelope(event.payload);
    if (!parsed) return Promise.resolve({ route: "slack", skipped: "suppressed" });
    const links = parsed.channel && parsed.threadTs ? this.deps.core.threadLinks.findWatchedByKind("slack_thread", `${parsed.channel}:${parsed.threadTs}`).filter(linkedInTime(event)) : [];
    return this.once(event, links.length > 0, (mine) => {
      if (!mine) return { route: "slack" };
      if (!links.length) {
        this.deps.slack.handleEnvelope(event.payload);
        return { route: "slack", deliveredLinks: 0 };
      }
      return {
        route: "slack",
        deliveredLinks: this.deliver(links, `slack:${parsed.dedupeKey}`, {
          authorType: parsed.isOwner ? "owner" : "team_member",
          authorId: parsed.user,
          authorName: parsed.actorName,
          content: `[slack ${parsed.channel}] ${parsed.text}\n\n(Slack ${parsed.channel}, thread_ts ${parsed.threadTs}; reply with slack_post_message)`,
        }),
      };
    });
  }

  private routeGeneric(event: HubQueuedEvent): Promise<HubRouteOutcome> {
    const name = getHeader(event.headers, "x-helm-webhook-name") ?? "webhook";
    const linkKind = getHeader(event.headers, "x-helm-link-kind") ?? "webhook";
    const externalId = getHeader(event.headers, "x-helm-external-id");
    // A chat can be linked to one thing the webhook is about, or to the whole webhook.
    const links = new Map<string, ThreadLink>();
    for (const link of [
      ...(externalId ? this.deps.core.threadLinks.findWatchedByKind(linkKind, externalId) : []),
      ...this.deps.core.threadLinks.findWatchedByKind("webhook", event.webhookId),
    ].filter(linkedInTime(event))) links.set(link.id, link);

    return this.once(event, links.size > 0, (mine) => {
      if (!mine) return { route: "generic" };
      const deliveredLinks = this.deliver([...links.values()], `wh:${event.dedupeKey || event.id}`, {
        authorType: "system",
        authorId: `hub-webhook:${event.webhookId}`,
        authorName: `Webhook (${name})`,
        content: formatGenericWebhookMessage(event, name, linkKind, externalId),
      });
      this.deps.bus.ingest({
        source: "webhook",
        connectorId: this.deps.bus.ensureConnector("webhook", "Webhook").id,
        dedupeKey: `hub:${event.id}`,
        actorId: event.webhookId,
        actorName: name,
        isOwner: false,
        channelOrRepo: name,
        summary: summarizeGenericPayload(event.topic, event.payload),
        payload: { ...event.payload, _hubEventId: event.id, _topic: event.topic, _webhook: name, _linkKind: linkKind, _externalId: externalId },
      });
      return { route: "generic", deliveredLinks };
    });
  }

  private deliver(links: readonly ThreadLink[], seenKey: string, message: Pick<Parameters<HelmCore["sendToThread"]>[1], "authorType" | "authorId" | "authorName" | "content">): number {
    const wake = Boolean(this.deps.core.getDefaultRoleId());
    let delivered = 0;
    for (const link of links) {
      if (this.deps.core.threadLinks.hasSeen(link.id, seenKey)) continue;
      this.deps.core.sendToThread(link.threadId, { ...message, delivery: "followup", wake });
      this.deps.core.threadLinks.markSeen(link.id, [seenKey]);
      delivered++;
    }
    return delivered;
  }
}
