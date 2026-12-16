import { describe, expect, test } from "bun:test";
import {
  ACP_DEFAULT_MODEL,
  ALL_MCP_SERVERS,
  AgentRoleTemplate,
  DEFAULT_CATCH_ALL_PRIORITY,
  DEFAULT_CATCH_ALL_RULE_ID,
  DEFAULT_FLAGSHIP_MODEL,
  DEFAULT_MAIN_AGENT_ID,
  DEFAULT_RISK_VERDICTS,
  EventRoutingRule,
  EventSource,
  globMatch,
  HelmStreamEvent,
  HELM_AGENT_SLUG,
  helmAgentTemplate,
  matchRoutingRule,
  newId,
  parseRpcParams,
  routeEvent,
  RoutingSource,
  RpcMethods,
  type AgentId,
} from "../index";

const role = newId("agent") as AgentId;
const rule = (over: Partial<EventRoutingRule>): EventRoutingRule =>
  EventRoutingRule.parse({ id: newId("rule"), name: "r", source: "slack", matchPattern: "**", targetRoleId: role, action: "wake_role", ...over });
const catchAll = rule({ id: DEFAULT_CATCH_ALL_RULE_ID, name: "catch-all", source: "all", priority: DEFAULT_CATCH_ALL_PRIORITY });

describe("RoutingSource", () => {
  test("accepts 'all' plus every EventSource, and nothing else", () => {
    expect(RoutingSource.parse("all")).toBe("all");
    for (const source of EventSource.options) expect(RoutingSource.parse(source)).toBe(source);
    expect(RoutingSource.safeParse("email").success).toBe(false);
  });

  test("rules may use 'all'; inbound events may not", () => {
    expect(catchAll.source).toBe("all");
    expect(EventSource.safeParse("all").success).toBe(false);
  });

  test("deterministic ids are valid prefixed ids", () => {
    expect(EventRoutingRule.shape.id.parse(DEFAULT_CATCH_ALL_RULE_ID)).toBe(DEFAULT_CATCH_ALL_RULE_ID);
    expect(AgentRoleTemplate.safeParse(helmAgentTemplate()).success).toBe(true);
    expect(DEFAULT_MAIN_AGENT_ID).toBe("agt_00000000000000000000000001" as AgentId);
    expect(DEFAULT_CATCH_ALL_RULE_ID).toBe("rule_00000000000000000000000001" as never);
  });
});

describe("matchRoutingRule", () => {
  const slackDm = { source: "slack" as const, channelOrRepo: "D123", summary: "hello" };

  test("an 'all' rule matches every source except internal", () => {
    for (const source of EventSource.options) {
      expect(matchRoutingRule([catchAll], { source, channelOrRepo: "x", summary: "y" })?.id)
        .toBe(source === "internal" ? undefined : DEFAULT_CATCH_ALL_RULE_ID);
    }
  });

  test("internal events require an enabled, matching internal rule even against a higher-priority catch-all", () => {
    const event = { source: "internal" as const, channelOrRepo: "run.failed", summary: "Main failed" };
    const all = rule({ source: "all", priority: 100 });
    const internal = rule({ source: "internal", matchPattern: "run.failed:**" });
    expect(matchRoutingRule([all, internal], event)).toBe(internal);
    expect(matchRoutingRule([all, { ...internal, enabled: false }], event)).toBeUndefined();
    expect(matchRoutingRule([all, { ...internal, matchPattern: "pod.offline:**" }], event)).toBeUndefined();
    expect(matchRoutingRule([internal], slackDm)).toBeUndefined();
  });

  test("a user rule at the default priority (0) beats the seeded catch-all (-100)", () => {
    const user = rule({ name: "user", source: "all" });
    expect(matchRoutingRule([catchAll, user], slackDm)?.name).toBe("user");
    expect(matchRoutingRule([catchAll, rule({ name: "gh", source: "github" })], slackDm)?.name).toBe("catch-all");
  });

  test("at equal priority a source-specific rule beats 'all', regardless of order", () => {
    const all = rule({ name: "all", source: "all" });
    const specific = rule({ name: "specific", source: "slack" });
    expect(matchRoutingRule([all, specific], slackDm)?.name).toBe("specific");
    expect(matchRoutingRule([specific, all], slackDm)?.name).toBe("specific");
    // Higher priority still wins over specificity.
    const loudAll = rule({ name: "loud-all", source: "all", priority: 5 });
    expect(matchRoutingRule([specific, loudAll], slackDm)?.name).toBe("loud-all");
  });

  test("falls through to 'all' when the specific rule's glob does not match; disabled rules never match", () => {
    const support = rule({ name: "support", matchPattern: "#support:**" });
    expect(matchRoutingRule([support, catchAll], slackDm)?.name).toBe("catch-all");
    expect(matchRoutingRule([{ ...catchAll, enabled: false }], slackDm)).toBeUndefined();
  });

  test("routeEvent stays an alias", () => {
    expect(routeEvent).toBe(matchRoutingRule);
  });
});

