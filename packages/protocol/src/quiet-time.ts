import { z } from "zod";

export const QuietTimeConfig = z
  .object({
    enabled: z.boolean().default(false),
    /** IANA timezone, e.g. `America/New_York`. */
    timezone: z.string().min(1).default("UTC"),
    startHour: z.number().int().min(0).max(23).default(22),
    endHour: z.number().int().min(0).max(23).default(8),
    allowUrgentBypass: z.boolean().default(true),
    /** Event kinds (stream event `type`s or breadcrumb kinds) that never notify during quiet time. */
    mutedEventKinds: z.array(z.string()).default([]),
  })
  .refine((v) => v.startHour !== v.endHour || !v.enabled, {
    message: "startHour and endHour must differ when quiet time is enabled",
  });
export type QuietTimeConfig = z.infer<typeof QuietTimeConfig>;

/** Whether `at` falls within quiet hours. Handles windows that wrap midnight. */
export function isQuietTime(cfg: QuietTimeConfig, at: Date = new Date()): boolean {
  if (!cfg.enabled) return false;
  const hourStr = new Intl.DateTimeFormat("en-US", {
    timeZone: cfg.timezone,
    hour: "numeric",
    hourCycle: "h23",
  }).format(at);
  const hour = Number(hourStr);
  return cfg.startHour < cfg.endHour
    ? hour >= cfg.startHour && hour < cfg.endHour
    : hour >= cfg.startHour || hour < cfg.endHour;
}
