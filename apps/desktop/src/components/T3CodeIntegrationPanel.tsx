import { useEffect, useState } from "react";
import { ChevronDown, FlaskConical, Plus, RefreshCw, RotateCcw, SquareTerminal, Trash2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { DaemonSystemOutput, Project, T3CodeConfig, T3CodeConfigPatch, T3CodeDetection } from "@helm/protocol";
import { activeProjects } from "../lib/presentation";
import { errorText, useHelmStore, type HelmState } from "../store/useHelmStore";
import { cx, Panel, Pill, Spinner, Toggle, useAction, type Tone } from "./ui";

/* ------------------------------- pure helpers ------------------------------ */

export type T3CodeSnapshot = { config: T3CodeConfig; detection: T3CodeDetection };
export type T3CodeTestResult = DaemonSystemOutput<"integrations.t3_code.test">;
type CallSystem = HelmState["callSystem"];

export const T3_WAIT_MIN_S = 5;
export const T3_WAIT_MAX_S = 600;
export const T3_DEFAULT_WAIT_TIMEOUT_MS = 180_000;
const OPTIONAL_KEYS = ["defaultProject", "defaultProvider", "defaultModel", "defaultWorktree", "delegationGuidance", "binaryPath", "baseDir"] as const;
type OptionalKey = (typeof OPTIONAL_KEYS)[number];

/** Editable form state: plain strings (blank = unset) and ordered mapping rows. */
export type T3CodeDraft = Record<OptionalKey, string> & {
  enabled: boolean;
  waitByDefault: boolean;
  /** Seconds, as typed. */
  waitTimeoutSeconds: string;
  /** `custom` marks rows typed as a free-form key (e.g. `owner/repo`) instead of picked from Helm projects. */
  mappings: { key: string; value: string; custom?: boolean }[];
};

export function t3Draft(config: T3CodeConfig): T3CodeDraft {
  const strings = Object.fromEntries(OPTIONAL_KEYS.map((key) => [key, config[key] ?? ""])) as Record<OptionalKey, string>;
  return {
    ...strings,
    enabled: config.enabled,
    waitByDefault: config.waitByDefault,
    waitTimeoutSeconds: String(Math.round(config.waitTimeoutMs / 1000)),
    mappings: Object.entries(config.projectMappings).map(([key, value]) => ({ key, value })),
  };
}

export function waitTimeoutMs(seconds: string, fallbackMs = T3_DEFAULT_WAIT_TIMEOUT_MS): number {
  const value = Number(seconds);
  if (!seconds.trim() || !Number.isFinite(value)) return fallbackMs;
  return Math.round(Math.min(T3_WAIT_MAX_S, Math.max(T3_WAIT_MIN_S, value))) * 1000;
}

/** Complete rows only; a later duplicate key wins. */
export function mappingRecord(rows: T3CodeDraft["mappings"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    const value = row.value.trim();
    if (key && value) out[key] = value;
  }
  return out;
}

/** Why the mapping rows can't be saved yet, if anything (half-filled rows or duplicate keys). */
export function mappingIssue(rows: T3CodeDraft["mappings"]): string | undefined {
  const seen = new Set<string>();
  for (const row of rows) {
    const key = row.key.trim();
    const value = row.value.trim();
    if (!key && !value) continue;
    if (!key || !value) return "Fill in both sides of each mapping (or remove it).";
    if (seen.has(key)) return `“${key}” is mapped twice.`;
    seen.add(key);
  }
  return undefined;
}

/** Full patch describing the draft: blank optional fields become `null` so the daemon clears them. */
export function t3FullPatch(draft: T3CodeDraft, fallbackTimeoutMs?: number): T3CodeConfigPatch {
  const patch: T3CodeConfigPatch = {
    enabled: draft.enabled,
    projectMappings: mappingRecord(draft.mappings),
    waitByDefault: draft.waitByDefault,
    waitTimeoutMs: waitTimeoutMs(draft.waitTimeoutSeconds, fallbackTimeoutMs),
  };
  for (const key of OPTIONAL_KEYS) patch[key] = draft[key].trim() || null;
  return patch;
}

const sameRecord = (a: Record<string, string>, b: Record<string, string>) => {
  const ak = Object.keys(a);
  return ak.length === Object.keys(b).length && ak.every((key) => b[key] === a[key]);
};

/**
 * Minimal patch for Save: only fields that differ from the saved config, with
 * `null` for cleared overrides. `enabled` is saved by the toggle, never here.
 */
export function t3SavePatch(saved: T3CodeConfig, draft: T3CodeDraft): T3CodeConfigPatch {
  const full = t3FullPatch(draft, saved.waitTimeoutMs);
  const patch: T3CodeConfigPatch = {};
  for (const key of OPTIONAL_KEYS) if ((saved[key] ?? null) !== full[key]) patch[key] = full[key];
  if (!sameRecord(saved.projectMappings, full.projectMappings ?? {})) patch.projectMappings = full.projectMappings;
  if (saved.waitByDefault !== full.waitByDefault) patch.waitByDefault = full.waitByDefault;
  if (saved.waitTimeoutMs !== full.waitTimeoutMs) patch.waitTimeoutMs = full.waitTimeoutMs;
  return patch;
}

/** Header status pill: calm when off, explicit about a missing CLI when on. */
export function t3StatusBadge(config: Pick<T3CodeConfig, "enabled">, detection?: Pick<T3CodeDetection, "available">): { label: string; tone: Tone } {
  if (!config.enabled) return { label: "Optional · Off", tone: "quiet" };
  return detection?.available ? { label: "Connected", tone: "ok" } : { label: "CLI not found", tone: "warn" };
}

/** Compact pod detection facts, e.g. `["t3 v0.1.16", "Service installed", "T3 Connect on"]`. */
export function t3DetectionSummary(detection: T3CodeDetection): string[] {
  if (!detection.available) return ["t3 CLI not detected on this pod"];
  return [
    detection.cliVersion ? `t3 v${detection.cliVersion.replace(/^v/, "")}` : "t3 CLI",
    detection.serviceInstalled ? `Service installed${detection.serviceVersion ? ` (v${detection.serviceVersion.replace(/^v/, "")})` : ""}` : "CLI only",
    ...(detection.connectEnabled ? ["T3 Connect on"] : []),
    ...(detection.projects?.length ? [`${detection.projects.length} ${detection.projects.length === 1 ? "project" : "projects"}`] : []),
  ];
}

/** True when any optional override is set — i.e. the user has customized beyond the zero-config defaults. */
export function hasCustomT3Overrides(config: T3CodeConfig): boolean {
  return OPTIONAL_KEYS.some((key) => !!config[key]?.trim())
    || Object.keys(config.projectMappings ?? {}).length > 0
    || config.waitByDefault
    || config.waitTimeoutMs !== T3_DEFAULT_WAIT_TIMEOUT_MS;
}

/** Value the mapping dropdown stores for a Helm project: its slug, else its id. */
export const projectMappingKey = (project: Pick<Project, "id" | "slug">) => project.slug || project.id;

/* --------------------------------- actions --------------------------------- */

export const loadT3Code = (callSystem: CallSystem, refresh = false, signal?: AbortSignal) =>
  callSystem("integrations.t3_code.get", { refresh }, signal);
export const setT3Enabled = (callSystem: CallSystem, enabled: boolean) =>
  callSystem("integrations.t3_code.set", { config: { enabled } });
export const saveT3Code = (callSystem: CallSystem, patch: T3CodeConfigPatch) =>
  callSystem("integrations.t3_code.set", { config: patch });
export const testT3Code = (callSystem: CallSystem, patch: T3CodeConfigPatch) =>
  callSystem("integrations.t3_code.test", { config: patch });

/* ----------------------------------- view ---------------------------------- */

const CUSTOM = "__custom__";
const DATALIST_ID = "t3-detected-projects";
const inputClass = "field font-mono text-sm";

/**
 * Settings → Integrations card for the optional T3 Code delegation integration.
 * Off by default and compact (status, one-liner, detection, toggle). Turning it
 * on is one click with zero required fields: the card shows auto-discovered T3
 * projects and a Test connection button, while every override lives behind a
 * collapsed `Customize (optional)` disclosure (auto-expanded only when overrides
 * are already saved). `initial` seeds the snapshot (tests).
 */
export function T3CodeIntegrationPanel({ initial, initialError }: { initial?: T3CodeSnapshot; initialError?: string }) {
  const { callSystem, notify, projects } = useHelmStore(useShallow((state) => ({ callSystem: state.callSystem, notify: state.notify, projects: state.projects })));
  const [snapshot, setSnapshot] = useState<T3CodeSnapshot | undefined>(initial);
  const [loadError, setLoadError] = useState<string | undefined>(initialError);
  const [draft, setDraft] = useState<T3CodeDraft | undefined>(initial && t3Draft(initial.config));
  const [testResult, setTestResult] = useState<T3CodeTestResult>();
  const [advanced, setAdvanced] = useState(false);
  // Zero-config by default: the overrides form stays collapsed unless this pod already has custom overrides.
  const [customize, setCustomize] = useState(() => !!initial && hasCustomT3Overrides(initial.config));
  const toggle = useAction();
  const rescan = useAction();
  const save = useAction();
  const test = useAction();

  useEffect(() => {
    const controller = new AbortController();
    loadT3Code(callSystem, false, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setSnapshot(result);
      setDraft(t3Draft(result.config));
      setCustomize((open) => open || hasCustomT3Overrides(result.config));
      setLoadError(undefined);
    }, (reason: unknown) => { if (!controller.signal.aborted) setLoadError(errorText(reason)); });
    return () => controller.abort();
  }, [callSystem]);

  const config = snapshot?.config;
  const badge = config ? t3StatusBadge(config, snapshot.detection) : undefined;
  const patch = config && draft ? t3SavePatch(config, draft) : {};
  const dirty = Object.keys(patch).length > 0;
  const issue = draft ? mappingIssue(draft.mappings) : undefined;
  const busy = save.busy || toggle.busy;
  const update = (next: Partial<T3CodeDraft>) => setDraft((d) => d && { ...d, ...next });
  const setRow = (index: number, row: Partial<T3CodeDraft["mappings"][number]>) =>
    setDraft((d) => d && { ...d, mappings: d.mappings.map((item, i) => (i === index ? { ...item, ...row } : item)) });
  const projectList = activeProjects(projects);
  const projectKeys = new Set(projectList.map(projectMappingKey));

  const onToggle = (enabled: boolean) => void toggle.run(async () => {
    update({ enabled });
    try {
      const result = await setT3Enabled(callSystem, enabled);
      setSnapshot(result);
      setDraft((d) => d && { ...d, enabled: result.config.enabled });
      setTestResult(undefined);
      notify(enabled ? "T3 Code delegation enabled" : "T3 Code delegation turned off");
    } catch (error) {
      update({ enabled: !enabled });
      throw error;
    }
  });

  const actions = <>
    {badge && <Pill tone={badge.tone}>{badge.label}</Pill>}
    {snapshot && <button type="button" className="btn h-6 px-2 text-xs" title="Rescan this pod for the t3 CLI" aria-label="Rescan T3 Code" disabled={rescan.busy}
      onClick={() => void rescan.run(async () => {
        const result = await loadT3Code(callSystem, true);
        setSnapshot((s) => s && { ...s, detection: result.detection });
      })}>{rescan.busy ? <Spinner size={12} /> : <RefreshCw size={12} />} Rescan</button>}
  </>;

  if (!snapshot || !draft || !config) {
    return <Panel title="T3 Code" icon={SquareTerminal} actions={<Pill>Optional</Pill>}>
      {loadError
        ? <div className="flex flex-col gap-1 p-4">
          <p className="text-sm text-fg-3">T3 Code settings aren’t available on this pod yet. This integration is optional — Helm works fully without it.</p>
          <p className="truncate text-2xs text-fg-3" title={loadError}>{loadError}</p>
        </div>
        : <div className="grid h-16 place-items-center"><Spinner /></div>}
    </Panel>;
  }

  const { detection } = snapshot;
  const t3Projects = detection.projects ?? [];
  return <Panel title="T3 Code" icon={SquareTerminal} actions={actions}>
    <div className="flex flex-col gap-3 p-4">
      <Toggle name="t3-enabled" checked={draft.enabled} onChange={onToggle} label="Enable T3 Code delegation"
        description="Optional. Delegate coding, PR, and repository tasks to T3 Code on this pod. Leave off for a standalone Helm setup." />
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-[42px] text-2xs text-fg-3" aria-label="T3 Code detection">
        {t3DetectionSummary(detection).map((part, i) => <span key={part} className="contents">
          {i > 0 && <span aria-hidden className="opacity-50">·</span>}
          <span className={cx(i === 0 && detection.available && "text-fg-2")}>{part}</span></span>)}
        {detection.available && detection.binaryPath && <><span aria-hidden className="opacity-50">·</span>
          <span className="max-w-[320px] truncate font-mono" title={detection.binaryPath}>{detection.binaryPath}</span></>}
        {!detection.available && detection.error && draft.enabled && <><span aria-hidden className="opacity-50">·</span>
          <span className="max-w-[420px] truncate" title={detection.error}>{detection.error}</span></>}
      </p>
    </div>

    {draft.enabled && <div className="flex flex-col gap-2.5 border-t border-line px-4 py-3 animate-fade-in" aria-label="T3 Code ready">
      {t3Projects.length ? <>
        <ul className="flex flex-wrap gap-1.5" aria-label="Discovered T3 projects">
          {t3Projects.map((project) => <li key={project.id}>
            <Pill title={project.workspaceRoot} className="font-mono">{project.title || project.workspaceRoot}</Pill></li>)}
        </ul>
        <p className="text-2xs text-fg-3">Agents see these projects automatically — no setup needed.</p>
      </> : detection.available && <p className="text-2xs text-fg-3">Ready — agents can pass any repository path on this pod.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn h-7 px-2.5 text-xs" disabled={test.busy} onClick={() => void test.run(async () => {
          setTestResult(undefined);
          setTestResult(await testT3Code(callSystem, t3FullPatch(draft, config.waitTimeoutMs)));
        })}>{test.busy ? <Spinner size={12} /> : <FlaskConical size={12} />} Test connection</button>
        {testResult && <div className="min-w-0 flex-1"><T3TestResultBanner result={testResult} project={draft.defaultProject} /></div>}
      </div>
    </div>}

    {draft.enabled && <div className="border-t border-line">
      <button type="button" className="flex w-full items-center gap-1.5 px-4 py-2.5 text-xs font-medium text-fg-2" aria-expanded={customize}
        onClick={() => setCustomize((open) => !open)}>
        <ChevronDown size={12} className={cx("transition-transform", !customize && "-rotate-90")} /> Customize (optional)
        <span className="font-normal text-fg-3">{hasCustomT3Overrides(config) ? "Custom overrides active" : "Using defaults"}</span>
        {dirty && !customize && <span className="ml-auto font-normal text-warn">Unsaved changes</span>}
      </button>
      {customize && <div className="flex flex-col gap-5 border-t border-line p-4 animate-fade-in">
        {t3Projects.length > 0 && <datalist id={DATALIST_ID}>
          {t3Projects.map((project) => <option key={project.id} value={project.workspaceRoot}>{project.title}</option>)}
        </datalist>}
        <label className="label">Default T3 project
          <input className={inputClass} spellCheck={false} autoComplete="off" value={draft.defaultProject} placeholder="/path/to/repo or T3 project id"
            list={t3Projects.length ? DATALIST_ID : undefined} onChange={(e) => update({ defaultProject: e.target.value })} />
          <span className="text-2xs font-normal text-fg-3">Used when a task or Helm project isn’t mapped below.</span>
        </label>

        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-fg-2">Project mappings</span>
            <span className="text-2xs text-fg-3">Helm project or <span className="font-mono">owner/repo</span> → T3 project path or id</span>
            <button type="button" className="btn btn-ghost ml-auto h-6 px-2 text-xs" onClick={() => update({ mappings: [...draft.mappings, { key: "", value: "" }] })}>
              <Plus size={12} /> Add mapping</button>
          </div>
          {draft.mappings.length ? <ul className="flex flex-col gap-2">
            {draft.mappings.map((row, index) => {
              const custom = !!row.custom || (!!row.key && !projectKeys.has(row.key));
              const selectValue = custom ? CUSTOM : row.key;
              return <li key={index} className="flex flex-wrap items-center gap-2">
                <select className="field w-[180px]" aria-label={`Mapping ${index + 1} Helm project`} value={selectValue}
                  onChange={(e) => setRow(index, e.target.value === CUSTOM ? { custom: true, key: custom ? row.key : "" } : { custom: false, key: e.target.value })}>
                  <option value="" disabled>Choose project…</option>
                  {projectList.map((project) => <option key={project.id} value={projectMappingKey(project)}>{project.name}</option>)}
                  <option value={CUSTOM}>Custom key…</option>
                </select>
                {custom && <input className={cx(inputClass, "w-[160px]")} spellCheck={false} autoComplete="off" aria-label={`Mapping ${index + 1} key`}
                  placeholder="owner/repo" value={row.key} onChange={(e) => setRow(index, { key: e.target.value })} />}
                <span aria-hidden className="text-fg-3">→</span>
                <input className={cx(inputClass, "min-w-[160px] flex-1")} spellCheck={false} autoComplete="off" aria-label={`Mapping ${index + 1} T3 project`}
                  list={t3Projects.length ? DATALIST_ID : undefined} placeholder="/path/to/repo or project id" value={row.value} onChange={(e) => setRow(index, { value: e.target.value })} />
                <button type="button" className="icon-btn size-7 hover:text-bad" aria-label={`Remove mapping ${index + 1}`} title="Remove mapping"
                  onClick={() => update({ mappings: draft.mappings.filter((_, i) => i !== index) })}><Trash2 size={12} /></button>
              </li>;
            })}
          </ul> : <p className="text-2xs text-fg-3">No mappings — everything goes to the default project.</p>}
          {issue && <p className="text-2xs text-warn">{issue}</p>}
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          <label className="label">Default provider <span className="text-2xs font-normal text-fg-3">optional</span>
            <input className={inputClass} spellCheck={false} autoComplete="off" value={draft.defaultProvider} placeholder="claudeAgent, codex, antigravity"
              onChange={(e) => update({ defaultProvider: e.target.value })} /></label>
          <label className="label">Default model <span className="text-2xs font-normal text-fg-3">optional</span>
            <input className={inputClass} spellCheck={false} autoComplete="off" value={draft.defaultModel} placeholder="claude-opus-5-5, gpt-6.2-sol"
              onChange={(e) => update({ defaultModel: e.target.value })} /></label>
          <label className="label">Default worktree base <span className="text-2xs font-normal text-fg-3">optional</span>
            <input className={inputClass} spellCheck={false} autoComplete="off" value={draft.defaultWorktree} placeholder="origin/main"
              onChange={(e) => update({ defaultWorktree: e.target.value })} />
            <span className="text-2xs font-normal text-fg-3">Leave blank to work in the project directory.</span></label>
        </div>

        <Toggle name="t3-wait" checked={draft.waitByDefault} onChange={(waitByDefault) => update({ waitByDefault })} label="Wait for completion by default"
          description={<>Block the Helm turn until T3 Code finishes (<span className="font-mono">--wait</span>). Turn off for async fire-and-link delegation.</>} />

        <label className="label">Delegation guidance <span className="text-2xs font-normal text-fg-3">optional</span>
          <textarea className="field text-sm" rows={3} maxLength={2000} value={draft.delegationGuidance}
            placeholder="e.g. Delegate anything that touches the monorepo; keep customer replies in Helm."
            onChange={(e) => update({ delegationGuidance: e.target.value })} />
          <span className="text-2xs font-normal text-fg-3">Optional instructions appended to agents when deciding what to delegate to T3 Code.</span></label>

        <div className="rounded-lg border border-line bg-field/40">
          <button type="button" className="flex w-full items-center gap-1.5 px-3 py-2 text-xs font-medium text-fg-2" aria-expanded={advanced}
            onClick={() => setAdvanced((open) => !open)}>
            <ChevronDown size={12} className={cx("transition-transform", !advanced && "-rotate-90")} /> Advanced
            <span className="font-normal text-fg-3">CLI path, data dir, wait timeout</span>
          </button>
          {advanced && <div className="grid gap-3 border-t border-line p-3 md:grid-cols-3">
            <label className="label">CLI binary path
              <input className={inputClass} spellCheck={false} autoComplete="off" value={draft.binaryPath} placeholder={detection.binaryPath ?? "auto-detect"}
                onChange={(e) => update({ binaryPath: e.target.value })} /></label>
            <label className="label">T3 Code data dir
              <input className={inputClass} spellCheck={false} autoComplete="off" value={draft.baseDir} placeholder="default (--base-dir)"
                onChange={(e) => update({ baseDir: e.target.value })} /></label>
            <label className="label">Wait timeout (seconds)
              <input className="field tnum" type="number" min={T3_WAIT_MIN_S} max={T3_WAIT_MAX_S} step={1} value={draft.waitTimeoutSeconds}
                onChange={(e) => update({ waitTimeoutSeconds: e.target.value })} /></label>
          </div>}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
          {dirty && <span className="text-xs text-warn">Unsaved changes</span>}
          {dirty && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setDraft(t3Draft({ ...config, enabled: draft.enabled }))}>
            <RotateCcw size={12} /> Reset</button>}
          <button type="button" className="btn btn-primary" disabled={!dirty || busy || !!issue} onClick={() => void save.run(async () => {
            const result = await saveT3Code(callSystem, patch);
            setSnapshot(result);
            setDraft(t3Draft(result.config));
            notify("T3 Code settings saved");
          })}>{save.busy && <Spinner size={12} className="text-primary-ink" />} Save changes</button>
        </div>
      </div>}
    </div>}
  </Panel>;
}


/** Inline Test connection outcome: version + sample thread count, or the actionable error. */
export function T3TestResultBanner({ result, project }: { result: T3CodeTestResult; project?: string }) {
  const where = project?.trim() || "the default project";
  const detail = result.ok
    ? [t3DetectionSummary(result.detection)[0], result.sampleThreadCount !== undefined
      ? `${result.sampleThreadCount} ${result.sampleThreadCount === 1 ? "thread" : "threads"} in ${where}`
      : "CLI reachable"].join(" · ")
    : result.error ?? result.detection.error ?? "T3 Code didn’t respond.";
  return <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-field/50 px-3 py-2 text-sm">
    <Pill tone={result.ok ? "ok" : "bad"}>{result.ok ? "Connected" : "Failed"}</Pill>
    <span className={cx("min-w-0 flex-1 break-words", result.ok ? "text-fg-2" : "text-fg")}>{detail}</span>
  </div>;
}