describe("Canonical Helm agent template", () => {
  test("API default: one Helm agent, Anthropic flagship, standard policy, Helm + integration tools", () => {
    const main = helmAgentTemplate();
    expect(main).toMatchObject({ slug: HELM_AGENT_SLUG, name: "Helm", kind: "permanent", isDefaultPack: false });
    expect(HELM_AGENT_SLUG).toBe("helm");
    expect(main.systemInstructions).toContain("You are Helm");
    expect(main.systemInstructions).not.toMatch(/Orchestrator|Builder|BizOps|Growth/);
    expect(main.modelConfig).toEqual(DEFAULT_FLAGSHIP_MODEL);
    expect(main.allowedTools).toEqual(["helm.*", "memory.*", "mcp.*", "slack.*", "github.*", "browser.*"]);
    // Every registered MCP server works in chat immediately (owner narrows it in Edit Agent).
    expect(main.allowedMcpServers).toEqual([ALL_MCP_SERVERS]);
    expect(ALL_MCP_SERVERS).toBe("*");
    expect(main.policyProfile).toEqual({ name: "standard", defaults: { ...DEFAULT_RISK_VERDICTS }, rules: [] });
  });

  test("ACP model adds harness tool kinds and no forced approval rules (open by default)", () => {
    const main = helmAgentTemplate({ provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "claude-acp" });
    expect(main.allowedTools).toContain("acp.*");
    expect(main.policyProfile.rules).toEqual([]);
  });
});

describe("default MCP access", () => {
  test("\"*\" matches any MCP server id", () => {
    for (const id of ["noscrubs", "linear", "crm_v2", "a-b-c"]) expect(globMatch(ALL_MCP_SERVERS, id)).toBe(true);
  });
});

describe("RPC + stream schemas", () => {
  test("multi-agent management RPCs are gone: only Helm's config get/update remain", () => {
    for (const name of ["agents.set_default", "agents.delete", "agents.create"]) expect(name in RpcMethods).toBe(false);
    expect("agents.list" in RpcMethods).toBe(true);
    expect("agents.upsert" in RpcMethods).toBe(true);
    expect(parseRpcParams("threads.list", { roleId: DEFAULT_MAIN_AGENT_ID })).not.toHaveProperty("roleId");
  });

  test("agents.list keeps defaultRoleId optional (older pods omit it)", () => {
    const out = RpcMethods["agents.list"].output;
    expect(out.parse({ roles: [] })).toEqual({ roles: [] });
    expect(out.parse({ roles: [], defaultRoleId: role })).toEqual({ roles: [], defaultRoleId: role });
  });

  test("agent.default_changed carries an id or null", () => {
    expect(HelmStreamEvent.parse({ type: "agent.default_changed", defaultRoleId: role })).toEqual({ type: "agent.default_changed", defaultRoleId: role });
    expect(HelmStreamEvent.parse({ type: "agent.default_changed", defaultRoleId: null }).type).toBe("agent.default_changed");
  });

  test("routing.rules.upsert accepts source 'all'", () => {
    const parsed = parseRpcParams("routing.rules.upsert", {
      rule: { name: "catch", source: "all", matchPattern: "**", targetRoleId: role, action: "wake_role" },
    });
    expect(parsed.rule.source).toBe("all");
  });
});
