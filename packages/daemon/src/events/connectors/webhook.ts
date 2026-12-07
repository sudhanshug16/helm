import type { HelmCore } from "@helm/core";
import type { ConnectorConfig } from "@helm/protocol";
import type { SecretStore } from "../../secrets";
import { hmacSha256Hex, safeEqual } from "../../util/crypto";
import type { EventBus } from "../bus";

type Raw = Record<string, unknown>;

/**
 * Generic inbound webhook: `POST /api/webhooks/:connectorId` for any
 * `kind: "webhook"` connector. Auth per connector config:
 * - `{ auth: "hmac", secret: "env:VAR" }` → `X-Helm-Signature: sha256=<hex hmac of raw body>`
 * - `{ auth: "bearer", secret: "secret:name" }` → `Authorization: Bearer <secret>`
 * Idempotency via `Idempotency-Key` header (or body `id`).
 */
export function handleGenericWebhook(
  deps: { core: HelmCore; bus: EventBus; secrets: SecretStore },
  connectorRef: string,
  rawBody: string,
  headers: Headers,
): { status: number; body: Record<string, unknown> } {
  const connector: ConnectorConfig | undefined = deps.core
    .listConnectors()
    .connectors.find((c) => c.kind === "webhook" && (c.id === connectorRef || c.name === connectorRef));
  if (!connector) return { status: 404, body: { error: "unknown webhook connector" } };
  if (!connector.enabled) return { status: 403, body: { error: "connector disabled" } };
  const cfg = connector.config as Raw;
  let secret: string | undefined;
  try {
    secret = deps.secrets.resolveRef(typeof cfg.secret === "string" ? cfg.secret : undefined);
  } catch {
    secret = undefined;
  }
  if (!secret) return { status: 503, body: { error: "webhook secret not configured" } };
  const mode = cfg.auth === "bearer" ? "bearer" : "hmac";
  const ok =
    mode === "bearer"
      ? safeEqual(headers.get("authorization") ?? "", `Bearer ${secret}`)
      : safeEqual(headers.get("x-helm-signature") ?? "", `sha256=${hmacSha256Hex(secret, rawBody)}`);
  if (!ok) return { status: 401, body: { error: "invalid webhook credentials" } };

  let body: Raw = {};
  if (rawBody.trim()) {
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Raw) : { value: parsed };
    } catch {
      body = { text: rawBody.slice(0, 10_000) };
    }
  }
  const dedupeKey = headers.get("idempotency-key") ?? (typeof body.id === "string" || typeof body.id === "number" ? String(body.id) : undefined);
  if (!dedupeKey) return { status: 400, body: { error: "Idempotency-Key header (or body id) is required" } };
  const actor = (body.actor ?? {}) as Raw | string;
  const result = deps.bus.ingest({
    source: "webhook",
    connectorId: connector.id,
    dedupeKey,
    actorId: typeof actor === "string" ? actor : String(actor.id ?? ""),
    actorName: typeof actor === "string" ? actor : String(actor.name ?? actor.id ?? ""),
    isOwner: false,
    channelOrRepo: String(body.channel ?? cfg.channel ?? connector.name),
    summary: String(body.summary ?? body.title ?? body.text ?? body.event ?? "webhook event").slice(0, 500),
    payload: body,
  });
  return {
    status: result.duplicate ? 200 : 202,
    body: { ok: true, duplicate: result.duplicate, eventId: result.event.id, status: result.event.status, runId: result.runId, taskId: result.task?.id },
  };
}
