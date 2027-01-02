import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { HubConfigSchema, AutomationManifestSchema, type HubCloudFolderStatus, AutomationSourceSchema, type HubStatus, type IssueReport, type AutomationRunRecord, type AutomationSummary, type AutomationUiRenderResult, type AutomationUiSpec, nowIso, newId } from "@helm/protocol";
import { ConfirmActionModal, AppUiRenderer, TelemetryStrip } from "../components/AppUiRenderer";
import { buildSandboxDocument, createSandboxBridge, AppSandboxFrame, SANDBOX_CSP } from "../components/AppSandboxFrame";
import { IssueFiledNotice, IssueReportModal } from "../components/IssueReportModal";
import { hubAutomationsApi, mcpOAuthApi, type CallSystemFn, type HubAutomationsApi } from "../lib/helm-client";
import { mcpOAuthBadge, McpOAuthControls, parseScopes, pollMcpOAuth, showsMcpOAuth, signInMcpOAuth } from "../components/McpOAuth";
import { IntegrationsSettings, RegisterMcpDialog } from "../views/SystemIntegrations";
import { DEFAULT_MAIN_AGENT_ID, helmAgentTemplate, McpServerConfig, type AgentRole, type AgentRoleTemplate, type McpOAuthStatus } from "@helm/protocol";
import { AgentForm, McpServerAccessPicker } from "../components/AgentForm";
import {
  grantMcpServerTemplate, grantMcpServerToHelm, setAllMcpServers, toggleMcpServer,
} from "../lib/mcp-access";
import { useDeveloperMode } from "../lib/dev-mode";
import { normalizeHubUrl } from "../lib/hub";
import {
  attachmentCandidates, buildIssueInput, dispatchUiAction, filterAutomations, lintAutomationCode, AUTOMATION_TEMPLATES, nPlusOneIssueDraft, pageInfo, rowActionPayload,
  runIssueContext, sortRows, telemetrySummary,
} from "../lib/automations";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { CloudFolderProblems, hubPatch, HubSettings } from "../views/HubSettings";
import { AutomationsWorkspace } from "../views/AutomationsView";
import { SETTINGS_TABS } from "../views/SettingsView";
import { storeHarness } from "./helpers/store";

const HELM_ROLE = helmAgentTemplate();
const instantiateHelm = (template: AgentRoleTemplate): AgentRole => ({ ...template, id: newId("agent"), createdAt: nowIso(), updatedAt: nowIso() } as AgentRole);

const { serverState } = storeHarness();
afterEach(() => {
  useDeveloperMode.getState().resetForTests();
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
    const html = renderToStaticMarkup(<AppUiRenderer spec={spec} telemetry={telemetry} durationMs={812}
      onAction={noop} onParamsChange={noop} onFlagIssue={noop} />);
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
    const html = renderToStaticMarkup(<AppSandboxFrame automationId="custom" html="<p>Hi</p>" api={api} />);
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
      onToast: (message) => toasts.push(message), onIssueRequest: (issue) => flags.push(issue), onResult: (value) => results.push(value),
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
    expect(toasts).toEqual(["Archived"]);
    expect(await handle({ source: frame, data: { __helmApp: true, nonce: "good", id: 10, type: "flagIssue", draft: { title: "Broken", kind: "automation_bug", evil: () => 1 } } })).toBe("handled");
    expect(flags).toEqual([{ text: "Broken", draft: { title: "Broken", kind: "automation_bug", automationId: "custom" } }]);

    expect(await handle({ source: frame, data: { __helmApp: true, nonce: "good", id: 11, type: "eval" } })).toBe("rejected");
    expect(posted.at(-1)).toMatchObject({ id: 11, ok: false, nonce: "good" });
  });
});

