import { afterAll, describe, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID } from "@helm/protocol";
import { cleanupDirs, OWNER_TOKEN, startDaemon, until, type TestDaemon } from "./helpers";

afterAll(cleanupDirs);

const ago = (sec: number) => new Date(Date.now() - sec * 1000).toISOString();

async function seed(t: TestDaemon) {
  return t.rpc("activity.record", {
    entries: [
      { id: "v-slack", ts: ago(600), kind: "web_app", section: "app", title: "#ops", appId: "app_slack", appName: "Slack", tabId: 3, url: "https://app.slack.com/client/T1/C1" },
      { id: "v-task", ts: ago(300), kind: "task", section: "board", title: "Fix refund webhook", subtitle: "T-12", entityId: "task_01" },
      { id: "v-thread", ts: ago(120), kind: "thread", section: "agents", title: "Deploy plan", subtitle: "@builder", entityId: "thr_01" },
      { id: "v-automation", ts: ago(60), kind: "app", section: "apps", title: "Refund lookup", entityId: "refund-lookup" },
      {
        id: "v-admin", ts: ago(15), kind: "web_app", section: "app", title: "Order #4821", appId: "app_admin", appName: "Admin", tabId: 7,
        url: "https://manage.example.com/admin/orders/4821?token=secret-value&tab=refunds",
      },
    ],
    current: {
      capturedAt: ago(5), helmFocused: true, section: "app", appId: "app_admin", appName: "Admin", tabId: 7,
      url: "https://manage.example.com/admin/orders/4821?access_token=xyz", title: "Order #4821",
    },
  });
}

describe("activity RPCs", () => {
  test("record → list → clear round-trip with sanitization and dwell coalescing", async () => {
    const t = await startDaemon();
    try {
      expect(await seed(t)).toEqual({ ok: true, recorded: 5 });
      // Dwell update for the same visit lands on the same row.
      await t.rpc("activity.record", { entries: [{ id: "v-task", ts: ago(300), kind: "task", section: "board", title: "Fix refund webhook", entityId: "task_01", dwellMs: 90_000 }] });

      const all = await t.rpc("activity.list", {});
      expect(all.entries.map((e: { id: string }) => e.id)).toEqual(["v-admin", "v-automation", "v-thread", "v-task", "v-slack"]);
      expect(all.entries[0].url).toBe("https://manage.example.com/admin/orders/4821?tab=refunds");
      expect(all.entries.find((e: { id: string }) => e.id === "v-task").dwellMs).toBe(90_000);
      expect(all.current).toMatchObject({ appName: "Admin", tabId: 7, url: "https://manage.example.com/admin/orders/4821" });
      expect(JSON.stringify(all)).not.toContain("secret-value");

      expect((await t.rpc("activity.list", { kind: "web" })).entries.map((e: { kind: string }) => e.kind)).toEqual(["web_app", "web_app"]);
      expect((await t.rpc("activity.list", { kind: "helm", limit: 2 })).entries.map((e: { kind: string }) => e.kind)).toEqual(["app", "thread"]);

      const bad = await t.rpcRaw("activity.record", { entries: [{ ts: "nope", kind: "web_app", section: "app", title: "x" }] });
      expect(bad.body).toMatchObject({ ok: false, error: { code: "bad_request" } });

      expect(await t.rpc("activity.clear", {})).toEqual({ ok: true, cleared: 5 });
      expect(await t.rpc("activity.list", {})).toEqual({ entries: [] });
    } finally {
      await t.stop();
    }
  });
});

