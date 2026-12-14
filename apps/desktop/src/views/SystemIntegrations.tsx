import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity, ArrowDownToLine, Bot, Braces, Cable, Check, Chrome, CircleDot, Copy, Database, FolderInput, GitFork, Github, KeyRound, LayoutGrid, OctagonX, Plus, RefreshCw, Slack,
  Smartphone, Sparkles, Terminal, Timer, Trash2, Webhook,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  EventSource, McpServerConfig, RoutingAction, RoutingSource,
  type AgentRole, type ConnectorConfig, type ConnectorKind, type DaemonSystemInput, type DaemonSystemOutput, type EventRoutingRule, type InboundEvent, type McpOAuthStatus, type ProjectId,
} from "@helm/protocol";
import { McpOAuthControls, parseScopes, showsMcpOAuth, useMcpOAuthSignIn } from "../components/McpOAuth";
import { mcpOAuthApi } from "../lib/helm-client";
import {
  agentsWithMcpAccess, grantMcpServerToAgents, isDefaultAgent, roleCanUseMcpServer, setAgentMcpServerAccess, syncMcpServerAgentAccess,
} from "../lib/mcp-access";
import { harnessStatus, useAcpHarnesses } from "../components/AgentForm";
import { ConnectorEditor } from "../components/ConnectorForm";
import { DiagnosticsPanel } from "../components/DiagnosticsPanel";
import { SlackWorkspacePanel } from "../components/SlackWorkspacePanel";
import { T3CodeIntegrationPanel } from "../components/T3CodeIntegrationPanel";
import { cx, EmptyState, Modal, Panel, Pill, Segmented, Spinner, Toggle, useAction, type Tone } from "../components/ui";
import { activeProjects, projectById, shortTime, textLabel } from "../lib/presentation";
import { splitArgs } from "../lib/shell-args";
import { errorText, upsert, useHelmStore } from "../store/useHelmStore";

type ImportReport = DaemonSystemOutput<"importer.helm_v1">["report"];
type Cli = DaemonSystemOutput<"cli.list">["clis"][number];
type MuseSummary = DaemonSystemOutput<"importer.muse_bundle">;
type Pairing = DaemonSystemOutput<"browser.pairing">;

const connectorIcons: Record<ConnectorKind, typeof Slack> = {
  slack: Slack, github: Github, webhook: Webhook, cron: Timer, android: Smartphone, board: LayoutGrid, internal: Activity,
};
const connectorTone = (item: ConnectorConfig): Tone => !item.enabled ? "quiet" : item.status === "connected" ? "ok" : item.status === "error" ? "bad" : item.status === "connecting" ? "warn" : "quiet";

function Row({ icon: Icon, title, detail, children, mono = false }: { icon: typeof Bot; title: string; detail?: string; children?: React.ReactNode; mono?: boolean }) {
  return <div className="flex min-h-11 items-center gap-3 border-b border-line px-4 py-2 last:border-0">
    <span className="grid size-7 shrink-0 place-items-center rounded-md border border-line bg-field text-fg-2"><Icon size={13} /></span>
    <div className="min-w-0 flex-1"><p className="truncate text-sm font-medium text-fg">{title}</p>
      {detail && <p className={cx("truncate text-2xs text-fg-3", mono && "font-mono")} title={detail}>{detail}</p>}</div>
    <div className="flex shrink-0 items-center gap-1.5">{children}</div>
  </div>;
}

