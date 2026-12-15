import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { impactTierFor, toolJsonSchema, type HelmTool } from "../agents/tool-registry";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const tool = (over: Partial<HelmTool<any>>): HelmTool<any> => ({
  name: "x_tool",
  title: "X",
  description: "X",
  input: z.object({}),
  policyName: "x.tool",
  run: async () => ({}),
  ...over,
});

describe("impactTierFor", () => {
  test("read-only and read-risk tools are normal", () => {
    expect(impactTierFor(tool({ name: "helm_task_list", policyName: "helm.task.list", readOnly: true, riskClass: "read" }))).toBe("normal");
    expect(impactTierFor(tool({ name: "helm_delete_preview", policyName: "helm.delete.preview", readOnly: true }))).toBe("normal");
    expect(impactTierFor(tool({ name: "slack_read", policyName: "slack.read", riskClass: "read" }))).toBe("normal");
  });

  test("ordinary writes, including sends that stay inside Helm, are normal", () => {
    expect(impactTierFor(tool({ name: "helm_task_create", policyName: "helm.task.create", riskClass: "low_write" }))).toBe("normal");
    expect(impactTierFor(tool({ name: "helm_thread_send", policyName: "helm.thread.send", riskClass: "low_write" }))).toBe("normal");
    expect(impactTierFor(tool({ name: "helm_task_post_result", policyName: "helm.task.post_result" }))).toBe("normal");
  });

  test("external sends are high_external (risk class or integration name)", () => {
    expect(impactTierFor(tool({ name: "slack_post_message", policyName: "slack.post_message", riskClass: "external_comms" }))).toBe("high_external");
    expect(impactTierFor(tool({ name: "github_merge", policyName: "github.merge_pr", riskClass: "code_merge" }))).toBe("high_external");
    expect(impactTierFor(tool({ name: "gmail_send", policyName: "gmail.send", riskClass: "low_write" }))).toBe("high_external");
  });

  test("destructive or credential-touching tools are high_destructive", () => {
    expect(impactTierFor(tool({ name: "helm_automation_delete", policyName: "helm.automation.delete", riskClass: "low_write" }))).toBe("high_destructive");
    expect(impactTierFor(tool({ name: "drive_purge", policyName: "drive.purge" }))).toBe("high_destructive");
    expect(impactTierFor(tool({ name: "helm_secret_set", policyName: "helm.secret.set", riskClass: "payments_auth_secrets" }))).toBe("high_destructive");
  });

  test("an explicit impactTier wins; dynamic risk / policy names are evaluated on the input", () => {
    expect(impactTierFor(tool({ name: "helm_task_create", impactTier: "high_external" }))).toBe("high_external");
    const dyn = tool({
      name: "mcp_call",
      policyName: (i: { tool: string }) => `mcp.${i.tool}`,
      policyProbe: "mcp.call",
      riskClass: (i: { tool: string }) => (i.tool.startsWith("get_") ? "read" : "low_write"),
    });
    expect(impactTierFor(dyn, { tool: "get_rows" })).toBe("normal");
    expect(impactTierFor(dyn, { tool: "delete_rows" })).toBe("high_destructive");
    expect(impactTierFor(dyn, { tool: "send_invoice" })).toBe("high_external");
    expect(impactTierFor(dyn)).toBe("normal");
  });

  test("impactTier never reaches tool schemas or descriptions sent to models", () => {
    const t = tool({ impactTier: "high_destructive", description: "Does a thing." });
    expect(JSON.stringify(toolJsonSchema(t))).not.toContain("impact");
    expect(t.description).not.toContain("impact");
  });
});

describe("impactTierFor over the registered tool surface", () => {
  let t: TestDaemon;
  beforeAll(async () => {
    t = await startDaemon();
  });
  afterAll(async () => {
    await t?.stop();
    cleanupDirs();
  });

  test("real tools classify sensibly", () => {
    const tier = (name: string) => {
      const found = t.daemon.tools.get(name);
      if (!found) throw new Error(`missing tool ${name}`);
      return impactTierFor(found);
    };
    expect(tier("helm_task_create")).toBe("normal");
    expect(tier("helm_thread_send")).toBe("normal");
    expect(tier("slack_post_message")).toBe("high_external");
    expect(tier("helm_automation_delete")).toBe("high_destructive");
    // Every read-only tool is normal.
    for (const x of t.daemon.tools.list().filter((x) => x.readOnly)) expect(impactTierFor(x)).toBe("normal");
  });
});