describe("helm_user_activity tool", () => {
  test("is a read-only helm.* tool agents can call without approval", async () => {
    const t = await startDaemon();
    try {
      const tool = t.daemon.tools.get("helm_user_activity");
      expect(tool).toMatchObject({ readOnly: true, riskClass: "read", policyName: "helm.activity.read" });
      expect(tool!.description).toContain("not just web pages");
      const main = t.daemon.core.getRole(DEFAULT_MAIN_AGENT_ID)!;
      expect(t.daemon.tools.forRole(main).map((x) => x.name)).toContain("helm_user_activity");
      const listed = await t.rpc("tools.list", {});
      expect(listed.tools.find((x: { name: string }) => x.name === "helm_user_activity")).toMatchObject({ readOnly: true });

      await seed(t);
      const asAgent = await t.rpc("tools.call", { name: "helm_user_activity", arguments: {}, asRole: DEFAULT_MAIN_AGENT_ID });
      expect(asAgent.status).toBe("ok");
      expect(t.daemon.core.listDecisions({}).items).toHaveLength(0);
      const out = asAgent.output;
      expect(out.current).toMatchObject({ appName: "Admin", tabId: 7, helmFocused: true });
      expect(out.current.agoSec).toBeGreaterThanOrEqual(4);
      expect(out.entries).toHaveLength(5);
      expect(out.entries[0]).toMatchObject({ id: "v-admin", tabId: 7, label: 'Admin — "Order #4821"', url: "https://manage.example.com/admin/orders/4821?tab=refunds" });
      expect(out.entries[0].agoSec).toBeGreaterThanOrEqual(14);
      expect(out.entries[0].agoSec).toBeLessThan(30);
      expect(out.entries.find((e: { id: string }) => e.id === "v-thread")).toMatchObject({ entityId: "thr_01", label: 'Agent thread "Deploy plan" with @builder' });
    } finally {
      await t.stop();
    }
  });

  test("filters by kind, sinceMinutes, query, and limit", async () => {
    const t = await startDaemon();
    try {
      await seed(t);
      const call = async (args: Record<string, unknown>) => {
        const res = await t.rpc("tools.call", { name: "helm_user_activity", arguments: args });
        expect(res.status).toBe("ok");
        return res.output.entries.map((e: { id: string }) => e.id);
      };
      expect(await call({ kind: "web" })).toEqual(["v-admin", "v-slack"]);
      expect(await call({ kind: "helm" })).toEqual(["v-automation", "v-thread", "v-task"]);
      expect(await call({ kind: "task" })).toEqual(["v-task"]);
      expect(await call({ sinceMinutes: 3 })).toEqual(["v-admin", "v-automation", "v-thread"]);
      expect(await call({ query: "refund" })).toEqual(["v-admin", "v-automation", "v-task"]);
      expect(await call({ query: "slack.com" })).toEqual(["v-slack"]);
      expect(await call({ limit: 1 })).toEqual(["v-admin"]);
      const tooMany = await t.rpc("tools.call", { name: "helm_user_activity", arguments: { limit: 500 } });
      expect(tooMany.status).toBe("error");
    } finally {
      await t.stop();
    }
  });

  test("explains an empty history", async () => {
    const t = await startDaemon();
    try {
      const res = await t.rpc("tools.call", { name: "helm_user_activity", arguments: {} });
      expect(res.output).toMatchObject({ entries: [], note: expect.stringContaining("No activity recorded") });
      expect(res.output.current).toBeUndefined();
    } finally {
      await t.stop();
    }
  });

  test("agents see the tool over MCP and in their prompt", async () => {
    const t = await startDaemon();
    try {
      const role = t.daemon.core.getRole(DEFAULT_MAIN_AGENT_ID)!;
      const res = await fetch(`${t.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${OWNER_TOKEN}`, "x-helm-role": role.slug },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const { result } = await res.json() as { result: { tools: { name: string }[] } };
      expect(result.tools.map((x) => x.name)).toContain("helm_user_activity");

      const thread = t.daemon.core.createThread({ roleId: role.id });
      const index = t.llm.requests.length;
      await t.rpc("run.dispatch", { threadId: thread.id, content: "What am I looking at?" });
      const request = await until(() => t.llm.requests[index]);
      expect(request.system).toContain("call helm_user_activity");
      expect(request.tools?.map((x) => x.name)).toContain("helm_user_activity");
    } finally {
      await t.stop();
    }
  });
});
