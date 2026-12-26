import type { HelmCore } from "@helm/core";
import type { HubEventClaimResponse, HubQueuedEvent, ThreadLink } from "@helm/protocol";
import type { EventBus } from "../events/bus";
import type { GithubConnector } from "../events/connectors/github";
import type { SlackConnector } from "../events/connectors/slack";
import { errorMessage, type Logger } from "../util/log";

export interface HubEventClaimer {
  claimEvent(eventId: string, automationId: string): Promise<HubEventClaimResponse>;
  releaseEventClaim(eventId: string, automationId: string): Promise<{ ok: boolean; released: boolean }>;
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
  route: "github" | "slack" | "generic" | "unhandled";
  claimed?: boolean;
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
  slug: string,
  linkKind: string,
  externalId: string,
): string {
  const summary = summarizeGenericPayload(event.topic, event.payload);
  const tag = externalId && externalId !== slug ? ` (${linkKind}: ${externalId})` : "";
  const header = `[webhook ${slug}] ${event.topic}${tag}`;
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

/**
 * Routes durable events pulled from Helm Hub (`HubClient.pollOnce` `onEvent` hook)
 * into Helm's canonical handlers:
 * - GitHub (`github.*` / `source === "github"`): shared claim `hub:github` -> `GithubConnector.handleParsedEvent` + `deliverGithubPrEvents` (incl. PR comments, reviews, CI, PR merged).
 * - Slack (`slack.*` / `source === "slack"`): shared claim `hub:slack` -> matched watched `slack_thread` links (with self-bot suppression), else `SlackConnector.handleEnvelope`.
 * - Generic named Hub webhook sources (`x-helm-webhook-slug` / `x-helm-link-kind`): shared claim `hub:webhook:<slug>` -> matched watched `(linkKind, externalId)` or `("webhook", slug)` links -> `core.sendToThread` (canonical `AgentRuntime`), plus `bus.ingest` for routing rules.
 *
 * If a handler throws transiently, any acquired shared claim is released on Hub and the error
 * propagates to `HubClient.pollOnce` so `lastSeq` does NOT advance and the event retries cleanly.
 */
export class HubEventRouter {
  constructor(private readonly deps: HubEventRouterDeps) {}

  async handleEvent(event: HubQueuedEvent): Promise<HubRouteOutcome> {
    const webhookKind = getHeader(event.headers, "x-helm-webhook-kind")?.toLowerCase();
    const webhookSlug = getHeader(event.headers, "x-helm-webhook-slug");
    const headerLinkKind = getHeader(event.headers, "x-helm-link-kind");

    if (webhookKind === "github" || event.source === "github" || event.topic.startsWith("github.")) {
      return this.routeGithub(event);
    }
    if (webhookKind === "slack" || event.source === "slack" || event.topic.startsWith("slack.")) {
      return this.routeSlack(event);
    }
    if (webhookKind === "generic" || webhookSlug || headerLinkKind) {
      return this.routeGeneric(event, webhookSlug, headerLinkKind);
    }
    return { route: "unhandled" };
  }

  private async withSharedClaim(
    event: HubQueuedEvent,
    claimKey: string,
    route: HubRouteOutcome["route"],
    fn: () => Promise<HubRouteOutcome> | HubRouteOutcome,
  ): Promise<HubRouteOutcome> {
    if (event.scope !== "shared") {
      return fn();
    }
    const claim = await this.deps.hubClient.claimEvent(event.id, claimKey);
    if (!claim.claimed) {
      this.deps.logger?.debug("hub event already claimed by another pod", {
        area: "hub",
        eventId: event.id,
        claimKey,
        claimedBy: claim.claimedBy,
      });
      return { route, claimed: false, skipped: "claimed_elsewhere" };
    }
    try {
      const outcome = await fn();
      return { ...outcome, claimed: true };
    } catch (e) {
      // Transient failure after claim: release claim so this pod or another online pod can retry.
      try {
        await this.deps.hubClient.releaseEventClaim(event.id, claimKey);
      } catch (releaseErr) {
        this.deps.logger?.warn("could not release hub event claim after failure", {
          area: "hub",
          eventId: event.id,
          claimKey,
          error: errorMessage(releaseErr),
        });
      }
      throw e;
    }
  }

  private routeGithub(event: HubQueuedEvent): Promise<HubRouteOutcome> {
    return this.withSharedClaim(event, "hub:github", "github", () => {
      const ghEvent = deriveGithubEventName(event);
      const ghDelivery = getHeader(event.headers, "x-github-delivery") ?? event.dedupeKey ?? event.id;
      const res = this.deps.github.handleParsedEvent(ghEvent, ghDelivery, event.payload);
      return { route: "github", deliveredLinks: res.prDelivery?.delivered ?? 0 };
    });
  }

  private routeSlack(event: HubQueuedEvent): Promise<HubRouteOutcome> {
    return this.withSharedClaim(event, "hub:slack", "slack", () => {
      const parsed = this.deps.slack.parseEnvelope(event.payload);
      if (!parsed) {
        return { route: "slack", skipped: "suppressed", deliveredLinks: 0 };
      }

      const externalId =
        parsed.channel && parsed.threadTs
          ? `${parsed.channel}:${parsed.threadTs}`
          : getHeader(event.headers, "x-helm-external-id");

      const links = externalId ? this.deps.core.threadLinks.findWatchedByKind("slack_thread", externalId) : [];
      if (links.length > 0) {
        const seenKey = `slack:${parsed.dedupeKey}`;
        let deliveredLinks = 0;
        const wake = Boolean(this.deps.core.getDefaultRoleId());
        for (const link of links) {
          if (this.deps.core.threadLinks.hasSeen(link.id, seenKey)) continue;
          this.deps.core.sendToThread(link.threadId, {
            authorType: parsed.isOwner ? "owner" : "team_member",
            authorId: parsed.user,
            authorName: parsed.actorName,
            delivery: "followup",
            wake,
            content: `[slack ${parsed.channel}] ${parsed.text}\n\n(Slack ${parsed.channel}, thread_ts ${parsed.threadTs}; reply with slack_post_message)`,
          });
          this.deps.core.threadLinks.markSeen(link.id, [seenKey]);
          deliveredLinks++;
        }
        return { route: "slack", deliveredLinks };
      }

      this.deps.slack.handleEnvelope(event.payload);
      return { route: "slack", deliveredLinks: 0 };
    });
  }

  private routeGeneric(
    event: HubQueuedEvent,
    webhookSlug: string | undefined,
    headerLinkKind: string | undefined,
  ): Promise<HubRouteOutcome> {
    const slug = webhookSlug || event.source || "webhook";
    const linkKind = headerLinkKind || "webhook";
    const externalId = getHeader(event.headers, "x-helm-external-id") || slug;

    return this.withSharedClaim(event, `hub:webhook:${slug}`, "generic", () => {
      const byId = new Map<string, ThreadLink>();
      for (const link of this.deps.core.threadLinks.findWatchedByKind(linkKind, externalId)) {
        byId.set(link.id, link);
      }
      if (linkKind !== "webhook" || externalId !== slug) {
        for (const link of this.deps.core.threadLinks.findWatchedByKind("webhook", slug)) {
          byId.set(link.id, link);
        }
      }

      const seenKey = `wh:${event.dedupeKey || event.id}`;
      const content = formatGenericWebhookMessage(event, slug, linkKind, externalId);
      const wake = Boolean(this.deps.core.getDefaultRoleId());
      let deliveredLinks = 0;
      for (const link of byId.values()) {
        if (this.deps.core.threadLinks.hasSeen(link.id, seenKey)) continue;
        this.deps.core.sendToThread(link.threadId, {
          authorType: "system",
          authorId: `hub-webhook:${slug}`,
          authorName: `Webhook (${slug})`,
          delivery: "followup",
          wake,
          content,
        });
        this.deps.core.threadLinks.markSeen(link.id, [seenKey]);
        deliveredLinks++;
      }

      const connector = this.deps.bus.ensureConnector("webhook", "Webhook");
      this.deps.bus.ingest({
        source: "webhook",
        connectorId: connector.id,
        dedupeKey: `hub:${event.id}`,
        actorId: slug,
        actorName: slug,
        isOwner: false,
        channelOrRepo: slug,
        summary: summarizeGenericPayload(event.topic, event.payload),
        payload: {
          ...event.payload,
          _hubEventId: event.id,
          _topic: event.topic,
          _slug: slug,
          _linkKind: linkKind,
          _externalId: externalId,
        },
      });

      return { route: "generic", deliveredLinks };
    });
  }
}
