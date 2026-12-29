import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bell,
  Camera,
  CheckCircle2,
  Clipboard,
  ExternalLink,
  Globe,
  History,
  KeyRound,
  MapPin,
  Mic,
  Monitor,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { EmptyState, Panel, Pill, Segmented, useAction, type Tone } from "../components/ui";
import { urlHost } from "../lib/browser";
import { isBrowserTab } from "../lib/browser-tab-flag";
import { getDesktopBridge } from "../lib/desktop-bridge";
import { appPermissions, useHelmApp } from "../lib/helm-app";
import { useDraft } from "../lib/drafts";
import {
  CAPABILITY_LABELS,
  SITE_CAPABILITIES,
  defaultSiteDecision,
  normalizePermissionOrigin,
  type OsPermissionKey,
  type OsPermissionStatus,
  type PermissionActivityEntry,
  type PermissionsSnapshot,
  type SiteCapability,
  type SitePermissionDecision,
} from "../lib/permissions";
import { shortTime } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";

const CAPABILITY_ICONS: Record<SiteCapability, LucideIcon> = {
  microphone: Mic,
  camera: Camera,
  screen: Monitor,
  notifications: Bell,
  location: MapPin,
  clipboard: Clipboard,
};

function osStatusTone(status: OsPermissionStatus | boolean): { tone: Tone; label: string } {
  if (status === true || status === "granted") return { tone: "ok", label: "Granted" };
  if (status === "not-determined") return { tone: "warn", label: "Not asked yet" };
  if (status === false || status === "denied") return { tone: "bad", label: "Denied by OS" };
  if (status === "restricted") return { tone: "bad", label: "Restricted" };
  if (status === "unsupported") return { tone: "quiet", label: "N/A on this OS" };
  return { tone: "quiet", label: "Unknown" };
}

function outcomeBadge(entry: PermissionActivityEntry): { tone: Tone; label: string } {
  switch (entry.outcome) {
    case "allowed":
    case "prompted_allow":
      return { tone: "ok", label: entry.outcome === "prompted_allow" ? "Allowed (prompt)" : "Allowed" };
    case "blocked_by_os":
      return { tone: "bad", label: "Blocked by OS" };
    case "blocked_by_site":
    case "prompted_block":
      return { tone: "warn", label: "Blocked by Site" };
    case "prompted_dismiss":
      return { tone: "quiet", label: "Dismissed" };
    default:
      return { tone: "quiet", label: "Unsupported" };
  }
}

