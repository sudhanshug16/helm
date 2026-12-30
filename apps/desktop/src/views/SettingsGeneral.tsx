import { useEffect, useState, type ReactNode } from "react";
import { Check, Gauge, Globe, Laptop, LogOut, Monitor, Moon, Pin, Plug, ShieldCheck, Sun, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { HelmAppPanel } from "../components/HelmAppPanel";
import { isBrowserTab } from "../lib/browser-tab-flag";
import { appDiagnostics, appTelemetry, useHelmApp } from "../lib/helm-app";
import { DiagnosticsSection } from "../components/DiagnosticsSection";
import { Dot, Pill, Segmented, Toggle } from "../components/ui";
import type { DesktopTelemetryStatus } from "../lib/desktop-bridge";
import { useDeveloperMode, useIsDeveloperMode } from "../lib/dev-mode";
import { useInputPrefs } from "../lib/input-prefs";
import { activePodName, hostOf, latencyText, mergePodsIntoConfig, parsePodTarget, podChoices, removePodFromConfig, type PodChoice } from "../lib/pod-config";
import { getTelemetryStatus, setTelemetryEnabled } from "../lib/sentry";
import { useThemePref } from "../lib/theme";
import { useHelmStore } from "../store/useHelmStore";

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

function AppearanceSettings() {
  const { theme, setTheme } = useThemePref(useShallow((state) => ({ theme: state.theme, setTheme: state.setTheme })));
  return <SettingsGroup title="Appearance" description="System follows your OS light / dark setting.">
    <div className="card flex items-center gap-3 px-4 py-3">
      <span className="flex-1 text-sm text-fg-2">Theme</span>
      <Segmented label="Theme" size="sm" value={theme} onChange={setTheme} options={[
        { value: "dark", label: <><Moon size={12} /> Dark</> },
        { value: "light", label: <><Sun size={12} /> Light</> },
        { value: "system", label: <><Monitor size={12} /> System</> },
      ]} />
    </div>
  </SettingsGroup>;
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

function PodConnectionSettings() {
  const state = useHelmStore(useShallow((s) => ({
    origin: s.origin, disconnect: s.disconnect, streamOnline: s.streamOnline, pods: s.pods, hasToken: s.hasToken,
    podMode: s.podMode, podConfig: s.podConfig, podProbes: s.podProbes, podLatencies: s.podLatencies, connectedPodId: s.connectedPodId,
    findingPod: s.findingPod, setPodMode: s.setPodMode, pinPod: s.pinPod, probeKnownPods: s.probeKnownPods, updatePodConfig: s.updatePodConfig,
  })));
  const { origin, disconnect, streamOnline, pods, hasToken, podMode, podConfig, podProbes, podLatencies, connectedPodId, findingPod,
    setPodMode, pinPod, probeKnownPods, updatePodConfig } = state;
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  useEffect(() => { void probeKnownPods(); }, [probeKnownPods]);
  const choices = podChoices({ config: podConfig, meshPods: pods, probes: podProbes, origin, connectedPodId, includeLocal: true });
  const active = choices.find((item) => item.urls.includes(origin));
  const latencyOf = (item: PodChoice) => item.urls.includes(origin) ? podLatencies[origin] ?? item.latencyMs : item.latencyMs;
  const activeLatency = active ? latencyOf(active) : undefined;

  function addPod() {
    setError("");
    try {
      const target = parsePodTarget(url, token);
      if (target.meshToken) {
        updatePodConfig((config) => mergePodsIntoConfig({ ...config, meshToken: target.meshToken }, [{ baseUrl: target.baseUrl, ...(target.name && { name: target.name }) }]));
      }
      pinPod(target.baseUrl, target.token, target.name);
      setUrl("");
      setToken("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  return <SettingsGroup title="Pod connection" description="Which pod this window talks to." actions={confirmDisconnect
    ? <button type="button" className="btn btn-danger h-7 px-2.5 text-xs" autoFocus onBlur={() => setConfirmDisconnect(false)} onClick={disconnect}>Disconnect?</button>
    : <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs text-fg-3" onClick={() => setConfirmDisconnect(true)}><LogOut size={12} /> Disconnect</button>}>
    <div className="card flex items-center gap-3 px-4 py-3">
      <Dot tone={streamOnline ? "ok" : "warn"} />
      <div className="min-w-0 flex-1"><p className="truncate text-sm font-medium">{activePodName(state)}</p>
        <p className="truncate font-mono text-2xs text-fg-3">{origin}{hasToken ? " · token" : ""}</p></div>
      <span className="text-xs text-fg-3 tnum">{streamOnline ? `Live${activeLatency !== undefined ? ` · ${latencyText(activeLatency)}` : ""}` : "Reconnecting"}</span>
    </div>
    <div className="card flex flex-col gap-1.5 px-4 py-3">
      <div className="flex items-center gap-3">
        <span className="text-sm text-fg-2">Selection mode</span>
        <span className="ml-auto"><Segmented label="Pod selection" size="sm" value={podMode} onChange={setPodMode} options={[
          { value: "auto", label: <><Gauge size={11} /> Auto (fastest)</> },
          { value: "pinned", label: <><Pin size={11} /> Pinned</> },
        ]} /></span>
      </div>
      <p className="text-xs text-fg-3">{podMode === "auto"
        ? "Connects to the fastest reachable pod and switches to another paired pod if this one stops."
        : "Stays on the pod you chose, even if another pod is faster."}</p>
    </div>
    <div role="list" aria-label="Paired pods" className="card flex flex-col overflow-hidden">
      {choices.map((item) => {
        const current = item.urls.includes(origin);
        const latency = latencyOf(item);
        return <div role="listitem" key={item.key} className="group flex items-center gap-2.5 border-b border-line px-4 py-2.5 last:border-0 hover:bg-hover">
          <span className="grid size-7 shrink-0 place-items-center rounded-md border border-line bg-field text-fg-3">{item.isLocal ? <Laptop size={13} /> : <Globe size={13} />}</span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm text-fg">{item.name}{item.isLocal && item.name !== "Local pod" && <span className="ml-1.5 text-2xs text-fg-3">this machine</span>}</span>
            <span className="block truncate font-mono text-2xs text-fg-3">{hostOf(item.baseUrl)}</span>
          </span>
          <span className="text-2xs text-fg-3 tnum">{current || item.reachable ? latencyText(latency) : item.reachable === false ? "Unreachable" : findingPod ? "…" : ""}</span>
          {current ? <Pill tone="ok"><Check size={10} />Active</Pill>
            : <button type="button" className="btn h-6 px-2 text-xs" onClick={() => pinPod(item.baseUrl)} title={`Pin and connect to ${item.baseUrl}`}>
              <Pin size={11} /> Switch & pin</button>}
          {item.custom && !current && <button type="button" className="icon-btn size-6 opacity-0 group-hover:opacity-100 focus-visible:opacity-100" aria-label={`Forget ${item.baseUrl}`}
            title="Forget this pod" onClick={() => updatePodConfig((config) => item.urls.reduce(removePodFromConfig, config))}><X size={12} /></button>}
        </div>;
      })}
    </div>
    <form className="card flex flex-col gap-3 px-4 py-3.5" aria-label="Connect to another pod" onSubmit={(event) => { event.preventDefault(); addPod(); }}>
      <p className="text-sm font-medium text-fg">Connect to another pod</p>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <label className="label">Pod address or join code<input className="field font-mono text-sm" value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false}
          required placeholder="100.75.158.99:4242 or helm-mesh:…" /></label>
        <label className="label">Pairing token<input className="field font-mono text-sm" type="password" value={token} autoComplete="off" spellCheck={false}
          onChange={(e) => setToken(e.target.value)} placeholder="Optional · paired pods use the mesh token" /></label>
      </div>
      {error && <p role="alert" className="text-xs text-bad">{error}</p>}
      <button className="btn btn-primary self-end" disabled={!url.trim()}><Plug size={13} /> Connect & pin</button>
    </form>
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
        description={`Reveals T3 Code integration, GitHub PR & CI gates on tasks, chat debug links, diagnostics${isBrowserTab() ? " and MCP/CLI/harness settings." : ", MCP/CLI/harness settings, and unpacked browser extensions."}`}
      />
    </div>
  </SettingsGroup>;
}

/** Settings → General: appearance, typing, pod connection, developer mode, diagnostics, privacy. */
export function GeneralSettings() {
  const developerMode = useIsDeveloperMode();
  const appReady = useHelmApp((state) => state.state === "ready");
  // In Ardia the browser sets the look, and the page always talks to the pod that served it.
  if (isBrowserTab()) return <div className="flex flex-col gap-8">
    <HelmAppPanel />
    <TypingSettings />
    <DeveloperSettings />
    {developerMode && <DiagnosticsSection desktop={appDiagnostics} />}
    {appReady && <CrashReportingSettings />}
  </div>;
  return <div className="flex flex-col gap-8">
    <AppearanceSettings />
    <TypingSettings />
    <PodConnectionSettings />
    <DeveloperSettings />
    {developerMode && <DiagnosticsSection />}
    <CrashReportingSettings />
  </div>;
}
