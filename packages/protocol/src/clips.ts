import { z } from "zod";
import { DictationProvider } from "./dictation";

/** Canonical identifier for a recorded screen/camera clip (`clp_<ulid>`). */
export const ClipId = z.string().regex(/^clp_[0-9A-HJKMNP-TV-Z]{26}$/);
export type ClipId = z.infer<typeof ClipId>;

export const ClipTranscriptStatus = z.enum(["none", "transcribing", "ready", "error"]);
export type ClipTranscriptStatus = z.infer<typeof ClipTranscriptStatus>;

export const ClipChapter = z.object({
  timeMs: z.number().int().nonnegative(),
  title: z.string().trim().min(1).max(160),
});
export type ClipChapter = z.infer<typeof ClipChapter>;

export const ClipRecord = z.object({
  id: ClipId,
  title: z.string().trim().min(1).max(200),
  createdAt: z.string(),
  updatedAt: z.string(),
  durationMs: z.number().int().nonnegative().default(0),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  mimeType: z.string().default("video/webm"),
  sizeBytes: z.number().int().nonnegative().default(0),
  hasAudio: z.boolean().default(false),
  hasCamera: z.boolean().default(false),
  hasThumbnail: z.boolean().default(false),
  sourceName: z.string().max(160).optional(),
  trimStartMs: z.number().int().nonnegative().default(0),
  trimEndMs: z.number().int().nonnegative().optional(),
  transcript: z.string().optional(),
  transcriptStatus: ClipTranscriptStatus.default("none"),
  transcriptError: z.string().optional(),
  summary: z.string().optional(),
  actionItems: z.array(z.string()).default([]),
  chapters: z.array(ClipChapter).default([]),
  /** Relative watch URL served by the pod (`/clips/<id>`). */
  watchPath: z.string().optional(),
  /** Relative video stream URL served by the pod (`/clips/<id>/video`). */
  videoPath: z.string().optional(),
  /** Relative thumbnail URL served by the pod (`/clips/<id>/thumb`). */
  thumbPath: z.string().optional(),
});
export type ClipRecord = z.infer<typeof ClipRecord>;

export const ClipUpdateInput = z.object({
  id: ClipId,
  title: z.string().trim().min(1).max(200).optional(),
  trimStartMs: z.number().int().nonnegative().optional(),
  trimEndMs: z.number().int().nonnegative().nullable().optional(),
  transcript: z.string().optional(),
  summary: z.string().optional(),
  actionItems: z.array(z.string()).optional(),
  chapters: z.array(ClipChapter).optional(),
});
export type ClipUpdateInput = z.infer<typeof ClipUpdateInput>;

export const ClipTranscribeInput = z.object({
  id: ClipId,
  provider: DictationProvider.optional(),
  language: z.string().max(16).optional(),
});
export type ClipTranscribeInput = z.infer<typeof ClipTranscribeInput>;
