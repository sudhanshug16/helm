import { z } from "zod";
import { DictationProvider } from "./dictation";

/** Canonical identifier for a recorded screen/camera clip (`clp_<ulid>`). */
export const ClipId = z.string().regex(/^clp_[0-9A-HJKMNP-TV-Z]{26}$/);
export type ClipId = z.infer<typeof ClipId>;

/** Largest clip upload a pod accepts (video, audio and thumbnail together): about 90 minutes at the recorder's full bitrate. */
export const MAX_CLIP_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export const ClipTranscriptStatus = z.enum(["none", "transcribing", "ready", "error"]);
export type ClipTranscriptStatus = z.infer<typeof ClipTranscriptStatus>;

export const ClipChapter = z.object({
  timeMs: z.number().int().nonnegative(),
  title: z.string().trim().min(1).max(160),
});
export type ClipChapter = z.infer<typeof ClipChapter>;

/**
 * Where this pod-stored clip stands on the connected Helm Hub. The pod copy stays the
 * source of truth; the Hub copy is a shareable mirror (`<hub>/c/<shareToken>`).
 */
export const ClipHubShareStatus = z.enum(["uploading", "uploaded", "error"]);
export type ClipHubShareStatus = z.infer<typeof ClipHubShareStatus>;

export const ClipHubShare = z.object({
  status: ClipHubShareStatus,
  /** Hub-side clip id (`hcl_<ulid>`), once uploaded. */
  hubClipId: z.string().optional(),
  /** Absolute public watch URL on the Hub, once uploaded. */
  watchUrl: z.string().optional(),
  /** Hub base URL the clip was published to. */
  hubUrl: z.string().optional(),
  uploadedAt: z.string().optional(),
  error: z.string().optional(),
  updatedAt: z.string(),
});
export type ClipHubShare = z.infer<typeof ClipHubShare>;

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
  /** Per-clip secret authorizing a shared pod clip link (`/clips/<id>?share=<secret>`). */
  shareSecret: z.string().min(16).max(128).optional(),
  /** Relative watch URL served by the pod (`/clips/<id>`). */
  watchPath: z.string().optional(),
  /** Relative shared watch URL carrying only this clip's own secret (`/clips/<id>?share=<secret>`). */
  sharePath: z.string().optional(),
  /** Relative video stream URL served by the pod (`/clips/<id>/video`). */
  videoPath: z.string().optional(),
  /** Relative thumbnail URL served by the pod (`/clips/<id>/thumb`). */
  thumbPath: z.string().optional(),
  /** Helm Hub share state (absent until the clip is published to a Hub). */
  hubShare: ClipHubShare.optional(),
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

export const ClipPublishToHubInput = z.object({ id: ClipId });
export type ClipPublishToHubInput = z.infer<typeof ClipPublishToHubInput>;
