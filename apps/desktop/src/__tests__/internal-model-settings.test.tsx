import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_INTERNAL_MODEL, InternalModelConfigPatch } from "@helm/protocol";
import { InternalModelForm, internalModelSummary, switchInternalMode, toInternalPatch } from "../views/InternalModelSettings";
import { SETTINGS_DIRECTORY } from "../lib/palette-search";

describe("internal model settings", () => {
  test("default is Codex gpt-6-luna", () => {
    expect(internalModelSummary(DEFAULT_INTERNAL_MODEL)).toBe("Codex · gpt-6-luna");
  });

  test("switching modes resets the model to the mode's default", () => {
    const acp = switchInternalMode(DEFAULT_INTERNAL_MODEL, "acp");
    expect(acp).toMatchObject({ mode: "acp", model: "default", acpPreset: "claude-acp" });
    expect(internalModelSummary(acp)).toBe("Claude Code (ACP)");
    const cloud = switchInternalMode(acp, "cloud");
    expect(cloud).toMatchObject({ mode: "cloud", provider: "openai", model: "gpt-6-luna" });
    expect(internalModelSummary({ ...cloud, provider: "anthropic", model: "claude-haiku-5-5" })).toBe("Anthropic · claude-haiku-5-5");
    expect(switchInternalMode(cloud, "codex")).toMatchObject({ mode: "codex", model: "gpt-6-luna" });
  });

  test("the save patch clears fields that do not apply to the mode and parses", () => {
    const cloud = { ...switchInternalMode(DEFAULT_INTERNAL_MODEL, "cloud"), apiKeyEnvOrRef: "secret:openai_api_key", acpPreset: "claude-acp" as const };
    const patch = toInternalPatch(cloud);
    expect(patch).toMatchObject({ mode: "cloud", provider: "openai", apiKeyEnvOrRef: "secret:openai_api_key", acpPreset: null, acpCommand: null });
    expect(InternalModelConfigPatch.safeParse(patch).success).toBe(true);
    const codex = toInternalPatch({ ...cloud, mode: "codex", model: "gpt-6-luna" });
    expect(codex).toMatchObject({ provider: null, apiKeyEnvOrRef: null, baseUrl: null });
  });

  test("form renders the three backends and warns when the configured one is not available", () => {
    const html = renderToStaticMarkup(<InternalModelForm config={DEFAULT_INTERNAL_MODEL} available={{ codex: false, acp: false, cloud: true }} effective="cloud" />);
    expect(html).toContain("Internal model");
    expect(html).toContain("Codex");
    expect(html).toContain("ACP harness");
    expect(html).toContain("Cloud API");
    expect(html).toContain("Helm currently uses Cloud API");
  });

  test("the palette finds it under Harnesses & Runs", () => {
    expect(SETTINGS_DIRECTORY.find((e) => e.id === "internal-model")?.tab).toBe("harnesses");
  });
});