function parsePairs(text: string, field: string) {
  const out: Record<string, string> = {};
  for (const line of text.split("\n").map((item) => item.trim()).filter(Boolean)) {
    const at = line.indexOf("=");
    if (at < 1) throw new Error(`${field}: use KEY=value, one per line.`);
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

const pairsText = (pairs: Record<string, string>) => Object.entries(pairs).map(([key, value]) => `${key}=${value}`).join("\n");
const argsText = (args: string[]) => args.map((arg) => (/[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg)).join(" ");

/** Register a new MCP server, or edit `server` (same id). HTTP servers can sign in with OAuth 2.1 instead of a static key. */
export function RegisterMcpDialog({ server, close, onSaved }: { server?: McpServerConfig; close: () => void; onSaved: (server: McpServerConfig) => void }) {
  const { callSystem, call, roles, defaultRoleId, mcpServers } = useHelmStore(useShallow((state) => ({
    callSystem: state.callSystem, call: state.call, roles: state.roles, defaultRoleId: state.defaultRoleId, mcpServers: state.mcpServers,
  })));
  const [transport, setTransport] = useState<"http" | "stdio">(server?.transport ?? "http");
  const [enabled, setEnabled] = useState(server?.enabled ?? true);
  const [oauth, setOAuth] = useState(!!server?.oauth?.enabled);
  const editing = !!server;
  const [selectedAgents, setSelectedAgents] = useState<string[]>(() =>
    editing
      ? roles.filter((role) => roleCanUseMcpServer(role, server.id)).map((role) => role.id)
      : roles.filter((role) => isDefaultAgent(role, defaultRoleId)).map((role) => role.id),
  );
  const action = useAction();
  const toggleAgent = (roleId: string, on: boolean) => setSelectedAgents((prev) => on ? (prev.includes(roleId) ? prev : [...prev, roleId]) : prev.filter((id) => id !== roleId));
  return <Modal title={editing ? `Edit ${server.name || server.id}` : "Register MCP server"} description="Expose an MCP server's tools to agents. Every call still passes through policy." onClose={close} width={520}>
    <form className="flex flex-col gap-4" onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const get = (field: string) => String(form.get(field) ?? "").trim();
      void action.run(async () => {
        const config = McpServerConfig.parse({
          id: editing ? server.id : get("id"), name: get("name"), transport, enabled,
          ...(server ? { registeredBy: server.registeredBy } : {}),
          ...(transport === "http" ? {
            url: get("url"), headers: parsePairs(get("pairs"), "Headers"),
            ...(oauth ? { oauth: { ...server?.oauth, enabled: true, scopes: parseScopes(get("scopes")) } }
              : server?.oauth ? { oauth: { ...server.oauth, enabled: false } } : {}),
          } : { command: get("command"), args: splitArgs(get("args")), env: parsePairs(get("pairs"), "Environment") }),
        });
        const { server: saved } = await callSystem("mcp.servers.register", config);
        onSaved(saved);
        if (roles.length) {
          const allIds = [...new Set([...mcpServers.map((item) => item.id), saved.id])];
          const updated = await syncMcpServerAgentAccess((input) => call("agents.upsert", input), roles, saved.id, new Set(selectedAgents), allIds);
          if (updated.length) useHelmStore.setState((state) => ({ roles: updated.reduce(upsert, state.roles) }));
        }
        close();
      });
    }}>
      <div className="grid grid-cols-2 gap-3">
        <label className="label">ID<input className="field font-mono text-sm" name="id" required pattern="[a-z0-9][a-z0-9_\-]{0,47}" placeholder="linear"
          defaultValue={server?.id} readOnly={editing} autoFocus={!editing} /></label>
        <label className="label">Display name<input className="field" name="name" placeholder="Linear" defaultValue={server?.name} /></label>
      </div>
      <Segmented label="Transport" value={transport} onChange={setTransport} options={[{ value: "http", label: "HTTP" }, { value: "stdio", label: "stdio" }]} />
      {transport === "http"
        ? <label className="label">URL<input className="field font-mono text-sm" name="url" type="url" required placeholder="https://mcp.example.com/mcp" defaultValue={server?.url} /></label>
        : <div className="grid grid-cols-2 gap-3">
          <label className="label">Command<input className="field font-mono text-sm" name="command" required placeholder="npx" defaultValue={server?.command} /></label>
          <label className="label">Arguments<input className="field font-mono text-sm" name="args" placeholder={'-y @acme/mcp-server --root "/My Docs"'}
            defaultValue={server ? argsText(server.args) : undefined} title="Quote arguments that contain spaces" /></label>
        </div>}
      {transport === "http" && <div className="flex flex-col gap-2 rounded-lg border border-line bg-field p-3">
        <Toggle checked={oauth} onChange={setOAuth} name="oauth" label="OAuth 2.1 (Sign in with browser)"
          description="Each person signs in with their own account. Helm discovers the server's authorization server, registers itself, and keeps tokens on this pod — no static API key." />
        {oauth && <label className="label">Scopes (optional)<input className="field font-mono text-sm" name="scopes" placeholder="mcp:read mcp:write" spellCheck={false}
          defaultValue={server?.oauth?.scopes.join(" ")} title="Comma or space separated. Leave empty to request the server's advertised scopes." /></label>}
      </div>}
      <label className="label">{transport === "http" ? oauth ? "Extra headers (optional)" : "Headers" : "Environment"}
        <textarea className="field font-mono text-sm" name="pairs" rows={3} defaultValue={server ? pairsText(transport === "http" ? server.headers : server.env) : undefined}
          placeholder={transport === "http" ? oauth ? "X-Workspace=acme" : "Authorization=secret:linear_token" : "API_KEY=env:ACME_API_KEY"} /></label>
      <p className="-mt-2 text-xs text-fg-3">One <span className="font-mono">KEY=value</span> per line. Reference credentials with <span className="font-mono">env:</span> or <span className="font-mono">secret:</span> — never paste raw secrets.</p>
      <Toggle checked={enabled} onChange={setEnabled} label="Enabled" description="Disabled servers stay registered but expose no tools." />
      {roles.length > 0 && <div className="flex flex-col gap-2 rounded-lg border border-line bg-field p-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="text-xs font-medium text-fg">Agent access</p>
            <p className="text-2xs text-fg-3">Choose which agents can call this server (adds MCP tools automatically when enabled).</p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button type="button" className="btn btn-ghost h-6 px-2 text-2xs" onClick={() => setSelectedAgents(roles.map((role) => role.id))}>All</button>
            <button type="button" className="btn btn-ghost h-6 px-2 text-2xs" onClick={() => setSelectedAgents([])}>None</button>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {roles.map((role) => {
            const checked = selectedAgents.includes(role.id);
            return <label key={role.id} className={cx(
              "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition",
              checked ? "border-ok/40 bg-ok-soft text-fg" : "border-line bg-panel text-fg-2 hover:text-fg",
            )}>
              <input type="checkbox" name={`agentAccess-${role.id}`} className="size-3.5 accent-[var(--c-fg-2)]" checked={checked}
                onChange={(e) => toggleAgent(role.id, e.target.checked)} />
              <span>{role.name}</span>
              <span className="font-mono text-2xs text-fg-3">@{role.slug}</span>
            </label>;
          })}
        </div>
      </div>}
      <div className="flex justify-end gap-2 border-t border-line pt-4"><button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy}>{editing ? "Save server" : "Register server"}</button></div>
    </form>
  </Modal>;
}

