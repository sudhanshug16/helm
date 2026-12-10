import { describe, expect, test } from "bun:test";
import { DictationConfig, DictationConfigPatch, mergeDictationConfig } from "../dictation";

describe("DictationConfig Talk to Agent fields", () => {
  test("defaults keep the agent hotkey off, target the default agent, and stay fire-and-forget", () => {
    const config = DictationConfig.parse({});
    expect(config.agentShortcut).toBe("");
    expect(config.agentRoleId).toBe("");
    expect(config.agentOpenOnSend).toBe(false);
    // Existing dictation defaults are untouched.
    expect(config.shortcut).toBe("Alt+Space");
    expect(config.autoPaste).toBe(true);
  });

  test("configs saved before Talk to Agent existed still parse", () => {
    const legacy = DictationConfig.parse({ enabled: true, shortcut: "RightOption", provider: "sarvam", autoPaste: false });
    expect(legacy.shortcut).toBe("RightOption");
    expect(legacy.agentShortcut).toBe("");
    expect(legacy.agentOpenOnSend).toBe(false);
  });

  test("mergeDictationConfig applies and then preserves agentShortcut, agentRoleId and agentOpenOnSend", () => {
    const base = DictationConfig.parse({});
    const set = mergeDictationConfig(base, DictationConfigPatch.parse({
      agentShortcut: " CommandOrControl+Space ",
      agentRoleId: "agt_builder",
      agentOpenOnSend: true,
    }));
    expect(set.agentShortcut).toBe("CommandOrControl+Space");
    expect(set.agentRoleId).toBe("agt_builder");
    expect(set.agentOpenOnSend).toBe(true);

    // Unrelated patches keep the agent settings.
    const kept = mergeDictationConfig(set, { shortcut: "RightOption", polish: false });
    expect(kept).toMatchObject({ shortcut: "RightOption", polish: false, agentShortcut: "CommandOrControl+Space", agentRoleId: "agt_builder", agentOpenOnSend: true });

    // Empty strings clear the agent hotkey / fall back to the default agent.
    const cleared = mergeDictationConfig(kept, { agentShortcut: "", agentRoleId: "" });
    expect(cleared.agentShortcut).toBe("");
    expect(cleared.agentRoleId).toBe("");
    expect(cleared.agentOpenOnSend).toBe(true);
  });
});
