import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { HubConfigSchema, HubMasterTemplateSchema, AutomationManifestSchema, type HubTemplateApplyResult, AutomationSourceSchema, type HubStatus, type IssueReport, type AutomationRunRecord, type AutomationSummary, type AutomationUiRenderResult, type AutomationUiSpec } from "@helm/protocol";
import { BUILDER_ROLE, ORCHESTRATOR_ROLE } from "@helm/protocol/role-fixtures";
import { ConfirmActionModal, AppUiRenderer, TelemetryStrip } from "../components/AppUiRenderer";
import { buildSandboxDocument, createSandboxBridge, AppSandboxFrame, SANDBOX_CSP } from "../components/AppSandboxFrame";
import { IssueFiledNotice, IssueReportModal } from "../components/IssueReportModal";
import { hubAutomationsApi, mcpOAuthApi, type CallSystemFn, type HubAutomationsApi } from "../lib/helm-client";
import { mcpOAuthBadge, McpOAuthControls, parseScopes, pollMcpOAuth, showsMcpOAuth, signInMcpOAuth } from "../components/McpOAuth";
import { IntegrationsSettings, McpAgentAccess, RegisterMcpDialog } from "../views/SystemIntegrations";
import { DEFAULT_MAIN_AGENT_ID, instantiateRole, mainAgentTemplate, McpServerConfig, type AgentRole, type AgentRoleTemplate, type McpOAuthStatus } from "@helm/protocol";
import { AgentForm, McpServerAccessPicker } from "../components/AgentForm";
import {
  agentsWithMcpAccess, grantMcpServerTemplate, grantMcpServerToAgents, revokeMcpServerTemplate, setAllMcpServers, syncMcpServerAgentAccess, toggleMcpServer,
} from "../lib/mcp-access";
import { applyPendingHubOnboarding, HUB_API_KEY_SECRET, normalizeHubUrl, pendingHubOnboarding, saveHubSettings, setPendingHubOnboarding } from "../lib/hub";
import {
  attachmentCandidates, buildIssueInput, dispatchUiAction, filterAutomations, lintAutomationCode, AUTOMATION_TEMPLATES, nPlusOneIssueDraft, pageInfo, rowActionPayload,
  runIssueContext, sortRows, telemetrySummary,
} from "../lib/automations";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import {
  ALL_SNAPSHOT_SECTIONS, bumpTemplateVersion, hubPatch, HubSettings, HubTemplatePanel, HubTemplateSnapshotPanel, mergeSnapshotIntoTemplate, snapshotInclude, templateApplySummary,
  templateCounts, type HubTemplateState,
} from "../views/HubSettings";
import { AutomationsView, runAutomationNow } from "../views/AutomationsView";
import { SETTINGS_TABS } from "../views/SettingsView";
import { resolveSidebarItems } from "../lib/sidebar-order";
import { sections } from "../components/AppShell";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
  setPendingHubOnboarding(undefined);
});

/** Records every system call and answers with `reply`. */
function fakeCallSystem(reply: (method: string, input: unknown) => unknown) {
  const calls: { method: string; input: unknown }[] = [];
  const callSystem = (async (method: string, input: unknown) => {
    calls.push({ method, input });
    return reply(method, input);
  }) as unknown as CallSystemFn;
  return { calls, callSystem };
}

const telemetry = {
  mcpCalls: 14, callsByTool: { "backend/list_records": 1, "backend/get_owner": 12, "slack/post_message": 1 }, sqlCount: 37, rowsReturned: 250,
  nPlusOneWarnings: [{ serverId: "backend", tool: "get_owner", count: 12, source: "client_loop" as const, message: "get_owner called 12× in one run" }],
};

const spec: AutomationUiSpec = {
  title: "Scrubbers",
  blocks: [
    { type: "header", title: "Scrubbers", subtitle: "Live admin", badges: [{ label: "Admin", tone: "accent" }],
      actions: [{ id: "sync", label: "Sync all", action: "sync" }] },
    { type: "metrics", items: [{ label: "Active scrubbers", value: 1284, delta: "+12 today", tone: "ok" }, { label: "Flagged", value: 7, tone: "warn" }] },
    { type: "filters", fields: [
      { name: "q", label: "Search", type: "text", placeholder: "Name or email" },
      { name: "status", label: "Status", type: "select", options: [{ label: "Active", value: "active" }, { label: "Deactivated", value: "deactivated" }] },
      { name: "since", label: "Since", type: "date" },
      { name: "minScore", label: "Min score", type: "number" },
      { name: "flagged", label: "Flagged only", type: "boolean" },
    ] },
    { type: "table", title: "Results", rowIdKey: "id", detailAction: "open",
      columns: [{ key: "id", label: "ID", kind: "mono" }, { key: "name", label: "Name" }, { key: "status", label: "Status", kind: "badge" }, { key: "score", label: "Score", kind: "number" }],
      rows: [{ id: "scr_1", name: "Bea", status: "active", score: 9 }, { id: "scr_2", name: "Ana", status: "deactivated", score: 12 }],
      pagination: { page: 1, pageSize: 2, total: 9 },
      rowActions: [{ id: "deactivate", label: "Deactivate", action: "deactivate", tone: "danger",
        confirm: { title: "Deactivate scrubber?", message: "They lose access immediately.", confirmLabel: "Deactivate now" } }] },
    { type: "chart", title: "Signups", chartType: "bar", xKey: "day", yKey: "count", valueSuffix: "", data: [{ day: "Mon", count: 3 }, { day: "Tue", count: 8 }, { day: "Wed", count: 5 }] },
    { type: "chart", title: "Latency", chartType: "line", xKey: "t", yKey: "ms", valueSuffix: "ms", data: [{ t: "1", ms: 120 }, { t: "2", ms: 90 }] },
    { type: "detail", title: "Scrubber scr_1", fields: [{ label: "Email", value: "bea@example.com", mono: true }, { label: "Verified", value: true }] },
    { type: "form", title: "Invite", action: "invite", fields: [{ name: "email", label: "Email", type: "text", required: true }, { name: "note", label: "Note", type: "textarea" }],
      confirm: { title: "Send invite?", message: "An email goes out now." } },
    { type: "markdown", content: "**Heads up:** data refreshes hourly." },
    { type: "alert", tone: "warn", title: "Backlog", message: "7 scrubbers awaiting review" },
  ],
};

const noop = () => {};
/** The `<input …>` tag with a given name (attribute order is React's business). */
const inputTag = (html: string, name: string) => html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))?.[0] ?? "";