function ImportDialog({ close }: { close: () => void }) {
  const { callSystem, refreshLive } = useHelmStore(useShallow((state) => ({ callSystem: state.callSystem, refreshLive: state.refreshLive })));
  const [format, setFormat] = useState<"json" | "sqlite">("json");
  const [report, setReport] = useState<ImportReport>();
  const action = useAction();
  return <Modal title="Import Helm v1 workspace" description="Bring tasks, threads, and breadcrumbs across. Existing keys are remapped, never overwritten." onClose={close} width={480}>
    {report ? <div className="flex flex-col gap-4">
      <div className="grid grid-cols-3 gap-2">{([["Tasks", report.tasks.imported], ["Messages", report.messages.imported], ["Breadcrumbs", report.breadcrumbs.imported]] as const).map(([label, value]) =>
        <div key={label} className="rounded-lg border border-line bg-field p-3"><p className="text-2xs text-fg-3">{label}</p><p className="text-lg font-semibold tnum">{value}</p></div>)}</div>
      <p className="text-sm text-fg-3 tnum">Skipped {report.tasks.skipped} tasks, {report.messages.skipped} messages, {report.breadcrumbs.skipped} breadcrumbs · {report.messages.orphaned + report.breadcrumbs.orphaned} orphaned
        {report.tasks.remappedKeys.length > 0 && ` · ${report.tasks.remappedKeys.length} keys remapped`}.</p>
      <div className="flex justify-end"><button className="btn btn-primary" onClick={close}>Done</button></div>
    </div> : <form className="flex flex-col gap-4" onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      void action.run(async () => {
        let input: DaemonSystemInput<"importer.helm_v1">;
        if (format === "sqlite") {
          input = { path: String(fields.get("path")).trim() };
        } else {
          const file = fields.get("export");
          if (!(file instanceof File) || !file.size) throw new Error("Choose a Helm v1 JSON export.");
          const data: unknown = JSON.parse(await file.text());
          if (!data || typeof data !== "object" || Array.isArray(data) || !("tasks" in data)) throw new Error("A Helm v1 JSON export must contain a tasks table.");
          input = { data: data as Record<string, unknown> };
        }
        const result = await callSystem("importer.helm_v1", input);
        setReport(result.report);
        await refreshLive();
      });
    }}>
      <Segmented label="Format" value={format} onChange={setFormat} options={[{ value: "json", label: "JSON export" }, { value: "sqlite", label: "SQLite on pod" }]} />
      {format === "sqlite"
        ? <label className="label">Database path on the pod<input className="field font-mono text-sm" name="path" required placeholder="/path/to/helm-v1.sqlite" /></label>
        : <label className="label">Export file<input className="field pt-1.5 text-sm file:mr-3 file:rounded file:border-0 file:bg-active file:px-2 file:text-fg" type="file" name="export" accept=".json,application/json" required /></label>}
      <div className="flex justify-end gap-2 border-t border-line pt-4"><button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy}>{action.busy ? <Spinner size={12} className="text-primary-ink" /> : <ArrowDownToLine size={13} />} Import</button></div>
    </form>}
  </Modal>;
}

/** Import a Muse / Helm v1 pod directory (task board, guides, memory notes) that lives on the pod. */
function MuseImportDialog({ close }: { close: () => void }) {
  const { callSystem, refreshLive } = useHelmStore(useShallow((state) => ({ callSystem: state.callSystem, refreshLive: state.refreshLive })));
  const [summary, setSummary] = useState<MuseSummary>();
  const action = useAction();
  return <Modal title="Import Muse bundle" description="Task board, living guides (MEMORY.md, AGENTS.md, skills) and memory notes. Re-imports are idempotent; secret-looking files are refused." onClose={close} width={520}>
    {summary ? <div className="flex flex-col gap-4">
      <div className="grid grid-cols-3 gap-2">{([
        ["Tasks", summary.tasksImported], ["Messages", summary.messagesImported], ["Breadcrumbs", summary.breadcrumbsImported],
        ["Episodes", summary.episodesImported], ["Facts", summary.factsImported], ["Memory blocks", summary.workingBlocksUpdated],
      ] as const).map(([label, value]) =>
        <div key={label} className="rounded-lg border border-line bg-field p-3"><p className="text-2xs text-fg-3">{label}</p><p className="text-lg font-semibold tnum">{value}</p></div>)}</div>
      <p className="text-sm text-fg-3 tnum">Scanned {summary.filesScanned} files · {summary.tasksSkipped} tasks skipped · {summary.documentsUnchanged} documents unchanged
        {summary.factsRetracted > 0 && ` · ${summary.factsRetracted} facts retracted`}.</p>
      {summary.skippedSecretFiles.length > 0 && <div className="rounded-lg border border-line bg-field p-3">
        <p className="text-xs font-medium text-warn">Refused {summary.skippedSecretFiles.length} secret-looking {summary.skippedSecretFiles.length === 1 ? "file" : "files"}</p>
        <ul className="mt-1 max-h-24 overflow-y-auto font-mono text-2xs text-fg-3">{summary.skippedSecretFiles.map((path) => <li key={path} className="truncate">{path}</li>)}</ul></div>}
      {summary.warnings.length > 0 && <ul className="flex flex-col gap-1 text-xs text-warn">{summary.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}
      <div className="flex justify-end"><button className="btn btn-primary" onClick={close}>Done</button></div>
    </div> : <form className="flex flex-col gap-4" onSubmit={(event) => {
      event.preventDefault();
      const dirPath = String(new FormData(event.currentTarget).get("dirPath") ?? "").trim();
      void action.run(async () => {
        if (!dirPath) throw new Error("Enter the pod directory to import.");
        setSummary(await callSystem("importer.muse_bundle", { dirPath }));
        await refreshLive();
      });
    }}>
      <label className="label">Pod directory on this pod<input className="field font-mono text-sm" name="dirPath" required autoFocus spellCheck={false}
        placeholder="/Users/me/muse-pod" /></label>
      <p className="-mt-2 text-xs text-fg-3">The daemon reads the directory directly — the path must exist on the connected pod, not this computer.</p>
      <div className="flex justify-end gap-2 border-t border-line pt-4"><button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy}>{action.busy ? <Spinner size={12} className="text-primary-ink" /> : <FolderInput size={13} />} Import</button></div>
    </form>}
  </Modal>;
}

