import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type AgentRoleTemplate } from "@helm/protocol";
import { applyEvent, defaultRoleOf, snapshot, useHelmStore } from "../store/useHelmStore";
import { connectorLabel, storedConnectorName } from "../lib/presentation";
import { routingSourceLabel, ruleDraftForEvent } from "../views/SystemIntegrations";

const HELM_ROLE = helmAgentTemplate();

const initial = useHelmStore.getInitialState();
afterEach(() => { useHelmStore.setState(initial, true); });

const roleOf = (template: AgentRoleTemplate, id: AgentId = newId("agent") as AgentId): AgentRole =>
  ({ ...template, id, createdAt: nowIso(), updatedAt: nowIso() });
const main = roleOf(helmAgentTemplate(), DEFAULT_MAIN_AGENT_ID);
const builder = roleOf(HELM_ROLE);
const orchestrator = roleOf(HELM_ROLE);

describe("default agent in the store", () => {
  test("hydrates defaultRoleId from agents.list (and tolerates older pods that omit it)", async () => {
    const rpc = (defaultRoleId?: AgentId) => ({
      call: async (method: string) => {
        if (method === "tasks.list") return { items: [] };
        if (method === "agents.list") return { roles: [main, builder], ...(defaultRoleId && { defaultRoleId }) };
        throw new Error(`unavailable: ${method}`);
      },
      callSystem: async (method: string) => { throw new Error(`unavailable: ${method}`); },
    }) as unknown as Parameters<typeof snapshot>[0];
    const { data } = await snapshot(rpc(builder.id), new AbortController().signal);
    expect(data.roles.map((r) => r.id)).toEqual([main.id, builder.id]);
    expect(data.defaultRoleId).toBe(builder.id);
    expect((await snapshot(rpc(), new AbortController().signal)).data.defaultRoleId).toBeUndefined();
  });

  test("agent.default_changed updates (and clears) the default", () => {
    let state = useHelmStore.getState();
    state = { ...state, ...applyEvent(state, { type: "agent.default_changed", defaultRoleId: builder.id }) };
    expect(state.defaultRoleId).toBe(builder.id);
    state = { ...state, ...applyEvent(state, { type: "agent.default_changed", defaultRoleId: null }) };
    expect(state.defaultRoleId).toBeUndefined();
  });

});

describe("Quick Add picks the default agent", () => {
  test("defaultRoleOf: the canonical Helm agent, else an older pod's reported agent", () => {
    expect(defaultRoleOf({ roles: [builder, main], defaultRoleId: builder.id })?.id).toBe(main.id);
    expect(defaultRoleOf({ roles: [builder, orchestrator], defaultRoleId: orchestrator.id })?.id).toBe(orchestrator.id);
    expect(defaultRoleOf({ roles: [builder], defaultRoleId: "agt_01JZZZZZZZZZZZZZZZZZZZZZZZ" as AgentId })?.id).toBe(builder.id);
    expect(defaultRoleOf({ roles: [], defaultRoleId: undefined })).toBeUndefined();
  });
});

describe("routing UI helpers", () => {
  test("'all' renders as All sources", () => {
    expect(routingSourceLabel("all")).toBe("All sources");
    expect(routingSourceLabel("slack")).toBe("Slack");
    expect(routingSourceLabel("board")).toBe("Work");
  });

  test("Route… pre-fills source and a channel glob from a Pending event", () => {
    expect(ruleDraftForEvent({ source: "slack", channelOrRepo: "#support" })).toEqual({ name: "Slack #support", source: "slack", matchPattern: "#support:**" });
    expect(ruleDraftForEvent({ source: "board", channelOrRepo: "global" })).toEqual({ name: "Work global", source: "board", matchPattern: "global:**" });
    // helmd finds its own connector by the stored name.
    expect(connectorLabel({ kind: "board", name: "Board" })).toBe("Work");
    expect(storedConnectorName("board", "Work")).toBe("Board");
    expect([connectorLabel({ kind: "slack", name: "Board" }), storedConnectorName("slack", "Work")]).toEqual(["Board", "Work"]);
    expect(ruleDraftForEvent({ source: "cron", channelOrRepo: "" })).toEqual({ name: "All Cron events", source: "cron", matchPattern: "**" });
  });
});