describe("AppUiRenderer", () => {
  test("renders header, metrics, filters, table + pagination, chart, detail, form, markdown, alert, and the telemetry strip", () => {
    const html = renderToStaticMarkup(<AppUiRenderer spec={spec} telemetry={telemetry} durationMs={812} runId="run_1" automationId="scrubbers" automationName="Scrubbers"
      onAction={noop} onParamsChange={noop} />);
    // header + badges + actions
    expect(html).toContain("Scrubbers");
    expect(html).toContain("Admin");
    expect(html).toContain("Sync all");
    // metrics
    expect(html).toContain("Active scrubbers");
    expect(html).toMatch(/1,284|1 284|1\.284/);
    expect(html).toContain("+12 today");
    // filters: every typed input + Apply / Reset
    expect(html).toContain('role="search"');
    expect(html).toContain('name="q"');
    expect(html).toMatch(/<select[^>]*name="status"/);
    expect(html).toMatch(/type="date"[^>]*name="since"|name="since"[^>]*type="date"/);
    expect(html).toMatch(/type="number"[^>]*name="minScore"|name="minScore"[^>]*type="number"/);
    expect(html).toContain("Flagged only");
    expect(html).toContain("Apply");
    expect(html).toContain("Reset");
    // table: columns, badge + mono cells, row action, clickable rows, pagination (zero-based page 1 → "Page 2 of 5")
    expect(html).toContain("Results");
    expect(html).toContain('data-row-id="scr_1"');
    expect(html).toContain("pill-bad");
    expect(html).toContain("font-mono");
    expect(html).toContain("Deactivate");
    expect(html).toContain("cursor-pointer");
    expect(html).toContain("3–4 of 9");
    expect(html).toContain("Page 2 of 5");
    expect(html).toContain('aria-label="Previous page"');
    expect(html).toContain('aria-label="Next page"');
    // charts: dependency-free SVG with axis labels
    expect(html).toContain("<svg");
    expect(html).toContain("<rect");
    expect(html).toContain("Signups");
    expect(html).toContain(">Tue<");
    expect(html).toContain("var(--c-info)");
    expect(html).toContain("Latency");
    // detail / form / markdown / alert
    expect(html).toContain("bea@example.com");
    expect(html).toContain("Yes");
    expect(html).toContain("Invite");
    expect(html).toMatch(/<textarea[^>]*name="note"/);
    expect(html).toContain("<strong>Heads up:</strong>");
    expect(html).toContain("7 scrubbers awaiting review");
    // telemetry footer + N+1
    expect(html).toContain("14 MCP calls · 37 SQL queries · 250 rows · 812ms");
    expect(html).toContain("1 N+1 warning");
    expect(html).toContain("backend/get_owner");
    expect(html).toContain("Flag Issue");
  });

  test("destructive row actions go through a confirm dialog before running", () => {
    const table = spec.blocks.find((block) => block.type === "table")!;
    if (table.type !== "table") throw new Error("table");
    const def = table.rowActions![0]!;
    const row = table.rows[0]!;
    const confirmed: unknown[] = [];
    const ran: unknown[] = [];
    const outcome = dispatchUiAction({ def, payload: rowActionPayload(def, row, table.rowIdKey) }, {
      confirm: (pending) => confirmed.push(pending), run: (action, payload) => ran.push({ action, payload }),
    });
    expect(outcome).toBe("confirm");
    expect(ran).toEqual([]);
    expect(confirmed).toEqual([{ def, payload: { rowId: "scr_1", row } }]);

    const modal = renderToStaticMarkup(<ConfirmActionModal pending={{ def, payload: { rowId: "scr_1" } }} onConfirm={noop} onCancel={noop} />);
    expect(modal).toContain("Deactivate scrubber?");
    expect(modal).toContain("They lose access immediately.");
    expect(modal).toContain("Deactivate now");
    expect(modal).toContain("btn-danger");

    // Actions without a confirm run immediately.
    expect(dispatchUiAction({ def: { label: "Sync", action: "sync" } }, { confirm: () => confirmed.push("x"), run: (action) => ran.push(action) })).toBe("run");
    expect(ran).toEqual(["sync"]);
  });

  test("table helpers sort client-side and page safely", () => {
    const rows = [{ n: "b", v: 10 }, { n: "a", v: 2 }, { n: "c", v: null }, { n: "d", v: 33 }];
    expect(sortRows(rows, "v", "asc").map((row) => row.n)).toEqual(["a", "b", "d", "c"]);
    expect(sortRows(rows, "v", "desc").map((row) => row.n)).toEqual(["d", "b", "a", "c"]);
    expect(sortRows(rows, "n", "desc").map((row) => row.n)).toEqual(["d", "c", "b", "a"]);
    expect(pageInfo({ page: 0, pageSize: 25, total: 0 })).toMatchObject({ from: 0, to: 0, pages: 1, hasPrev: false, hasNext: false });
    expect(pageInfo({ page: 3, pageSize: 25, total: 80 })).toMatchObject({ page: 3, from: 76, to: 80, pages: 4, hasNext: false });
  });

  test("N+1 strip turns red for hot loops and Flag Issue is prefilled with automation / run / MCP context", () => {
    const hot = { ...telemetry, nPlusOneWarnings: [{ ...telemetry.nPlusOneWarnings[0]!, count: 80 }] };
    const html = renderToStaticMarkup(<TelemetryStrip telemetry={hot} durationMs={1500} onFlagIssue={noop} />);
    expect(html).toContain("bg-bad-soft");
    expect(html).toContain("80×");
    expect(html).toContain("1.50s");
    expect(renderToStaticMarkup(<TelemetryStrip telemetry={{ ...telemetry, nPlusOneWarnings: [] }} />)).not.toContain("N+1");

    const draft = nPlusOneIssueDraft({ warnings: hot.nPlusOneWarnings, automationId: "scrubbers", automationName: "Scrubbers", runId: "run_1" });
    expect(draft).toMatchObject({ kind: "backend_n_plus_one", severity: "high", automationId: "scrubbers", runId: "run_1", mcpServerId: "backend", mcpTool: "get_owner" });
    expect(draft.title).toBe("N+1 in backend/get_owner (Scrubbers)");
    expect(telemetrySummary(telemetry)).toBe("14 MCP calls · 37 SQL queries · 250 rows");
  });
});

describe("AppSandboxFrame", () => {
  test("renders a strict allow-scripts sandbox without same-origin, top navigation, or popups", () => {
    const api = hubAutomationsApi(fakeCallSystem(() => ({})).callSystem);
    const html = renderToStaticMarkup(<AppSandboxFrame automationId="custom" html="<p>Hi</p>" api={api} nonce="abc123" />);
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain("allow-same-origin");
    expect(html).not.toContain("allow-top-navigation");
    expect(html).not.toContain("allow-popups");
    expect(html).toContain('src="./app-sandbox.html"');
    expect(html).toMatch(/referrerpolicy="no-referrer"/i);
  });

  test("the sandbox document carries the strict CSP, nonce bridge, and escaped initial data", () => {
    expect(SANDBOX_CSP.startsWith("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;")).toBe(true);
    const doc = buildSandboxDocument({ html: "<div id=app></div>", nonce: "n0nce", initialData: { evil: "</script><script>alert(1)</script>" } });
    expect(doc).toContain(`http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}"`);
    expect(doc).toContain('var NONCE = "n0nce"');
    expect(doc).toContain("window.parent.postMessage(message, \"*\")");
    expect(doc).toContain("callAction");
    expect(doc).toContain("refresh");
    expect(doc).toContain("toast");
    expect(doc).toContain("flagIssue");
    expect(doc).not.toContain("</script><script>alert(1)");
    expect(doc).toContain("\\u003c/script\\u003e");
    expect(doc.indexOf("helmApp")).toBeLessThan(doc.indexOf("<div id=app>"));
    // The static shell (loaded in place of srcdoc so the app's own CSP is not inherited) has the same strict policy.
    const shell = readFileSync(join(import.meta.dir, "..", "..", "public", "app-sandbox.html"), "utf8");
    expect(shell).toContain("default-src 'none'; script-src 'unsafe-inline'");
    expect(shell).toContain("event.source !== window.parent");
  });

  test("bridge checks source + nonce, routes callAction / refresh to the pod, and replies with the nonce", async () => {
    const posted: unknown[] = [];
    const frame = { postMessage: (message: unknown) => posted.push(message) };
    const calls: { method: string; input: unknown }[] = [];
    const result = (initialData: unknown): AutomationUiRenderResult => ({ runId: "run_2", mode: "sandbox", html: "<p/>", initialData, telemetry: { ...telemetry, nPlusOneWarnings: [] }, durationMs: 20 });
    const api = {
      automationsRunUiAction: async (input: unknown) => { calls.push({ method: "automations.runUiAction", input }); return result({ archived: true }); },
      automationsRenderUi: async (input: unknown) => { calls.push({ method: "automations.renderUi", input }); return result({ items: [] }); },
    } as unknown as HubAutomationsApi;
    const toasts: unknown[] = [];
    const flags: unknown[] = [];
    const results: unknown[] = [];
    const handle = createSandboxBridge({
      nonce: "good", automationId: "custom", api, getFrame: () => frame, getParams: () => ({ q: "x" }),
      onToast: (message, tone) => toasts.push({ message, tone }), onFlagIssue: (draft) => flags.push(draft), onResult: (value) => results.push(value),
    });

    // Another window (or a nested frame) can't drive the bridge.
    expect(await handle({ source: {}, data: { __helmApp: true, nonce: "good", id: 1, type: "callAction", action: "archive" } })).toBe("ignored");
    // Wrong nonce from the right frame is rejected without touching the pod.
    expect(await handle({ source: frame, data: { __helmApp: true, nonce: "bad", id: 1, type: "callAction", action: "archive" } })).toBe("rejected");
    expect(calls).toEqual([]);

    expect(await handle({ source: frame, data: { __helmApp: true, nonce: "good", id: 7, type: "callAction", action: "archive", payload: { id: "r1" } } })).toBe("handled");
    expect(calls[0]).toEqual({ method: "automations.runUiAction", input: { id: "custom", action: "archive", payload: { id: "r1" }, params: { q: "x" } } });
    expect(posted[0]).toMatchObject({ __helmAppReply: true, nonce: "good", id: 7, ok: true, result: { data: { archived: true } } });
    expect(JSON.stringify(posted[0])).not.toContain("<p/>");

    expect(await handle({ source: frame, data: { __helmApp: true, nonce: "good", id: 8, type: "refresh", params: { page: 2 } } })).toBe("handled");
    expect(calls[1]).toEqual({ method: "automations.renderUi", input: { id: "custom", params: { page: 2 } } });
    expect(results).toHaveLength(2);

    expect(await handle({ source: frame, data: { __helmApp: true, nonce: "good", id: 9, type: "toast", message: "Archived", tone: "ok" } })).toBe("handled");
    expect(toasts).toEqual([{ message: "Archived", tone: "ok" }]);
    expect(await handle({ source: frame, data: { __helmApp: true, nonce: "good", id: 10, type: "flagIssue", draft: { title: "Broken", kind: "automation_bug", evil: () => 1 } } })).toBe("handled");
    expect(flags).toEqual([{ title: "Broken", kind: "automation_bug", automationId: "custom" }]);

    expect(await handle({ source: frame, data: { __helmApp: true, nonce: "good", id: 11, type: "eval" } })).toBe("rejected");
    expect(posted.at(-1)).toMatchObject({ id: 11, ok: false, nonce: "good" });
  });
});

