import type { HelmCore } from "@helm/core";
import { AppDocSchema, AppIdSchema, StudioAppSummarySchema, Timestamp } from "@helm/protocol";
import { z } from "zod";

/**
 * Studio Apps mesh replication. Each App's head (summary, draft, published
 * copy — never history, Ask turns, metadata caches, rows or credentials) is
 * mirrored into the replicated `studio.mesh.<appId>` setting; deletions leave a
 * tombstone. Every pod imports those records into its pod-local `StudioStore`.
 */

export const STUDIO_MESH_SETTING_PREFIX = "studio.mesh.";

export const StudioMeshRecordSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("app"),
    appId: AppIdSchema,
    summary: StudioAppSummarySchema,
    draft: AppDocSchema,
    published: AppDocSchema.nullable(),
    updatedAt: Timestamp,
  }),
  z.object({
    kind: z.literal("deleted"),
    appId: AppIdSchema,
    updatedAt: Timestamp,
  }),
]);
export type StudioMeshRecord = z.infer<typeof StudioMeshRecordSchema>;

export type StudioMeshCore = Pick<HelmCore, "settings">;

export const studioMeshKey = (appId: string) => `${STUDIO_MESH_SETTING_PREFIX}${appId}`;

export function parseStudioMeshRecord(value: unknown): StudioMeshRecord | undefined {
  const parsed = StudioMeshRecordSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

const ms = (iso: string) => Date.parse(iso) || 0;

/**
 * Whether `a` (an App head) is strictly newer than `b`: later `updatedAt`,
 * then higher draft revision, then higher published revision.
 */
export function studioHeadNewer(
  a: { updatedAt: string; draftRevision: number; publishedRevision: number | null },
  b: { updatedAt: string; draftRevision: number; publishedRevision: number | null },
): boolean {
  const dt = ms(a.updatedAt) - ms(b.updatedAt);
  if (dt !== 0) return dt > 0;
  if (a.draftRevision !== b.draftRevision) return a.draftRevision > b.draftRevision;
  return (a.publishedRevision ?? -1) > (b.publishedRevision ?? -1);
}

/** Write `record` unless the setting already holds an identical value (no op-log churn). */
export function putStudioMeshRecord(core: StudioMeshCore, record: StudioMeshRecord): boolean {
  const key = studioMeshKey(record.appId);
  const current = core.settings.get<unknown>(key, null);
  if (current && JSON.stringify(current) === JSON.stringify(record)) return false;
  core.settings.set(key, record);
  return true;
}
