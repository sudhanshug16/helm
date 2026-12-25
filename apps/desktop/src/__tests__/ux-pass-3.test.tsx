import { describe, expect, test } from "bun:test";
import { slugifyAgentHandle, trySplitArgs } from "../components/AgentForm";

describe("AgentForm helpers (Pass 3)", () => {
  test("trySplitArgs safely parses valid args and returns an error on unclosed quotes without throwing", () => {
    expect(trySplitArgs(undefined)).toEqual({ args: undefined });
    expect(trySplitArgs("   ")).toEqual({ args: undefined });
    expect(trySplitArgs('--cwd "/Users/me/My App" --acp')).toEqual({ args: ["--cwd", "/Users/me/My App", "--acp"] });
    const bad = trySplitArgs('--cwd "/Users/me');
    expect(bad.args).toBeUndefined();
    expect(bad.error).toContain("Unclosed double quote");
  });

  test("slugifyAgentHandle derives valid lowercase handles from display names", () => {
    expect(slugifyAgentHandle("Research Assistant")).toBe("research-assistant");
    expect(slugifyAgentHandle("  24/7 Ops Bot! ")).toBe("ops-bot");
    expect(slugifyAgentHandle("Sales & Support")).toBe("sales-support");
    expect(slugifyAgentHandle("a".repeat(50)).length).toBeLessThanOrEqual(32);
    expect(slugifyAgentHandle("12345")).toBe("");
  });
});
