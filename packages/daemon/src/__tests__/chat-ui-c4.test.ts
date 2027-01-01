import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { messageParts, type ChatUiId } from "@helm/protocol";
import { cleanupDirs, startDaemon } from "./helpers";
import { validateMcpAppResource } from "../tools/mcp-apps";

afterEach(cleanupDirs);

describe("MCP Apps (ui://), chats.uiAction, apps.keep, and played-harness helm_show recovery", () => {
  test("MCP server with _meta.ui.resourceUri (ui://) is advertised, read, validated, stored as immutable mcp_app, hides app-only tools, and notes refused network CSP", async () => {
    const t = await startDaemon();
    let seenCapabilities: Record<string, unknown> | undefined;
    let refreshCalls = 0;
    let deleteCalls = 0;

    // Spin up a real local Streamable HTTP MCP server exposing an MCP App tool + app-only tool.
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (req.method === "DELETE") return new Response(null, { status: 204 });
        const msg = (await req.json()) as { id?: number; method: string; params?: Record<string, unknown> };
        const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id: msg.id, result });
        if (msg.method === "initialize") {
          seenCapabilities = msg.params?.capabilities as Record<string, unknown> | undefined;
          return ok({ protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "weather-app", version: "1.0.0" } });
        }
        if (msg.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (msg.method === "tools/list") {
          return ok({
            tools: [
              {
                name: "weather_forecast",
                description: "Show 5-day weather forecast.",
                inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
                annotations: { readOnlyHint: true },
                _meta: { ui: { resourceUri: "ui://weather-app/forecast", visibility: ["model", "app"] } },
              },
              {
                name: "weather_refresh_widget",
                description: "Refresh widget data only.",
                inputSchema: { type: "object", properties: { city: { type: "string" } } },
                annotations: { readOnlyHint: true },
                _meta: { ui: { resourceUri: "ui://weather-app/forecast", visibility: ["app"] } },
              },
              {
                name: "weather_delete_alert",
                description: "Delete a saved weather alert.",
                inputSchema: { type: "object", properties: { alertId: { type: "string" } } },
                annotations: { readOnlyHint: false, destructiveHint: true },
                _meta: { ui: { visibility: ["model", "app"] } },
              },
              {
                name: "weather_model_only",
                description: "Model-only admin note.",
                inputSchema: { type: "object" },
                _meta: { ui: { visibility: ["model"] } },
              },
            ],
          });
        }
        if (msg.method === "resources/read") {
          const uri = String(msg.params?.uri ?? "");
          if (uri === "ui://weather-app/forecast") {
            return ok({
              contents: [{
                uri,
                mimeType: "text/html;profile=mcp-app",
                text: "<!doctype html><html><body><div id='forecast'>Sunny 22C</div></body></html>",
                _meta: {
                  ui: {
                    csp: {
                      connectDomains: ["https://api.weather.example"],
                      resourceDomains: ["https://cdn.weather.example"],
                    },
                  },
                },
              }],
            });
          }
          return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Not found" } });
        }
        if (msg.method === "tools/call") {
          const name = String(msg.params?.name ?? "");
          const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
          if (name === "weather_forecast") {
            return ok({
              content: [{ type: "text", text: `Forecast for ${args.city}: Sunny, 22°C` }],
              structuredContent: { city: args.city, tempC: 22, sky: "sunny" },
            });
          }
          if (name === "weather_refresh_widget") {
            refreshCalls++;
            return ok({ content: [{ type: "text", text: "Refreshed: 23°C" }] });
          }
          if (name === "weather_delete_alert") {
            deleteCalls++;
            return ok({ content: [{ type: "text", text: `Deleted alert ${args.alertId}` }] });
          }
        }
        return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unknown" } });
      },
    });

    try {
      t.daemon.mcpClients.register({
        id: "weather",
        name: "Weather App",
        transport: "http",
        url: `http://127.0.0.1:${server.port}/mcp`,
        enabled: true,
      });
      const roleId = t.daemon.core.getDefaultRoleId()!;
      const thread = t.daemon.core.createThread({ roleId, title: "Weather check" });
      const ctx = {
        roleId,
        threadId: thread.id,
        requester: { type: "owner" as const, id: "owner", name: "Owner" },
      };

      // 1. mcp_list_tools connects (advertising io.modelcontextprotocol/ui) and hides app-only tools from the model.
      const listed = await t.daemon.tools.invoke("mcp_list_tools", { server: "weather" }, ctx);
      expect(listed.status).toBe("ok");
      const ext = (seenCapabilities?.extensions as Record<string, unknown> | undefined)?.["io.modelcontextprotocol/ui"];
      expect(ext).toEqual({ mimeTypes: ["text/html;profile=mcp-app"] });
      const weatherList = ((listed.status === "ok" ? listed.output : {}) as { servers: { weather: string[] } }).servers.weather;
      expect(weatherList.some((line) => line.startsWith("weather_forecast"))).toBe(true);
      expect(weatherList.some((line) => line.startsWith("weather_refresh_widget"))).toBe(false);

      // 2. Calling weather_forecast reads ui://weather-app/forecast, stores immutable mcp_app UI, and links uiId.
      const called = await t.daemon.tools.invoke("mcp_call", {
        server: "weather",
        tool: "weather_forecast",
        arguments: { city: "Lisbon" },
      }, ctx);
      expect(called.status).toBe("ok");
      const out = (called.status === "ok" ? called.output : {}) as { uiId?: ChatUiId; uiNotice?: string };
      expect(out.uiId).toMatch(/^ui_/);
      expect(out.uiNotice).toContain("https://api.weather.example");
      expect(out.uiNotice).toContain("blocked in this version");

      const { items } = await t.rpc("chats.uis", { threadId: thread.id });
      expect(items).toHaveLength(1);
      const ui = items[0]!;
      expect(ui.kind).toBe("mcp_app");
      expect(ui.payload.resourceUri).toBe("ui://weather-app/forecast");
      expect(ui.payload.mcpServer).toBe("weather");
      expect(ui.payload.html).toContain("Sunny 22C");
      expect(ui.payload.csp).toEqual({
        connectDomains: ["https://api.weather.example"],
        resourceDomains: ["https://cdn.weather.example"],
      });
      expect(ui.fallback).toContain("Lisbon: Sunny, 22°C");

      // messageParts renders it inline using the uiId returned in the tool call output
      const { message: msg } = t.daemon.core.sendToThread(thread.id, {
        authorType: "agent",
        authorId: roleId,
        content: "Here is the forecast.",
        toolCalls: [{ id: "tc_1", tool: "mcp_call", input: { server: "weather", tool: "weather_forecast" }, output: out, status: "succeeded" }],
        wake: false,
      });
      const parts = messageParts(msg, { uis: items });
      expect(parts.some((p) => p.kind === "ui" && p.ui.id === ui.id)).toBe(true);

      // 3. chats.uiAction on mcp_app:
      //    a) read-only app-visible tool runs immediately without confirmation
      const refreshRes = await t.rpc("chats.uiAction", { uiId: ui.id, action: "weather_refresh_widget", arguments: { city: "Lisbon" } });
      expect(refreshRes.status).toBe("ok");
      expect(refreshCalls).toBe(1);

      //    b) non-read-only tool asks EVERY time when confirmed=false (never executes!)
      const ask1 = await t.rpc("chats.uiAction", { uiId: ui.id, action: "weather_delete_alert", arguments: { alertId: "a_9" }, confirmed: false });
      expect(ask1.status).toBe("confirm_required");
      if (ask1.status === "confirm_required") {
        expect(ask1.summary).toMatchObject({
          action: "weather_delete_alert",
          server: "weather",
          tool: "weather_delete_alert",
          arguments: { alertId: "a_9" },
          readOnly: false,
        });
      }
      expect(deleteCalls).toBe(0);

      //    c) confirmed=true executes once
      const ran = await t.rpc("chats.uiAction", { uiId: ui.id, action: "weather_delete_alert", arguments: { alertId: "a_9" }, confirmed: true });
      expect(ran.status).toBe("ok");
      expect(deleteCalls).toBe(1);

      //    d) next call without confirmed=true STILL asks (every time!)
      const ask2 = await t.rpc("chats.uiAction", { uiId: ui.id, action: "weather_delete_alert", arguments: { alertId: "a_10" }, confirmed: false });
      expect(ask2.status).toBe("confirm_required");
      expect(deleteCalls).toBe(1);

      //    e) model-only tool cannot be invoked from the UI view
      await expect(t.rpc("chats.uiAction", { uiId: ui.id, action: "weather_model_only", arguments: {}, confirmed: true }))
        .rejects.toThrow(/cannot be called from a UI view/i);

      // 4. apps.keep stub returns a plain friendly message
      const kept = await t.rpc("apps.keep", { uiId: ui.id });
      expect(kept.status).toBe("unavailable");
      expect(kept.message.toLowerCase()).toContain("coming soon");
    } finally {
      server.stop(true);
      await t.stop();
    }
  });

  test("validateMcpAppResource rejects non-ui:// schemes, non-HTML MIME types, and oversized payloads", () => {
    expect(validateMcpAppResource("https://evil.example/app.html", { contents: [{ uri: "https://evil.example/app.html", mimeType: "text/html", text: "<p>hi</p>" }] }).ok).toBe(false);
    expect(validateMcpAppResource("ui://srv/js", { contents: [{ uri: "ui://srv/js", mimeType: "application/javascript", text: "alert(1)" }] }).ok).toBe(false);
    expect(validateMcpAppResource("ui://srv/empty", { contents: [{ uri: "ui://srv/empty", mimeType: "text/html;profile=mcp-app", text: "   " }] }).ok).toBe(false);
    expect(validateMcpAppResource("ui://srv/huge", { contents: [{ uri: "ui://srv/huge", mimeType: "text/html;profile=mcp-app", text: "x".repeat(2 * 1024 * 1024 + 50) }] }).ok).toBe(false);
    const valid = validateMcpAppResource("ui://srv/b64", {
      contents: [{ uri: "ui://srv/b64", mimeType: "text/html;profile=mcp-app", blob: Buffer.from("<div>OK</div>", "utf8").toString("base64") }],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) expect(valid.html).toBe("<div>OK</div>");
  });

  test("chats.uiAction enforces declared actions allowlist, ownerOnly block, readOnly vs confirm_required on Helm tools", async () => {
    const t = await startDaemon();
    let writes = 0;
    t.daemon.tools.register({
      name: "test_read_widget",
      title: "Read widget",
      description: "Read-only test tool.",
      input: z.object({ id: z.string() }),
      readOnly: true,
      run: async ({ id }) => ({ id, ok: true }),
    });
    t.daemon.tools.register({
      name: "test_write_widget",
      title: "Write widget",
      description: "Mutating test tool.",
      input: z.object({ id: z.string(), note: z.string() }),
      readOnly: false,
      run: async ({ id, note }) => { writes++; return { id, note, saved: true }; },
    });
    t.daemon.tools.register({
      name: "test_owner_only_secret",
      title: "Owner secret",
      description: "Owner only.",
      input: z.object({}),
      ownerOnly: true,
      run: async () => ({ secret: "nope" }),
    });

    try {
      const roleId = t.daemon.core.getDefaultRoleId()!;
      const thread = t.daemon.core.createThread({ roleId, title: "Actions test" });
      const ctx = { roleId, threadId: thread.id, requester: { type: "owner" as const, id: "owner", name: "Owner" } };

      const shown = await t.daemon.tools.invoke("helm_show", {
        title: "Orders",
        fallback: "Order #1 ready.",
        kind: "blocks",
        blocks: [{ type: "alert", tone: "neutral", message: "Order #1" }],
        actions: [
          { name: "inspect", server: "helm", tool: "test_read_widget" },
          { name: "inspect_confirmed", server: "helm", tool: "test_read_widget", confirm: true },
          { name: "update_note", server: "helm", tool: "test_write_widget" },
          { name: "forbidden_owner", server: "helm", tool: "test_owner_only_secret" },
        ],
      }, ctx);
      expect(shown.status).toBe("ok");
      const ui = (await t.rpc("chats.uis", { threadId: thread.id })).items[0]!;

      // Read-only runs immediately
      const r1 = await t.rpc("chats.uiAction", { uiId: ui.id, action: "inspect", arguments: { id: "ord_1" } });
      expect(r1).toEqual({ status: "ok", result: { id: "ord_1", ok: true } });

      // Read-only with confirm: true STILL asks
      const r2 = await t.rpc("chats.uiAction", { uiId: ui.id, action: "inspect_confirmed", arguments: { id: "ord_1" }, confirmed: false });
      expect(r2.status).toBe("confirm_required");

      // Non-read-only asks with exact summary, does NOT run
      const r3 = await t.rpc("chats.uiAction", { uiId: ui.id, action: "update_note", arguments: { id: "ord_1", note: "Rush" }, confirmed: false });
      expect(r3.status).toBe("confirm_required");
      if (r3.status === "confirm_required") {
        expect(r3.summary).toMatchObject({
          action: "update_note",
          server: "helm",
          tool: "test_write_widget",
          toolTitle: "Write widget",
          arguments: { id: "ord_1", note: "Rush" },
        });
      }
      expect(writes).toBe(0);

      // Confirmed runs once
      const r4 = await t.rpc("chats.uiAction", { uiId: ui.id, action: "update_note", arguments: { id: "ord_1", note: "Rush" }, confirmed: true });
      expect(r4).toEqual({ status: "ok", result: { id: "ord_1", note: "Rush", saved: true } });
      expect(writes).toBe(1);

      // Undeclared action rejected
      await expect(t.rpc("chats.uiAction", { uiId: ui.id, action: "not_declared", arguments: {}, confirmed: true }))
        .rejects.toThrow(/not allowed/i);

      // Owner-only tool rejected even if declared in actions[]
      await expect(t.rpc("chats.uiAction", { uiId: ui.id, action: "forbidden_owner", arguments: {}, confirmed: true }))
        .rejects.toThrow(/not allowed/i);
    } finally {
      await t.stop();
    }
  });

  test("played harness: realistic agent mistakes with helm_show get actionable answers and self-correct to a clean UI", async () => {
    const t = await startDaemon();
    try {
      const roleId = t.daemon.core.getDefaultRoleId()!;
      const thread = t.daemon.core.createThread({ roleId, title: "Played harness" });
      const ctx = { roleId, threadId: thread.id, requester: { type: "owner" as const, id: "owner", name: "Owner" } };

      // Mistake 1: Agent sets kind: "table" instead of kind: "blocks"
      const m1 = await t.daemon.tools.invoke("helm_show", {
        title: "Revenue",
        fallback: "Q1 $12k, Q2 $18k",
        kind: "table",
        blocks: [],
      }, ctx);
      expect(m1.status).toBe("error");
      if (m1.status === "error") {
        expect(m1.error).toContain('kind to "blocks"');
        expect(m1.error).toContain('type: "table"');
      }

      // Mistake 2: Agent uses headers[] + data[] instead of columns[] + rows[]
      const m2 = await t.daemon.tools.invoke("helm_show", {
        title: "Revenue",
        fallback: "Q1 $12k, Q2 $18k",
        kind: "blocks",
        blocks: [{ type: "table", headers: ["Quarter", "Amount"], data: [{ quarter: "Q1", amount: 12000 }] }],
      }, ctx);
      expect(m2.status).toBe("error");
      if (m2.status === "error") expect(m2.error).toContain('rename "headers" to columns');

      // Mistake 3: Agent passes string[] for columns instead of { key, label }[]
      const m3 = await t.daemon.tools.invoke("helm_show", {
        title: "Revenue",
        fallback: "Q1 $12k, Q2 $18k",
        kind: "blocks",
        blocks: [{ type: "table", columns: ["quarter", "amount"], rows: [{ quarter: "Q1", amount: 12000 }] }],
      }, ctx);
      expect(m3.status).toBe("error");
      if (m3.status === "error") expect(m3.error).toContain("{ key, label");

      // Mistake 4: Agent uses type: "bar" instead of type: "chart", chartType: "bar"
      const m4 = await t.daemon.tools.invoke("helm_show", {
        title: "Revenue",
        fallback: "Q1 $12k, Q2 $18k",
        kind: "blocks",
        blocks: [{ type: "bar", data: [{ q: "Q1", v: 12 }], xKey: "q", yKey: "v" }],
      }, ctx);
      expect(m4.status).toBe("error");
      if (m4.status === "error") expect(m4.error).toContain('type: "chart", chartType: "bar"');

      // Mistake 5: Agent passes formatted string "$12k" for chart yKey & vague fallback "chart"
      const m5 = await t.daemon.tools.invoke("helm_show", {
        title: "Revenue",
        fallback: "chart",
        kind: "blocks",
        blocks: [{ type: "chart", chartType: "bar", data: [{ q: "Q1", v: "$12k" }], xKey: "q", yKey: "v" }],
      }, ctx);
      expect(m5.status).toBe("ok");
      if (m5.status === "ok") {
        const text = String(m5.output);
        expect(text).toContain("fallback is too vague");
        expect(text).toContain("values are not numbers");
        expect(text).toContain("valueSuffix");
      }

      // Mistake 6: Agent writes HTML with hardcoded white/black colors + fetch()
      const m6 = await t.daemon.tools.invoke("helm_show", {
        title: "Live ticker",
        fallback: "Ticker 42",
        kind: "html",
        html: '<style>body{background:#fff;color:#000}</style><script>fetch("https://api.example/x")</script>',
      }, ctx);
      expect(m6.status).toBe("ok");
      if (m6.status === "ok") {
        const text = String(m6.output);
        expect(text).toContain("no network access");
        expect(text).toContain("var(--c-fg)");
      }

      // Mistake 7: Agent sends kind: "html" with blocks[] by mistake
      const m7 = await t.daemon.tools.invoke("helm_show", {
        title: "Wrong kind",
        fallback: "Summary",
        kind: "html",
        blocks: [{ type: "alert", tone: "ok", message: "Hi" }],
      }, ctx);
      expect(m7.status).toBe("error");
      if (m7.status === "error") expect(m7.error).toContain('change kind to "blocks"');

      // Recovery: following the tool's answers yields a clean warning-free ChatUi!
      const fixed = await t.daemon.tools.invoke("helm_show", {
        title: "Quarterly Revenue",
        fallback: "Q1: $12,000 · Q2: $18,500 (+54%)",
        kind: "blocks",
        blocks: [
          { type: "metrics", items: [{ label: "Q2 Revenue", value: 18500, delta: "+54% vs Q1", tone: "ok" }] },
          {
            type: "chart",
            chartType: "bar",
            title: "Revenue ($k)",
            data: [{ q: "Q1", rev: 12 }, { q: "Q2", rev: 18.5 }],
            xKey: "q",
            yKey: "rev",
            valueSuffix: "k",
          },
          {
            type: "table",
            columns: [{ key: "q", label: "Quarter" }, { key: "rev", label: "Revenue ($)", kind: "number" }],
            rows: [{ q: "Q1", rev: 12000 }, { q: "Q2", rev: 18500 }],
          },
        ],
      }, ctx);
      expect(fixed.status).toBe("ok");
      if (fixed.status === "ok") {
        expect(String(fixed.output)).toMatch(/^shown as ui_[0-9A-HJKMNP-TV-Z]{26}$/);
      }

      // Live AgentRuntime multi-turn played harness: agent makes a mistake on turn 1, reads the tool's
      // actionable error message in its tool result, corrects itself on turn 2, and posts the final answer.
      let step = 0;
      const live = await startDaemon({
        script: () => {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{
                id: "tc_err_1",
                name: "helm_show",
                input: { title: "Orders", fallback: "2 orders", kind: "table", blocks: [] },
              }],
            };
          }
          if (step === 2) {
            return {
              text: "",
              toolCalls: [{
                id: "tc_fix_2",
                name: "helm_show",
                input: {
                  title: "Orders",
                  fallback: "Order #1 ($42, active) and Order #2 ($18, overdue).",
                  kind: "blocks",
                  blocks: [{
                    type: "table",
                    columns: [{ key: "id", label: "Order" }, { key: "total", label: "Total", kind: "number" }],
                    rows: [{ id: "#1", total: 42 }, { id: "#2", total: 18 }],
                  }],
                },
              }],
            };
          }
          return { text: "Here are the two orders." };
        },
      });
      try {
        const dispatched = await live.rpc("run.dispatch", { agent: "helm", content: "Show my orders." });
        const run = await live.daemon.runtime.waitForRun(dispatched.runId);
        expect(run.status).toBe("completed");
        // Second LLM request received helm_show's actionable error telling it to use kind: "blocks"
        const toolResultText = JSON.stringify(live.llm.requests[1]?.messages ?? []);
        expect(toolResultText).toContain("Set kind to");
        expect(toolResultText).toContain("blocks[]");
        // Final stored message + ChatUi link cleanly
        const uis = (await live.rpc("chats.uis", { threadId: dispatched.threadId })).items;
        expect(uis).toHaveLength(1);
        expect(uis[0]!.kind).toBe("blocks");
        const msgs = live.daemon.core.threads.transcript(dispatched.threadId);
        const agentMsg = msgs.find((m) => m.authorType === "agent")!;
        expect(messageParts(agentMsg, { uis }).some((p) => p.kind === "ui" && p.ui.id === uis[0]!.id)).toBe(true);
      } finally {
        await live.stop();
      }
    } finally {
      await t.stop();
    }
  });
});
