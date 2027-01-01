import { describe, expect, test } from "bun:test";
import {
  ACP_DEFAULT_MODEL,
  ALL_MCP_SERVERS,
  AgentRoleTemplate,
  DEFAULT_FLAGSHIP_MODEL,
  DEFAULT_MAIN_AGENT_ID,
  globMatch,
  HelmStreamEvent,
  HELM_AGENT_SLUG,
  helmAgentTemplate,
  newId,
  parseRpcParams,
  RETIRED_INSTRUCTION_HASHES,
  RpcMethods,
  type AgentId,
} from "../index";

const role = newId("agent") as AgentId;

describe("Canonical Helm agent template", () => {
  test("deterministic ids are valid prefixed ids", () => {
    expect(AgentRoleTemplate.safeParse(helmAgentTemplate()).success).toBe(true);
    expect(DEFAULT_MAIN_AGENT_ID).toBe("agt_00000000000000000000000001" as AgentId);
  });

  test("API default: one Helm agent, Anthropic flagship, standard policy, Helm + integration tools", () => {
    const main = helmAgentTemplate();
    expect(main).toMatchObject({ slug: HELM_AGENT_SLUG, name: "Helm", kind: "permanent", isDefaultPack: false });
    expect(HELM_AGENT_SLUG).toBe("helm");
    expect(main.systemInstructions).toContain("You are Helm");
    expect(main.systemInstructions).toContain("helm_schedule_list");
    expect(main.systemInstructions).not.toContain("helm_event_list");
    expect(main.systemInstructions).not.toContain("routing rules");
    expect(RETIRED_INSTRUCTION_HASHES.has("ee392d63f9b1d0d5e8d5fa94406f214150bbfd2106516c619a03b21df3453e6d")).toBe(true);
    expect(main.modelConfig).toEqual(DEFAULT_FLAGSHIP_MODEL);
    expect(main.allowedTools).toEqual(["helm.*", "memory.*", "mcp.*", "slack.*", "github.*", "browser.*"]);
    // Every registered MCP server works in chat immediately (owner narrows it in Edit Agent).
    expect(main.allowedMcpServers).toEqual([ALL_MCP_SERVERS]);
    expect(ALL_MCP_SERVERS).toBe("*");
  });

  test("ACP model adds harness tool kinds", () => {
    const main = helmAgentTemplate({ provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "claude-acp" });
    expect(main.allowedTools).toContain("acp.*");
  });
});

describe("default MCP access", () => {
  test("\"*\" matches any MCP server id", () => {
    for (const id of ["noscrubs", "linear", "crm_v2", "a-b-c"]) expect(globMatch(ALL_MCP_SERVERS, id)).toBe(true);
  });
});

describe("RPC + stream schemas", () => {
  test("threads.list ignores the roleId older clients send", () => {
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
});
