import { useEffect, useState } from "react";
import {
  ArrowDownToLine, Bot, Braces, Cable, CircleDot, Database, GitFork, Github, Plus, RefreshCw, Slack, Smartphone, Sparkles, Terminal, Timer, Webhook,
} from "lucide-react";
import {
  ConnectorKind, EventSource, McpServerConfig, RoutingAction,
  type ConnectorConfig, type DaemonSystemInput, type DaemonSystemOutput, type EventRoutingRule,
} from "@helm/protocol";
import { harnessStatus, useAcpHarnesses } from "../components/AgentForm";
import { cx, EmptyState, Modal, Panel, Pill, Segmented, Spinner, Toggle, useAction, type Tone } from "../components/ui";
import { shortTime, textLabel } from "../lib/presentation";
import { errorText, upsert, useHelmStore } from "../store/useHelmStore";

type ImportReport = DaemonSystemOutput<"importer.helm_v1">["report"];
type Cli = DaemonSystemOutput<"cli.list">["clis"][number];

const connectorIcons: Record<ConnectorKind, typeof Slack> = { slack: Slack, github: Github, webhook: Webhook, cron: Timer, android: Smartphone };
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

function RegisterMcpDialog({ close, onSaved }: { close: () => void; onSaved: (server: McpServerConfig) => void }) {
  const callSystem = useHelmStore((state) => state.callSystem);
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [enabled, setEnabled] = useState(true);
  const action = useAction();
  return <Modal title="Register MCP server" description="Expose an MCP server's tools to agents. Every call still passes through policy." onClose={close} width={520}>
    <form className="flex flex-col gap-4" onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const get = (field: string) => String(form.get(field) ?? "").trim();
      void action.run(async () => {
        const config = McpServerConfig.parse({
          id: get("id"), name: get("name"), transport, enabled,
          ...(transport === "http" ? { url: get("url"), headers: parsePairs(get("pairs"), "Headers") }
            : { command: get("command"), args: get("args") ? get("args").split(/\s+/) : [], env: parsePairs(get("pairs"), "Environment") }),
        });
        const { server } = await callSystem("mcp.servers.register", config);
        onSaved(server);
        close();
      });
    }}>
      <div className="grid grid-cols-2 gap-3">
        <label className="label">ID<input className="field font-mono text-sm" name="id" required pattern="[a-z0-9][a-z0-9_\-]{0,47}" placeholder="linear" autoFocus /></label>
        <label className="label">Display name<input className="field" name="name" placeholder="Linear" /></label>
      </div>
      <Segmented label="Transport" value={transport} onChange={setTransport} options={[{ value: "http", label: "HTTP" }, { value: "stdio", label: "stdio" }]} />
      {transport === "http"
        ? <label className="label">URL<input className="field font-mono text-sm" name="url" type="url" required placeholder="https://mcp.example.com/mcp" /></label>
        : <div className="grid grid-cols-2 gap-3">
          <label className="label">Command<input className="field font-mono text-sm" name="command" required placeholder="npx" /></label>
          <label className="label">Arguments<input className="field font-mono text-sm" name="args" placeholder="-y @acme/mcp-server" /></label>
        </div>}
      <label className="label">{transport === "http" ? "Headers" : "Environment"}
        <textarea className="field font-mono text-sm" name="pairs" rows={3} placeholder={transport === "http" ? "Authorization=secret:linear_token" : "API_KEY=env:ACME_API_KEY"} /></label>
      <p className="-mt-2 text-xs text-fg-3">One <span className="font-mono">KEY=value</span> per line. Reference credentials with <span className="font-mono">env:</span> or <span className="font-mono">secret:</span> — never paste raw secrets.</p>
      <Toggle checked={enabled} onChange={setEnabled} label="Enabled" description="Disabled servers stay registered but expose no tools." />
      <div className="flex justify-end gap-2 border-t border-line pt-4"><button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy}>Register server</button></div>
    </form>
  </Modal>;
}

