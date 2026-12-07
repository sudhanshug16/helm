import { useEffect, useState } from "react";
import { Activity, ArrowUpRight, Chrome, Cpu, Globe, Laptop, Server, Settings2, Square } from "lucide-react";
import { isTerminalRunStatus, type DaemonSystemOutput } from "@helm/protocol";
import { cx, EmptyState, Panel, Pill, RoleAvatar, Spinner, useAction, ViewHeader, type Tone } from "../components/ui";
import { age, compact, textLabel, usd } from "../lib/presentation";
import { SystemIntegrations } from "./SystemIntegrations";
import { upsert, useHelmStore } from "../store/useHelmStore";

const integer = new Intl.NumberFormat();

function Kpi({ label, value, detail, tone }: { label: string; value: string; detail: string; tone?: Tone }) {
  return <div className="card flex flex-col gap-1 px-4 py-3.5">
    <span className="flex items-center gap-1.5 text-xs text-fg-3">{tone && <span className={cx("size-1.5 rounded-full", tone === "ok" ? "bg-ok animate-pulse-dot" : "bg-fg-3")} />}{label}</span>
    <span className="text-[26px] leading-8 font-semibold tracking-[-0.02em] text-fg tnum">{value}</span>
    <span className="truncate text-2xs text-fg-3 tnum">{detail}</span>
  </div>;
}

