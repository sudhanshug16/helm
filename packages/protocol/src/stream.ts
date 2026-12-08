import { z } from "zod";
import { MeshUpdateStatus, PodUpdateState, UpdateClientCommand } from "./updates";
import { SecretRequest } from "./secret-requests";

export const UpdateStatusEvent = z.object({
  type: z.literal("system.update.status"),
  status: z.union([PodUpdateState, MeshUpdateStatus]),
});

export const UpdateClientCommandEvent = z.object({
  type: z.literal("system.update.client_command"),
  command: UpdateClientCommand,
});

export const SecretRequestCreatedEvent = z.object({
  type: z.literal("secret_request.created"),
  request: SecretRequest,
});

export const SecretRequestResolvedEvent = z.object({
  type: z.literal("secret_request.resolved"),
  request: SecretRequest,
});
