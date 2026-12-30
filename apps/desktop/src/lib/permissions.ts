/** The operating system's permissions for the Helm app (macOS TCC): microphone, camera, screen recording, accessibility, notifications. */

export type OsPermissionKey = "microphone" | "camera" | "screen" | "accessibility" | "notifications";
export type OsPermissionStatus = "granted" | "denied" | "restricted" | "not-determined" | "unknown" | "unsupported";

export interface OsPermissionsSnapshot {
  platform: string;
  microphone: OsPermissionStatus;
  camera: OsPermissionStatus;
  screen: OsPermissionStatus;
  accessibility: boolean | "unsupported";
  notifications: OsPermissionStatus;
  checkedAt: string;
}