/** Local secrets on this pod: names only; values are write-only and never come back over RPC. */
function SecretsPanel() {
  const { callSystem, notify } = useHelmStore(useShallow((state) => ({ callSystem: state.callSystem, notify: state.notify })));
  const [names, setNames] = useState<string[]>();
  const [loadError, setLoadError] = useState<string>();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [confirming, setConfirming] = useState<string>();
  const action = useAction();
  const load = async (signal?: AbortSignal) => {
    try {
      const result = await callSystem("secrets.list", {}, signal);
      if (!signal?.aborted) { setNames(result.names); setLoadError(undefined); }
    } catch (error) {
      if (!signal?.aborted) setLoadError(errorText(error));
    }
  };
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [callSystem]);
  const validName = /^[\w./-]+$/.test(name.trim());
  return <Panel title="Secrets" icon={KeyRound} actions={names && <span className="text-xs text-fg-3 tnum">{names.length}</span>}>
    <form className="flex flex-wrap items-end gap-2 border-b border-line p-4" onSubmit={(event) => {
      event.preventDefault();
      const key = name.trim();
      void action.run(async () => {
        const { ref } = await callSystem("secrets.set", { name: key, value });
        setValue("");
        setName("");
        await load();
        notify(`Saved · reference it as ${ref}`);
      });
    }}>
      <label className="label min-w-[140px] flex-1">Name<input className={cx("field font-mono text-sm", name.trim() && !validName && "border-bad")} value={name} onChange={(e) => setName(e.target.value)}
        required pattern="[\w./\-]+" aria-invalid={!!name.trim() && !validName} placeholder="linear_token" spellCheck={false} autoComplete="off" /></label>
      <label className="label min-w-[180px] flex-[2]">Value<input className="field font-mono text-sm" type="password" value={value} onChange={(e) => setValue(e.target.value)}
        required placeholder="Write-only · never shown again" autoComplete="new-password" spellCheck={false} /></label>
      <button className="btn btn-primary h-8" disabled={action.busy || !validName || !value}>{action.busy ? <Spinner size={12} className="text-primary-ink" /> : <Plus size={12} />} Save</button>
      {name.trim() && !validName && <p role="alert" className="basis-full text-2xs text-bad">Secret names can use letters, numbers, _, ., /, and - (no spaces).</p>}
    </form>
    {names ? names.length ? names.map((secret) => <Row key={secret} icon={KeyRound} title={secret} detail={`secret:${secret}`} mono>
      <span className="font-mono text-2xs text-fg-3" aria-label="Value hidden">••••••••</span>
      <button className="icon-btn size-6" title="Copy reference" aria-label={`Copy reference to ${secret}`} onClick={() => void action.run(async () => {
        await navigator.clipboard.writeText(`secret:${secret}`);
        notify(`Copied secret:${secret}`);
      })}><Copy size={12} /></button>
      {confirming === secret
        ? <button className="btn btn-danger h-6 px-2 text-xs" autoFocus disabled={action.busy} onBlur={() => setConfirming(undefined)} onClick={() => void action.run(async () => {
          setConfirming(undefined);
          await callSystem("secrets.delete", { name: secret });
          await load();
          notify(`Deleted ${secret}`);
        })}>Delete?</button>
        : <button className="icon-btn size-6 hover:text-bad" title="Delete secret" aria-label={`Delete ${secret}`} onClick={() => setConfirming(secret)}><Trash2 size={12} /></button>}
    </Row>) : <EmptyState compact icon={KeyRound} title="No secrets yet">Store API keys here and reference them as <span className="font-mono">secret:name</span> in agents, MCP servers and connectors.</EmptyState>
      : loadError ? <EmptyState compact title="Couldn’t load secrets">{loadError}</EmptyState> : <div className="grid h-24 place-items-center"><Spinner /></div>}
  </Panel>;
}

/** Emergency stop for delegated tabs + the Chrome companion's pairing token. */
function BrowserControlPanel() {
  const { callSystem, notify } = useHelmStore(useShallow((state) => ({ callSystem: state.callSystem, notify: state.notify })));
  const [confirmStop, setConfirmStop] = useState(false);
  const [pairing, setPairing] = useState<Pairing>();
  const [copied, setCopied] = useState(false);
  const action = useAction();
  return <Panel title="Browser control" icon={Chrome}>
    <div className="flex flex-col gap-4 p-4">
      <div className="flex flex-col gap-2">
        <p className="text-sm text-fg-3">Pair the Helm Chrome extension with this pod. The token grants browser delegation — treat it like a password.</p>
        <button className="btn self-start" disabled={action.busy} onClick={() => void action.run(async () => {
          const info = await callSystem("browser.pairing", {});
          try {
            await navigator.clipboard.writeText(info.token);
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
            notify("Pairing token copied");
          } catch {
            setPairing(info);
          }
        })}>{copied ? <Check size={13} className="text-ok" /> : <Copy size={13} />} {copied ? "Copied" : "Copy pairing token"}</button>
      </div>
      <div className="flex flex-col gap-2 border-t border-line pt-4">
        <p className="text-sm text-fg-3">Revoke every delegated tab and stop all browser automation now.</p>
        {confirmStop
          ? <div className="flex gap-2"><button className="btn btn-danger" autoFocus disabled={action.busy} onClick={() => void action.run(async () => {
              await callSystem("browser.stop_all", { reason: "Emergency stop from Helm desktop" });
              setConfirmStop(false);
              notify("Stopped all browser delegations");
            })}><OctagonX size={13} /> Stop everything</button>
            <button className="btn btn-ghost" onClick={() => setConfirmStop(false)}>Cancel</button></div>
          : <button className="btn btn-danger self-start" onClick={() => setConfirmStop(true)}><OctagonX size={13} /> Stop all</button>}
      </div>
    </div>
    {pairing && <Modal title="Chrome pairing token" description="Clipboard access was blocked. Copy the token into the Helm extension's settings." onClose={() => setPairing(undefined)} width={480}>
      <div className="flex flex-col gap-3">
        <input className="field font-mono text-xs" readOnly value={pairing.token} onFocus={(e) => e.currentTarget.select()} autoFocus aria-label="Pairing token" />
        <p className="text-xs text-fg-3">Endpoint <span className="font-mono text-fg-2 selectable">{pairing.endpoint}</span></p>
      </div>
    </Modal>}
  </Panel>;
}

