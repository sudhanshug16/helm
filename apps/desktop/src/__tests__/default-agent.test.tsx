import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BUILDER_ROLE, DEFAULT_CATCH_ALL_RULE_ID, DEFAULT_MAIN_AGENT_ID, mainAgentTemplate, newId, nowIso, ORCHESTRATOR_ROLE,
  type AgentId, type AgentRole, type AgentRoleTemplate, type EventRoutingRule, type RpcInput, type RpcMethod, type Task,
} from "@helm/protocol";
import { applyEvent, defaultRoleOf, snapshot, useHelmStore, type HelmState } from "../store/useHelmStore";
import { DefaultPill } from "../views/AgentsView";
import { routingSourceLabel, ruleDraftForEvent } from "../views/SystemIntegrations";

const initial = useHelmStore.getInitialState();
afterEach(() => { useHelmStore.setState(initial, true); });

const roleOf = (template: AgentRoleTemplate, id: AgentId = newId("agent") as AgentId): AgentRole =>
  ({ ...template, id, createdAt: nowIso(), updatedAt: nowIso() });
const main = roleOf(mainAgentTemplate(), DEFAULT_MAIN_AGENT_ID);
const builder = roleOf(BUILDER_ROLE);
const orchestrator = roleOf(ORCHESTRATOR_ROLE);
const catchAll: EventRoutingRule = {
  id: DEFAULT_CATCH_ALL_RULE_ID, name: "Default catch-all", enabled: true, source: "all", matchPattern: "**",
  targetRoleId: DEFAULT_MAIN_AGENT_ID, action: "wake_role", priority: -100,
};

function fakeTransport(handlers: Partial<Record<string, (params: never) => unknown>>) {
  const calls: { method: string; params: unknown }[] = [];
  const handle = async (method: string, params: unknown) => {
    calls.push({ method, params });
    const handler = handlers[method];
    if (!handler) throw new Error(`no fake for ${method}`);
    return handler(params as never);
  };
  useHelmStore.setState({
    call: ((method: RpcMethod, params: RpcInput<RpcMethod>) => handle(method, params)) as HelmState["call"],
    callSystem: ((method: string, params: unknown) => handle(method, params)) as HelmState["callSystem"],
  });
  return calls;
}

describe("default agent in the store", () => {
  test("hydrates defaultRoleId from agents.list (and tolerates older pods that omit it)", async () => {
    const rpc = (defaultRoleId?: AgentId) => ({
      call: async (method: string) => {
        if (method === "tasks.list") return { items: [] };
        if (method === "agents.list") return { roles: [main, builder], ...(defaultRoleId && { defaultRoleId }) };
        throw new Error(`unavailable: ${method}`);
      },
    }) as unknown as Parameters<typeof snapshot>[0];
    const data = await snapshot(rpc(builder.id), new AbortController().signal);
    expect(data.roles.map((r) => r.id)).toEqual([main.id, builder.id]);
    expect(data.defaultRoleId).toBe(builder.id);
    expect((await snapshot(rpc(), new AbortController().signal)).defaultRoleId).toBeUndefined();
  });

  test("agent.default_changed updates (and clears) the default", () => {
    let state = useHelmStore.getState();
    state = { ...state, ...applyEvent(state, { type: "agent.default_changed", defaultRoleId: builder.id }) };
    expect(state.defaultRoleId).toBe(builder.id);
    state = { ...state, ...applyEvent(state, { type: "agent.default_changed", defaultRoleId: null }) };
    expect(state.defaultRoleId).toBeUndefined();
  });

  test("setDefaultAgent calls agents.set_default and applies the re-targeted catch-all", async () => {
    useHelmStore.setState({ roles: [main, builder], defaultRoleId: main.id, rules: [catchAll] });
    const retargeted = { ...catchAll, targetRoleId: builder.id };
    const calls = fakeTransport({ "agents.set_default": () => ({ defaultRoleId: builder.id, rule: retargeted }) });
    await useHelmStore.getState().setDefaultAgent(builder.id);
    expect(calls).toEqual([{ method: "agents.set_default", params: { id: builder.id } }]);
    expect(useHelmStore.getState().defaultRoleId).toBe(builder.id);
    expect(useHelmStore.getState().rules).toEqual([retargeted]);
  });
});

describe("Quick Add picks the default agent", () => {
  test("defaultRoleOf: default → orchestrator → permanent → first", () => {
    const temp = roleOf({ ...BUILDER_ROLE, slug: "temp", kind: "ephemeral" });
    expect(defaultRoleOf({ roles: [orchestrator, builder], defaultRoleId: builder.id })?.id).toBe(builder.id);
    expect(defaultRoleOf({ roles: [builder, orchestrator], defaultRoleId: undefined })?.id).toBe(orchestrator.id);
    expect(defaultRoleOf({ roles: [temp, builder], defaultRoleId: "agt_01JZZZZZZZZZZZZZZZZZZZZZZZ" as AgentId })?.id).toBe(builder.id);
    expect(defaultRoleOf({ roles: [temp], defaultRoleId: undefined })?.id).toBe(temp.id);
    expect(defaultRoleOf({ roles: [], defaultRoleId: undefined })).toBeUndefined();
  });

  test("a dispatched Quick Add task is owned by, and dispatched to, the default agent", async () => {
    useHelmStore.setState({ roles: [orchestrator, main, builder], defaultRoleId: builder.id });
    const task: Task = {
      id: newId("task"), key: "T-1", title: "Ship it", description: "", status: "working", domain: "hybrid", priority: "normal",
      assigneeRoleIds: [], labels: [], createdBy: "owner", createdAt: nowIso(), updatedAt: nowIso(), ownerRoleId: builder.id,
    };
    const threadId = newId("thread");
    const calls = fakeTransport({
      "tasks.create": () => ({ task }),
      "threads.create": (p: { roleId: string }) => ({ thread: { id: threadId, roleId: p.roleId, taskId: task.id, title: task.title, kind: "task_thread", status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso() } }),
      "threads.send": () => ({ message: { id: newId("message"), threadId, authorType: "owner", authorId: "owner", authorName: "", content: task.title, attachments: [], toolCalls: [], createdAt: nowIso() } }),
    });
    await useHelmStore.getState().quickAdd("Ship it");
    expect(calls.map((c) => c.method)).toEqual(["tasks.create", "threads.create", "threads.send"]);
    expect(calls[0]!.params).toMatchObject({ ownerRoleId: builder.id, status: "working" });
    expect(calls[1]!.params).toMatchObject({ roleId: builder.id });
  });
});

describe("routing UI helpers", () => {
  test("'all' renders as All sources", () => {
    expect(routingSourceLabel("all")).toBe("All sources");
    expect(routingSourceLabel("slack")).toBe("Slack");
  });

  test("Route… pre-fills source and a channel glob from a Pending event", () => {
    expect(ruleDraftForEvent({ source: "slack", channelOrRepo: "#support" })).toEqual({ name: "Slack #support", source: "slack", matchPattern: "#support:**" });
    expect(ruleDraftForEvent({ source: "cron", channelOrRepo: "" })).toEqual({ name: "All Cron events", source: "cron", matchPattern: "**" });
  });

  test("Default pill renders", () => {
    expect(renderToStaticMarkup(<DefaultPill />)).toContain(">Default<");
  });
});
