/** What passes between the app and its recorder panel (`electron/clip-panel.ts`, `src/components/RecorderPanel.tsx`). */
import type { ClipRecordOptions } from "./clip-recorder";
import type { DesktopClipSource } from "./desktop-bridge";
import type { OsPermissionsSnapshot } from "./permissions";

export interface RecorderDevice { deviceId: string; label: string }
export interface RecorderDevices { microphones: RecorderDevice[]; cameras: RecorderDevice[]; /** A Hub is connected. */ hub: boolean }
export type RecorderPermission = "screen" | "microphone" | "camera";
export interface RecorderView extends RecorderDevices { platform: string; os: Pick<OsPermissionsSnapshot, RecorderPermission> }

export interface HelmRecorderBridge {
  get(): Promise<RecorderView>;
  /** Screens and windows with a small picture. Empty while macOS doesn't allow it. */
  sources(): Promise<DesktopClipSource[]>;
  /** The panel is away while it records. Throws, back on screen, when it could not start. */
  start(options: ClipRecordOptions): Promise<void>;
  permission(kind: RecorderPermission): Promise<RecorderView["os"]>;
  /** It came on screen, or was brought forward. */
  onShown(listener: () => void): () => void;
  close(): void;
}