export function PermissionsSettings() {
  const { webApps, notify } = useHelmStore(useShallow((s) => ({
    webApps: s.webApps,
    notify: s.notify,
  })));
  const full = getDesktopBridge()?.permissions;
  const appReady = useHelmApp((state) => state.state === "ready");
  const api = full ?? (isBrowserTab() && appReady ? appPermissions : undefined);
  const action = useAction();

  const [snapshot, setSnapshot] = useState<PermissionsSnapshot | null>(null);
  const [newOriginInput, setNewOriginInput, clearNewOrigin] = useDraft("settings.permissions.newOrigin");
  const [filterOrigin, setFilterOrigin] = useDraft("settings.permissions.filter");

  const refresh = useCallback(async () => {
    if (!api) return;
    try {
      const next = await api.getSnapshot();
      setSnapshot(next);
    } catch (error) {
      notify(errorText(error));
    }
  }, [api, notify]);

  useEffect(() => {
    void refresh();
    return full?.onChanged?.((next) => setSnapshot(next));
  }, [full, refresh]);

  // Combine persisted site origins + configured Helm Web App origins so Slack/Gmail/etc. are always visible and configurable!
  const allSiteRows = useMemo(() => {
    const byOrigin = new Map<string, { origin: string; appName?: string; rules: Partial<Record<SiteCapability, SitePermissionDecision>>; updatedAt?: string }>();
    for (const app of webApps) {
      const origin = normalizePermissionOrigin(app.url);
      if (origin && !byOrigin.has(origin)) {
        byOrigin.set(origin, { origin, appName: app.name, rules: {} });
      }
    }
    for (const site of snapshot?.sites ?? []) {
      const existing = byOrigin.get(site.origin);
      byOrigin.set(site.origin, {
        origin: site.origin,
        appName: existing?.appName,
        rules: site.rules,
        updatedAt: site.updatedAt,
      });
    }
    const q = filterOrigin.trim().toLowerCase();
    return [...byOrigin.values()]
      .filter((row) => !q || row.origin.toLowerCase().includes(q) || (row.appName?.toLowerCase().includes(q) ?? false))
      .sort((a, b) => Number(!!b.appName) - Number(!!a.appName) || a.origin.localeCompare(b.origin));
  }, [webApps, snapshot?.sites, filterOrigin]);

  if (!api) {
    return (
      <Panel title="Permissions" icon={ShieldCheck}>
        <EmptyState icon={ShieldCheck} title={isBrowserTab() ? "Helm app not connected" : "Desktop app required"}>
          {isBrowserTab() ? "Open the Helm app on this computer to see and change its permissions." : "OS and per-site browser permissions are managed inside Helm Desktop."}
        </EmptyState>
      </Panel>
    );
  }

  const os = snapshot?.os;
  const isMac = (os?.platform ?? "") === "darwin";

  // In Ardia only the app's own features use these; web pages ask Ardia.
  const inArdia = isBrowserTab();
  const allRows: Array<{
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
      detail: inArdia ? "Used by Dictation." : "Used by Dictation, Clips voiceover, Slack Huddles, and web calls.",
      canRequest: isMac && os?.microphone !== "granted",
    },
    {
      key: "camera",
      label: "Camera",
      icon: Camera,
      status: os?.camera ?? "unknown",
      detail: "Used by Clips webcam bubble, Slack Huddles, and video calls.",
      canRequest: isMac && os?.camera !== "granted",
    },
    {
      key: "screen",
      label: "Screen Recording",
      icon: Monitor,
      status: os?.screen ?? "unknown",
      detail: `${inArdia ? "Used by Ask Helm when you point at your screen." : "Used by Clips screen capture and screen sharing in web apps."} macOS requires relaunching Helm after enabling.`,
      canRequest: isMac && os?.screen !== "granted",
    },
    {
      key: "accessibility",
      label: "Accessibility",
      icon: KeyRound,
      status: os?.accessibility ?? "unsupported",
      detail: `Used by system-wide Dictation to paste into other macOS apps${inArdia ? ", and by Ask Helm to find what you point at" : ""}.`,
      canRequest: isMac && os?.accessibility !== true,
    },
    {
      key: "notifications",
      label: "Desktop Notifications",
      icon: Bell,
      status: os?.notifications ?? "unknown",
      detail: inArdia ? "Short notices from the Helm app." : isMac && os?.notifications !== "granted"
        ? "Not registered in macOS Notification Center (unsigned build) — Helm automatically delivers clickable top-right desktop banners for Slack & Web Apps."
        : "Alerts from Slack, Gmail, Calendar, and Helm agents.",
      canRequest: true,
      requestLabel: "Test alert",
    },
  ];
  // Only recording clips and web pages in Helm used the camera.
  const osRows = allRows.filter((row) => !inArdia || row.key !== "camera");

  const handleSetRule = (origin: string, capability: SiteCapability, decision: SitePermissionDecision) => {
    void action.run(async () => {
      const next = await full!.setSiteRule({ origin, capability, decision });
      setSnapshot(next);
    });
  };

  const handleAddOrigin = () => {
    const norm = normalizePermissionOrigin(newOriginInput);
    if (!norm) {
      notify("Enter a valid domain or URL (e.g. app.slack.com)");
      return;
    }
    void action.run(async () => {
      const next = await full!.setSiteRule({ origin: norm, capability: "microphone", decision: "allow" });
      setSnapshot(next);
      clearNewOrigin();
      notify(`Added ${urlHost(norm)}`);
    });
  };

  const osBlockedCount = (snapshot?.activity ?? []).filter((e) => e.outcome === "blocked_by_os").length;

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
            These are enforced by {isMac ? "macOS Privacy & Security" : "your operating system"} before any web page or Helm feature can access hardware. {inArdia ? "" : "If an OS permission is denied, web apps like Slack Huddles will fail even when allowed below."}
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
                        await api.requestOs(row.key);
                        await refresh();
                      })}
                    >
                      {row.requestLabel ?? (row.status === "not-determined" ? "Request access" : "Fix in System Settings")}
                    </button>
                  )}
                  {(isMac || os?.platform === "win32") && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={action.busy}
                      onClick={() => void action.run(() => api.openOsSettings(row.key))}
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

      {full && <>
      <Panel
        title="Site & Web App Permissions"
        icon={Globe}
        actions={
          <div className="flex items-center gap-2">
            <input
              type="text"
              className="field h-7 w-40 text-xs"
              placeholder="Filter sites…"
              value={filterOrigin}
              onChange={(e) => setFilterOrigin(e.target.value)}
            />
            {(snapshot?.sites.length ?? 0) > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={action.busy}
                onClick={() => void action.run(async () => {
                  const next = await full!.clearAllSites();
                  setSnapshot(next);
                  notify("Reset all site permissions to defaults");
                })}
              >
                <RotateCcw size={12} /> Reset all
              </button>
            )}
          </div>
        }
      >
        <div className="border-b border-line px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              className="field h-8 min-w-[220px] flex-1 text-xs"
              placeholder="Add site (e.g. app.slack.com, meet.google.com)…"
              value={newOriginInput}
              onChange={(e) => setNewOriginInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") handleAddOrigin(); }}
            />
            <button type="button" className="btn btn-sm h-8" disabled={action.busy} onClick={handleAddOrigin}>
              <Plus size={12} /> Pre-allow mic for site
            </button>
          </div>
          <p className="mt-1.5 text-2xs text-fg-3">
            Saved decisions persist across restarts and answer both site prompts and <span className="font-mono">navigator.permissions.query()</span> cleanly so apps like Slack Huddles never loop dialogs.
          </p>
        </div>

        {allSiteRows.length === 0 ? (
          <EmptyState compact icon={Globe} title="No site permissions yet">
            When a website or Web App asks for your microphone, camera, screen share, or location, your choice appears here.
          </EmptyState>
        ) : (
          <div className="divide-y divide-line">
            {allSiteRows.map((row) => {
              const hasOverrides = Object.keys(row.rules).length > 0;
              return (
                <div key={row.origin} className="flex flex-col gap-2.5 px-4 py-3" data-site-permission={row.origin}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-sm font-medium text-fg">{row.appName ? `${row.appName} (${urlHost(row.origin)})` : urlHost(row.origin)}</span>
                      {row.appName && <Pill tone="info">Web App</Pill>}
                      {hasOverrides && <Pill tone="quiet">Custom</Pill>}
                    </div>
                    {hasOverrides && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={action.busy}
                        onClick={() => void action.run(async () => {
                          const next = await full!.resetSite(row.origin);
                          setSnapshot(next);
                        })}
                      >
                        <RotateCcw size={11} /> Reset
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {SITE_CAPABILITIES.map((cap) => {
                      const CapIcon = CAPABILITY_ICONS[cap];
                      const value = row.rules[cap] ?? defaultSiteDecision(cap);
                      return (
                        <div key={cap} className="flex items-center justify-between gap-2 rounded-md border border-line bg-field/40 px-2.5 py-1.5">
                          <span className="flex items-center gap-1.5 text-xs text-fg-2">
                            <CapIcon size={12} className="text-fg-3" />
                            {CAPABILITY_LABELS[cap]}
                          </span>
                          <Segmented
                            label={`${urlHost(row.origin)} ${CAPABILITY_LABELS[cap]}`}
                            size="sm"
                            value={value}
                            onChange={(decision) => handleSetRule(row.origin, cap, decision)}
                            options={[
                              { value: "allow", label: "Allow" },
                              { value: "ask", label: "Ask" },
                              { value: "block", label: "Block" },
                            ]}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Panel>

      <Panel
        title="Recent Permission Activity"
        icon={osBlockedCount > 0 ? ShieldAlert : History}
        actions={
          (snapshot?.activity.length ?? 0) > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={action.busy}
              onClick={() => void action.run(async () => {
                const next = await full!.clearActivity();
                setSnapshot(next);
              })}
            >
              <Trash2 size={12} /> Clear log
            </button>
          )
        }
      >
        {(snapshot?.activity.length ?? 0) === 0 ? (
          <EmptyState compact icon={History} title="No permission requests recorded yet">
            Every time a web page or Web App asks for Mic, Camera, Screen Share, Notifications, or Location, you'll see here whether the OS or the site rule allowed or blocked it.
          </EmptyState>
        ) : (
          <div className="max-h-[300px] overflow-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-surface">
                <tr className="border-b border-line text-left text-2xs tracking-wide text-fg-3 uppercase">
                  <th className="px-4 py-2 font-medium">Time</th>
                  <th className="px-4 py-2 font-medium">Site</th>
                  <th className="px-4 py-2 font-medium">Permission</th>
                  <th className="px-4 py-2 font-medium">OS</th>
                  <th className="px-4 py-2 font-medium">Site Rule</th>
                  <th className="px-4 py-2 font-medium">Result</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {(snapshot?.activity ?? []).map((entry) => {
                  const res = outcomeBadge(entry);
                  const osBadge = osStatusTone(entry.osStatus);
                  return (
                    <tr key={entry.id} className="hover:bg-hover">
                      <td className="px-4 py-2 whitespace-nowrap text-fg-3 tnum">{shortTime(entry.timestamp)}</td>
                      <td className="max-w-[160px] truncate px-4 py-2 font-medium text-fg">{urlHost(entry.origin)}</td>
                      <td className="px-4 py-2 text-fg-2">{CAPABILITY_LABELS[entry.capability]}</td>
                      <td className="px-4 py-2"><Pill tone={osBadge.tone}>{osBadge.label}</Pill></td>
                      <td className="px-4 py-2 capitalize text-fg-2">{entry.siteRule}</td>
                      <td className="px-4 py-2">
                        <div className="flex items-center gap-1.5">
                          {entry.outcome === "blocked_by_os" ? (
                            <AlertTriangle size={12} className="shrink-0 text-bad" />
                          ) : entry.outcome === "allowed" || entry.outcome === "prompted_allow" ? (
                            <CheckCircle2 size={12} className="shrink-0 text-ok" />
                          ) : (
                            <XCircle size={12} className="shrink-0 text-warn" />
                          )}
                          <Pill tone={res.tone}>{res.label}</Pill>
                          <span className="truncate text-fg-3" title={entry.reason}>{entry.reason}</span>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      </>}
    </div>
  );
}
