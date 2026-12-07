import { useEffect, useState } from "react";
import { ArrowDownToLine, Bot, Braces, Database, HardDrive, Plus, RefreshCw, SlidersHorizontal, Terminal } from "lucide-react";
import { ACP_PRESETS, McpServerConfig, type DaemonSystemInput, type DaemonSystemOutput } from "@helm/protocol";
import { harnessStatus, useAcpHarnesses } from "../components/AgentForm";
import { Badge, Empty, Modal, useAction } from "../components/ui";
import { demoToolInventory } from "../lib/demo-data";
import { errorText, upsert, useHelmStore } from "../store/useHelmStore";

type ImportReport = DaemonSystemOutput<"importer.helm_v1">["report"];

function ImportDialog({ close }: { close: () => void }) {
  const { callSystem, refreshLive } = useHelmStore();
  const [format, setFormat] = useState("json");
  const [report, setReport] = useState<ImportReport>();
  const action = useAction();
  return <Modal title="Import Helm v1 workspace" onClose={close}>
    {report ? <div className="modal-form">
      <p role="status">Imported {report.tasks.imported} tasks, {report.messages.imported} messages and {report.breadcrumbs.imported} breadcrumbs.</p>
      <p className="muted">Skipped {report.tasks.skipped} tasks, {report.messages.skipped} messages and {report.breadcrumbs.skipped} breadcrumbs.
        Orphaned records include {report.messages.orphaned} messages and {report.breadcrumbs.orphaned} breadcrumbs.</p>
      {report.tasks.remappedKeys.length > 0 && <p className="muted">Remapped {report.tasks.remappedKeys.length} task keys.</p>}
      <button className="btn" onClick={close}>Done</button>
    </div> : <form className="modal-form" onSubmit={(event) => {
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
          if (!data || typeof data !== "object" || Array.isArray(data) || !("tasks" in data)) {
            throw new Error("A Helm v1 JSON export must contain a tasks table.");
          }
          input = { data: data as Record<string, unknown> };
        }
        const result = await callSystem("importer.helm_v1", input);
        setReport(result.report);
        await refreshLive();
      });
    }}>
      <label>Format<select value={format} onChange={(event) => setFormat(event.target.value)} disabled={action.busy}>
        <option value="json">JSON export</option>
        <option value="sqlite">SQLite database</option>
      </select></label>
      {format === "sqlite"
        ? <label>SQLite path on the daemon host<input name="path" required placeholder="/path/to/helm-v1.sqlite" /></label>
        : <label>JSON export<input type="file" name="export" accept=".json,application/json" required /></label>}
      <button className="btn primary" disabled={action.busy}><ArrowDownToLine size={15} /> {action.busy ? "Importing…" : "Import workspace"}</button>
    </form>}
  </Modal>;
}

/** Local ACP agent harnesses detected on the pod (`acp.discover`). */
function AcpHarnesses() {
  const mode = useHelmStore((state) => state.mode);
  const { agents, error, refresh } = useAcpHarnesses();
  const rescan = useAction();
  const demo = mode === "demo";
  const ready = agents?.filter((agent) => agent.available).length ?? 0;
  return <section className="surface table-panel"><header><h2><Bot size={17} /> Detected ACP harnesses</h2>
    {demo && <Badge>Demo inventory</Badge>}
    {agents && <Badge tone={ready ? "green" : "quiet"}>{ready} ready</Badge>}
    {mode === "live" && <button className="btn" disabled={rescan.busy} onClick={() => void rescan.run(refresh)}>
      <RefreshCw size={15} /> {rescan.busy ? "Scanning…" : "Rescan"}</button>}
  </header>
    <div className="integration-items">
      {demo && Object.entries(ACP_PRESETS).map(([id, spec]) => <div key={id}><Bot size={15} /><strong>{spec.label}</strong>
        <span><code>{[spec.command, ...spec.args].join(" ")}</code></span></div>)}
      {agents?.map((agent) => {
        const status = harnessStatus(agent);
        return <div key={agent.preset} title={agent.note ?? agent.path ?? agent.command}><Bot size={15} /><strong>{agent.label}</strong>
          <span className="inline-gap"><code>{agent.available ? [agent.source === "npx" ? "npx" : agent.command.split("/").pop(), ...agent.args].join(" ") : agent.note}</code>
            <Badge tone={status.tone}>{status.text}</Badge></span></div>;
      })}
    </div>
    {mode === "live" && !agents && !error && <Empty>Scanning for ACP harnesses…</Empty>}
    {error && <Empty>ACP discovery · {error}</Empty>}
    {agents && !ready && <Empty>No ACP harnesses found. Install one (e.g. <code>opencode</code>, <code>gemini</code>, or Node.js for <code>npx</code> adapters) and rescan.</Empty>}
  </section>;
}

