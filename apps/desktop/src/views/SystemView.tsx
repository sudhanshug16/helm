import { useState } from "react";
import {
  Activity, ArrowDownToLine, ArrowRight, Braces, Cable, CircleDollarSign, Code2, Cpu, Database, GitFork,
  Globe2, HardDrive, Link2, Plus, Radio, Server, SlidersHorizontal, Terminal, Zap,
} from "lucide-react";
import {
  ConnectorKind, EventSource, isTerminalRunStatus, RoutingAction, type ConnectorConfig, type EventRoutingRule,
} from "@helm/protocol";
import { Badge, Empty, Modal, PageHeading, Segment, useAction } from "../components/ui";
import { dateTime, textLabel } from "../lib/presentation";
import { demoToolInventory } from "../lib/demo-data";
import { upsert, useHelmStore } from "../store/useHelmStore";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const numbers = new Intl.NumberFormat();

export function ConnectionDialog({ close }: { close: () => void }) {
  const { origin, mode, issue, connect } = useHelmStore();
  const [url, setUrl] = useState(origin);
  const [error, setError] = useState("");
  return <Modal title="Pod connection" onClose={close}>
    <form className="modal-form" onSubmit={(event) => {
      event.preventDefault();
      try { connect(url); close(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    }}>
      <label>Daemon URL<input required value={url} onChange={(e) => setUrl(e.target.value)} autoFocus placeholder="http://127.0.0.1:4242" /></label>
      <p className="muted">Enter the HTTP or HTTPS origin of your local or Tailscale pod.</p>
      {(error || (mode === "demo" && issue)) && <p role={error ? "alert" : undefined} className={error ? "tone-danger" : "muted"}>{error || issue}</p>}
      <button className="btn primary"><Link2 size={15} /> Connect to helmd</button>
    </form>
  </Modal>;
}

function RoutingEditor({ rule, close }: { rule?: EventRoutingRule; close: () => void }) {
  const { call, roles } = useHelmStore();
  const action = useAction();
  return <Modal title={rule ? "Edit routing rule" : "New routing rule"} onClose={close}>
    <form className="modal-form" onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const role = roles.find((item) => item.id === data.get("role"));
      if (!role) return;
      void action.run(async () => {
        const result = await call("routing.rules.upsert", { rule: {
          id: rule?.id, name: String(data.get("name")).trim(), source: EventSource.parse(data.get("source")),
          matchPattern: String(data.get("pattern")).trim(), targetRoleId: role.id, action: RoutingAction.parse(data.get("action")),
          priority: Number(data.get("priority")), enabled: data.get("enabled") === "on",
        } });
        useHelmStore.setState((state) => ({ rules: upsert(state.rules, result.rule) }));
        close();
      });
    }}>
      <div className="form-grid">
        <label>Name<input name="name" autoFocus required defaultValue={rule?.name} /></label>
        <label>Source<select name="source" defaultValue={rule?.source}>{EventSource.options.map((item) => <option key={item} value={item}>{textLabel(item)}</option>)}</select></label>
        <label>Match glob<input name="pattern" required defaultValue={rule?.matchPattern ?? "**"} placeholder="#support:**" /></label>
        <label>Target role<select name="role" defaultValue={rule?.targetRoleId}>{roles.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
        <label>Action<select name="action" defaultValue={rule?.action}>{RoutingAction.options.map((item) => <option key={item} value={item}>{textLabel(item)}</option>)}</select></label>
        <label>Priority<input name="priority" type="number" step={1} defaultValue={rule?.priority ?? 0} /></label>
      </div>
      <label className="check-field"><input type="checkbox" name="enabled" defaultChecked={rule?.enabled ?? true} /> Enable rule</label>
      <button className="btn primary" disabled={action.busy || !roles.length}>Save rule</button>
    </form>
  </Modal>;
}

function ConnectorEditor({ connector, close }: { connector?: ConnectorConfig; close: () => void }) {
  const call = useHelmStore((state) => state.call);
  const action = useAction();
  return <Modal title={connector ? "Edit connector" : "New connector"} onClose={close}>
    <form className="modal-form" onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      void action.run(async () => {
        const config: unknown = JSON.parse(String(data.get("config") || "{}"));
        if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Connector settings must be a JSON object.");
        const result = await call("connectors.upsert", { connector: {
          id: connector?.id, kind: ConnectorKind.parse(data.get("kind")), name: String(data.get("name")).trim(),
          enabled: data.get("enabled") === "on", config: config as ConnectorConfig["config"],
        } });
        useHelmStore.setState((state) => ({ connectors: upsert(state.connectors, result.connector) }));
        close();
      });
    }}>
      <div className="form-grid">
        <label>Name<input name="name" autoFocus required defaultValue={connector?.name} /></label>
        <label>Kind<select name="kind" defaultValue={connector?.kind}>{ConnectorKind.options.map((item) => <option key={item} value={item}>{textLabel(item)}</option>)}</select></label>
      </div>
      <label>Settings JSON<textarea className="mono" name="config" rows={7} defaultValue={JSON.stringify(connector?.config ?? {}, null, 2)} /></label>
      <p className="muted">Refer to credentials using <code>env:</code> or <code>secret:</code> references.</p>
      <label className="check-field"><input type="checkbox" name="enabled" defaultChecked={connector?.enabled ?? true} /> Enable connector</label>
      <button className="btn primary" disabled={action.busy}>Save connector</button>
    </form>
  </Modal>;
}

