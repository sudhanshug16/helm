import type { HelmCore } from "@helm/core";
import { AutomationIdSchema, AutomationManifestSchema } from "@helm/protocol";
import { z } from "zod";

/**
 * Personal Automations mesh replication. Each personal automation (manifest +
 * code + optional UI code) is mirrored into the replicated
 * `automations.mesh.<id>` setting; deletions leave a tombstone. Shared
 * automations are not replicated here — they already sync through the Hub's
 * org Git repo. Automation tables (runs, issues) stay pod-local.
 */

export const AUTOMATIONS_MESH_SETTING_PREFIX = "automations.mesh.";

export const AutomationMeshRecordSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("automation"),
    id: AutomationIdSchema,
    manifest: AutomationManifestSchema,
    code: z.string(),
    uiCode: z.string().optional(),
    updatedAt: z.string().min(1),
  }),
  z.object({
    kind: z.literal("deleted"),
    id: AutomationIdSchema,
    updatedAt: z.string().min(1),
  }),
]);
export type AutomationMeshRecord = z.infer<typeof AutomationMeshRecordSchema>;

export type AutomationMeshCore = Pick<HelmCore, "settings">;

export const automationMeshKey = (id: string) => `${AUTOMATIONS_MESH_SETTING_PREFIX}${id}`;

export function parseAutomationMeshRecord(value: unknown): AutomationMeshRecord | undefined {
  const parsed = AutomationMeshRecordSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Milliseconds of an ISO timestamp (0 when missing / unparseable). */
export const timeOf = (iso: string | undefined) => (iso ? Date.parse(iso) || 0 : 0);

/** Write `record` unless the setting already holds an identical value (no op-log churn). */
export function putAutomationMeshRecord(core: AutomationMeshCore, record: AutomationMeshRecord): boolean {
  const key = automationMeshKey(record.id);
  const current = core.settings.get<unknown>(key, null);
  if (current && JSON.stringify(current) === JSON.stringify(record)) return false;
  core.settings.set(key, record);
  return true;
}