export function SystemIntegrations() {
  const { mode, callSystem, notify } = useHelmStore();
  const [servers, setServers] = useState<McpServerConfig[]>();
  const [clis, setClis] = useState<DaemonSystemOutput<"cli.list">["clis"]>();
  const [inventoryErrors, setInventoryErrors] = useState<string[]>([]);
  const [registering, setRegistering] = useState(false);
  const [importing, setImporting] = useState(false);
  const register = useAction();
  const learner = useAction();

  useEffect(() => {
    if (mode !== "live") return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.allSettled([
      callSystem("mcp.servers.list", {}, signal),
      callSystem("cli.list", {}, signal),
    ]).then(([mcp, cli]) => {
      if (signal.aborted) return;
      if (mcp.status === "fulfilled") {
        setServers((current) => (current ?? []).reduce(upsert, mcp.value.servers));
      }
      if (cli.status === "fulfilled") setClis(cli.value.clis);
      setInventoryErrors([
        ...(mcp.status === "rejected" ? [`MCP servers · ${errorText(mcp.reason)}`] : []),
        ...(cli.status === "rejected" ? [`CLIs · ${errorText(cli.reason)}`] : []),
      ]);
    });
    return () => controller.abort();
  }, [mode, callSystem]);

  const demo = mode === "demo";
  const live = mode === "live";
  return <>
    <div className="system-split">
      <section className="surface table-panel"><header><h2><Terminal size={17} /> MCP servers & CLIs</h2>
        {demo && <Badge>Demo inventory</Badge>}
        {live && <button className="btn" onClick={() => setRegistering(true)}><Plus size={15} /> Register MCP server</button>}
      </header>
        <div className="integration-items">
          {demo && demoToolInventory.mcp.map((item) => <div key={item.name}><Braces size={15} /><strong>{item.name}</strong><span>{item.detail}</span></div>)}
          {demo && demoToolInventory.cli.map((item) => <div key={item.name}><Terminal size={15} /><strong>{item.name}</strong><span>{item.detail}</span></div>)}
          {servers?.map((server) => <div key={server.id}><Braces size={15} /><strong>{server.name || server.id}</strong><span>{server.transport === "stdio" ? "stdio" : "HTTP"}{server.enabled ? "" : " · Disabled"}</span></div>)}
          {clis?.map((cli) => <div key={cli.name} title={cli.path}><Terminal size={15} /><strong>{cli.name}</strong><span>{cli.description || cli.path}</span></div>)}
        </div>
        {!demo && !inventoryErrors.length && (!servers || !clis
          ? <Empty>Loading tool inventory…</Empty>
          : !servers.length && !clis.length && <Empty>No MCP servers or CLIs found.</Empty>)}
        {inventoryErrors.map((error) => <Empty key={error}>{error}</Empty>)}
      </section>
      <section className="surface table-panel"><header><h2><Database size={17} /> Helm v1 importer</h2></header>
        <div className="import-panel"><HardDrive size={22} /><div><p>Bring tasks and threads from a Helm v1 workspace.</p>
          <small>{demo ? "Preview an example import." : "Use a JSON export or a SQLite database on the daemon host."}</small></div>
          <button className="btn" disabled={!live && !demo} onClick={() => setImporting(true)}>
            <ArrowDownToLine size={15} /> {demo ? "Preview import" : "Import workspace"}
          </button>
        </div>
      </section>
    </div>
    <AcpHarnesses />
    <section className="surface table-panel"><header><h2><SlidersHorizontal size={17} /> Boundary Learner</h2>
      <button className="btn" disabled={!live || learner.busy} onClick={() => void learner.run(async () => {
        const { proposals } = await callSystem("learner.run", {});
        useHelmStore.setState((state) => ({
          proposals: [...proposals.filter((proposal) => !state.proposals.some(({ id }) => id === proposal.id)), ...state.proposals],
        }));
        notify(proposals.length ? `Created ${proposals.length} boundary ${proposals.length === 1 ? "proposal" : "proposals"}.` : "No new boundary proposals.");
      })}>{learner.busy ? "Running…" : "Run learner"}</button>
    </header></section>
    {registering && <Modal title="Register MCP server" onClose={() => setRegistering(false)}>
      <form className="modal-form" onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        void register.run(async () => {
          const config = McpServerConfig.parse(JSON.parse(String(fields.get("config"))));
          const { server } = await callSystem("mcp.servers.register", config);
          setServers((current) => upsert(current ?? [], server));
          setRegistering(false);
        });
      }}>
        <label>Server configuration JSON<textarea className="mono" name="config" rows={8} autoFocus required
          defaultValue={JSON.stringify({ id: "my-server", transport: "http", url: "" }, null, 2)} /></label>
        <p className="muted">HTTP servers use <code>url</code> and optional <code>headers</code>. Stdio servers use <code>command</code> and optional <code>args</code>. Use <code>env:</code> or <code>secret:</code> references for credentials.</p>
        <button className="btn primary" disabled={register.busy}>Register server</button>
      </form>
    </Modal>}
    {importing && (demo
      ? <Modal title="Example Helm v1 import" onClose={() => setImporting(false)}>
        <div className="modal-form"><div className="inline-gap"><Badge>24 tasks</Badge><Badge>18 threads</Badge></div>
          <button className="btn" onClick={() => setImporting(false)}>Done</button>
        </div>
      </Modal>
      : <ImportDialog close={() => setImporting(false)} />)}
  </>;
}
