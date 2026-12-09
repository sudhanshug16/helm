import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { slugifyAgentHandle, trySplitArgs } from "../components/AgentForm";

const read = (rel: string) => readFileSync(join(import.meta.dir, "..", rel), "utf8");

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

describe("Pass 3 keyboard accessibility & validation polish", () => {
  test("ProjectPicker row actions stay reachable on keyboard focus", () => {
    const source = read("components/ProjectPicker.tsx");
    expect(source).toContain("group-focus-within:opacity-100");
    expect(source).toContain("group-focus-within:pointer-events-auto");
  });

  test("ConnectorForm supports secret reveal and live raw JSON validation", () => {
    const source = read("components/ConnectorForm.tsx");
    expect(source).toContain("rawJsonError");
    expect(source).toContain("EyeOff");
    expect(source).toContain("disabled={action.busy || !!rawJsonError}");
  });

  test("SecretsPanel explains invalid secret names inline", () => {
    const source = read("views/SystemIntegrations.tsx");
    expect(source).toContain("Secret names can use letters, numbers, _, ., /, and - (no spaces).");
  });

  test("SettingsView hover-dimmed actions become full opacity on keyboard focus", () => {
    const source = read("views/SettingsView.tsx");
    expect(source).toContain("opacity-50 group-hover:opacity-100 focus-visible:opacity-100");
    expect(source).toContain("opacity-60 group-hover:opacity-100 focus-visible:opacity-100");
  });

  test("ConnectPodScreen and AddPodModal provide token reveal toggles", () => {
    expect(read("components/ConnectPodScreen.tsx")).toContain("Show pairing token");
    expect(read("components/AddPodModal.tsx")).toContain("Show mesh token");
  });
});