const identity = {
  userId: "usr_1", email: "sam@team.dev", name: "Sam", role: "admin" as const, webhookToken: "wh_tok", webhookBaseUrl: "https://hub.team.dev/hooks/wh_tok",
  gitUserRepoUrl: "https://hub.team.dev/git/sam.git", gitOrgRepoUrl: "https://hub.team.dev/git/org.git", allowedProviders: ["anthropic", "openai"], monthlyTokenLimit: 5_000_000,
};
const hubStatus: HubStatus = {
  configured: true, connected: true, url: "https://hub.team.dev", identity, lastSyncAt: "2026-12-10T10:00:00.000Z", lastEventPollAt: "2026-12-10T10:01:00.000Z",
  queuedEventsProcessed: 42, error: null, config: HubConfigSchema.parse({ url: "https://hub.team.dev", enabled: true, proxyLlm: true }),
};
const issue: IssueReport = {
  id: "iss_1", kind: "backend_n_plus_one", severity: "high", title: "N+1 in backend/get_owner", description: "", attachments: [], status: "open",
  syncedToHub: false, createdAt: "2026-12-10T10:00:00.000Z", updatedAt: "2026-12-10T10:00:00.000Z", automationId: "scrubbers",
};

describe("HubSettings", () => {
  test("Settings rail has a Helm Hub tab", () => {
    expect(SETTINGS_TABS.find((tab) => tab.id === "hub")).toMatchObject({ label: "Helm Hub" });
  });

  test("renders the universal webhook URL, proxy toggles, throttling, and issues", () => {
    const html = renderToStaticMarkup(<HubSettings initial={{ status: hubStatus, issues: [issue] }} />);
    expect(html).toContain("Connected");
    expect(html).toContain("Universal Webhook URL");
    expect(html).toContain("https://hub.team.dev/hooks/wh_tok");
    expect(html).toContain("Copy webhook URL");
    expect(html).toContain("/noscrubs/scrubber.deactivated");
    expect(html).toContain("Proxy LLM requests through Hub");
    expect(html).toContain("Proxy Dictation requests through Hub");
    expect(inputTag(html, "proxyLlm")).toContain("checked");
    expect(inputTag(html, "proxyDictation")).not.toContain("checked");
    expect(html).toContain("anthropic");
    expect(html).toContain("5,000,000");
    expect(html).toContain('name="maxEventsPerBatch"');
    expect(html).toContain("Sync Now");
    expect(html).toContain("Open Hub Dashboard");
    expect(html).toContain("Test Connection");
    expect(html).toContain('type="password"');
    expect(html).toContain("Sam");
    expect(html).toContain("N+1 in backend/get_owner");
    expect(html).toContain("Queued");
    expect(html).toContain("Report Issue");
    // The saved key is never echoed back into the form.
    expect(inputTag(html, "hubApiKey")).toContain('value=""');
    expect(inputTag(html, "hubApiKey")).toContain('type="password"');
  });

  test("saves the API key to the secret store and passes only its reference to hub.configure", async () => {
    const { calls, callSystem } = fakeCallSystem((method) => method === "secrets.set" ? { ref: "secret:hub_api_key" } : hubStatus);
    await saveHubSettings(callSystem, hubPatch({ url: "hub.team.dev/", apiKey: "", enabled: true, proxyLlm: true, proxyDictation: false,
      maxEventsPerBatch: "5", maxEventsPerMinute: "20", syncIntervalSec: "15" }), "  hub_live_SECRET  ");
    expect(calls[0]).toEqual({ method: "secrets.set", input: { name: HUB_API_KEY_SECRET, value: "hub_live_SECRET" } });
    expect(calls[1]).toEqual({ method: "hub.configure", input: { config: {
      url: "https://hub.team.dev", enabled: true, proxyLlm: true, proxyDictation: false, maxEventsPerBatch: 5, maxEventsPerMinute: 20, syncIntervalSec: 15,
      apiKeyRef: "secret:hub_api_key",
    } } });
    expect(JSON.stringify(calls[1])).not.toContain("hub_live_SECRET");

    // Without a new key only hub.configure runs.
    const second = fakeCallSystem(() => hubStatus);
    await saveHubSettings(second.callSystem, { enabled: false });
    expect(second.calls.map((call) => call.method)).toEqual(["hub.configure"]);
    expect(() => hubPatch({ url: "https://hub.team.dev", apiKey: "", enabled: true, proxyLlm: false, proxyDictation: false, maxEventsPerBatch: "0", maxEventsPerMinute: "1", syncIntervalSec: "1" }))
      .toThrow("Max events per batch");
    expect(() => normalizeHubUrl("ftp://x")).toThrow();
  });

  test("Connect-screen onboarding is held in memory and applied once a pod is live", async () => {
    setPendingHubOnboarding({ url: "hub.team.dev", apiKey: "k_123" });
    expect(pendingHubOnboarding()).toEqual({ url: "https://hub.team.dev", apiKey: "k_123" });
    const { calls, callSystem } = fakeCallSystem((method) => method === "secrets.set" ? { ref: "secret:hub_api_key" } : hubStatus);
    expect(await applyPendingHubOnboarding(callSystem)).toEqual(hubStatus);
    expect(calls.map((call) => call.method)).toEqual(["secrets.set", "hub.configure"]);
    expect(calls[1]!.input).toEqual({ config: { url: "https://hub.team.dev", enabled: true, apiKeyRef: "secret:hub_api_key" } });
    expect(pendingHubOnboarding()).toBeUndefined();
    expect(await applyPendingHubOnboarding(callSystem)).toBeUndefined();
    const { ConnectPodScreen } = await import("../components/ConnectPodScreen");
    expect(renderToStaticMarkup(<ConnectPodScreen />)).toContain("Connect Helm Hub (Team API Key)");
  });
});

