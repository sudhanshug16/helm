/** What the operating system lets Helm use: its permissions and asking for notifications. (Linux Electron app.) */
import { Notification } from "electron";
import type { OsPermissionKey, OsPermissionsSnapshot } from "../src/lib/permissions";
import { diag } from "./diagnostics";

export interface PermissionsManagerHooks {
  onSendTestNotification: () => void;
}

export class PermissionsManager {
  constructor(private readonly hooks: PermissionsManagerHooks) {}

  getOsPermissions(): OsPermissionsSnapshot {
    const checkedAt = new Date().toISOString();
    const notifications = Notification.isSupported() ? "granted" : "unsupported";
    return {
      platform: process.platform,
      microphone: "granted",
      camera: "granted",
      screen: "granted",
      accessibility: "unsupported",
      notifications,
      checkedAt,
    };
  }

  async requestOsPermission(kind: OsPermissionKey): Promise<OsPermissionsSnapshot> {
    if (kind === "notifications") this.hooks.onSendTestNotification();
    const os = this.getOsPermissions();
    diag.info("permissions", "OS permission requested", { kind, status: os[kind] });
    return os;
  }

  async openOsPermissionSettings(_kind: OsPermissionKey): Promise<boolean> {
    return false;
  }
}