/** Label for a routing rule's source (`"all"` → "All sources"). */
export const routingSourceLabel = (source: RoutingSource) => source === "all" ? "All sources" : textLabel(source);

/** Label for a routing rule's action. */
export const routingActionLabel = (action: RoutingAction) => action === "create_task_and_wake" ? "Create task & wake" : textLabel(action);

/** Routing sources for the editor: "All sources" first, then each event source. */
const routingSources: RoutingSource[] = ["all", ...EventSource.options];

type RuleDraft = Partial<Pick<EventRoutingRule, "name" | "source" | "matchPattern" | "targetRoleId" | "projectId">>;

/** A new rule pre-filled from a Pending event: same source, everything in its channel / repo. */
export function ruleDraftForEvent(event: Pick<InboundEvent, "source" | "channelOrRepo">): RuleDraft {
  const where = event.channelOrRepo.trim();
  return {
    name: where ? `${textLabel(event.source)} ${where}` : `All ${textLabel(event.source)} events`,
    source: event.source,
    matchPattern: where ? `${where}:**` : "**",
  };
}

function RoutingEditor({ rule, draft, close }: { rule?: EventRoutingRule; draft?: RuleDraft; close: () => void }) {
  const { call, roles, projects, defaultRoleId } = useHelmStore(useShallow((state) => ({
    call: state.call, roles: state.roles, projects: state.projects, defaultRoleId: state.defaultRoleId,
  })));
  const initial = rule ?? draft;
  const [source, setSource] = useState<RoutingSource>(initial?.source ?? "all");
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const action = useAction();
  const projectList = activeProjects(projects);
  return <Modal title={rule ? "Edit routing rule" : "New routing rule"} description="Deterministic routes run before any model sees the event." onClose={close}>
    <form className="flex flex-col gap-4" onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const role = roles.find((item) => item.id === data.get("role"));
      if (!role) return;
      const projectRaw = String(data.get("projectId") ?? "").trim();
      void action.run(async () => {
        const result = await call("routing.rules.upsert", { rule: {
          id: rule?.id, name: String(data.get("name")).trim(), source: RoutingSource.parse(data.get("source")),
          matchPattern: String(data.get("pattern")).trim(), targetRoleId: role.id, action: RoutingAction.parse(data.get("action")),
          ...(projectRaw ? { projectId: projectRaw as ProjectId } : {}),
          priority: Number(data.get("priority")), enabled,
        } });
        useHelmStore.setState((state) => ({ rules: upsert(state.rules, result.rule) }));
        close();
      });
    }}>
      <label className="label">Name<input className="field" name="name" autoFocus required defaultValue={initial?.name} placeholder="Support escalations" /></label>
      <div className="grid grid-cols-2 gap-3">
        <label className="label">Source<select className="field" name="source" value={source} onChange={(e) => setSource(RoutingSource.parse(e.target.value))}>
          {routingSources.map((item) => <option key={item} value={item}>{routingSourceLabel(item)}</option>)}</select></label>
        <label className="label">Match glob<input className="field font-mono text-sm" name="pattern" required defaultValue={initial?.matchPattern ?? "**"} placeholder={source === "board" ? "global:**" : source === "internal" ? "run.failed:**" : "#support:**"} /></label>
        <label className="label">Action<select className="field" name="action" defaultValue={rule?.action}>{RoutingAction.options.map((item) => <option key={item} value={item}>{routingActionLabel(item)}</option>)}</select></label>
        <label className="label">Target role<select className="field" name="role" defaultValue={initial?.targetRoleId ?? defaultRoleId}>{roles.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
        <label className="label">Project (optional)<select className="field" name="projectId" defaultValue={initial?.projectId ?? ""}>
          <option value="">None (Global)</option>
          {projectList.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        <label className="label">Priority<input className="field tnum" name="priority" type="number" step={1} defaultValue={rule?.priority ?? 0} /></label>
      </div>
      {source === "all" && <p className="-mt-2 text-2xs text-fg-3">Matches external &amp; Board events. Internal lifecycle events require an explicit Internal rule to prevent wake loops.</p>}
      {source === "board" && <p className="-mt-2 text-2xs text-fg-3">Matches <span className="font-mono">&lt;project-slug-or-global&gt;:&lt;task-title&gt;</span> (e.g. <span className="font-mono">ops:**</span> or <span className="font-mono">**</span>).</p>}
      {source === "internal" && <p className="-mt-2 text-2xs text-fg-3">Matches <span className="font-mono">run.failed:**</span>, <span className="font-mono">task.overdue:**</span>, <span className="font-mono">task.status.*:**</span>, or <span className="font-mono">pod.offline:**</span>.</p>}
      <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
      <div className="flex items-center justify-end gap-2 border-t border-line pt-4">
        {rule && (confirmDelete
          ? <button type="button" className="btn btn-danger mr-auto" autoFocus disabled={action.busy} onBlur={() => setConfirmDelete(false)} onClick={() => void action.run(async () => {
            await call("routing.rules.delete", { id: rule.id });
            useHelmStore.setState((state) => ({ rules: state.rules.filter((item) => item.id !== rule.id) }));
            useHelmStore.getState().notify(`Deleted rule “${rule.name}”`);
            close();
          })}>Delete rule?</button>
          : <button type="button" className="btn btn-ghost mr-auto hover:text-bad" disabled={action.busy} onClick={() => setConfirmDelete(true)}><Trash2 size={12} /> Delete</button>)}
        <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy || !roles.length}>Save rule</button></div>
    </form>
  </Modal>;
}

const loading = <div className="grid h-24 place-items-center"><Spinner /></div>;