const masterTemplate = HubMasterTemplateSchema.parse({
  version: "2.1.0", name: "Acme Onboarding", description: "Starter bundle for every Acme pod", updatedAt: "2026-12-10T09:00:00.000Z",
  webApps: [{ id: "chat", name: "Team Chat", url: "https://chat.example.com" }, { id: "docs", name: "Docs", url: "https://docs.example.com" }, { id: "crm", name: "CRM", url: "https://crm.example.com" }],
  agents: [{ slug: "triage", name: "Triage", systemPrompt: "Triage." }, { slug: "reviewer", name: "Reviewer", systemPrompt: "Review." }],
  mcpServers: [{ id: "tracker", name: "Tracker", transport: "http", url: "https://mcp.example.com",
    requiredSecrets: [{ key: "tracker_token", label: "Tracker token", target: "header", name: "Authorization", prefix: "Bearer " }] }],
  memory: { facts: [{ id: "f1", content: "Deploys on Tuesdays." }], workingBlocks: [{ id: "b1", title: "Glossary", content: "ACV" }] },
  dictation: { dictionaryWords: ["Helm", "Kubernetes", "Terraform", "PostgreSQL"], snippets: [] },
});
const checklist = [
  { id: "chat-login", title: "Sign in to Team Chat", kind: "web_app", refId: "chat", done: true, detail: "Team Chat is in your sidebar" },
  { id: "tracker-token", title: "Add your Tracker token", kind: "secret", refId: "tracker_token", done: false, detail: "Missing secret:tracker_token — Settings → API" },
  { id: "harness:fancy", title: "Install Fancy CLI", description: "Required · `fancy-cli`", kind: "harness", refId: "fancy", done: false, detail: "brew install fancy-cli" },
  { id: "harness:git", title: "Install Git", kind: "harness", refId: "git", done: true, detail: "`git` found on PATH" },
  { id: "mic", title: "Allow microphone access", kind: "permission", done: false, detail: "Manual step — complete it on this device" },
];
const templateState: HubTemplateState = { template: masterTemplate, appliedVersion: null, checklist, error: null };
const applyResult: HubTemplateApplyResult = {
  appliedVersion: "2.1.0", dryRun: false, addedWebApps: 3, addedAgents: 2, addedRoutingRules: 0, addedMcpServers: 1, addedMemoryItems: 0,
  addedDictionaryWords: 12, addedSnippets: 1, skippedExisting: 4, checklist,
};