function ImportDialog({ close }: { close: () => void }) {
  const { callSystem, refreshLive } = useHelmStore();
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

function RoutingEditor({ rule, close }: { rule?: EventRoutingRule; close: () => void }) {
  const { call, roles } = useHelmStore();
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const action = useAction();
  return <Modal title={rule ? "Edit routing rule" : "New routing rule"} description="Deterministic routes run before any model sees the event." onClose={close}>
    <form className="flex flex-col gap-4" onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const role = roles.find((item) => item.id === data.get("role"));
      if (!role) return;
      void action.run(async () => {
        const result = await call("routing.rules.upsert", { rule: {
          id: rule?.id, name: String(data.get("name")).trim(), source: EventSource.parse(data.get("source")),
          matchPattern: String(data.get("pattern")).trim(), targetRoleId: role.id, action: RoutingAction.parse(data.get("action")),
          priority: Number(data.get("priority")), enabled,
        } });
        useHelmStore.setState((state) => ({ rules: upsert(state.rules, result.rule) }));
        close();
      });
    }}>
      <label className="label">Name<input className="field" name="name" autoFocus required defaultValue={rule?.name} placeholder="Support escalations" /></label>
      <div className="grid grid-cols-2 gap-3">
        <label className="label">Source<select className="field" name="source" defaultValue={rule?.source}>{EventSource.options.map((item) => <option key={item} value={item}>{textLabel(item)}</option>)}</select></label>
        <label className="label">Match glob<input className="field font-mono text-sm" name="pattern" required defaultValue={rule?.matchPattern ?? "**"} placeholder="#support:**" /></label>
        <label className="label">Action<select className="field" name="action" defaultValue={rule?.action}>{RoutingAction.options.map((item) => <option key={item} value={item}>{textLabel(item)}</option>)}</select></label>
        <label className="label">Target role<select className="field" name="role" defaultValue={rule?.targetRoleId}>{roles.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
        <label className="label">Priority<input className="field tnum" name="priority" type="number" step={1} defaultValue={rule?.priority ?? 0} /></label>
      </div>
      <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
      <div className="flex justify-end gap-2 border-t border-line pt-4"><button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy || !roles.length}>Save rule</button></div>
    </form>
  </Modal>;
}

function ConnectorEditor({ connector, close }: { connector?: ConnectorConfig; close: () => void }) {
  const call = useHelmStore((state) => state.call);
  const [enabled, setEnabled] = useState(connector?.enabled ?? true);
  const action = useAction();
  return <Modal title={connector ? `Edit ${connector.name}` : "Add connector"} description="Connectors turn Slack, GitHub, webhooks, and Android into routable events." onClose={close}>
    <form className="flex flex-col gap-4" onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      void action.run(async () => {
        const config: unknown = JSON.parse(String(data.get("config") || "{}"));
        if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Connector settings must be a JSON object.");
        const result = await call("connectors.upsert", { connector: {
          id: connector?.id, kind: ConnectorKind.parse(data.get("kind")), name: String(data.get("name")).trim(),
          enabled, config: config as ConnectorConfig["config"],
        } });
        useHelmStore.setState((state) => ({ connectors: upsert(state.connectors, result.connector) }));
        close();
      });
    }}>
      <div className="grid grid-cols-2 gap-3">
        <label className="label">Name<input className="field" name="name" autoFocus required defaultValue={connector?.name} placeholder="Team Slack" /></label>
        <label className="label">Kind<select className="field" name="kind" defaultValue={connector?.kind}>{ConnectorKind.options.map((item) => <option key={item} value={item}>{textLabel(item)}</option>)}</select></label>
      </div>
      <label className="label">Settings (JSON)<textarea className="field font-mono text-sm" name="config" rows={6} defaultValue={JSON.stringify(connector?.config ?? {}, null, 2)} /></label>
      <p className="-mt-2 text-xs text-fg-3">Reference credentials with <span className="font-mono">env:</span> or <span className="font-mono">secret:</span>.</p>
      <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
      <div className="flex justify-end gap-2 border-t border-line pt-4"><button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy}>Save connector</button></div>
    </form>
  </Modal>;
}