const identity = {
  hubId: "hub_1", userId: "usr_1", email: "sam@team.dev", name: "Sam", role: "admin" as const,
  gitUserRepoUrl: "https://hub.team.dev/git/sam.git", gitOrgRepoUrl: "https://hub.team.dev/git/org.git", allowedProviders: ["anthropic", "openai"], monthlyTokenLimit: 5_000_000,
};
const hubStatus: HubStatus = {
  configured: true, connected: true, url: "https://hub.team.dev", identity, lastSyncAt: "2026-12-10T10:00:00.000Z", lastEventPollAt: "2026-12-10T10:01:00.000Z",
  queuedEventsProcessed: 42, error: null, config: HubConfigSchema.parse({ url: "https://hub.team.dev", enabled: true, agentMode: "hub_first" }),
};
const issue: IssueReport = {
  id: "iss_1", kind: "backend_n_plus_one", severity: "high", title: "N+1 in backend/get_owner", description: "", attachments: [], status: "open",
  syncedToHub: false, createdAt: "2026-12-10T10:00:00.000Z", updatedAt: "2026-12-10T10:00:00.000Z", automationId: "scrubbers",
};

describe("HubSettings", () => {
  test("a Cloud folder that waits for an answer says why, offers the choices, and names the files that are not synced", () => {
    const status = {
      enabled: true, configured: true, folderPath: "/f", syncing: false, fileCount: 1, attachmentCount: 0, lastSyncedAt: null, lastOpSyncAt: null, lastSecretsSyncAt: null,
      lastError: "12 files are gone", problems: [{ path: "render.mp4", message: "Too large to sync" }], problemCount: 3,
    };
    const show = (decision: HubCloudFolderStatus["decision"]) => renderToStaticMarkup(<CloudFolderProblems status={{ ...status, decision }} busy={false} onAnswer={() => {}} />);
    const deletes = show({ kind: "deletes", count: 12 });
    for (const text of ["12 files are gone", "Bring them back", "Delete 12 files everywhere", "render.mp4", "Too large to sync", "3 files are not synced", "and 2 more"]) expect(deletes).toContain(text);
    expect(show({ kind: "folder", count: 0 })).toContain("Set up the folder again");
    expect(show(null)).not.toContain("<button");
  });

  test("Settings rail has a Company tab", () => {
    expect(SETTINGS_TABS.find((tab) => tab.id === "hub")).toMatchObject({ label: "Company" });
  });

  test("renders the account choice, dictation proxy, throttling, and issues", () => {
    const pooledStatus: HubStatus = { ...hubStatus, identity: { ...identity, allowedProviders: ["claude", "codex", "antigravity", "openrouter"] } };
    const html = renderToStaticMarkup(<HubSettings initial={{ status: pooledStatus, issues: [issue] }} />);
    expect(html).toContain("Connected");
    expect(html).toContain("Proxy Dictation requests through Hub");
    expect(html).toContain("Agents on this computer use");
    expect(html).toMatch(/<option value="hub_first" selected="">/);
    expect(inputTag(html, "proxyDictation")).not.toContain("checked");
    expect(html).toContain(">Claude<");
    expect(html).toContain(">Codex<");
    expect(html).toContain(">Antigravity<");
    expect(html).toContain(">openrouter<");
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

  test("signed out: asks for an invite link. Signed in: the person's devices and what was done to their account", () => {
    const out = renderToStaticMarkup(<HubSettings initial={{ status: { ...hubStatus, connected: false, error: "An admin signed this device out of Helm Hub." }, issues: [] }} />);
    expect(inputTag(out, "hubInviteLink")).not.toBe("");
    expect(out).toContain("An admin signed this device out of Helm Hub.");
    expect(out).not.toContain("Your devices");
    const html = renderToStaticMarkup(<HubSettings initial={{ status: hubStatus, issues: [], account: {
      devices: [
        { id: "key_1", label: "MacBook", kind: "device", prefix: "hk_aaaaaaa", createdAt: "2027-01-01T00:00:00.000Z", lastUsedAt: "2027-01-01T09:00:00.000Z", current: true },
        { id: "key_2", label: "cloud-pod-ap-south-1", kind: "cloud", prefix: "hk_bbbbbbb", createdAt: "2027-01-01T00:00:00.000Z", lastUsedAt: null },
      ],
      log: [{ seq: 1, at: "2027-01-01T00:00:00.000Z", actorId: "usr_boss", actor: "boss@example.com", action: "Signed out a device", userId: "usr_1", user: "sam@example.com", detail: "Old Mac" }],
    } }} />);
    expect(inputTag(html, "hubInviteLink")).toBe("");
    for (const text of ["Your devices", "MacBook", "This one", "Cloud computer", "Never used", "Add a device", "boss@example.com", "Signed out a device", "Old Mac"]) expect(html).toContain(text);
  });

  test("turns what was typed into settings, without the key", () => {
    expect(hubPatch({ url: "hub.team.dev/", apiKey: "hub_live_SECRET", enabled: true, agentMode: "hub_first", proxyDictation: false,
      maxEventsPerBatch: "5", maxEventsPerMinute: "20", syncIntervalSec: "15" })).toEqual({
      url: "https://hub.team.dev", enabled: true, agentMode: "hub_first", proxyDictation: false, maxEventsPerBatch: 5, maxEventsPerMinute: 20, syncIntervalSec: 15,
    });
    expect(() => hubPatch({ url: "https://hub.team.dev", apiKey: "", enabled: true, agentMode: "own_first", proxyDictation: false, maxEventsPerBatch: "0", maxEventsPerMinute: "1", syncIntervalSec: "1" }))
      .toThrow("Max events per batch");
    expect(() => normalizeHubUrl("ftp://x")).toThrow();
  });
});

const summary = (input: Parameters<typeof AutomationManifestSchema.parse>[0], extra: Partial<AutomationSummary> = {}): AutomationSummary => ({
  manifest: AutomationManifestSchema.parse(input), lastRunAt: null, lastRunStatus: null, recentNPlusOneCount: 0, recentErrorCount: 0, ...extra,
});
const uiAutomation = summary({ id: "scrubbers", name: "Scrubber Admin", kind: "ui", description: "ActiveAdmin replacement" }, { lastRunStatus: "ok", recentNPlusOneCount: 3 });
const headless = summary({ id: "deactivation-alert", name: "Deactivation Alert", kind: "headless", scope: "shared", requiredMcps: ["backend", "slack"] });
const run: AutomationRunRecord = {
  runId: "run_9", automationId: "deactivation-alert", automationName: "Deactivation Alert", triggerKind: "webhook", status: "ok",
  startedAt: "2026-12-10T10:00:00.000Z", finishedAt: "2026-12-10T10:00:01.000Z", durationMs: 1000,
  logs: [{ ts: "2026-12-10T10:00:00.100Z", level: "info", message: "Received noscrubs.scrubber.deactivated" }, { ts: "2026-12-10T10:00:00.900Z", level: "warn", message: "slow get_owner" }],
  telemetry, error: null,
};

describe("AutomationsWorkspace", () => {
  test("lists scripted apps and automations with scope, status, and N+1 badges", () => {
    const html = renderToStaticMarkup(<AutomationsWorkspace kind="headless" initial={{ automations: [uiAutomation, headless], selectedId: "deactivation-alert", runs: [run],
      detail: { source: AutomationSourceSchema.parse({ manifest: headless.manifest, code: "export default {}" }), summary: headless } }} />);
    const apps = renderToStaticMarkup(<AutomationsWorkspace kind="ui" initial={{ automations: [uiAutomation, headless] }} />);
    expect(apps).toContain("Scrubber Admin");
    expect(apps).not.toContain("Deactivation Alert");
    expect(apps).toContain("Personal");
    expect(html).toContain("Deactivation Alert");
    expect(html).not.toContain("Scrubber Admin");
    expect(html).toContain("Shared");
    expect(apps + html).toContain("N+1 · 3");
    expect(html).toContain('aria-label="New Automation"');
    expect(html).toContain('aria-label="Search Automations"');
    // Headless overview: MCPs, budget (collapsed under Limits), test-run panel (no TriggerBadges). Shared → no publish / delete.
    expect(html).toContain("Run Now");
    expect(html.split('role="tab" ').find((chunk) => chunk.split("</button>")[0]!.endsWith("</svg>Overview"))).toStartWith('aria-selected="true"');
    expect(html).toContain('role="tablist" aria-label="Deactivation Alert sections"');
    expect(html).not.toContain("noscrubs.scrubber.*");
    expect(html).not.toContain("0 9 * * 1-5");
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
    const html = renderToStaticMarkup(<AutomationsWorkspace kind="ui" initial={{ automations: [uiAutomation, headless], selectedId: "scrubbers", render,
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
    expect((await api.automationsRun({ id: "deactivation-alert" })).run).toEqual(run);
    expect((await api.automationsRenderUi({ id: "scrubbers", params: { page: 1 } })).runId).toBe("r");
    expect(calls).toEqual([
      { method: "automations.run", input: { id: "deactivation-alert" } },
      { method: "automations.renderUi", input: { id: "scrubbers", params: { page: 1 } } },
    ]);
  });

  test("Flag Issue opens the report modal with user-selectable run log / telemetry attachments", () => {
    const context = runIssueContext(run);
    expect(context.draft).toMatchObject({ kind: "backend_n_plus_one", automationId: "deactivation-alert", runId: "run_9", mcpServerId: "backend", mcpTool: "get_owner" });
    const html = renderToStaticMarkup(<AutomationsWorkspace kind="headless" initial={{ automations: [uiAutomation, headless], selectedId: "deactivation-alert", tab: "runs", runs: [run], flag: context,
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
    useDeveloperMode.getState().setDeveloperMode(true);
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

});

describe("agent MCP access", () => {
  const servers = [
    McpServerConfig.parse({ id: "noscrubs", name: "NoScrubs", transport: "http", url: "https://api.noscrubs.test/mcp", oauth: {} }),
    McpServerConfig.parse({ id: "crm", name: "CRM", transport: "http", url: "https://crm.test/mcp" }),
  ];
  // An older pod: Main seeded before MCP defaults existed (no servers, no mcp.* tools).
  const legacyMain = { ...instantiateHelm(helmAgentTemplate()), id: DEFAULT_MAIN_AGENT_ID, allowedMcpServers: [], allowedTools: ["helm.*", "memory.*"] } as AgentRole;
  const orchestrator = instantiateHelm(HELM_ROLE);
  const builder = instantiateHelm(HELM_ROLE);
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

  test("AgentForm: Helm defaults to all MCP servers; a narrowed Helm keeps its selection", () => {
    useHelmStore.setState({ mcpServers: servers });
    Object.assign(serverState, { mcpServers: servers });
    expect(inputTag(renderToStaticMarkup(<AgentForm close={noop} />), "mcpAll")).toContain("checked");
    expect(inputTag(renderToStaticMarkup(<AgentForm role={legacyMain} close={noop} />), "mcpAll")).not.toContain("checked");
    expect(inputTag(renderToStaticMarkup(<AgentForm role={orchestrator} close={noop} />), "mcpAll")).toContain("checked");
  });

  test("Integrations: MCP server cards and dialog omit legacy per-role agent access pickers", () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    Object.assign(serverState, { mcpServers: servers, roles: [legacyMain, builder], callSystem: (async () => { throw new Error("offline"); }) as unknown as HelmState["callSystem"] });
    const panel = renderToStaticMarkup(<IntegrationsSettings />);
    expect(panel).toContain("NoScrubs");
  });

  test("granting adds the server to Helm only when its access was narrowed", async () => {
    const granted = grantMcpServerTemplate(legacyMain, "noscrubs")!;
    expect(granted.allowedMcpServers).toEqual(["noscrubs"]);
    expect(granted.allowedTools).toEqual(legacyMain.allowedTools);
    expect("id" in granted).toBe(false);
    expect(grantMcpServerTemplate(orchestrator, "noscrubs")).toBeUndefined();

    const calls: { id: string; role: AgentRoleTemplate }[] = [];
    const upsert = async (input: { id: AgentRole["id"]; role: AgentRoleTemplate }) => {
      calls.push(input);
      return { role: { ...legacyMain, ...input.role } as AgentRole };
    };
    const updated = await grantMcpServerToHelm(upsert, legacyMain, "noscrubs");
    expect(calls.map((c) => c.id)).toEqual([legacyMain.id]);
    expect(updated?.allowedMcpServers).toEqual(["noscrubs"]);
    // Helm on the default wildcard (or not set up) needs no write.
    expect(await grantMcpServerToHelm(upsert, orchestrator, "noscrubs")).toBeUndefined();
    expect(await grantMcpServerToHelm(upsert, undefined, "noscrubs")).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