export function SystemView({ openConnection }: { openConnection: () => void }) {
  const { mode, runs, roles, tasks, pods, call, connectors, rules, events, openTask, openThread, streamOnline } = useHelmStore();
  const [tab, setTab] = useState<"overview" | "integrations">("overview");
  const [editRule, setEditRule] = useState<EventRoutingRule | "new">();
  const [editConnector, setEditConnector] = useState<ConnectorConfig | "new">();
  const [previewImport, setPreviewImport] = useState(false);
  const action = useAction();
  const active = runs.filter((run) => !isTerminalRunStatus(run.status));
  const all = runs.reduce((total, run) => ({
    tokens: total.tokens + run.inputTokens + run.outputTokens, cached: total.cached + run.cachedTokens,
    cost: total.cost + run.estimatedCostUsd,
  }), { tokens: 0, cached: 0, cost: 0 });
  return <main className="view-scroll">
    <PageHeading title="System" subtitle="Inspect runs, pods, and integrations." actions={
      <button className="btn" onClick={openConnection}><Link2 size={15} /> Pod connection</button>
    } />
    <div className="view-tabs"><Segment label="System tabs" value={tab} onChange={setTab} options={[
      { value: "overview", label: <><Activity size={15} /> Overview</> },
      { value: "integrations", label: <><Cable size={15} /> Integrations</> },
    ]} /></div>
    {tab === "overview" ? <div className="stack">
      <div className="metric-grid">
        <article className="surface metric"><span><Activity size={15} /> Active runs</span><strong>{active.length}</strong><small>Across {pods.length} {pods.length === 1 ? "pod" : "pods"}</small></article>
        <article className="surface metric"><span><Zap size={15} /> Total tokens</span><strong>{numbers.format(all.tokens)}</strong><small>{numbers.format(all.cached)} cached</small></article>
        <article className="surface metric"><span><CircleDollarSign size={15} /> Estimated cost</span><strong>{usd.format(all.cost)}</strong><small>Across {runs.length} loaded runs</small></article>
        <article className="surface metric"><span><Radio size={15} /> Event stream</span><strong>{mode === "demo" ? "Demo" : streamOnline ? "Live" : "Offline"}</strong><small>{pods.filter((pod) => pod.status === "online").length} pods online</small></article>
      </div>
      <section className="surface table-panel"><header><h2><Activity size={17} /> Live run registry</h2><Badge tone="green">{active.length} active</Badge></header>
        <div className="table-scroll"><table><thead><tr><th>Role / run</th><th>Task or thread</th><th>Pod</th><th>Status</th><th>Actions</th></tr></thead><tbody>
          {active.map((run) => <tr key={run.id}><td><strong>{roles.find((item) => item.id === run.agentId)?.name ?? run.model}</strong><small>{run.summary || run.model}</small></td>
            <td><button className="btn subtle" onClick={() => run.taskId ? openTask(run.taskId) : openThread(run.threadId)}>
              {run.taskId ? tasks.find((item) => item.id === run.taskId)?.key ?? "Open task" : "Open thread"} <ArrowRight size={13} /></button></td>
            <td>{pods.find((pod) => pod.id === run.podId)?.name ?? "Unknown pod"}</td>
            <td><Badge tone={run.status === "running" ? "green" : "amber"}>{textLabel(run.status)}</Badge></td>
            <td><button className="btn" disabled={action.busy} onClick={() => void action.run(async () => {
              const result = await call("runs.cancel", { runId: run.id });
              useHelmStore.setState((state) => ({ runs: upsert(state.runs, result.run) }));
            })}>Cancel run</button></td></tr>)}
        </tbody></table></div>{!active.length && <Empty>No active runs.</Empty>}</section>
      <div className="system-split">
        <section className="surface table-panel"><header><h2><Cpu size={17} /> Usage by role</h2></header>
          <div className="usage-list">{roles.map((role) => {
            const roleRuns = runs.filter((run) => run.agentId === role.id);
            const tokens = roleRuns.reduce((sum, run) => sum + run.inputTokens + run.outputTokens, 0);
            const cost = roleRuns.reduce((sum, run) => sum + run.estimatedCostUsd, 0);
            return <div className="usage-row" key={role.id}><strong>{role.name}</strong><meter min={0} max={all.tokens || 1} value={tokens} aria-label={`${role.name} token share`} />
              <span>{numbers.format(tokens)}</span><span>{usd.format(cost)}</span></div>;
          })}</div>
        </section>
        <section className="surface table-panel"><header><h2><Server size={17} /> Pods & browser health</h2></header>
          <div className="pod-list">{pods.map((pod) => <article className="pod-row" key={pod.id}>
            <div><strong>{pod.name}</strong>{pod.isAnchor && <Badge tone="accent">Anchor</Badge>}<Badge tone={pod.status === "online" ? "green" : "amber"}>{textLabel(pod.status)}</Badge></div>
            <small>{pod.tailscaleIp ? `Tailscale · ${pod.tailscaleIp}` : `Local · ${new URL(pod.baseUrl).host}`} · {pod.capabilities.os} {pod.capabilities.arch}</small>
            <div className="pod-capabilities">
              <Badge tone={pod.capabilities.browsers.includes("chrome_extension") ? "blue" : "quiet"}><Globe2 size={12} /> Chrome {pod.capabilities.browsers.includes("chrome_extension") ? mode === "demo" ? "demo delegated" : "delegation supported" : "unavailable"}</Badge>
              <Badge tone={pod.capabilities.browsers.includes("managed_playwright") ? "green" : "quiet"}><Code2 size={12} /> Playwright {pod.capabilities.browsers.includes("managed_playwright") ? "available" : "unavailable"}</Badge>
            </div>
          </article>)}</div>{!pods.length && <Empty>No pods reported.</Empty>}
        </section>
      </div>
    </div> : <div className="stack">
      <section className="surface table-panel"><header><h2><Cable size={17} /> Event connectors</h2><button className="btn" onClick={() => setEditConnector("new")}><Plus size={15} /> Add connector</button></header>
        <div className="table-scroll"><table><thead><tr><th>Connector</th><th>Kind</th><th>Status</th><th>Last event</th><th scope="col">Action</th></tr></thead>
          <tbody>{connectors.map((item) => <tr key={item.id}><td><strong>{item.name}</strong></td><td>{textLabel(item.kind)}</td>
            <td><Badge tone={item.enabled && item.status === "connected" ? "green" : "quiet"}>{item.enabled ? textLabel(item.status) : "Disabled"}</Badge></td>
            <td>{dateTime(item.lastEventAt)}</td><td><button className="btn" onClick={() => setEditConnector(item)}>Edit</button></td>
          </tr>)}</tbody></table></div>
        {!connectors.length && <Empty>No connectors configured.</Empty>}
      </section>
      <section className="surface table-panel"><header><h2><GitFork size={17} /> Event routing rules</h2>
        <button className="btn" onClick={() => setEditRule("new")}><Plus size={15} /> New rule</button></header>
        <div className="table-scroll"><table><thead><tr><th>Rule</th><th>Source / glob</th><th>Action / target</th><th>Priority</th><th scope="col">Action</th></tr></thead><tbody>
          {[...rules].sort((a, b) => b.priority - a.priority).map((rule) => <tr key={rule.id}><td><strong>{rule.name}</strong>
            {!rule.enabled && <small>Disabled</small>}</td><td>{textLabel(rule.source)}<small className="mono">{rule.matchPattern}</small></td>
            <td>{textLabel(rule.action)}<small>{roles.find((role) => role.id === rule.targetRoleId)?.name ?? rule.targetRoleId}</small></td>
            <td>{rule.priority}</td><td><button className="btn" onClick={() => setEditRule(rule)}>Edit</button></td></tr>)}
        </tbody></table></div>{!rules.length && <Empty>No deterministic routing rules configured.</Empty>}
      </section>
      {events.length > 0 && <section className="surface table-panel"><header><h2><Radio size={17} /> Recent events</h2></header>
        <div className="pad">{events.slice(0, 6).map((event) => <div className="usage-row" key={event.id}><strong>{event.summary}</strong><span>{event.channelOrRepo}</span>
          <Badge>{textLabel(event.status)}</Badge><small>{dateTime(event.receivedAt)}</small></div>)}</div>
      </section>}
      <div className="system-split">
        <section className="surface table-panel"><header><h2><Terminal size={17} /> MCP servers & CLIs</h2>{mode === "demo" && <Badge>Demo inventory</Badge>}</header>
          {mode === "demo" ? <div className="integration-items">
            {demoToolInventory.mcp.map((item) => <div key={item.name}><Braces size={15} /><strong>{item.name}</strong><span>{item.detail}</span></div>)}
            {demoToolInventory.cli.map((item) => <div key={item.name}><Terminal size={15} /><strong>{item.name}</strong><span>{item.detail}</span></div>)}
          </div> : <Empty>Inventory is unavailable through the daemon protocol.</Empty>}
        </section>
        <section className="surface table-panel"><header><h2><Database size={17} /> Helm v1 importer</h2></header>
          <div className="import-panel"><HardDrive size={22} /><div><p>Bring tasks and threads from a Helm v1 workspace.</p>
            <small>{mode === "demo" ? "Preview an example import." : "The daemon protocol does not expose an import operation."}</small></div>
            <button className="btn" disabled={mode !== "demo"} onClick={() => setPreviewImport(true)}><ArrowDownToLine size={15} /> Preview import</button>
          </div>
        </section>
      </div>
    </div>}
    {editRule && <RoutingEditor rule={editRule === "new" ? undefined : editRule} close={() => setEditRule(undefined)} />}
    {editConnector && <ConnectorEditor connector={editConnector === "new" ? undefined : editConnector} close={() => setEditConnector(undefined)} />}
    {previewImport && <Modal title="Example Helm v1 import" onClose={() => setPreviewImport(false)}>
      <div className="modal-form"><div className="inline-gap"><Badge><Database size={13} /> 24 tasks</Badge><Badge><SlidersHorizontal size={13} /> 18 threads</Badge></div>
        <p className="muted">This demo preview uses sample records. Live imports require a daemon import endpoint.</p>
        <button className="btn" onClick={() => setPreviewImport(false)}>Done</button>
      </div>
    </Modal>}
  </main>;
}