/** ACP harnesses · MCP servers · CLIs · connectors · routing · importer · learner. */
export function SystemIntegrations() {
  const { callSystem, notify, connectors, rules, roles, events } = useHelmStore();
  const { agents, error: acpError, refresh } = useAcpHarnesses();
  const [servers, setServers] = useState<McpServerConfig[]>();
  const [clis, setClis] = useState<Cli[]>();
  const [inventoryErrors, setInventoryErrors] = useState<{ mcp?: string; cli?: string }>({});
  const [registering, setRegistering] = useState(false);
  const [importing, setImporting] = useState(false);
  const [editRule, setEditRule] = useState<EventRoutingRule | "new">();
  const [editConnector, setEditConnector] = useState<ConnectorConfig | "new">();
  const rescan = useAction();
  const learner = useAction();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.allSettled([callSystem("mcp.servers.list", {}, signal), callSystem("cli.list", {}, signal)]).then(([mcp, cli]) => {
      if (signal.aborted) return;
      if (mcp.status === "fulfilled") setServers((current) => (current ?? []).reduce(upsert, mcp.value.servers));
      if (cli.status === "fulfilled") setClis(cli.value.clis);
      setInventoryErrors({
        mcp: mcp.status === "rejected" ? errorText(mcp.reason) : undefined,
        cli: cli.status === "rejected" ? errorText(cli.reason) : undefined,
      });
    });
    return () => controller.abort();
  }, [callSystem]);

  const ready = agents?.filter((agent) => agent.available).length ?? 0;
  const loading = <div className="grid h-24 place-items-center"><Spinner /></div>;
  return <>
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
      <Panel title="ACP harnesses" icon={Bot} actions={<>
        {agents && <Pill tone={ready ? "ok" : "quiet"}>{ready} ready</Pill>}
        <button className="icon-btn size-6" title="Rescan" aria-label="Rescan harnesses" disabled={rescan.busy} onClick={() => void rescan.run(refresh)}>
          {rescan.busy ? <Spinner size={12} /> : <RefreshCw size={12} />}</button>
      </>}>
        {agents ? agents.map((agent) => {
          const status = harnessStatus(agent);
          return <Row key={agent.preset} icon={Bot} title={agent.label} mono
            detail={agent.available ? [agent.source === "npx" ? "npx" : agent.command.split("/").pop(), ...agent.args].join(" ") : agent.note ?? "Not found"}>
            <Pill tone={status.tone}>{status.text}</Pill></Row>;
        }) : acpError ? <EmptyState compact title="Discovery unavailable">{acpError}</EmptyState> : loading}
        {agents && !agents.length && <EmptyState compact title="No harnesses found">Install <span className="font-mono">opencode</span> or Node.js for npx adapters, then rescan.</EmptyState>}
      </Panel>
      <Panel title="MCP servers" icon={Braces} actions={<button className="btn h-6 px-2 text-xs" onClick={() => setRegistering(true)}><Plus size={12} /> Register MCP</button>}>
        {servers ? servers.length ? servers.map((server) => <Row key={server.id} icon={Braces} title={server.name || server.id} mono
          detail={server.transport === "http" ? server.url : [server.command, ...server.args].join(" ")}>
          <Pill>{server.transport}</Pill>{!server.enabled && <Pill>Disabled</Pill>}</Row>)
          : <EmptyState compact icon={Braces} title="No MCP servers">Register one to give agents new tools.</EmptyState>
          : inventoryErrors.mcp ? <EmptyState compact title="Couldn’t load servers">{inventoryErrors.mcp}</EmptyState> : loading}
      </Panel>
      <Panel title="Discovered CLIs" icon={Terminal} actions={clis && <span className="text-xs text-fg-3 tnum">{clis.length}</span>} bodyClassName="max-h-[340px] overflow-y-auto">
        {clis ? clis.length ? clis.map((cli) => <Row key={cli.name} icon={Terminal} title={cli.name} detail={cli.description || cli.path}>{cli.custom && <Pill>Custom</Pill>}</Row>)
          : <EmptyState compact icon={Terminal} title="No CLIs discovered" />
          : inventoryErrors.cli ? <EmptyState compact title="Couldn’t load CLIs">{inventoryErrors.cli}</EmptyState> : loading}
      </Panel>
    </div>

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
      <Panel title="Routing rules" icon={GitFork} actions={<button className="btn h-6 px-2 text-xs" onClick={() => setEditRule("new")} disabled={!roles.length}><Plus size={12} /> New rule</button>}>
        {rules.length ? [...rules].sort((a, b) => b.priority - a.priority).map((rule) =>
          <Row key={rule.id} icon={GitFork} title={rule.name} mono
            detail={`${rule.source} · ${rule.matchPattern} → ${textLabel(rule.action).toLowerCase()} ${roles.find((role) => role.id === rule.targetRoleId)?.name ?? ""}`}>
            <span className="text-2xs text-fg-3 tnum">P{rule.priority}</span>{!rule.enabled && <Pill>Off</Pill>}
            <button className="btn btn-ghost h-6 px-2 text-xs" onClick={() => setEditRule(rule)}>Edit</button></Row>)
          : <EmptyState compact icon={GitFork} title="No routing rules">Without rules, the Orchestrator triages inbound events.</EmptyState>}
      </Panel>
    </div>

    <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
      <Panel title="Recent events" icon={CircleDot} className="xl:col-span-2" bodyClassName="max-h-[300px] overflow-y-auto">
        {events.length ? events.slice(0, 12).map((event) => <Row key={event.id} icon={connectorIcons[event.source as ConnectorKind] ?? Webhook}
          title={event.summary} detail={`${textLabel(event.source)} · ${event.channelOrRepo}`}>
          <Pill tone={event.status === "routed" ? "ok" : event.status === "failed" ? "bad" : "quiet"}>{textLabel(event.status)}</Pill>
          <span className="w-14 text-right text-2xs text-fg-3 tnum">{shortTime(event.receivedAt)}</span></Row>)
          : <EmptyState compact icon={CircleDot} title="No inbound events yet" />}
      </Panel>
      <div className="flex flex-col gap-4">
        <Panel title="Helm v1 importer" icon={Database}>
          <div className="flex flex-col gap-3 p-4"><p className="text-sm text-fg-3">Migrate tasks and threads from a v1 JSON export or SQLite file.</p>
            <button className="btn self-start" onClick={() => setImporting(true)}><ArrowDownToLine size={13} /> Import workspace</button></div>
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
    </div>

    {registering && <RegisterMcpDialog close={() => setRegistering(false)} onSaved={(server) => setServers((current) => upsert(current ?? [], server))} />}
    {importing && <ImportDialog close={() => setImporting(false)} />}
    {editRule && <RoutingEditor rule={editRule === "new" ? undefined : editRule} close={() => setEditRule(undefined)} />}
    {editConnector && <ConnectorEditor connector={editConnector === "new" ? undefined : editConnector} close={() => setEditConnector(undefined)} />}
  </>;
}
