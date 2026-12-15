import { describe, expect, test } from "bun:test";
import {
  DaemonSystemMethods,
  getHubMasterTemplateJsonSchema,
  HubMasterTemplateSchema,
  HubTemplateAgentSchema,
  HubTemplateDictationSchema,
  HubTemplateHarnessSchema,
  HubTemplateMcpSecretSchema,
  HubTemplateMcpServerSchema,
  HubTemplateMemorySchema,
  HubTemplateOnboardingStepSchema,
  HubTemplateRoutingRuleSchema,
  HubTemplateWebAppSchema,
} from "../index";

type Json = Record<string, any>;
const schema = getHubMasterTemplateJsonSchema() as Json;
const at = (path: string[]): Json => path.reduce((s, k) => (k === "[]" ? s.items : s.properties[k]), schema);

/** Every object property under `node`, with its dotted path. */
function walk(node: Json, path: string[] = [], out: [string, Json][] = []): [string, Json][] {
  if (node.properties) for (const [k, v] of Object.entries<Json>(node.properties)) {
    out.push([[...path, k].join("."), v]);
    walk(v, [...path, k], out);
  }
  if (node.items) walk(node.items, [...path, "[]"], out);
  return out;
}

describe("Master Template JSON Schema", () => {
  test("is draft 2020-12 JSON Schema, cached but safe to mutate", () => {
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.type).toBe("object");
    expect(schema.title).toBe("Master Template");
    (getHubMasterTemplateJsonSchema() as Json).title = "mutated";
    expect((getHubMasterTemplateJsonSchema() as Json).title).toBe("Master Template");
    expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
  });

  test("covers every field of the Zod schema, recursively", () => {
    const shapes: [string[], { shape: Record<string, unknown> }][] = [
      [[], HubMasterTemplateSchema],
      [["webApps", "[]"], HubTemplateWebAppSchema],
      [["agents", "[]"], HubTemplateAgentSchema],
      [["routingRules", "[]"], HubTemplateRoutingRuleSchema],
      [["mcpServers", "[]"], HubTemplateMcpServerSchema as unknown as { shape: Record<string, unknown> }],
      [["mcpServers", "[]", "requiredSecrets", "[]"], HubTemplateMcpSecretSchema],
      [["recommendedHarnesses", "[]"], HubTemplateHarnessSchema],
      [["memory"], HubTemplateMemorySchema],
      [["dictation"], HubTemplateDictationSchema],
      [["onboardingSteps", "[]"], HubTemplateOnboardingStepSchema],
    ];
    for (const [path, zod] of shapes) {
      const shape = zod.shape ?? (zod as unknown as { def: { schema?: { shape: Record<string, unknown> } } }).def.schema?.shape;
      expect(Object.keys(at(path).properties).sort()).toEqual(Object.keys(shape ?? {}).sort());
    }
  });

  test("every property carries a title; metadata, defaults and required lists survive", () => {
    const missing = walk(schema).filter(([, v]) => !v.title).map(([p]) => p);
    expect(missing).toEqual([]);
    expect(at(["version"])).toMatchObject({ type: "string", default: "1.0.0", title: "Version" });
    expect(at(["updatedAt"])["x-ui"]).toEqual({ readOnly: true });
    expect(at(["memory"])).toMatchObject({ default: { facts: [], workingBlocks: [] }, title: "Memory", required: ["facts", "workingBlocks"] });
    expect(at(["webApps"])).toMatchObject({ type: "array", default: [], "x-ui": { itemLabel: "Web App", summaryFields: ["name", "url"] } });
    expect(at(["webApps", "[]", "url"])).toMatchObject({ type: "string", format: "uri" });
    expect(at(["agents", "[]"]).required).toEqual(["slug", "name", "systemPrompt"]);
    expect(at(["agents", "[]", "slug"]).pattern).toBe("^[a-z][a-z0-9-]{1,31}$");
    expect(at(["agents", "[]", "systemPrompt"])["x-ui"]).toMatchObject({ widget: "textarea" });
    expect(at(["agents", "[]", "provider"])["x-ui"].suggestions).toEqual(["anthropic", "openai", "gemini", "openrouter", "groq"]);
    expect(at(["routingRules", "[]", "source"])["x-ui"].suggestions).toEqual(["all", "slack", "github", "webhook", "gmail", "linear"]);
    expect(at(["dictation", "defaultProvider"])["x-ui"].suggestions).toEqual(["sarvam", "groq", "openai", "gemini"]);
    expect(at(["dictation", "defaultPolishProvider"])["x-ui"].suggestions).toEqual(["auto", "anthropic", "openai", "gemini", "none"]);
    expect(at(["mcpServers", "[]", "transport"]).enum).toEqual(["http", "stdio"]);
    expect(at(["mcpServers", "[]", "url"])["x-ui"].visibleWhen).toEqual({ field: "transport", equals: "http" });
    expect(at(["mcpServers", "[]", "command"])["x-ui"].visibleWhen).toEqual({ field: "transport", equals: "stdio" });
    expect(at(["mcpServers", "[]", "args"])["x-ui"].visibleWhen).toEqual({ field: "transport", equals: "stdio" });
    expect(at(["mcpServers", "[]", "oauth"])["x-ui"]).toMatchObject({ optionalToggle: "Enable OAuth 2.1", visibleWhen: { field: "transport", equals: "http" } });
    expect(at(["mcpServers", "[]", "requiredSecrets"])["x-ui"].itemLabel).toBe("Secret");
    expect(at(["dictation", "snippets"])["x-ui"]).toMatchObject({ itemLabel: "Snippet", summaryFields: ["trigger", "expansion"] });
    expect(at(["onboardingSteps", "[]", "kind"]).enum).toContain("web_app");
  });

  test("hub.template.export / publish are registered with parseable inputs", () => {
    expect(DaemonSystemMethods["hub.template.export"].input.parse(undefined)).toEqual({});
    expect(DaemonSystemMethods["hub.template.export"].input.parse({ include: { memory: false }, name: "Acme" })).toEqual({ include: { memory: false }, name: "Acme" });
    expect(DaemonSystemMethods["hub.template.publish"].input.parse({ template: {} })).toMatchObject({ template: { version: "1.0.0", webApps: [] } });
    expect(() => DaemonSystemMethods["hub.template.publish"].input.parse({})).toThrow();
  });
});
