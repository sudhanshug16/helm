import { useEffect, useMemo, useState } from "react";
import { ArrowRightLeft, Check, ChevronDown, Copy, KeyRound, Link2, Network, Plus, RefreshCw, RotateCcw, SquareTerminal, Trash2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { Project, T3CodeConfig, T3CodeConfigPatch, T3CodeConnectInput, T3CodeStatus } from "@helm/protocol";
import { useFormDraft } from "../lib/drafts";
import { mcpOAuthApi } from "../lib/helm-client";
import { activeProjects } from "../lib/presentation";
import { errorText, useHelmStore, type HelmState } from "../store/useHelmStore";
import { signInMcpOAuth } from "./McpOAuth";
import { cx, Panel, Pill, Spinner, Toggle, useAction, type Tone } from "./ui";

/* ------------------------------- pure helpers ------------------------------ */

export type T3CodeSnapshot = { config: T3CodeConfig; status: T3CodeStatus };
type CallSystem = HelmState["callSystem"];

const OPTIONAL_KEYS = ["defaultProject", "defaultProvider", "defaultModel", "defaultWorktree", "delegationGuidance"] as const;
type OptionalKey = (typeof OPTIONAL_KEYS)[number];

/** Editable delegation defaults: plain strings (blank = unset) and ordered mapping rows. */
export type T3CodeDraft = Record<OptionalKey, string> & {
  enabled: boolean;
  /** `custom` marks rows typed as a free-form key (e.g. `owner/repo`) instead of picked from Helm projects. */
  mappings: { key: string; value: string; custom?: boolean }[];
};

type T3CodeEdits = Omit<T3CodeDraft, "enabled">;
const NO_EDITS: T3CodeEdits = { defaultProject: "", defaultProvider: "", defaultModel: "", defaultWorktree: "", delegationGuidance: "", mappings: [] };

export function t3Draft(config: T3CodeConfig): T3CodeDraft {
  const strings = Object.fromEntries(OPTIONAL_KEYS.map((key) => [key, config[key] ?? ""])) as Record<OptionalKey, string>;
  return { ...strings, enabled: config.enabled, mappings: Object.entries(config.projectMappings).map(([key, value]) => ({ key, value })) };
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

const sameRecord = (a: Record<string, string>, b: Record<string, string>) => {
  const ak = Object.keys(a);
  return ak.length === Object.keys(b).length && ak.every((key) => b[key] === a[key]);
};

/**
 * Minimal patch for Save: only delegation defaults that differ from the saved
 * config, with `null` for cleared overrides. `enabled` is saved by the toggle.
 */
export function t3SavePatch(saved: T3CodeConfig, draft: T3CodeDraft): T3CodeConfigPatch {
  const patch: T3CodeConfigPatch = {};
  for (const key of OPTIONAL_KEYS) {
    const next = draft[key].trim() || null;
    if ((saved[key] ?? null) !== next) patch[key] = next;
  }
  const mappings = mappingRecord(draft.mappings);
  if (!sameRecord(saved.projectMappings, mappings)) patch.projectMappings = mappings;
  return patch;
}

/** True when any delegation default is set beyond the zero-config defaults. */
export function hasCustomT3Overrides(config: T3CodeConfig): boolean {
  return OPTIONAL_KEYS.some((key) => !!config[key]?.trim()) || Object.keys(config.projectMappings ?? {}).length > 0;
}

/** Header pill: `Connected` / `Offline` / `Not configured`. */
export function t3StatusBadge(status: Pick<T3CodeStatus, "connected" | "serverName" | "detectedServers">): { label: string; tone: Tone } {
  if (status.connected) return { label: "Connected", tone: "ok" };
  if (status.serverName || status.detectedServers.length) return { label: "Offline", tone: "warn" };
  return { label: "Not configured", tone: "quiet" };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Compact connection facts, e.g. `["t3code_jalebi", "2 projects", "1 linked machine"]`. */
export function t3StatusSummary(status: T3CodeStatus): string[] {
  if (!status.serverName) return ["No T3 Code MCP server connected"];
  if (!status.connected) return [status.serverName, "Not answering"];
  return [status.serverName, plural(status.projects.length, "project"), plural(status.environments.length, "linked machine")];
}

export type T3ConnectForm = { serverName: string; url: string; auth: "none" | "bearer" | "oauth"; token: string };
export const emptyConnectForm = (): T3ConnectForm => ({ serverName: "t3code", url: "", auth: "oauth", token: "" });

const emptyConnectFields = (): Omit<T3ConnectForm, "token"> => {
  const { token: _token, ...fields } = emptyConnectForm();
  return fields;
};

/** True when the T3 Code MCP server answered 401 / OAuth sign-in required. */
export const t3NeedsAuth = (status: Pick<T3CodeStatus, "connected" | "serverName" | "error">): boolean =>
  !status.connected && !!status.serverName && /\b401\b|oauth|credential|unauthorized/i.test(status.error ?? "");

/** Validate the inline connect form into an RPC input, or return why it can't be sent. */
export function connectInput(form: T3ConnectForm): { input?: T3CodeConnectInput; error?: string } {
  const serverName = form.serverName.trim() || "t3code";
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(serverName)) return { error: "Server name: lowercase letters, digits, - or _." };
  const url = form.url.trim();
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("bad protocol");
  } catch {
    return { error: "Enter the T3 Code MCP URL (http:// or https://)." };
  }
  if (form.auth === "bearer" && !form.token.trim()) return { error: "Paste the bearer token, or pick another auth option." };
  return {
    input: {
      serverName, url,
      ...(form.auth === "bearer" ? { bearerToken: form.token.trim() } : {}),
      ...(form.auth === "oauth" ? { oauth: true } : {}),
    },
  };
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
/** One-click adopt of an already-registered T3 MCP server. */
export const adoptT3Server = (callSystem: CallSystem, serverName: string) =>
  callSystem("integrations.t3_code.connect", { serverName });
export const connectT3Server = (callSystem: CallSystem, input: T3CodeConnectInput) =>
  callSystem("integrations.t3_code.connect", input);

/* ----------------------------------- view ---------------------------------- */

/** Copyable one-line fix command (e.g. `tailscale serve …`) shown under a refused-connection error. */
function T3FixCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return <div className="flex min-w-0 items-center gap-2 rounded-md border border-line bg-raised px-2 py-1.5" aria-label="T3 Code fix command">
    <code className="min-w-0 flex-1 truncate font-mono text-2xs text-fg-2" title={command}>{command}</code>
    <button type="button" className="btn h-6 shrink-0 px-2 text-xs" aria-label="Copy fix command"
      onClick={() => void navigator.clipboard.writeText(command).then(() => setCopied(true), () => useHelmStore.getState().notify("Couldn’t copy to the clipboard"))}>
      {copied ? <Check size={11} /> : <Copy size={11} />} {copied ? "Copied" : "Copy"}</button>
  </div>;
}

const CUSTOM = "__custom__";
const DATALIST_ID = "t3-mcp-projects";
const inputClass = "field font-mono text-sm";

/**
 * Settings → Integrations card for the first-party T3 Code integration. T3
 * Code is reached only through a T3 Code MCP server: adopt one already
 * registered on this pod or connect one inline (URL + optional bearer token /
 * OAuth). When connected it lists T3 projects and linked machines; the
 * delegation defaults live behind a disclosure. `initial` seeds the snapshot (tests).
 */
export function T3CodeIntegrationPanel({ initial, initialError }: { initial?: T3CodeSnapshot; initialError?: string }) {
  const { callSystem, notify, projects } = useHelmStore(useShallow((state) => ({ callSystem: state.callSystem, notify: state.notify, projects: state.projects })));
  const [snapshot, setSnapshot] = useState<T3CodeSnapshot | undefined>(initial);
  const [loadError, setLoadError] = useState<string | undefined>(initialError);
  // Unsaved delegation defaults survive leaving Settings; `enabled` saves on its own, so it is never part of them.
  const saved = useMemo((): T3CodeEdits => {
    if (!snapshot) return NO_EDITS;
    const { enabled: _enabled, ...edits } = t3Draft(snapshot.config);
    return edits;
  }, [snapshot]);
  const [edits, setEdits, clearEdits] = useFormDraft("settings.t3code", saved);
  /** The toggle's optimistic value while it saves. */
  const [toggling, setToggling] = useState<boolean>();
  const draft: T3CodeDraft = { ...edits, enabled: toggling ?? snapshot?.config.enabled ?? false };
  // The bearer token is a secret: it stays in this component and out of the draft store.
  const [connectForm, setConnectForm, clearConnectForm] = useFormDraft<Omit<T3ConnectForm, "token">>("settings.t3code.connect", emptyConnectFields());
  const [token, setToken] = useState("");
  const form: T3ConnectForm = { ...connectForm, token };
  const [formError, setFormError] = useState<string>();
  const [showConnect, setShowConnect] = useState(() => !!initial && !initial.status.detectedServers.length);
  const [customize, setCustomize] = useState(() => !!initial && hasCustomT3Overrides(initial.config));
  const toggle = useAction();
  const refresh = useAction();
  const save = useAction();
  const connect = useAction();
  const signIn = useAction();

  const apply = (result: T3CodeSnapshot) => setSnapshot(result);

  useEffect(() => {
    const controller = new AbortController();
    loadT3Code(callSystem, false, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setSnapshot(result);
      setCustomize((open) => open || hasCustomT3Overrides(result.config));
      setShowConnect((open) => open || !result.status.detectedServers.length);
      setLoadError(undefined);
    }, (reason: unknown) => { if (!controller.signal.aborted) setLoadError(errorText(reason)); });
    return () => controller.abort();
  }, [callSystem]);

  const config = snapshot?.config;
  const patch = config ? t3SavePatch(config, draft) : {};
  const dirty = Object.keys(patch).length > 0;
  const issue = mappingIssue(draft.mappings);
  const busy = save.busy || toggle.busy || connect.busy || signIn.busy;
  const update = (next: Partial<T3CodeEdits>) => setEdits((d) => ({ ...d, ...next }));
  const setRow = (index: number, row: Partial<T3CodeDraft["mappings"][number]>) =>
    setEdits((d) => ({ ...d, mappings: d.mappings.map((item, i) => (i === index ? { ...item, ...row } : item)) }));
  const projectList = activeProjects(projects);
  const projectKeys = new Set(projectList.map(projectMappingKey));

  const onToggle = (enabled: boolean) => void toggle.run(async () => {
    setToggling(enabled);
    try {
      apply(await setT3Enabled(callSystem, enabled));
      notify(enabled ? "T3 Code delegation enabled" : "T3 Code delegation turned off");
    } finally {
      setToggling(undefined);
    }
  });

  const onAdopt = (serverName: string) => void connect.run(async () => {
    const result = await adoptT3Server(callSystem, serverName);
    apply(result);
    notify(result.status.connected ? `T3 Code connected via ${serverName}` : `Using ${serverName} for T3 Code (offline right now)`);
  });

  const onSignIn = (serverId: string) => void signIn.run(async () => {
    const final = await signInMcpOAuth({ api: mcpOAuthApi(callSystem), serverId });
    if (final?.state === "authorized") {
      const refreshed = await loadT3Code(callSystem, true);
      apply(refreshed);
      notify(`Signed in to ${serverId}`);
    } else if (final?.lastError) {
      notify(final.lastError);
    }
  });

  const onConnect = () => {
    const { input, error } = connectInput(form);
    setFormError(error);
    if (!input) return;
    void connect.run(async () => {
      const result = await connectT3Server(callSystem, input);
      apply(result);
      clearConnectForm();
      setToken("");
      setShowConnect(false);
      if (result.status.connected) {
        notify("T3 Code MCP server connected");
      } else if (input.oauth) {
        onSignIn(input.serverName);
      } else {
        notify("T3 Code MCP server saved, but it isn’t answering yet");
      }
    });
  };

  const onSwitchUrl = (serverName: string, url: string) => void connect.run(async () => {
    const result = await connectT3Server(callSystem, { serverName, url, oauth: true });
    apply(result);
    if (result.status.connected) notify(`T3 Code switched to ${url}`);
    else if (t3NeedsAuth(result.status)) onSignIn(serverName);
    else notify(`Switched to ${url}, but it isn’t answering yet`);
  });

  const badge = snapshot ? t3StatusBadge(snapshot.status) : undefined;
  const actions = <>
    {badge && <Pill tone={badge.tone}>{badge.label}</Pill>}
    {snapshot && <button type="button" className="btn h-6 px-2 text-xs" title="Re-check the T3 Code MCP server" aria-label="Refresh T3 Code" disabled={refresh.busy}
      onClick={() => void refresh.run(async () => {
        const result = await loadT3Code(callSystem, true);
        setSnapshot((s) => s && { ...s, status: result.status });
      })}>{refresh.busy ? <Spinner size={12} /> : <RefreshCw size={12} />} Refresh</button>}
  </>;

  if (!snapshot || !config) {
    return <Panel title="T3 Code" icon={SquareTerminal} actions={<Pill>Optional</Pill>}>
      {loadError
        ? <div className="flex flex-col gap-1 p-4">
          <p className="text-sm text-fg-3">T3 Code settings aren’t available on this pod yet. This integration is optional — Helm works fully without it.</p>
          <p className="truncate text-2xs text-fg-3" title={loadError}>{loadError}</p>
        </div>
        : <div className="grid h-16 place-items-center"><Spinner /></div>}
    </Panel>;
  }

  const { status } = snapshot;
  return <Panel title="T3 Code" icon={SquareTerminal} actions={actions}>
    <div className="flex flex-col gap-3 p-4">
      <Toggle name="t3-enabled" checked={draft.enabled} onChange={onToggle} label="Enable T3 Code delegation"
        description="Optional. Delegate coding, PR, and repository tasks to T3 Code through its MCP server. Leave off for a standalone Helm setup." />
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-[42px] text-2xs text-fg-3" aria-label="T3 Code MCP status">
        {t3StatusSummary(status).map((part, i) => <span key={part} className="contents">
          {i > 0 && <span aria-hidden className="opacity-50">·</span>}
          <span className={cx(i === 0 && status.connected && "font-mono text-fg-2")}>{part}</span></span>)}
        {status.serverUrl && <><span aria-hidden className="opacity-50">·</span>
          <span className="max-w-[320px] truncate font-mono" title={status.serverUrl}>{status.serverUrl}</span></>}
        {status.connected && status.viaPeer && <><span aria-hidden className="opacity-50">·</span>
          <Pill className="gap-1" title={`Direct port refused; relayed automatically over the Helm mesh to ${status.viaPeer}'s 127.0.0.1`}>
            <Network size={10} aria-hidden /> via {status.viaPeer}</Pill></>}
        {!status.connected && status.error && <><span aria-hidden className="opacity-50">·</span>
          <span className="max-w-[420px] truncate" title={status.error}>{status.error}</span></>}
      </p>
      {!status.connected && (status.suggestedUrl || status.fixCommand) && <div className="flex flex-col gap-2 pl-[42px]" aria-label="T3 Code recovery">
        {status.suggestedUrl && <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn btn-primary h-7 px-2.5 text-xs" disabled={busy}
            onClick={() => onSwitchUrl(status.serverName ?? "t3code", status.suggestedUrl!)}>
            {connect.busy ? <Spinner size={11} className="text-primary-ink" /> : <ArrowRightLeft size={11} />} Switch to <span className="font-mono">{status.suggestedUrl}</span></button>
          <span className="text-2xs text-fg-3">Answers on the same host over HTTPS.</span>
        </div>}
        {status.fixCommand && <T3FixCommand command={status.fixCommand} />}
      </div>}
    </div>

    <div className="flex flex-col gap-2.5 border-t border-line px-4 py-3" aria-label="T3 Code MCP server">
      <span className="text-xs font-medium text-fg-2">T3 Code MCP server</span>
      {status.detectedServers.length > 0 && <ul className="flex flex-col gap-1.5" aria-label="Registered T3 Code MCP servers">
        {status.detectedServers.map((server) => {
          const inUse = server.id === config.mcpServerName;
          return <li key={server.id} className="flex min-w-0 items-center gap-2 text-sm">
            <span className="font-mono text-fg">{server.id}</span>
            {server.url && <span className="min-w-0 truncate font-mono text-2xs text-fg-3" title={server.url}>{server.url}</span>}
            {inUse
              ? <div className="ml-auto flex items-center gap-1.5">
                {t3NeedsAuth(status) && <button type="button" className="btn btn-primary h-6 px-2 text-xs" disabled={busy} onClick={() => onSignIn(server.id)}>
                  {signIn.busy ? <Spinner size={11} className="text-primary-ink" /> : <KeyRound size={11} />} Sign in</button>}
                <Pill tone={status.connected ? "ok" : "warn"}>In use</Pill>
              </div>
              : <button type="button" className="btn ml-auto h-6 px-2 text-xs" disabled={busy} onClick={() => onAdopt(server.id)}>
                <Link2 size={12} /> Use for T3 Code</button>}
          </li>;
        })}
      </ul>}
      <button type="button" className="flex items-center gap-1.5 text-xs font-medium text-fg-2" aria-expanded={showConnect}
        onClick={() => setShowConnect((open) => !open)}>
        <ChevronDown size={12} className={cx("transition-transform", !showConnect && "-rotate-90")} /> Connect T3 Code MCP server
      </button>
      {showConnect && <div className="grid gap-3 md:grid-cols-2" aria-label="Connect T3 Code MCP server">
        <label className="label">Server name
          <input className={inputClass} spellCheck={false} autoComplete="off" value={form.serverName} placeholder="t3code"
            onChange={(e) => setConnectForm((f) => ({ ...f, serverName: e.target.value }))} /></label>
        <label className="label">MCP URL
          <input className={inputClass} spellCheck={false} autoComplete="off" value={form.url} placeholder="http://100.75.158.99:3773/mcp"
            onChange={(e) => setConnectForm((f) => ({ ...f, url: e.target.value }))} /></label>
        <label className="label">Authentication
          <select className="field" value={form.auth} onChange={(e) => setConnectForm((f) => ({ ...f, auth: e.target.value as T3ConnectForm["auth"] }))}>
            <option value="oauth">OAuth sign-in (recommended)</option>
            <option value="bearer">Bearer token</option>
            <option value="none">None</option>
          </select></label>
        {form.auth === "bearer" && <label className="label">Bearer token
          <input className={inputClass} type="password" autoComplete="off" value={form.token} placeholder="Stored in this pod’s secret store"
            onChange={(e) => setToken(e.target.value)} />
        </label>}
        <div className="flex flex-wrap items-center gap-2 md:col-span-2">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={onConnect}>
            {connect.busy && <Spinner size={12} className="text-primary-ink" />} Connect</button>
          {formError && <span className="text-2xs text-warn">{formError}</span>}
          <span className="text-2xs text-fg-3">Registers the server in Helm’s MCP servers and turns T3 Code on.</span>
        </div>
      </div>}
    </div>

    {status.connected && <div className="flex flex-col gap-2.5 border-t border-line px-4 py-3" aria-label="T3 Code discovery">
      <span className="text-xs font-medium text-fg-2">Projects</span>
      {status.projects.length
        ? <ul className="flex flex-wrap gap-1.5" aria-label="T3 Code projects">
          {status.projects.map((project) => <li key={project.id}>
            <Pill title={project.workspaceRoot || project.id} className="font-mono">{project.title}</Pill></li>)}
        </ul>
        : <p className="text-2xs text-fg-3">No projects in T3 Code yet.</p>}
      <span className="text-xs font-medium text-fg-2">Linked machines</span>
      {status.environments.length
        ? <ul className="flex flex-wrap gap-1.5" aria-label="T3 Code linked machines">
          {status.environments.map((env) => <li key={env.id}>
            <Pill tone={env.status === "expired" ? "warn" : env.status === "connected" || env.status === "online" ? "ok" : "quiet"} title={env.id}>
              {env.name}{env.status ? ` · ${env.status}` : ""}</Pill></li>)}
        </ul>
        : <p className="text-2xs text-fg-3">No other machines linked.</p>}
    </div>}

    <div className="border-t border-line">
      <button type="button" className="flex w-full items-center gap-1.5 px-4 py-2.5 text-xs font-medium text-fg-2" aria-expanded={customize}
        onClick={() => setCustomize((open) => !open)}>
        <ChevronDown size={12} className={cx("transition-transform", !customize && "-rotate-90")} /> Delegation defaults
        <span className="font-normal text-fg-3">{hasCustomT3Overrides(config) ? "Custom defaults active" : "Using defaults"}</span>
        {dirty && !customize && <span className="ml-auto font-normal text-warn">Unsaved changes</span>}
      </button>
      {customize && <div className="flex flex-col gap-5 border-t border-line p-4 animate-fade-in">
        {status.projects.length > 0 && <datalist id={DATALIST_ID}>
          {status.projects.map((project) => <option key={project.id} value={project.workspaceRoot || project.id}>{project.title}</option>)}
        </datalist>}
        <label className="label">Default project
          <input className={inputClass} spellCheck={false} autoComplete="off" value={draft.defaultProject} placeholder="/path/to/repo or T3 project id"
            list={status.projects.length ? DATALIST_ID : undefined} onChange={(e) => update({ defaultProject: e.target.value })} />
          <span className="text-2xs font-normal text-fg-3">Used when a task or Helm project isn’t in the project map.</span>
        </label>

        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-fg-2">Project map</span>
            <span className="text-2xs text-fg-3">Helm project or <span className="font-mono">owner/repo</span> → T3 project path or id</span>
            <button type="button" className="btn btn-ghost ml-auto h-6 px-2 text-xs" onClick={() => update({ mappings: [...draft.mappings, { key: "", value: "" }] })}>
              <Plus size={12} /> Add mapping</button>
          </div>
          {draft.mappings.length ? <ul className="flex flex-col gap-2">
            {draft.mappings.map((row, index) => {
              const custom = !!row.custom || (!!row.key && !projectKeys.has(row.key));
              return <li key={index} className="flex flex-wrap items-center gap-2">
                <select className="field w-[180px]" aria-label={`Mapping ${index + 1} Helm project`} value={custom ? CUSTOM : row.key}
                  onChange={(e) => setRow(index, e.target.value === CUSTOM ? { custom: true, key: custom ? row.key : "" } : { custom: false, key: e.target.value })}>
                  <option value="" disabled>Choose project…</option>
                  {projectList.map((project) => <option key={project.id} value={projectMappingKey(project)}>{project.name}</option>)}
                  <option value={CUSTOM}>Custom key…</option>
                </select>
                {custom && <input className={cx(inputClass, "w-[160px]")} spellCheck={false} autoComplete="off" aria-label={`Mapping ${index + 1} key`}
                  placeholder="owner/repo" value={row.key} onChange={(e) => setRow(index, { key: e.target.value })} />}
                <span aria-hidden className="text-fg-3">→</span>
                <input className={cx(inputClass, "min-w-[160px] flex-1")} spellCheck={false} autoComplete="off" aria-label={`Mapping ${index + 1} T3 project`}
                  list={status.projects.length ? DATALIST_ID : undefined} placeholder="/path/to/repo or project id" value={row.value} onChange={(e) => setRow(index, { value: e.target.value })} />
                <button type="button" className="icon-btn size-7 hover:text-bad" aria-label={`Remove mapping ${index + 1}`} title="Remove mapping"
                  onClick={() => update({ mappings: draft.mappings.filter((_, i) => i !== index) })}><Trash2 size={12} /></button>
              </li>;
            })}
          </ul> : <p className="text-2xs text-fg-3">No mappings — everything goes to the default project.</p>}
          {issue && <p className="text-2xs text-warn">{issue}</p>}
        </div>

        <div className="grid gap-3 md:grid-cols-3">
          <label className="label">Default worktree <span className="text-2xs font-normal text-fg-3">optional</span>
            <input className={inputClass} spellCheck={false} autoComplete="off" value={draft.defaultWorktree} placeholder="origin/main"
              onChange={(e) => update({ defaultWorktree: e.target.value })} /></label>
          <label className="label">Default provider <span className="text-2xs font-normal text-fg-3">optional</span>
            <input className={inputClass} spellCheck={false} autoComplete="off" value={draft.defaultProvider} placeholder="claudeAgent, codex"
              onChange={(e) => update({ defaultProvider: e.target.value })} /></label>
          <label className="label">Default model <span className="text-2xs font-normal text-fg-3">optional</span>
            <input className={inputClass} spellCheck={false} autoComplete="off" value={draft.defaultModel} placeholder="claude-opus-5-5"
              onChange={(e) => update({ defaultModel: e.target.value })} /></label>
        </div>

        <label className="label">Delegation guidance <span className="text-2xs font-normal text-fg-3">optional</span>
          <textarea className="field text-sm" rows={3} maxLength={2000} value={draft.delegationGuidance}
            placeholder="e.g. Delegate anything that touches the monorepo; keep customer replies in Helm."
            onChange={(e) => update({ delegationGuidance: e.target.value })} />
          <span className="text-2xs font-normal text-fg-3">Appended to agents’ instructions when deciding what to delegate to T3 Code.</span></label>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
          {dirty && <span className="text-xs text-warn">Unsaved changes</span>}
          {dirty && <button type="button" className="btn btn-ghost" disabled={busy} onClick={clearEdits}>
            <RotateCcw size={12} /> Reset</button>}
          <button type="button" className="btn btn-primary" disabled={!dirty || busy || !!issue} onClick={() => void save.run(async () => {
            const result = await saveT3Code(callSystem, patch);
            setSnapshot(result);
            clearEdits();
            notify("T3 Code settings saved");
          })}>{save.busy && <Spinner size={12} className="text-primary-ink" />} Save changes</button>
        </div>
      </div>}
    </div>
  </Panel>;
}
