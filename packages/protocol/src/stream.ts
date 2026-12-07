import { z } from "zod";
import { MeshUpdateStatus, PodUpdateState, UpdateClientCommand } from "./updates";

export const UpdateStatusEvent = z.object({
  type: z.literal("system.update.status"),
  status: z.union([PodUpdateState, MeshUpdateStatus]),
});

export const UpdateClientCommandEvent = z.object({
  type: z.literal("system.update.client_command"),
  command: UpdateClientCommand,
});
