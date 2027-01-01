import { useCallback, useEffect, useState } from "react";
import { Bell, Camera, ExternalLink, KeyRound, Mic, Monitor, RefreshCw, ShieldCheck, type LucideIcon } from "lucide-react";
import { EmptyState, Panel, Pill, useAction, type Tone } from "../components/ui";
import { appPermissions, refreshHelmApp, useHelmApp } from "../lib/helm-app";
import type { OsPermissionKey, OsPermissionsSnapshot, OsPermissionStatus } from "../lib/permissions";
import { errorText, useHelmStore } from "../store/useHelmStore";

function osStatusTone(status: OsPermissionStatus | boolean): { tone: Tone; label: string } {
  if (status === true || status === "granted") return { tone: "ok", label: "Granted" };
  if (status === "not-determined") return { tone: "warn", label: "Not asked yet" };
  if (status === false || status === "denied") return { tone: "bad", label: "Denied by OS" };
  if (status === "restricted") return { tone: "bad", label: "Restricted" };
  if (status === "unsupported") return { tone: "quiet", label: "N/A on this OS" };
  return { tone: "quiet", label: "Unknown" };
}

export function PermissionsSettings() {
  const notify = useHelmStore((s) => s.notify);
  const appReady = useHelmApp((state) => state.state === "ready");
  const action = useAction();
  const [os, setOs] = useState<OsPermissionsSnapshot>();

  const refresh = useCallback(async () => {
    if (!appReady) return;
    try {
      setOs(await appPermissions.get());
    } catch (error) {
      notify(errorText(error));
    }
  }, [appReady, notify]);
  useEffect(() => { void refresh(); }, [refresh]);

  if (!appReady) {
    return (
      <Panel title="Permissions" icon={ShieldCheck}>
        <EmptyState
          icon={ShieldCheck}
          title="Helm app not connected"
          action={
            <button type="button" className="btn btn-primary btn-sm" disabled={action.busy} onClick={() => void action.run(() => refreshHelmApp())}>
              <RefreshCw size={12} /> Check again
            </button>
          }
        >
          <p>Open the Helm app from Applications or your menu bar on this computer to see and change its permissions (microphone, camera, screen recording, and Accessibility).</p>
          <p className="mt-2 text-xs text-fg-3">
            Without the desktop app, system-wide dictation, screen recording clips, and Point &amp; Ask are unavailable — Chat, Work, Apps, and Memory still work normally here.
          </p>
        </EmptyState>
      </Panel>
    );
  }

  const isMac = os?.platform === "darwin";
  const osRows: Array<{
    key: OsPermissionKey;
    label: string;
    icon: LucideIcon;
    status: OsPermissionStatus | boolean;
    detail: string;
    canRequest: boolean;
    requestLabel?: string;
  }> = [
    {
      key: "microphone",
      label: "Microphone",
      icon: Mic,
      status: os?.microphone ?? "unknown",
      detail: "Used by Dictation and Clips.",
      canRequest: isMac && os?.microphone !== "granted",
    },
    {
      key: "camera",
      label: "Camera",
      icon: Camera,
      status: os?.camera ?? "unknown",
      detail: "Used by Clips.",
      canRequest: isMac && os?.camera !== "granted",
    },
    {
      key: "screen",
      label: "Screen Recording",
      icon: Monitor,
      status: os?.screen ?? "unknown",
      detail: "Used by Clips, and by Ask Helm when you point at your screen. macOS requires relaunching Helm after enabling.",
      canRequest: isMac && os?.screen !== "granted",
    },
    {
      key: "accessibility",
      label: "Accessibility",
      icon: KeyRound,
      status: os?.accessibility ?? "unsupported",
      detail: "Used by system-wide Dictation to paste into other macOS apps, and by Ask Helm to find what you point at.",
      canRequest: isMac && os?.accessibility !== true,
    },
    {
      key: "notifications",
      label: "Desktop Notifications",
      icon: Bell,
      status: os?.notifications ?? "unknown",
      detail: "Short notices from the Helm app.",
      canRequest: true,
      requestLabel: "Test alert",
    },
  ];

  return (
    <div className="flex flex-col gap-5" data-permissions-settings>
      <Panel
        title="System / OS Permissions"
        icon={ShieldCheck}
        actions={
          <button type="button" className="btn btn-sm" onClick={() => void refresh()}>
            <RefreshCw size={12} /> Refresh status
          </button>
        }
      >
        <div className="divide-y divide-line">
          <div className="px-4 py-2.5 text-xs text-fg-3">
            These are enforced by {isMac ? "macOS Privacy & Security" : "your operating system"} before any Helm feature can access hardware.
          </div>
          {osRows.map((row) => {
            const badge = osStatusTone(row.status);
            const Icon = row.icon;
            return (
              <div key={row.key} className="flex flex-wrap items-center gap-3 px-4 py-3" data-os-permission={row.key}>
                <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-field text-fg-2">
                  <Icon size={15} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-fg">{row.label}</span>
                    <Pill tone={badge.tone}>{badge.label}</Pill>
                  </div>
                  <p className="mt-0.5 text-xs text-fg-3">{row.detail}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {row.canRequest && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={action.busy}
                      onClick={() => void action.run(async () => {
                        setOs(await appPermissions.request(row.key));
                      })}
                    >
                      {row.requestLabel ?? (row.status === "not-determined" ? "Request access" : "Fix in System Settings")}
                    </button>
                  )}
                  {isMac && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={action.busy}
                      onClick={() => void action.run(() => appPermissions.openSettings(row.key))}
                    >
                      <ExternalLink size={12} /> Open Settings
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </Panel>
    </div>
  );
}
