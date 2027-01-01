import type { HelmCore } from "@helm/core";
import type { HubQueuedEvent, ThreadLink } from "@helm/protocol";
import type { GithubConnector } from "../events/connectors/github";
import type { SlackConnector } from "../events/connectors/slack";
import { linkedBy, type TriggerEvents } from "../triggers/events";

export interface HubEventRouterDeps {
  core: HelmCore;
  events: TriggerEvents;
  github: Pick<GithubConnector, "handleEvent">;
  slack: Pick<SlackConnector, "handleEnvelope">;
}

const MAX_GENERIC_PAYLOAD_CHARS = 4_000;

/** The Hub writes them in lower case. */
const header = (event: HubQueuedEvent, name: string): string | undefined => event.headers[name]?.trim() || undefined;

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
  const rawJson = JSON.stringify(event.payload, null, 2);
  const clipped =
    rawJson.length > MAX_GENERIC_PAYLOAD_CHARS
      ? `${rawJson.slice(0, MAX_GENERIC_PAYLOAD_CHARS)}\n…`
      : rawJson;
  const parts = [`[webhook ${name}] ${event.topic}${tag}`];
  if (summary && summary !== event.topic) parts.push(summary);
  if (rawJson && rawJson !== "{}") parts.push(`\`\`\`json\n${clipped}\n\`\`\``);
  return parts.join("\n\n");
}

/**
 * What the owner's webhooks at the Hub took in (`HubClient.pollOnce`), for GitHub, Slack and any other sender: to the
 * chats that are linked to what it is about, to tasks, and to triggers. Once it returns, all of that is stored. When it
 * throws, the same event comes again, here or on another computer, and nothing of it happens twice.
 */
export class HubEventRouter {
  constructor(private readonly deps: HubEventRouterDeps) {}

  handleEvent(event: HubQueuedEvent): void {
    const { github, slack } = this.deps;
    const kind = header(event, "x-helm-webhook-kind");
    if (kind === "slack") slack.handleEnvelope(event.payload, event.receivedAt);
    else if (kind === "github") {
      github.handleEvent({
        name: (header(event, "x-github-event") ?? event.topic.split(".")[1] ?? "unknown").toLowerCase(),
        topic: event.topic, delivery: event.dedupeKey ?? event.id, receivedAt: event.receivedAt, payload: event.payload,
      });
    } else this.handleGeneric(event);
  }

  private handleGeneric(event: HubQueuedEvent): void {
    const { core, events } = this.deps;
    const name = header(event, "x-helm-webhook-name") ?? "webhook";
    const linkKind = header(event, "x-helm-link-kind") ?? "webhook";
    const externalId = header(event, "x-helm-external-id");
    // A chat can be linked to one thing the webhook is about, or to the whole webhook.
    const links = [
      ...(externalId ? core.threadLinks.findWatchedByKind(linkKind, externalId) : []),
      ...core.threadLinks.findWatchedByKind("webhook", event.webhookId),
    ].filter(linkedBy(event.receivedAt));
    const happened = { key: `hub:${event.id}`, topic: event.topic, about: name, at: event.receivedAt, text: formatGenericWebhookMessage(event, name, linkKind, externalId) };
    const told = new Map<string, ThreadLink>(links.map((link) => [link.id, link]));
    for (const link of told.values()) events.tell(link, { ...happened, author: { type: "system", id: `hub-webhook:${event.webhookId}`, name: `Webhook (${name})` } });
    events.offer({ ...happened, author: { type: "team_member", id: event.webhookId, name } }, new Set(links.map((link) => link.threadId)));
  }
}