describe("Org Master Template & Onboarding Checklist", () => {
  test("API helpers call hub.template.get / hub.template.apply / secrets.set", async () => {
    const { calls, callSystem } = fakeCallSystem((method) =>
      method === "hub.template.get" ? templateState : method === "secrets.set" ? { ref: "secret:tracker_token" } : { result: applyResult });
    const api = hubAutomationsApi(callSystem);
    expect(await api.hubTemplateGet()).toEqual(templateState);
    await api.hubTemplateApply();
    await api.hubTemplateApply(true);
    expect(await api.secretsSet("tracker_token", "trk_live")).toEqual({ ref: "secret:tracker_token" });
    expect(calls).toEqual([
      { method: "hub.template.get", input: {} },
      { method: "hub.template.apply", input: {} },
      { method: "hub.template.apply", input: { dryRun: true } },
      { method: "secrets.set", input: { name: "tracker_token", value: "trk_live" } },
    ]);
  });

  test("apply summary and template counts", () => {
    expect(templateApplySummary(applyResult)).toBe("+3 sites · +2 agents · +1 MCP server · +12 dictation words · +1 snippet");
    expect(templateApplySummary({ ...applyResult, addedWebApps: 1, addedAgents: 0, addedMcpServers: 0, addedDictionaryWords: 0, addedSnippets: 0 })).toBe("+1 site");
    expect(templateApplySummary({ ...applyResult, addedWebApps: 0, addedAgents: 0, addedMcpServers: 0, addedDictionaryWords: 0, addedSnippets: 0 }))
      .toBe("Everything is already in place");
    expect(templateCounts(masterTemplate)).toEqual([
      { label: "Sites", value: 3 }, { label: "Agents", value: 2 }, { label: "MCP servers", value: 1 }, { label: "Memory items", value: 2 }, { label: "Dictation words", value: 4 },
    ]);
  });

  test("renders template summary, live checklist with install hints, and an inline write-only secret input", () => {
    const { callSystem } = fakeCallSystem(() => templateState);
    const html = renderToStaticMarkup(<HubTemplatePanel api={hubAutomationsApi(callSystem)} initial={templateState} />);
    expect(html).toContain("Org Master Template &amp; Onboarding Checklist");
    expect(html).toContain("Acme Onboarding");
    expect(html).toContain("v2.1.0");
    expect(html).toContain("Starter bundle for every Acme pod");
    expect(html).toContain("Not applied yet");
    for (const label of ["Sites", "Agents", "MCP servers", "Memory items", "Dictation words"]) expect(html).toContain(label);
    expect(html).toContain("Apply / Sync Template");
    expect(html).toContain("Preview");
    expect(html).toContain("Onboarding Checklist");
    expect(html).toContain("2 of 5 done");
    expect((html.match(/data-done="true"/g) ?? []).length).toBe(2);
    expect((html.match(/data-done="false"/g) ?? []).length).toBe(3);
    expect(html).toContain("Sign in to Team Chat");
    expect(html).toContain("brew install fancy-cli");
    expect(html).toContain("Allow microphone access");
    // Only the missing secret gets an input; it is a password field labelled with its reference.
    const secretInput = inputTag(html, "templateSecret-tracker_token");
    expect(secretInput).toContain('type="password"');
    expect(secretInput).toContain('aria-label="Value for secret:tracker_token"');
    expect(html).toContain("Save secret");
    expect(html.match(/name="templateSecret-/g)).toHaveLength(1);
  });

  test("shows the last apply summary, applied/outdated badges, empty and error states", () => {
    const { callSystem } = fakeCallSystem(() => templateState);
    const api = hubAutomationsApi(callSystem);
    const applied = renderToStaticMarkup(<HubTemplatePanel api={api} initial={{ ...templateState, appliedVersion: "2.1.0" }} initialApply={applyResult} />);
    expect(applied).toContain("Applied v2.1.0");
    expect(applied).toContain("+3 sites · +2 agents · +1 MCP server · +12 dictation words · +1 snippet");
    expect(applied).toContain("4 already present or customized");
    expect(applied).not.toContain("Not applied yet");

    const outdated = renderToStaticMarkup(<HubTemplatePanel api={api} initial={{ ...templateState, appliedVersion: "1.0.0" }} initialApply={{ ...applyResult, dryRun: true }} />);
    expect(outdated).toContain("Applied v1.0.0 · update available");
    expect(outdated).toContain("Would add +3 sites");

    const empty = renderToStaticMarkup(<HubTemplatePanel api={api} initial={{ template: null, appliedVersion: null, checklist: [], error: null }} />);
    expect(empty).toContain("No Master Template yet");
    expect(empty).not.toContain("Apply / Sync Template");

    const failed = renderToStaticMarkup(<HubTemplatePanel api={api} initial={{ template: null, appliedVersion: null, checklist: [], error: "Helm Hub is not connected" }} />);
    expect(failed).toContain("Helm Hub is not connected");
  });

  test("HubSettings shows the template panel only when connected to Hub", () => {
    const connected = renderToStaticMarkup(<HubSettings initial={{ status: hubStatus, issues: [], template: templateState }} />);
    expect(connected).toContain("Org Master Template &amp; Onboarding Checklist");
    expect(connected).toContain("Acme Onboarding");
    const disconnected = renderToStaticMarkup(<HubSettings initial={{ status: { ...hubStatus, connected: false }, issues: [] }} />);
    expect(disconnected).not.toContain("Org Master Template");
  });
});

const snapshotTemplate = HubMasterTemplateSchema.parse({
  version: "1.0.0", name: "Workspace Template", proxyLlm: true,
  webApps: [{ id: "wiki", name: "Wiki", url: "https://wiki.example.com" }],
  agents: [{ slug: "ops", name: "Ops", systemPrompt: "Run ops." }],
  mcpServers: [{ id: "gh", name: "GitHub", transport: "http", url: "https://api.example.com/mcp", requiredSecrets: [{ key: "gh_authorization", label: "Authorization header for gh", target: "header", name: "Authorization", prefix: "Bearer " }] }],
  memory: { facts: [{ id: "f", content: "Deploys on Tuesdays" }], workingBlocks: [] },
  dictation: { proxyViaHub: true, dictionaryWords: ["Terraform", "Helm"], snippets: [{ trigger: "sig", expansion: "Thanks!" }] },
  onboardingSteps: [{ id: "secret-gh-authorization", title: "Add your Authorization header for gh", kind: "secret", refId: "gh_authorization" }],
});
const snapshot = {
  template: snapshotTemplate,
  counts: { webApps: 1, agents: 1, routingRules: 0, mcpServers: 1, requiredSecrets: 1, memoryFacts: 1, workingBlocks: 0, dictionaryWords: 2, snippets: 1, onboardingSteps: 1 },
  redactedSecrets: 2,
};

describe("Populate Master Template from this pod", () => {
  test("API helpers call hub.template.export / hub.template.publish", async () => {
    const { calls, callSystem } = fakeCallSystem((method) => method === "hub.template.export" ? snapshot : { template: snapshotTemplate });
    const api = hubAutomationsApi(callSystem);
    expect(await api.hubTemplateExport()).toEqual(snapshot);
    await api.hubTemplateExport({ include: { memory: false }, name: "Acme", version: "2.0.0" });
    expect(await api.hubTemplatePublish(snapshotTemplate)).toEqual({ template: snapshotTemplate });
    expect(calls).toEqual([
      { method: "hub.template.export", input: {} },
      { method: "hub.template.export", input: { include: { memory: false }, name: "Acme", version: "2.0.0" } },
      { method: "hub.template.publish", input: { template: snapshotTemplate } },
    ]);
  });

  test("selection → include flags, version bump, and merge into the Hub's existing template", () => {
    expect(snapshotInclude({ ...ALL_SNAPSHOT_SECTIONS, memory: false, proxy: false })).toEqual({
      webApps: true, agents: true, routingRules: true, mcpServers: true, memory: false, dictation: true, proxyLlm: false, proxyDictation: false, onboardingSteps: true,
    });
    expect(bumpTemplateVersion("2.1.9")).toBe("2.1.10");
    expect(bumpTemplateVersion("v2")).toBe("v2");
    expect(bumpTemplateVersion(undefined)).toBe("1.0.0");

    expect(mergeSnapshotIntoTemplate(null, snapshotTemplate, ALL_SNAPSHOT_SECTIONS)).toBe(snapshotTemplate);
    const existing = HubMasterTemplateSchema.parse({ ...masterTemplate, onboardingSteps: [...masterTemplate.onboardingSteps, { id: "secret-gh-authorization", title: "old", kind: "secret" }] });
    const merged = mergeSnapshotIntoTemplate(existing, { ...snapshotTemplate, version: "2.1.1" }, { ...ALL_SNAPSHOT_SECTIONS, memory: false, dictation: false });
    expect(merged).not.toHaveProperty("updatedAt");
    expect(merged.version).toBe("2.1.1");
    expect(merged.webApps).toEqual(snapshotTemplate.webApps);
    expect(merged.memory).toEqual(masterTemplate.memory); // unselected → kept
    expect(merged.recommendedHarnesses).toEqual(masterTemplate.recommendedHarnesses);
    expect(merged.dictation).toEqual({ ...masterTemplate.dictation, proxyViaHub: true }); // only the proxy flag changes
    expect(merged.proxyLlm).toBe(true);
    // Hand-written steps survive; regenerated ones replace their old copies.
    expect(merged.onboardingSteps.map((step) => step.id)).toEqual([...masterTemplate.onboardingSteps.map((step) => step.id), "secret-gh-authorization"]);
    expect(merged.onboardingSteps.at(-1)?.title).toBe("Add your Authorization header for gh");
    expect(HubMasterTemplateSchema.safeParse(merged).success).toBe(true);
  });

  test("renders section checkboxes with live counts, the stripped-credentials note, and admin actions", () => {
    const api = hubAutomationsApi(fakeCallSystem(() => snapshot).callSystem);
    const html = renderToStaticMarkup(<HubTemplateSnapshotPanel api={api} hubUrl="https://hub.team.dev" isAdmin connected initial={{ open: true, full: snapshot, existing: masterTemplate }} />);
    expect(html).toContain("Populate Template from this Pod");
    for (const label of ["Web apps", "Agents", "Routing rules", "MCP servers", "Memory", "Dictation &amp; dictionary", "Proxy LLM &amp; Dictation via Hub"]) expect(html).toContain(label);
    expect(html.match(/<input type="checkbox"[^>]*name="snapshot-[^"]+"/g)).toHaveLength(7);
    expect(html).toContain("LLM + Dictation");
    expect(html).toContain("2 credentials stripped → per-user prompts");
    expect(html).toContain("1 per-teammate secret prompt");
    expect(html).toContain("Copy Template JSON");
    expect(html).toContain("Publish to Hub");
    expect(html).toContain("Edit in Hub Form");
    // Prefilled from the Hub's template with the next version.
    expect(html).toContain('value="Acme Onboarding"');
    expect(html).toContain('value="2.1.1"');

    const member = renderToStaticMarkup(<HubTemplateSnapshotPanel api={api} hubUrl="https://hub.team.dev" isAdmin={false} connected initial={{ open: true, full: snapshot }} />);
    expect(member).toContain("Copy Template JSON");
    expect(member).not.toContain("Publish to Hub");
    expect(member).toContain("Only Hub admins can publish");

    const confirm = renderToStaticMarkup(<HubTemplateSnapshotPanel api={api} hubUrl="https://hub.team.dev" isAdmin connected initial={{ open: true, full: snapshot, existing: masterTemplate, confirming: true }} />);
    expect(confirm).toContain("Replace on Hub");
    expect(confirm).toContain("Acme Onboarding v2.1.0");

    const closed = renderToStaticMarkup(<HubTemplateSnapshotPanel api={api} hubUrl="" isAdmin connected />);
    expect(closed).toContain("Snapshot this pod");
    expect(closed).not.toContain("Copy Template JSON");
  });

  test("HubSettings offers the snapshot panel once Hub is configured", () => {
    const html = renderToStaticMarkup(<HubSettings initial={{ status: hubStatus, issues: [], template: templateState }} />);
    expect(html).toContain("Populate Template from this Pod");
    const unconfigured = renderToStaticMarkup(<HubSettings initial={{ status: { ...hubStatus, configured: false, connected: false }, issues: [] }} />);
    expect(unconfigured).not.toContain("Populate Template from this Pod");
  });
});

const summary = (input: Parameters<typeof AutomationManifestSchema.parse>[0], extra: Partial<AutomationSummary> = {}): AutomationSummary => ({
  manifest: AutomationManifestSchema.parse(input), lastRunAt: null, lastRunStatus: null, recentNPlusOneCount: 0, recentErrorCount: 0, ...extra,
});
const uiAutomation = summary({ id: "scrubbers", name: "Scrubber Admin", kind: "ui", description: "ActiveAdmin replacement" }, { lastRunStatus: "ok", recentNPlusOneCount: 3 });
const headless = summary({ id: "deactivation-alert", name: "Deactivation Alert", kind: "headless", scope: "shared",
  triggers: [{ kind: "webhook", topicPattern: "noscrubs.scrubber.*", dedupe: "once_globally" }, { kind: "cron", expression: "0 9 * * 1-5" }], requiredMcps: ["backend", "slack"] });
const run: AutomationRunRecord = {
  runId: "run_9", automationId: "deactivation-alert", automationName: "Deactivation Alert", triggerKind: "webhook", status: "ok",
  startedAt: "2026-12-10T10:00:00.000Z", finishedAt: "2026-12-10T10:00:01.000Z", durationMs: 1000,
  logs: [{ ts: "2026-12-10T10:00:00.100Z", level: "info", message: "Received noscrubs.scrubber.deactivated" }, { ts: "2026-12-10T10:00:00.900Z", level: "warn", message: "slow get_owner" }],
  telemetry, error: null,
};

describe("AutomationsView", () => {
  test("lists scripted apps and automations with scope, status, and N+1 badges", () => {
    const html = renderToStaticMarkup(<AutomationsView initial={{ automations: [uiAutomation, headless], selectedId: "deactivation-alert", runs: [run],
      detail: { source: AutomationSourceSchema.parse({ manifest: headless.manifest, code: "export default {}" }), summary: headless } }} />);
    expect(html).toMatch(/<h1[^>]*>Scripted apps &amp; Automations<\/h1>/);
    expect(html).toContain("Scripted apps");
    expect(html).toContain("Automations");
    // "Macro" is retired everywhere: no visible copy, attributes or ids use it.
    expect(html).not.toMatch(/macro/i);
    expect(html).not.toContain("Deterministic");
    expect(html).toContain("Scrubber Admin");
    expect(html).toContain("Deactivation Alert");
    expect(html).toContain("Personal");
    expect(html).toContain("Shared");
    expect(html).toContain("N+1 · 3");
    expect(html).toContain('aria-label="New"');
    expect(html).toContain('aria-label="Search scripted apps and Automations"');
    // Headless overview: triggers, dedupe, MCPs, budget (collapsed under Limits), test-run panel. Shared → no publish / delete.
    expect(html).toContain("Run Now");
    expect(html.split('role="tab" ').find((chunk) => chunk.split("</button>")[0]!.endsWith("</svg>Overview"))).toStartWith('aria-selected="true"');
    expect(html).toContain('role="tablist" aria-label="Deactivation Alert sections"');
    expect(html).toContain("noscrubs.scrubber.*");
    expect(html).toContain("Once globally");
    expect(html).toContain("0 9 * * 1-5");
    expect(html).toContain("slack");
    expect(html).toContain("Max calls per tool");
    expect(html).toMatch(/<details[^>]*>.*?Limits.*?Max calls per tool.*?<\/details>/);
    expect(html).toContain("Test run");
    expect(html).not.toContain("Publish to Shared");
    expect(html).not.toContain('aria-label="Delete Deactivation Alert"');
    expect(filterAutomations([uiAutomation, headless], "ui", "").map((item) => item.manifest.id)).toEqual(["scrubbers"]);
    expect(filterAutomations([uiAutomation, headless], "all", "deactiv").map((item) => item.manifest.id)).toEqual(["deactivation-alert"]);
  });

  test("scripted apps render their live app with Refresh and Publish to Shared", () => {
    const render: AutomationUiRenderResult = { runId: "run_r", mode: "structured", spec, telemetry, durationMs: 400 };
    const html = renderToStaticMarkup(<AutomationsView initial={{ automations: [uiAutomation, headless], selectedId: "scrubbers", render,
      detail: { source: AutomationSourceSchema.parse({ manifest: uiAutomation.manifest, code: "export default {}" }), summary: uiAutomation } }} />);
    expect(html).toContain("Refresh");
    expect(html).toContain("Publish to Shared");
    expect(html).toContain('aria-label="Delete Scrubber Admin"');
    expect(html).toContain("Scripted app");
    expect(html).toContain("Active scrubbers");
    expect(html).toContain("14 MCP calls");
  });

  test("Run Now calls automations.run for automations and automations.renderUi for UI apps", async () => {
    const { calls, callSystem } = fakeCallSystem((method) => method === "automations.run" ? { run } : { runId: "r", mode: "structured", spec, telemetry, durationMs: 1 });
    const api = hubAutomationsApi(callSystem);
    expect((await runAutomationNow(api, headless)).kind).toBe("run");
    expect((await runAutomationNow(api, uiAutomation, { page: 1 })).kind).toBe("render");
    expect(calls).toEqual([
      { method: "automations.run", input: { id: "deactivation-alert" } },
      { method: "automations.renderUi", input: { id: "scrubbers", params: { page: 1 } } },
    ]);
  });

  test("Flag Issue opens the report modal with user-selectable run log / telemetry attachments", () => {
    const context = runIssueContext(run);
    expect(context.draft).toMatchObject({ kind: "backend_n_plus_one", automationId: "deactivation-alert", runId: "run_9", mcpServerId: "backend", mcpTool: "get_owner" });
    const html = renderToStaticMarkup(<AutomationsView initial={{ automations: [uiAutomation, headless], selectedId: "deactivation-alert", tab: "runs", runs: [run], flag: context,
      detail: { source: AutomationSourceSchema.parse({ manifest: headless.manifest, code: "export default {}" }), summary: headless } }} />);
    expect(html.split('role="tab" ').find((chunk) => chunk.split("</button>")[0]!.endsWith("</svg>Runs"))).toStartWith('aria-selected="true"');
    expect(html).toContain("Flag an issue");
    expect(html).toContain("Attach run telemetry JSON");
    expect(html).toContain("Attach run logs");
    expect(inputTag(html, "attach-logs")).toContain("checked");
    expect(inputTag(html, "attach-telemetry")).toContain("checked");
    expect(html).toContain("Preview &amp; edit");
    expect(html).toContain("Backend N+1 queries");

    // Only what the user leaves checked (and edits) is sent.
    const candidates = attachmentCandidates(context);
    expect(candidates.map((item) => item.key)).toEqual(["telemetry", "logs"]);
    const input = buildIssueInput({ ...context.draft, kind: "backend_n_plus_one", severity: "high", title: "N+1" }, candidates, { logs: true, telemetry: false }, { logs: "redacted" });
    expect(input.attachments).toEqual([{ name: "run-logs.txt", contentType: "text/plain", content: "redacted" }]);
    expect(input).toMatchObject({ automationId: "deactivation-alert", runId: "run_9", mcpServerId: "backend", mcpTool: "get_owner" });
    expect(buildIssueInput({ kind: "helm_bug", severity: "low", title: " Hi " }, candidates, {}).attachments).toEqual([]);
  });

  test("issue modal shows whether a report synced to Hub or was queued locally", () => {
    expect(renderToStaticMarkup(<IssueFiledNotice issue={{ ...issue, syncedToHub: true }} />)).toContain("Synced to Helm Hub");
    expect(renderToStaticMarkup(<IssueFiledNotice issue={issue} />)).toContain("Queued locally");
    const html = renderToStaticMarkup(<IssueReportModal onClose={noop} context={{ draft: { kind: "slow_tool" } }} />);
    expect(html).not.toContain("Attach run logs");
    expect(html).toMatch(/<option value="slow_tool" selected/);
  });

  test("lint flags MCP calls inside loops and unbalanced brackets; templates parse", () => {
    const n1 = lintAutomationCode(`export default defineAutomation({\n  async run(ctx) {\n    for (const id of ids) {\n      await ctx.mcp.call("backend", "get", { id });\n    }\n  },\n});\n`);
    expect(n1).toEqual([expect.objectContaining({ severity: "warn", line: 4, message: expect.stringContaining("N+1") })]);
    expect(lintAutomationCode("export default { run() { return [1, 2; } }")[0]).toMatchObject({ severity: "error" });
    expect(lintAutomationCode("const s = '}'; // {\nexport default {}")).toEqual([]);
    for (const template of AUTOMATION_TEMPLATES) {
      const source = template.build("my-automation", "My automation");
      expect(AutomationSourceSchema.safeParse(source).success).toBe(true);
      expect(lintAutomationCode(source.code, source.manifest.kind).filter((item) => item.severity === "error")).toEqual([]);
    }
    expect(AUTOMATION_TEMPLATES.map((item) => item.name)).toEqual([
      "Structured screen", "Webhook alert", "Scheduled report", "Sandboxed custom UI",
    ]);
  });

  test("Apps sits in the workspace nav under the stable `automations` id (sidebar order + ⌘ shortcuts)", () => {
    expect(sections.map((item) => [item.id, item.label])).toEqual([["browser", "Browser"], ["board", "Board"], ["inbox", "Inbox"], ["apps", "Apps"]]);
    expect(resolveSidebarItems([], []).map((item) => item.key)).toEqual(["section:browser", "section:board", "section:inbox", "section:apps"]);
  });
});

const oauthStatus = (patch: Partial<McpOAuthStatus> = {}): McpOAuthStatus => ({
  serverId: "backend", enabled: true, state: "authorized", scopes: ["mcp:read", "mcp:write"], expiresAt: "2026-12-11T12:00:00.000Z",
  hasRefreshToken: true, authorizationServer: "https://app.example.com", lastError: null, ...patch,
});

describe("MCP OAuth 2.1 sign-in UI", () => {
  test("API helpers call mcp.oauth.start / status / refresh / disconnect (also exposed on hubAutomationsApi)", async () => {
    const { calls, callSystem } = fakeCallSystem((method) => method === "mcp.oauth.status" ? { statuses: [] } : {});
    const api = mcpOAuthApi(callSystem);
    await api.mcpOAuthStart("backend", ["mcp:read"]);
    await api.mcpOAuthStart("backend");
    await api.mcpOAuthStatus();
    await api.mcpOAuthStatus("backend");
    await api.mcpOAuthRefresh("backend");
    await hubAutomationsApi(callSystem).mcpOAuthDisconnect("backend");
    expect(calls).toEqual([
      { method: "mcp.oauth.start", input: { serverId: "backend", scopes: ["mcp:read"] } },
      { method: "mcp.oauth.start", input: { serverId: "backend" } },
      { method: "mcp.oauth.status", input: {} },
      { method: "mcp.oauth.status", input: { serverId: "backend" } },
      { method: "mcp.oauth.refresh", input: { serverId: "backend" } },
      { method: "mcp.oauth.disconnect", input: { serverId: "backend" } },
    ]);
  });

  test("badges, scope parsing, and which servers get OAuth controls", () => {
    expect(mcpOAuthBadge(oauthStatus())).toEqual({ label: "Authorized", tone: "ok" });
    expect(mcpOAuthBadge(undefined)).toEqual({ label: "Sign in required", tone: "warn" });
    expect(mcpOAuthBadge({ state: "disconnected" }).label).toBe("Sign in required");
    expect(mcpOAuthBadge({ state: "expired" }).label).toBe("Expired");
    expect(mcpOAuthBadge({ state: "pending" }).label).toBe("Pending");
    expect(mcpOAuthBadge({ state: "error" })).toEqual({ label: "Error", tone: "bad" });
    expect(parseScopes(" mcp:read,mcp:write  mcp:read ")).toEqual(["mcp:read", "mcp:write"]);
    expect(parseScopes("")).toEqual([]);
    const http = McpServerConfig.parse({ id: "a", transport: "http", url: "https://a.example.com/mcp" });
    expect(showsMcpOAuth(http)).toBe(false);
    expect(showsMcpOAuth({ ...http, oauth: { enabled: true, scopes: [], clientName: "Helm" } })).toBe(true);
    expect(showsMcpOAuth(http, oauthStatus())).toBe(true);
    expect(showsMcpOAuth({ ...http, oauth: { enabled: false, scopes: [], clientName: "Helm" } }, oauthStatus())).toBe(false);
    expect(showsMcpOAuth(McpServerConfig.parse({ id: "s", transport: "stdio", command: "x" }))).toBe(false);
  });

  test("sign-in opens the authorize URL, then polls until authorized; polling stops on error, abort, or timeout", async () => {
    const states: McpOAuthStatus["state"][] = ["pending", "pending", "authorized"];
    const opened: string[] = [];
    const seen: string[] = [];
    const api = {
      mcpOAuthStart: async () => ({ authorizeUrl: "https://app.example.com/oauth/authorize?state=s", state: "s", redirectUri: "http://127.0.0.1:4242/api/mcp/oauth/callback", expiresAt: "x" }),
      mcpOAuthStatus: async () => ({ statuses: [oauthStatus({ state: states.shift() ?? "authorized" })] }),
    } as unknown as Parameters<typeof signInMcpOAuth>[0]["api"];
    const final = await signInMcpOAuth({ api, serverId: "backend", open: async (url) => { opened.push(url); }, wait: async () => {}, onStatus: (s) => seen.push(s.state) });
    expect(opened).toEqual(["https://app.example.com/oauth/authorize?state=s"]);
    expect(seen).toEqual(["pending", "pending", "authorized"]);
    expect(final?.state).toBe("authorized");

    let polls = 0;
    const errorApi = { mcpOAuthStatus: async () => { polls++; return { statuses: [oauthStatus({ state: "error", lastError: "access_denied" })] }; } };
    expect((await pollMcpOAuth({ api: errorApi as never, serverId: "backend", wait: async () => {} }))?.lastError).toBe("access_denied");
    expect(polls).toBe(1);

    let clock = 0;
    const pendingApi = { mcpOAuthStatus: async () => ({ statuses: [oauthStatus({ state: "pending" })] }) };
    const timedOut = await pollMcpOAuth({ api: pendingApi as never, serverId: "backend", intervalMs: 1500, timeoutMs: 120_000, now: () => clock, wait: async (ms) => { clock += ms; } });
    expect(timedOut?.state).toBe("pending");
    expect(clock).toBe(120_000);

    const controller = new AbortController();
    controller.abort();
    expect(await pollMcpOAuth({ api: pendingApi as never, serverId: "backend", signal: controller.signal })).toBeUndefined();
  });

  test("status pill, scopes, and Sign in / Refresh / Disconnect controls", () => {
    const props = { serverId: "backend", serverName: "Backend", onSignIn: noop, onRefresh: async () => {}, onDisconnect: async () => {} };
    const authorized = renderToStaticMarkup(<McpOAuthControls {...props} status={oauthStatus()} />);
    expect(authorized).toContain("Authorized");
    expect(authorized).toContain("mcp:read mcp:write");
    expect(authorized).toContain('aria-label="Refresh OAuth token for Backend"');
    expect(authorized).toContain("Disconnect");
    expect(authorized).not.toContain("Sign in to Backend");

    const none = renderToStaticMarkup(<McpOAuthControls {...props} />);
    expect(none).toContain("Sign in required");
    expect(none).toContain('aria-label="Sign in to Backend"');
    expect(none).toContain("> Sign in</button>");
    expect(none).not.toContain("Disconnect");

    const expired = renderToStaticMarkup(<McpOAuthControls {...props} status={oauthStatus({ state: "expired", lastError: "Refresh failed (invalid_grant)" })} />);
    expect(expired).toContain("Expired");
    expect(expired).toContain("Re-sign in");
    expect(expired).toContain("invalid_grant");
    expect(renderToStaticMarkup(<McpOAuthControls {...props} status={oauthStatus({ state: "error" })} />)).toContain("Error");
    expect(renderToStaticMarkup(<McpOAuthControls {...props} status={oauthStatus({ state: "pending" })} signingIn />)).toContain("Waiting for browser…");
  });

  test("MCP servers panel shows OAuth controls for OAuth servers and an OAuth toggle + scopes in the editor", () => {
    const servers = [
      McpServerConfig.parse({ id: "backend", name: "Backend", transport: "http", url: "https://app.example.com/mcp", oauth: { scopes: ["mcp:read", "mcp:write"] } }),
      McpServerConfig.parse({ id: "plain", name: "Plain", transport: "http", url: "https://plain.example.com/mcp" }),
    ];
    Object.assign(serverState, { mcpServers: servers, callSystem: (async () => { throw new Error("offline"); }) as unknown as HelmState["callSystem"] });
    const html = renderToStaticMarkup(<IntegrationsSettings />);
    expect(html).toContain('aria-label="Sign in to Backend"');
    expect(html).toContain("Sign in required");
    expect(html).not.toContain('aria-label="Sign in to Plain"');
    expect(html).toContain('aria-label="Edit Backend"');

    const editor = renderToStaticMarkup(<RegisterMcpDialog server={servers[0]} close={noop} onSaved={noop} />);
    expect(editor).toContain("OAuth 2.1 (Sign in with browser)");
    expect(inputTag(editor, "scopes")).toContain('value="mcp:read mcp:write"');
    expect(editor).toContain("Save server");
    const fresh = renderToStaticMarkup(<RegisterMcpDialog close={noop} onSaved={noop} />);
    expect(fresh).toContain("OAuth 2.1 (Sign in with browser)");
    expect(inputTag(fresh, "scopes")).toBe("");
  });

  test("Hub checklist offers an inline Sign in for OAuth MCP servers that are not signed in yet", () => {
    const template = HubMasterTemplateSchema.parse({
      ...masterTemplate,
      mcpServers: [...masterTemplate.mcpServers, { id: "backend", name: "Backend", transport: "http", url: "https://app.example.com/mcp", oauth: { scopes: ["mcp:read"] } }],
    });
    const items = [
      ...checklist,
      { id: "mcp-oauth:backend", title: "Sign in to Backend", kind: "mcp", refId: "backend", done: false, detail: "Sign in with your browser (OAuth 2.1)" },
      { id: "mcp-step", title: "Tracker MCP", kind: "mcp", refId: "tracker", done: false, detail: "Missing secret:tracker_token" },
    ];
    const { callSystem } = fakeCallSystem(() => ({}));
    const html = renderToStaticMarkup(<HubTemplatePanel api={hubAutomationsApi(callSystem)} initial={{ ...templateState, template, checklist: items }} />);
    expect(html).toContain("Sign in to Backend");
    expect(html).toContain('aria-label="Sign in to backend"');
    expect(html).not.toContain('aria-label="Sign in to tracker"');
    const done = renderToStaticMarkup(<HubTemplatePanel api={hubAutomationsApi(callSystem)}
      initial={{ ...templateState, template, checklist: items.map((i) => i.refId === "backend" ? { ...i, done: true, detail: "Signed in with OAuth" } : i) }} />);
    expect(done).not.toContain('aria-label="Sign in to backend"');
    expect(done).toContain("Signed in with OAuth");
  });
});

describe("agent MCP access", () => {
  const servers = [
    McpServerConfig.parse({ id: "noscrubs", name: "NoScrubs", transport: "http", url: "https://api.noscrubs.test/mcp", oauth: {} }),
    McpServerConfig.parse({ id: "crm", name: "CRM", transport: "http", url: "https://crm.test/mcp" }),
  ];
  // An older pod: Main seeded before MCP defaults existed (no servers, no mcp.* tools).
  const legacyMain = { ...instantiateRole(mainAgentTemplate()), id: DEFAULT_MAIN_AGENT_ID, allowedMcpServers: [], allowedTools: ["helm.*", "memory.*"] } as AgentRole;
  const orchestrator = instantiateRole(ORCHESTRATOR_ROLE);
  const builder = instantiateRole(BUILDER_ROLE);
  const checkbox = (html: string, label: string) => html.match(new RegExp(`<label[^>]*><input[^>]*>(?:(?!</label>).)*?<span>${label}</span>`))?.[0] ?? "";

  test("wildcard toggle: \"*\" ⇄ individual picks", () => {
    expect(setAllMcpServers(["crm"], true)).toEqual(["*"]);
    expect(setAllMcpServers(["*"], false)).toEqual([]);
    expect(toggleMcpServer([], "crm", true)).toEqual(["crm"]);
    expect(toggleMcpServer(["crm", "noscrubs"], "crm", false)).toEqual(["noscrubs"]);

    const all = renderToStaticMarkup(<McpServerAccessPicker value={["*"]} onChange={noop} servers={servers} />);
    expect(all).toContain("All enabled MCP servers (");
    expect(inputTag(all, "mcpAll")).toContain("checked");
    expect(checkbox(all, "NoScrubs")).toContain("disabled");
    expect(checkbox(all, "NoScrubs")).toContain("checked");
    expect(all).not.toContain("not registered");

    const picked = renderToStaticMarkup(<McpServerAccessPicker value={["crm"]} onChange={noop} servers={servers} />);
    expect(inputTag(picked, "mcpAll")).not.toContain("checked");
    expect(checkbox(picked, "CRM")).toContain("checked");
    expect(checkbox(picked, "NoScrubs")).toContain("<input");
    expect(checkbox(picked, "NoScrubs")).not.toContain("checked");
    expect(checkbox(picked, "NoScrubs")).not.toContain("disabled");
    expect(picked).not.toContain("Allowed tools");
  });

  test("AgentForm: new agents default to all MCP servers; existing agents keep their selection", () => {
    useHelmStore.setState({ mcpServers: servers });
    Object.assign(serverState, { mcpServers: servers });
    expect(inputTag(renderToStaticMarkup(<AgentForm close={noop} />), "mcpAll")).toContain("checked");
    expect(inputTag(renderToStaticMarkup(<AgentForm role={builder} close={noop} />), "mcpAll")).not.toContain("checked");
    expect(inputTag(renderToStaticMarkup(<AgentForm role={orchestrator} close={noop} />), "mcpAll")).toContain("checked");
  });

  test("Integrations: agent access indicator + Allow for all agents", () => {
    const none = renderToStaticMarkup(<McpAgentAccess serverId="noscrubs" serverName="NoScrubs" roles={[legacyMain, builder]} onAllowAll={noop} />);
    expect(none).toContain("No agents have access");
    expect(none).toContain('aria-label="Allow NoScrubs for all agents"');
    const some = renderToStaticMarkup(<McpAgentAccess serverId="noscrubs" serverName="NoScrubs" roles={[orchestrator, builder]} onAllowAll={noop} />);
    expect(some).toContain("1 of 2 agents");
    expect(some).toContain("Allow for all agents");
    const all = renderToStaticMarkup(<McpAgentAccess serverId="noscrubs" serverName="NoScrubs" roles={[orchestrator]} onAllowAll={noop} />);
    expect(all).toContain("All agents");
    expect(all).not.toContain("Allow for all agents");

    Object.assign(serverState, { mcpServers: servers, roles: [legacyMain, builder], callSystem: (async () => { throw new Error("offline"); }) as unknown as HelmState["callSystem"] });
    const panel = renderToStaticMarkup(<IntegrationsSettings />);
    expect(panel).toContain("No agents have access");
    expect(panel).toContain('aria-label="Allow NoScrubs for all agents"');
    // Inline per-agent toggle chips right on each MCP server card.
    expect(panel).toContain('aria-label="Allow NoScrubs for Helm"');
    expect(panel).toContain('aria-label="Allow NoScrubs for Builder"');
    Object.assign(serverState, { mcpServers: servers, roles: [orchestrator, builder] });
    const partial = renderToStaticMarkup(<IntegrationsSettings />);
    expect(partial).toContain('aria-label="Revoke NoScrubs for Orchestrator"');
    expect(partial).toContain('aria-label="Allow NoScrubs for Builder"');
  });

  test("granting adds the server only where missing; revoking expands wildcard cleanly", async () => {
    const granted = grantMcpServerTemplate(legacyMain, "noscrubs")!;
    expect(granted.allowedMcpServers).toEqual(["noscrubs"]);
    expect(granted.allowedTools).toEqual(legacyMain.allowedTools);
    expect("id" in granted).toBe(false);
    expect(grantMcpServerTemplate(orchestrator, "noscrubs")).toBeUndefined();

    // Revoking one server from a wildcard (`*`) agent keeps its other servers intact.
    const revokedWildcard = revokeMcpServerTemplate(orchestrator, "noscrubs", ["noscrubs", "crm"])!;
    expect(revokedWildcard.allowedMcpServers).toEqual(["crm"]);
    expect(revokeMcpServerTemplate(builder, "noscrubs", ["noscrubs", "crm"])).toBeUndefined();

    const calls: { id: string; role: AgentRoleTemplate }[] = [];
    const updated = await grantMcpServerToAgents(async (input) => {
      calls.push(input);
      return { role: { ...(input.id === builder.id ? builder : legacyMain), ...input.role } as AgentRole };
    }, [legacyMain, orchestrator, builder], "noscrubs");
    expect(calls.map((c) => c.id)).toEqual([legacyMain.id, builder.id]);
    expect(agentsWithMcpAccess([...updated, orchestrator], "noscrubs")).toHaveLength(3);

    // Syncing per-agent access grants selected and revokes unselected in one pass.
    const syncCalls: { id: string; allowedMcpServers: string[] }[] = [];
    await syncMcpServerAgentAccess(async (input) => {
      syncCalls.push({ id: input.id, allowedMcpServers: input.role.allowedMcpServers });
      return { role: { ...(input.id === orchestrator.id ? orchestrator : builder), ...input.role } as AgentRole };
    }, [orchestrator, builder], "noscrubs", new Set([builder.id]), ["noscrubs", "crm"]);
    expect(syncCalls).toEqual([
      { id: orchestrator.id, allowedMcpServers: ["crm"] },
      { id: builder.id, allowedMcpServers: ["noscrubs"] },
    ]);
  });

  test("Register / Edit MCP dialog includes per-agent access checkboxes (defaults pre-checked for new, current access for edit)", () => {
    Object.assign(serverState, { mcpServers: servers, roles: [legacyMain, orchestrator, builder] });
    const fresh = renderToStaticMarkup(<RegisterMcpDialog close={noop} onSaved={noop} />);
    expect(fresh).toContain("Agent access");
    expect(inputTag(fresh, `agentAccess-${legacyMain.id}`)).toContain("checked");
    expect(inputTag(fresh, `agentAccess-${orchestrator.id}`)).toContain("checked");
    expect(inputTag(fresh, `agentAccess-${builder.id}`)).not.toContain("checked");

    const editing = renderToStaticMarkup(<RegisterMcpDialog server={servers[0]} close={noop} onSaved={noop} />);
    expect(editing).toContain("Agent access");
    expect(inputTag(editing, `agentAccess-${legacyMain.id}`)).not.toContain("checked");
    expect(inputTag(editing, `agentAccess-${orchestrator.id}`)).toContain("checked");
    expect(inputTag(editing, `agentAccess-${builder.id}`)).not.toContain("checked");
  });
});
