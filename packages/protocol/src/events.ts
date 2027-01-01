import { z } from "zod";
import { JsonObject, Timestamp } from "./common";
import { ConnectorId } from "./ids";

export const EventSource = z.enum([
  "slack",
  "github",
  "webhook",
  "cron",
  "android_notification",
  "android_sms",
  "internal",
  "board",
]);
export type EventSource = z.infer<typeof EventSource>;

export const ConnectorKind = z.enum(["slack", "github", "android", "board", "internal"]);
export type ConnectorKind = z.infer<typeof ConnectorKind>;

export const ConnectorStatus = z.enum(["connected", "connecting", "disconnected", "error", "disabled"]);
export type ConnectorStatus = z.infer<typeof ConnectorStatus>;

export const ConnectorConfig = z.object({
  id: ConnectorId,
  kind: ConnectorKind,
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  /** Connector-specific settings. Secrets are referenced (`env:` / `secret:`), never inlined. */
  config: JsonObject.default({}),
  status: ConnectorStatus.default("disconnected"),
  statusMessage: z.string().optional(),
  lastEventAt: Timestamp.optional(),
});
export type ConnectorConfig = z.infer<typeof ConnectorConfig>;
