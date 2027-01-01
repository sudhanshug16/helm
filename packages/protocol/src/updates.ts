import { z } from "zod";
import { Timestamp } from "./common";
import { normalizePodUrl } from "./mesh";
import { parseSemver } from "./semver";

export const UpdateRepo = z.string().max(140).regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/)
  .refine((repo) => !/\/\.{1,2}$/.test(repo), "Expected a GitHub owner/repository.");
export const UpdateVersion = z.string().max(128).refine((version) => !!parseSemver(version), "Expected a semantic version.");

export const UpdatePhase = z.enum([
  "idle", "checking", "available", "downloading", "verifying", "installing", "restarting", "up_to_date", "error",
]);
export type UpdatePhase = z.infer<typeof UpdatePhase>;
export const isUpdateActive = (phase: UpdatePhase): boolean =>
  phase === "downloading" || phase === "verifying" || phase === "installing" || phase === "restarting";

export const UpdateScope = z.enum(["client", "daemon", "pod", "mesh"]);
export type UpdateScope = z.infer<typeof UpdateScope>;
export const UpdateComponent = z.enum(["daemon", "desktop"]);
export type UpdateComponent = z.infer<typeof UpdateComponent>;

export const ClientId = z.string().min(1).max(128).regex(/^[\w.-]+$/);
export const ClientUpdateRegistration = z.object({
  clientId: ClientId,
  clientKind: z.enum(["desktop", "mobile", "web"]),
  version: z.string().min(1).max(128),
  platform: z.string().min(1).max(48),
  hostname: z.string().min(1).max(255).optional(),
  canSelfUpdate: z.boolean(),
});
export type ClientUpdateRegistration = z.infer<typeof ClientUpdateRegistration>;
export const ConnectedClientInfo = ClientUpdateRegistration.extend({
  connectedPodId: z.string(),
  connectedAt: Timestamp,
});
export type ConnectedClientInfo = z.infer<typeof ConnectedClientInfo>;

export const PodUpdateState = z.object({
  podId: z.string(),
  podName: z.string(),
  baseUrl: z.url(),
  daemonVersion: z.string(),
  desktopInstalled: z.boolean(),
  desktopVersion: z.string().optional(),
  latestVersion: UpdateVersion.optional(),
  updateAvailable: z.boolean(),
  phase: UpdatePhase,
  progressPercent: z.number().min(0).max(100).optional(),
  detail: z.string().optional(),
  error: z.string().optional(),
  checkedAt: Timestamp.optional(),
  updatedAt: Timestamp.optional(),
  /** Old peers omit component-level availability. */
  availableComponents: z.array(UpdateComponent).optional(),
});
export type PodUpdateState = z.infer<typeof PodUpdateState>;

export const MeshUpdateStatus = z.object({
  repo: UpdateRepo,
  latestVersion: UpdateVersion.optional(),
  releaseTag: UpdateVersion.optional(),
  releaseUrl: z.url().optional(),
  releaseNotes: z.string().optional(),
  publishedAt: Timestamp.optional(),
  checkedAt: Timestamp.optional(),
  autoUpdate: z.boolean(),
  pods: z.array(PodUpdateState),
  clients: z.array(ConnectedClientInfo),
  desktopPlatforms: z.array(z.string()).optional(),
});
export type MeshUpdateStatus = z.infer<typeof MeshUpdateStatus>;

export const UpdateApplyInput = z.object({
  scope: UpdateScope,
  podIds: z.array(z.string().min(1)).max(1000).optional(),
  includeDaemon: z.boolean().optional(),
  includeDesktop: z.boolean().optional(),
  targetVersion: UpdateVersion.optional(),
});
export type UpdateApplyInput = z.infer<typeof UpdateApplyInput>;
export const UpdateApplyResult = z.object({
  started: z.boolean(),
  targetVersion: UpdateVersion,
  targets: z.array(z.object({
    podId: z.string(), podName: z.string(), components: z.array(UpdateComponent),
  })),
  clientCommandsSent: z.number().int().nonnegative(),
});
export type UpdateApplyResult = z.infer<typeof UpdateApplyResult>;

export const UpdateConfig = z.object({ autoUpdate: z.boolean(), repo: UpdateRepo });
export type UpdateConfig = z.infer<typeof UpdateConfig>;

export const UpdateReason = z.enum(["manual", "auto"]);
export type UpdateReason = z.infer<typeof UpdateReason>;

export const UpdateAsset = z.object({ platform: z.string(), name: z.string(), url: z.url() });
export const UpdateClientCommand = z.object({
  commandId: z.string(),
  targetVersion: UpdateVersion,
  releaseTag: UpdateVersion,
  releaseUrl: z.url(),
  sha256SumsUrl: z.url(),
  assets: z.array(UpdateAsset),
  targetClientIds: z.array(ClientId).optional(),
  reason: UpdateReason,
});
export type UpdateClientCommand = z.infer<typeof UpdateClientCommand>;

const PeerUpdateOrigin = z.string().max(1024).refine((url) => {
  try { return normalizePodUrl(url) === url; } catch { return false; }
});
export const UpdateRelayPath = z.array(PeerUpdateOrigin).max(12);

export const PeerUpdateStatus = z.object({
  pod: PodUpdateState,
  clients: z.array(ConnectedClientInfo),
  platform: z.string().optional(),
  repo: UpdateRepo.optional(),
  autoCoordinator: z.boolean().optional(),
  /** "small": the Mac app without Electron. "windows" comes from an older helmd on a computer that still has the Windows app, which gets no more updates. */
  desktopKind: z.enum(["app", "small", "appimage", "deb", "windows"]).optional(),
  peers: z.array(z.object({
    baseUrl: PeerUpdateOrigin, podId: z.string().optional(), podName: z.string().optional(), version: z.string().optional(),
  })).max(1000).optional(),
});
export type PeerUpdateStatus = z.infer<typeof PeerUpdateStatus>;
export const PeerUpdateRequest = z.object({
  daemon: z.boolean(),
  desktop: z.boolean(),
  clients: z.boolean().optional(),
  targetVersion: UpdateVersion,
  reason: UpdateReason,
  repo: UpdateRepo.optional(),
  via: UpdateRelayPath.optional(),
});
export type PeerUpdateRequest = z.infer<typeof PeerUpdateRequest>;
export const PeerUpdateAcceptance = UpdateApplyResult.extend({ accepted: z.literal(true) });