/** "Agent access" for one MCP server: how many agents may call it, plus a 1-click grant for the rest. */
export function McpAgentAccess({ serverId, serverName, roles, onAllowAll, busy = false }: {
  serverId: string; serverName: string; roles: readonly AgentRole[]; onAllowAll: () => void; busy?: boolean;
}) {
  const allowed = agentsWithMcpAccess(roles, serverId);
  const missing = roles.length - allowed.length;
  return <>
    {allowed.length
      ? <Pill tone="ok" title={`Agent access: ${allowed.map((role) => role.name).join(", ")}`}>{missing ? `${allowed.length} of ${roles.length} agents` : "All agents"}</Pill>
      : <Pill tone="warn" title="No agent lists this server in Edit Agent → MCP servers">No agents have access</Pill>}
    {missing > 0 && <button className="btn btn-ghost h-6 px-2 text-xs" disabled={busy} aria-label={`Allow ${serverName} for all agents`}
      title={`Add ${serverId} to every agent's MCP servers (and MCP tools)`} onClick={onAllowAll}>Allow for all agents</button>}
  </>;
}

/** Detected ACP harnesses (`acp.discover`) with a Rescan action. */
export function HarnessesPanel() {
  const { agents, error: acpError, refresh } = useAcpHarnesses();
  const rescan = useAction();
  const ready = agents?.filter((agent) => agent.available).length ?? 0;
  return <Panel title="ACP harnesses" icon={Bot} actions={<>
    {agents && <Pill tone={ready ? "ok" : "quiet"}>{ready} ready</Pill>}
    <button className="btn h-6 px-2 text-xs" title="Rescan" aria-label="Rescan harnesses" disabled={rescan.busy} onClick={() => void rescan.run(refresh)}>
      {rescan.busy ? <Spinner size={12} /> : <RefreshCw size={12} />} Rescan</button>
  </>}>
    {agents ? agents.map((agent) => {
      const status = harnessStatus(agent);
      return <Row key={agent.preset} icon={Bot} title={agent.label} mono
        detail={agent.available ? [agent.source === "npx" ? "npx" : agent.command.split("/").pop(), ...agent.args].join(" ") : agent.note ?? "Not found"}>
        <Pill tone={status.tone}>{status.text}</Pill></Row>;
    }) : acpError ? <EmptyState compact title="Discovery unavailable">{acpError}</EmptyState> : loading}
    {agents && !agents.length && <EmptyState compact title="No harnesses found">Install <span className="font-mono">opencode</span> or Node.js for npx adapters, then rescan.</EmptyState>}
  </Panel>;
}

/** CLIs the pod discovered on its PATH (`cli.list`). */
export function CliPanel() {
  const callSystem = useHelmStore((state) => state.callSystem);
  const [clis, setClis] = useState<Cli[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    callSystem("cli.list", {}, controller.signal).then(
      (result) => { if (!controller.signal.aborted) setClis(result.clis); },
      (reason: unknown) => { if (!controller.signal.aborted) setError(errorText(reason)); },
    );
    return () => controller.abort();
  }, [callSystem]);
  return <Panel title="Discovered CLIs" icon={Terminal} actions={clis && <span className="text-xs text-fg-3 tnum">{clis.length}</span>} bodyClassName="max-h-[340px] overflow-y-auto">
    {clis ? clis.length ? clis.map((cli) => <Row key={cli.name} icon={Terminal} title={cli.name} detail={cli.description || cli.path}>{cli.custom && <Pill>Custom</Pill>}</Row>)
      : <EmptyState compact icon={Terminal} title="No CLIs discovered" />
      : error ? <EmptyState compact title="Couldn’t load CLIs">{error}</EmptyState> : loading}
  </Panel>;
}

/** Helm v1 workspace + Muse bundle importers. */
export function ImportersPanel() {
  const [importing, setImporting] = useState(false);
  const [museImporting, setMuseImporting] = useState(false);
  return <Panel title="Import history" icon={Database}>
    <div className="flex flex-col gap-3 p-4"><p className="text-sm text-fg-3">Migrate tasks and threads from a Helm v1 JSON export or SQLite file, or a whole Muse pod directory with its guides and memory.</p>
      <div className="flex flex-wrap gap-2">
        <button className="btn" onClick={() => setImporting(true)}><ArrowDownToLine size={13} /> Import Helm v1 workspace</button>
        <button className="btn" onClick={() => setMuseImporting(true)}><FolderInput size={13} /> Import Muse bundle</button>
      </div></div>
    {importing && <ImportDialog close={() => setImporting(false)} />}
    {museImporting && <MuseImportDialog close={() => setMuseImporting(false)} />}
  </Panel>;
}

export { BrowserControlPanel, SecretsPanel };

