import { describe, expect, test } from "bun:test";
import { DictationConfig, DictationConfigPatch, mergeDictationConfig } from "../dictation";

describe("DictationConfig Talk to Agent fields", () => {
  test("defaults keep the agent hotkey off, always target Helm, and stay fire-and-forget", () => {
    const config = DictationConfig.parse({});
    expect(config.agentShortcut).toBe("");
    // Helm is the one agent: a legacy per-agent voice target is dropped.
    expect("agentRoleId" in DictationConfig.parse({ agentRoleId: "agt_builder" })).toBe(false);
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

  test("mergeDictationConfig applies and then preserves agentShortcut and agentOpenOnSend", () => {
    const base = DictationConfig.parse({});
    const set = mergeDictationConfig(base, DictationConfigPatch.parse({
      agentShortcut: " CommandOrControl+Space ",
      agentOpenOnSend: true,
    }));
    expect(set.agentShortcut).toBe("CommandOrControl+Space");
    expect(set.agentOpenOnSend).toBe(true);

    // Unrelated patches keep the agent settings.
    const kept = mergeDictationConfig(set, { shortcut: "RightOption", polish: false });
    expect(kept).toMatchObject({ shortcut: "RightOption", polish: false, agentShortcut: "CommandOrControl+Space", agentOpenOnSend: true });

    // An empty string clears the agent hotkey.
    const cleared = mergeDictationConfig(kept, { agentShortcut: "" });
    expect(cleared.agentShortcut).toBe("");
    expect(cleared.agentOpenOnSend).toBe(true);
  });
});
