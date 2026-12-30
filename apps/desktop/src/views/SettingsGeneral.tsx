import { useEffect, useState, type ReactNode } from "react";
import { ShieldCheck } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { HelmAppPanel } from "../components/HelmAppPanel";
import { isBrowserTab } from "../lib/browser-tab-flag";
import { appDiagnostics, appTelemetry, useHelmApp } from "../lib/helm-app";
import { DiagnosticsSection } from "../components/DiagnosticsSection";
import { Pill, Toggle } from "../components/ui";
import type { DesktopTelemetryStatus } from "../lib/desktop-bridge";
import { useDeveloperMode, useIsDeveloperMode } from "../lib/dev-mode";
import { useInputPrefs } from "../lib/input-prefs";
import { getTelemetryStatus, setTelemetryEnabled } from "../lib/sentry";

/** A titled group of settings rows. */
export function SettingsGroup({ title, description, children, actions }: { title: string; description?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return <section className="flex flex-col gap-3" aria-label={title}>
    <header className="flex items-end gap-3">
      <div className="min-w-0 flex-1">
        <h2 className="text-sm font-semibold text-fg">{title}</h2>
        {description && <p className="mt-0.5 text-xs text-fg-3">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </header>
    {children}
  </section>;
}

function TypingSettings() {
  const { autocorrect, setAutocorrect } = useInputPrefs(useShallow((state) => ({ autocorrect: state.autocorrect, setAutocorrect: state.setAutocorrect })));
  return <SettingsGroup title="Typing">
    <div className="card px-4 py-3.5">
      <Toggle checked={autocorrect} onChange={setAutocorrect} name="autocorrect" label="Enable autocorrect & spellcheck"
        description="Disabled by default so macOS doesn't auto-correct code, handles, and commands. Code, token and URL fields always stay uncorrected." />
    </div>
  </SettingsGroup>;
}

/** Badge for the crash-reporting row: `Active`, `Off`, or why it can't run in this build. */
export function telemetryBadge(status: DesktopTelemetryStatus | undefined): { label: string; tone: "ok" | "quiet" } {
  if (!status) return { label: "…", tone: "quiet" };
  if (!status.configured) return { label: "Disabled in local dev build (no DSN)", tone: "quiet" };
  return status.enabled ? { label: "Active", tone: "ok" } : { label: "Off", tone: "quiet" };
}

/** In Ardia one switch covers the app and Helm's pages, which report on their own. Off in the app means off here too. */
async function readTelemetry(): Promise<DesktopTelemetryStatus> {
  if (!isBrowserTab()) return getTelemetryStatus();
  const [app, page] = await Promise.all([appTelemetry.get(), getTelemetryStatus()]);
  if (page.enabled && !app.enabled) await setTelemetryEnabled(false);
  return app;
}
async function saveTelemetry(enabled: boolean): Promise<DesktopTelemetryStatus> {
  const page = await setTelemetryEnabled(enabled);
  return isBrowserTab() ? appTelemetry.set(enabled) : page;
}

export function CrashReportingSettings({ initialStatus }: { initialStatus?: DesktopTelemetryStatus } = {}) {
  const [status, setStatus] = useState<DesktopTelemetryStatus | undefined>(initialStatus);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void readTelemetry().then((next) => { if (live) setStatus(next); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const badge = telemetryBadge(status);

  async function toggle(enabled: boolean) {
    setError("");
    setStatus((current) => current && { ...current, enabled, active: current.configured && enabled });
    try {
      setStatus(await saveTelemetry(enabled));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      void readTelemetry().then(setStatus).catch(() => {});
    }
  }

  return <SettingsGroup title="Privacy" description="What Helm sends off this machine.">
    <div className="card flex flex-col gap-2 px-4 py-3.5">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <Toggle checked={status?.enabled ?? true} onChange={(value) => void toggle(value)} name="crash-reporting" label="Crash & error reporting"
            description="Sends anonymized crash dumps and error traces (tokens, transcripts, prompts, and URL queries are stripped). Never screen recordings, page content, or your IP address. Turning this off takes effect immediately." />
        </div>
        <Pill tone={badge.tone} className="shrink-0"><ShieldCheck size={10} />{badge.label}</Pill>
      </div>
      {error && <p role="alert" className="text-xs text-bad">{error}</p>}
    </div>
  </SettingsGroup>;
}

function DeveloperSettings() {
  const { developerMode, setDeveloperMode } = useDeveloperMode(useShallow((state) => ({
    developerMode: state.developerMode,
    setDeveloperMode: state.setDeveloperMode,
  })));
  return <SettingsGroup title="Developer" description="Advanced tools for coding workflows and troubleshooting.">
    <div className="card px-4 py-3.5">
      <Toggle
        checked={developerMode}
        onChange={setDeveloperMode}
        name="developer-mode"
        label="Enable Developer Mode"
        description="Reveals T3 Code integration, GitHub PR & CI gates on tasks, chat debug links, diagnostics and MCP/CLI/harness settings."
      />
    </div>
  </SettingsGroup>;
}

/** Settings → General: the Helm app, typing, developer mode, diagnostics, privacy. */
export function GeneralSettings() {
  const developerMode = useIsDeveloperMode();
  const appReady = useHelmApp((state) => state.state === "ready");
  return <div className="flex flex-col gap-8">
    <HelmAppPanel />
    <TypingSettings />
    <DeveloperSettings />
    {developerMode && <DiagnosticsSection desktop={appDiagnostics} />}
    {appReady && <CrashReportingSettings />}
  </div>;
}