/** Settings → Integrations: connectors · routing · optional T3 Code · pending events · MCP servers · boundary learner. */
export function IntegrationsSettings() {
  const { callSystem, call, notify, connectors, rules, roles, projects, events, mcpServers } = useHelmStore(useShallow((state) => ({
    callSystem: state.callSystem, call: state.call, notify: state.notify, connectors: state.connectors, rules: state.rules, roles: state.roles,
    projects: state.projects, events: state.events, mcpServers: state.mcpServers,
  })));
  const grantAll = useAction();
  const [serversLoaded, setServersLoaded] = useState(false);
  const servers = serversLoaded || mcpServers.length ? mcpServers : undefined;
  const [removing, setRemoving] = useState<string>();
  const mcpAction = useAction();
  const [mcpError, setMcpError] = useState<string>();
  const [registering, setRegistering] = useState<McpServerConfig | true>();
  const [oauthStatuses, setOAuthStatuses] = useState<Record<string, McpOAuthStatus>>({});
  const oauthApi = useMemo(() => mcpOAuthApi(callSystem), [callSystem]);
  const putStatus = useCallback((status: McpOAuthStatus) => setOAuthStatuses((prev) => ({ ...prev, [status.serverId]: status })), []);
  const reloadMcp = useCallback(async (signal?: AbortSignal) => {
    const [list, oauth] = await Promise.all([
      callSystem("mcp.servers.list", {}, signal),
      // Older pods have no `mcp.oauth.*`; OAuth controls just stay hidden there.
      oauthApi.mcpOAuthStatus(undefined, signal).catch(() => ({ statuses: [] as McpOAuthStatus[] })),
    ]);
    if (signal?.aborted) return;
    useHelmStore.setState({ mcpServers: list.servers });
    setOAuthStatuses(Object.fromEntries(oauth.statuses.map((status) => [status.serverId, status])));
    setServersLoaded(true);
    setMcpError(undefined);
  }, [callSystem, oauthApi]);
  const oauthFlow = useMcpOAuthSignIn(oauthApi, {
    onStatus: putStatus,
    onDone: async (serverId, status) => {
      const name = mcpServers.find((item) => item.id === serverId)?.name || serverId;
      notify(status?.state === "authorized" ? `Signed in to ${name}` : status?.state === "error" ? `Sign-in to ${name} failed: ${status.lastError ?? "unknown error"}` : `Sign-in to ${name} timed out — try again`);
      await reloadMcp().catch(() => undefined);
    },
    onError: (error) => notify(errorText(error)),
  });
  const [editRule, setEditRule] = useState<EventRoutingRule | { draft: RuleDraft }>();
  const [editConnector, setEditConnector] = useState<ConnectorConfig | "new">();
  const learner = useAction();

  useEffect(() => {
    const controller = new AbortController();
    reloadMcp(controller.signal).catch((reason: unknown) => { if (!controller.signal.aborted) setMcpError(errorText(reason)); });
    return () => controller.abort();
  }, [reloadMcp]);

  const pending = events.filter((event) => event.status === "pending").length;
  return <div className="flex flex-col gap-4">
    <DiagnosticsPanel />
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <Panel title="Event connectors" icon={Cable} actions={<button className="btn h-6 px-2 text-xs" onClick={() => setEditConnector("new")}><Plus size={12} /> Add</button>}>
        {connectors.length ? connectors.map((item) => {
          const Icon = connectorIcons[item.kind];
          return <Row key={item.id} icon={Icon} title={item.name} detail={`${textLabel(item.kind)}${item.lastEventAt ? ` · last event ${shortTime(item.lastEventAt)}` : ""}${item.statusMessage ? ` · ${item.statusMessage}` : ""}`}>
            <Pill tone={connectorTone(item)}><CircleDot size={9} />{item.enabled ? textLabel(item.status) : "Disabled"}</Pill>
            <button className="btn btn-ghost h-6 px-2 text-xs" onClick={() => setEditConnector(item)}>Edit</button></Row>;
        }) : <EmptyState compact icon={Cable} title="No connectors" action={<button className="btn h-7" onClick={() => setEditConnector("new")}><Plus size={12} /> Add connector</button>}>
          Slack, GitHub, webhooks, cron, and Android events flow through routing rules.</EmptyState>}
      </Panel>
      <Panel title="Routing rules" icon={GitFork} actions={<button className="btn h-6 px-2 text-xs" onClick={() => setEditRule({ draft: {} })} disabled={!roles.length}><Plus size={12} /> New rule</button>}>
        {rules.length ? [...rules].sort((a, b) => b.priority - a.priority).map((rule) => {
          const project = projectById(projects, rule.projectId);
          return <Row key={rule.id} icon={GitFork} title={rule.name} mono
            detail={`${routingSourceLabel(rule.source)} · ${rule.matchPattern} → ${routingActionLabel(rule.action).toLowerCase()} ${roles.find((role) => role.id === rule.targetRoleId)?.name ?? ""}${project ? ` · in ${project.name}` : ""}`}>
            <span className="text-2xs text-fg-3 tnum">P{rule.priority}</span>{!rule.enabled && <Pill>Off</Pill>}
            <button className="btn btn-ghost h-6 px-2 text-xs" onClick={() => setEditRule(rule)}>Edit</button></Row>;
        })
          : <EmptyState compact icon={GitFork} title="No routing rules">Events stay Pending until a routing rule matches. Add a catch-all rule or route specific channels and repos to an agent.</EmptyState>}
      </Panel>
    </div>

    <SlackWorkspacePanel />

    <T3CodeIntegrationPanel />

    <Panel title="Recent events" icon={CircleDot} actions={pending > 0 && <Pill tone="warn">{pending} pending</Pill>} bodyClassName="max-h-[320px] overflow-y-auto">
      {events.length ? events.slice(0, 12).map((event) => <Row key={event.id} icon={connectorIcons[event.source as ConnectorKind] ?? Webhook}
        title={event.summary} detail={`${textLabel(event.source)} · ${event.channelOrRepo}`}>
        {event.status === "pending" && roles.length > 0 && <button className="btn btn-ghost h-6 px-2 text-xs" title="Create a routing rule for events like this"
          onClick={() => setEditRule({ draft: ruleDraftForEvent(event) })}>Route…</button>}
        <Pill tone={event.status === "routed" ? "ok" : event.status === "failed" ? "bad" : "quiet"}>{textLabel(event.status)}</Pill>
        <span className="w-14 text-right text-2xs text-fg-3 tnum">{shortTime(event.receivedAt)}</span></Row>)
        : <EmptyState compact icon={CircleDot} title="No inbound events yet" />}
    </Panel>

    <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
      <Panel title="MCP servers" icon={Braces} className="xl:col-span-2" actions={<button className="btn h-6 px-2 text-xs" onClick={() => setRegistering(true)}><Plus size={12} /> Register MCP</button>}>
        {servers ? servers.length ? servers.map((server) => <div key={server.id} className="border-b border-line last:border-0">
          <div className="flex min-h-11 items-center gap-3 px-4 py-2">
            <span className="grid size-7 shrink-0 place-items-center rounded-md border border-line bg-field text-fg-2"><Braces size={13} /></span>
            <div className="min-w-0 flex-1"><p className="truncate text-sm font-medium text-fg">{server.name || server.id}</p>
              <p className="truncate font-mono text-2xs text-fg-3" title={server.transport === "http" ? server.url : [server.command, ...server.args].join(" ")}>
                {server.transport === "http" ? server.url : [server.command, ...server.args].join(" ")}</p></div>
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
              <Pill>{server.transport}</Pill>{!server.enabled && <Pill>Disabled</Pill>}
              <McpAgentAccess serverId={server.id} serverName={server.name || server.id} roles={roles} busy={grantAll.busy}
                onAllowAll={() => void grantAll.run(async () => {
                  const updated = await grantMcpServerToAgents((input) => call("agents.upsert", input), roles, server.id);
                  useHelmStore.setState((state) => ({ roles: updated.reduce(upsert, state.roles) }));
                  notify(`${server.name || server.id} is now available to ${updated.length} more ${updated.length === 1 ? "agent" : "agents"}`);
                })} />
              {showsMcpOAuth(server, oauthStatuses[server.id]) && <McpOAuthControls serverId={server.id} serverName={server.name} status={oauthStatuses[server.id]}
                signingIn={oauthFlow.busyId === server.id}
                onSignIn={() => void oauthFlow.signIn(server.id)}
                onRefresh={async () => {
                  const { status } = await oauthApi.mcpOAuthRefresh(server.id);
                  putStatus(status);
                  notify(status.state === "authorized" ? `Refreshed ${server.name || server.id} token` : `${server.name || server.id}: ${status.lastError ?? "sign in again"}`);
                }}
                onDisconnect={async () => {
                  await oauthApi.mcpOAuthDisconnect(server.id);
                  notify(`Signed out of ${server.name || server.id}`);
                  await reloadMcp();
                }} />}
              <button className="btn btn-ghost h-6 px-2 text-xs" aria-label={`Edit ${server.name || server.id}`} onClick={() => setRegistering(server)}>Edit</button>
              {removing === server.id
                ? <button className="btn btn-danger h-6 px-2 text-xs" autoFocus disabled={mcpAction.busy} onBlur={() => setRemoving(undefined)} onClick={() => void mcpAction.run(async () => {
                  setRemoving(undefined);
                  const { ok } = await callSystem("mcp.servers.remove", { id: server.id });
                  useHelmStore.setState((state) => ({ mcpServers: state.mcpServers.filter((item) => item.id !== server.id) }));
                  notify(ok ? `Removed ${server.name || server.id}` : `${server.name || server.id} was already removed`);
                })}>Remove?</button>
                : <button className="icon-btn size-6 hover:text-bad" title="Remove server" aria-label={`Remove ${server.name || server.id}`} onClick={() => setRemoving(server.id)}><Trash2 size={12} /></button>}
            </div>
          </div>
          {roles.length > 0 && <div className="flex flex-wrap items-center gap-1.5 pb-2.5 pl-14 pr-4">
            <span className="text-2xs text-fg-3">Agents:</span>
            {roles.map((role) => {
              const allowed = roleCanUseMcpServer(role, server.id);
              return <button key={role.id} type="button" disabled={grantAll.busy}
                aria-pressed={allowed}
                aria-label={`${allowed ? "Revoke" : "Allow"} ${server.name || server.id} for ${role.name}`}
                title={allowed ? `Click to revoke ${server.id} from ${role.name}` : `Click to grant ${server.id} to ${role.name}`}
                className={cx(
                  "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-2xs transition",
                  allowed ? "border-ok/35 bg-ok-soft text-fg hover:border-line" : "border-line bg-field text-fg-3 hover:text-fg",
                )}
                onClick={() => void grantAll.run(async () => {
                  const allIds = servers.map((item) => item.id);
                  const updated = await setAgentMcpServerAccess((input) => call("agents.upsert", input), role, server.id, !allowed, allIds);
                  if (updated) {
                    useHelmStore.setState((state) => ({ roles: upsert(state.roles, updated) }));
                    notify(allowed ? `Revoked ${server.name || server.id} from ${role.name}` : `Granted ${server.name || server.id} to ${role.name}`);
                  }
                })}>
                {allowed && <Check size={10} className="text-ok" />}
                <span>{role.name}</span>
              </button>;
            })}
          </div>}
        </div>)
          : <EmptyState compact icon={Braces} title="No MCP servers">Register one to give agents new tools.</EmptyState>
          : mcpError ? <EmptyState compact title="Couldn’t load servers">{mcpError}</EmptyState> : loading}
      </Panel>
      <Panel title="Boundary learner" icon={Sparkles}>
        <div className="flex flex-col gap-3 p-4"><p className="text-sm text-fg-3">Propose standing rules from how you resolve decisions.</p>
          <button className="btn self-start" disabled={learner.busy} onClick={() => void learner.run(async () => {
            const { proposals } = await callSystem("learner.run", {});
            useHelmStore.setState((state) => ({ proposals: proposals.reduce(upsert, state.proposals) }));
            notify(proposals.length ? `${proposals.length} new boundary ${proposals.length === 1 ? "proposal" : "proposals"} in Inbox` : "No new boundary proposals.");
          })}>{learner.busy ? <Spinner size={12} /> : <Sparkles size={13} />} Run learner</button></div>
      </Panel>
    </div>

    {registering && <RegisterMcpDialog server={registering === true ? undefined : registering} close={() => setRegistering(undefined)} onSaved={(server) => {
      useHelmStore.setState((state) => ({ mcpServers: upsert(state.mcpServers, server) }));
      setServersLoaded(true);
      void oauthApi.mcpOAuthStatus().then((result) => setOAuthStatuses(Object.fromEntries(result.statuses.map((status) => [status.serverId, status]))), () => undefined);
    }} />}
    {editRule && <RoutingEditor {...("draft" in editRule ? { draft: editRule.draft } : { rule: editRule })} close={() => setEditRule(undefined)} />}
    {editConnector && <ConnectorEditor connector={editConnector === "new" ? undefined : editConnector} close={() => setEditConnector(undefined)} />}
  </div>;
}
