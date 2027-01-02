import { z } from "zod";
import { Timestamp } from "./common";
import { AgentId, RunId, TaskId, ThreadId } from "./ids";

const fieldName = z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/);
export const SecretDeliveryMode = z.enum(["secretRef", "file"]);
export type SecretDeliveryMode = z.infer<typeof SecretDeliveryMode>;

export const SecretRequestField = z.object({
  name: fieldName,
  label: z.string().min(1),
  placeholder: z.string().optional(),
  secret: z.boolean().default(true),
  required: z.boolean().default(true),
  secretName: fieldName.optional(),
});
export type SecretRequestField = z.infer<typeof SecretRequestField>;

export const SecretRequestInput = z.object({
  title: z.string().min(1),
  reason: z.string().min(1),
  url: z.url().optional(),
  delivery: SecretDeliveryMode.default("secretRef"),
  fields: z.array(SecretRequestField).min(1).max(12),
});

export const SecretRequestStatus = z.enum(["pending", "submitted", "cancelled", "expired"]);
export type SecretRequestStatus = z.infer<typeof SecretRequestStatus>;

export const SecretRequest = SecretRequestInput.extend({
  id: z.string().min(1),
  roleId: AgentId,
  threadId: ThreadId.optional(),
  taskId: TaskId.optional(),
  runId: RunId.optional(),
  /** Content hash of the exact proposed change shown on this card; refuses to apply if mutated before confirm. */
  contentHash: z.string().min(1).optional(),
  status: SecretRequestStatus.default("pending"),
  createdAt: Timestamp,
  expiresAt: Timestamp.optional(),
  resolvedAt: Timestamp.optional(),
});
export type SecretRequest = z.infer<typeof SecretRequest>;