export function SystemView({ openSettings }: { openSettings: () => void }) {
  const { session, runs, roles, tasks, pods, call, callSystem, openTask, openThread, streamOnline, origin } = useHelmStore();
  const [browser, setBrowser] = useState<{ session: number; status?: DaemonSystemOutput<"browser.status"> }>();
  const action = useAction();
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const status = await callSystem("browser.status", {}, controller.signal);
        if (!controller.signal.aborted) setBrowser({ session, status });
      } catch {
        if (!controller.signal.aborted) setBrowser({ session });
      }
    }
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [callSystem, session]);
  const browserStatus = browser?.session === session ? browser.status : undefined;
  const active = runs.filter((run) => !isTerminalRunStatus(run.status)).sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
  const totals = runs.reduce((total, run) => ({
    tokens: total.tokens + run.inputTokens + run.outputTokens, cached: total.cached + run.cachedTokens, cost: total.cost + run.estimatedCostUsd,
  }), { tokens: 0, cached: 0, cost: 0 });
  const online = pods.filter((pod) => pod.status === "online").length;
  const usage = roles.map((role) => {
    const roleRuns = runs.filter((run) => run.agentId === role.id);
    return { role, tokens: roleRuns.reduce((sum, run) => sum + run.inputTokens + run.outputTokens, 0), cost: roleRuns.reduce((sum, run) => sum + run.estimatedCostUsd, 0), count: roleRuns.length };
  }).filter((item) => item.count > 0).sort((a, b) => b.tokens - a.tokens);

  return <div className="flex min-h-0 flex-1 flex-col">
    <ViewHeader title="System" icon={Settings2}>
      <button className="btn" onClick={openSettings}><Server size={13} /> Pod settings</button>
    </ViewHeader>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[1320px] flex-col gap-4 p-5">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <Kpi label="Active runs" value={integer.format(active.length)} detail={`${integer.format(runs.length)} runs loaded`} tone={active.length ? "ok" : undefined} />
          <Kpi label="Total tokens" value={compact.format(totals.tokens)} detail={`${compact.format(totals.cached)} cached`} />
          <Kpi label="Est. spend" value={usd.format(totals.cost)} detail="Across loaded runs · ACP harnesses bill separately" />
          <Kpi label="Online pods" value={`${online}/${pods.length || 1}`} detail={streamOnline ? "Event stream live" : "Event stream reconnecting"} tone={streamOnline ? "ok" : undefined} />
        </div>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
          <Panel title="Live run registry" icon={Activity} className="xl:col-span-2" actions={<Pill tone={active.length ? "info" : "quiet"}>{active.length} active</Pill>}>
            {active.length ? <table className="w-full text-sm">
              <thead><tr className="border-b border-line text-left text-2xs tracking-wide text-fg-3 uppercase">
                <th className="px-4 py-2 font-medium">Agent</th><th className="px-4 py-2 font-medium">Work</th><th className="px-4 py-2 font-medium">Pod</th>
                <th className="px-4 py-2 font-medium">Status</th><th className="px-4 py-2 text-right font-medium">Tokens</th><th className="w-20 px-4 py-2" /></tr></thead>
              <tbody>{active.map((run) => {
                const role = roles.find((item) => item.id === run.agentId);
                const task = tasks.find((item) => item.id === run.taskId);
                return <tr key={run.id} className="group border-b border-line last:border-0 hover:bg-hover">
                  <td className="px-4 py-2.5"><span className="flex items-center gap-2"><RoleAvatar slug={role?.slug} size="sm" live={run.status === "running"} />
                    <span className="min-w-0"><span className="block truncate font-medium">{role?.name ?? "Agent"}</span><span className="block truncate font-mono text-2xs text-fg-3">{run.model}</span></span></span></td>
                  <td className="max-w-[260px] px-4 py-2.5"><button className="flex max-w-full items-center gap-1.5 text-left hover:text-fg" onClick={() => run.taskId ? openTask(run.taskId) : openThread(run.threadId)}>
                    {task && <span className="shrink-0 font-mono text-2xs text-fg-3">{task.key}</span>}
                    <span className="truncate text-fg-2">{task?.title ?? run.summary ?? "Thread run"}</span><ArrowUpRight size={11} className="shrink-0 text-fg-3" /></button></td>
                  <td className="px-4 py-2.5 text-fg-2">{pods.find((pod) => pod.id === run.podId)?.name ?? "—"}</td>
                  <td className="px-4 py-2.5"><Pill tone={run.status === "running" ? "info" : run.status === "waiting_decision" ? "warn" : "quiet"}>{textLabel(run.status)}</Pill>
                    {run.startedAt && <span className="ml-2 text-2xs text-fg-3 tnum">{age(run.startedAt)}</span>}</td>
                  <td className="px-4 py-2.5 text-right text-fg-2 tnum">{compact.format(run.inputTokens + run.outputTokens)}</td>
                  <td className="px-4 py-2.5 text-right"><button className="btn btn-danger h-6 px-2 text-xs opacity-60 group-hover:opacity-100" disabled={action.busy} onClick={() => void action.run(async () => {
                    const result = await call("runs.cancel", { runId: run.id });
                    useHelmStore.setState((state) => ({ runs: upsert(state.runs, result.run) }));
                  })}><Square size={9} fill="currentColor" /> Stop</button></td>
                </tr>;
              })}</tbody>
            </table> : <EmptyState compact icon={Activity} title="No runs in flight">Agents start runs when you dispatch a task, message them, or an event routes to them.</EmptyState>}
          </Panel>
          <Panel title="Usage by role" icon={Cpu}>
            {usage.length ? <div className="flex flex-col gap-3 p-4">{usage.map(({ role, tokens, cost }) => <div key={role.id} className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2 text-sm"><RoleAvatar slug={role.slug} size="sm" /><span className="flex-1 truncate">{role.name}</span>
                <span className="text-xs text-fg-2 tnum">{compact.format(tokens)}</span><span className="w-14 text-right text-xs text-fg-3 tnum">{usd.format(cost)}</span></div>
              <div className="h-1 overflow-hidden rounded-full bg-field"><div className="h-full rounded-full bg-fg-2" style={{ width: `${Math.max(2, (tokens / (totals.tokens || 1)) * 100)}%` }} /></div>
            </div>)}</div> : <EmptyState compact icon={Cpu} title="No usage yet" />}
          </Panel>
        </div>

        <Panel title="Pods & browser routing" icon={Server} actions={<span className="font-mono text-2xs text-fg-3">{origin.replace(/^https?:\/\//, "")}</span>}>
          <div className="grid grid-cols-1 divide-y divide-line lg:grid-cols-2 lg:divide-x lg:divide-y-0">
            <div className="flex flex-col">{pods.map((pod) => <div key={pod.id} className="flex items-center gap-3 border-b border-line px-4 py-3 last:border-0">
              <span className="grid size-8 place-items-center rounded-lg border border-line bg-field text-fg-2">{pod.tailscaleIp ? <Globe size={14} /> : <Laptop size={14} />}</span>
              <div className="min-w-0 flex-1"><p className="flex items-center gap-2 text-sm font-medium">{pod.name}{pod.isAnchor && <Pill>Anchor</Pill>}</p>
                <p className="truncate font-mono text-2xs text-fg-3">{pod.tailscaleIp ? `tailscale ${pod.tailscaleIp}` : new URL(pod.baseUrl).host} · {pod.capabilities.os}/{pod.capabilities.arch}</p></div>
              <Pill tone={pod.status === "online" ? "ok" : pod.status === "degraded" ? "warn" : "quiet"}>{textLabel(pod.status)}</Pill>
            </div>)}
              {!pods.length && <EmptyState compact icon={Server} title="No pods reported" />}</div>
            <div className="flex flex-col gap-3 p-4">
              {browserStatus ? <>
                <div className="flex items-center gap-3"><Chrome size={15} className="text-fg-3" /><span className="flex-1 text-sm">Chrome extension</span>
                  <Pill tone={browserStatus.chrome.connected ? "ok" : "quiet"}>{browserStatus.chrome.connected ? `Connected · ${browserStatus.chrome.delegatedTabs} delegated` : "Not connected"}</Pill></div>
                <div className="flex items-center gap-3"><Cpu size={15} className="text-fg-3" /><span className="flex-1 text-sm">Managed Playwright</span>
                  <Pill tone={browserStatus.managed.running ? "ok" : browserStatus.managed.available ? "info" : "quiet"}>{browserStatus.managed.running ? "Running" : browserStatus.managed.available ? "Available" : "Unavailable"}</Pill></div>
                {browserStatus.peers.length > 0 && <div className="flex items-center gap-3"><Globe size={15} className="text-fg-3" /><span className="flex-1 text-sm">Peer browsers</span>
                  <span className="text-xs text-fg-3 tnum">{browserStatus.peers.length} pods</span></div>}
                {browserStatus.tabs.length > 0 && <div className="flex flex-col gap-1 rounded-lg border border-line bg-field p-2">{browserStatus.tabs.slice(0, 5).map((tab) =>
                  <p key={`${tab.sessionId}-${tab.url}`} className="flex items-center gap-2 truncate text-xs text-fg-2"><span className={cx("size-1.5 shrink-0 rounded-full", tab.paused ? "bg-warn" : "bg-ok")} />
                    <span className="truncate">{tab.title || tab.url}</span>{tab.paused && <span className="text-fg-3">· human takeover</span>}</p>)}</div>}
              </> : browser?.session === session ? <p className="text-sm text-fg-3">Browser status unavailable on this pod.</p> : <div className="grid h-16 place-items-center"><Spinner /></div>}
            </div>
          </div>
        </Panel>

        <SystemIntegrations key={session} />
      </div>
    </div>
  </div>;
}
