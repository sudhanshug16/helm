import { describe, expect, test } from "bun:test";
import { DictationConfig, DictationConfigPatch, dictationShortcut, mergeDictationConfig } from "../dictation";

describe("DictationConfig Talk to Agent fields", () => {
  test("defaults keep the agent hotkey off, always target Helm, and stay fire-and-forget", () => {
    const config = DictationConfig.parse({});
    expect(config.agentShortcut).toBe("");
    // Helm is the one agent: a legacy per-agent voice target is dropped.
    expect("agentRoleId" in DictationConfig.parse({ agentRoleId: "agt_builder" })).toBe(false);
    expect(config.agentOpenOnSend).toBe(false);
    // Existing dictation defaults are untouched.
    // Not chosen yet: the Helm app's own system decides, whatever helmd or the page runs on.
    expect(config.shortcut).toBeUndefined();
    expect([dictationShortcut(config, "darwin"), dictationShortcut(config, "linux"), dictationShortcut(config, "win32")]).toEqual(["RightOption", "Alt+Space", "Alt+Space"]);
    expect(dictationShortcut({ shortcut: "Alt+D" }, "darwin")).toBe("Alt+D");
    // Saving something else doesn't choose one.
    expect(mergeDictationConfig(config, { polish: false }).shortcut).toBeUndefined();
    expect(config.autoPaste).toBe(true);
  });

  test("mergeDictationConfig clears with null and keeps with undefined", () => {
    const base = DictationConfig.parse({ model: "m1", language: "en", polishPrompt: "p", dictionary: ["Helm"] });
    const next = mergeDictationConfig(base, { model: null, language: undefined, polishPrompt: null, dictionary: [] });
    expect(next.model).toBeUndefined();
    expect(next.polishPrompt).toBeUndefined();
    expect(next.language).toBe("en");
    expect(next.dictionary).toEqual([]);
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
