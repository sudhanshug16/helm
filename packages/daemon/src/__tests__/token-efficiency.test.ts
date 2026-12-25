import { afterAll, describe, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, type AgentRole, type McpServerConfig, type Thread, type ThreadMessage } from "@helm/protocol";
import { chatInstructions, isDeepPrompt, routeChat } from "../agents/chat-routing";
import { appsAndAutomationsPromptSection } from "../agents/automation-tools";
import { mcpServerInventory } from "../agents/mcp-access";
import { compactMcpCallResult, compactToolParams, compactToolSummary, promptToolNames } from "../agents/mcp-compact";
import { okResult, STRUCTURED_CONTENT_MAX_CHARS } from "../mcp/server";
import type { McpCallResult, McpToolInfo } from "../tools/mcp-client";
import { connectorSummaryLine, skillIndexSection, summarizeSkill } from "../agents/runtime";
import { capAriaSnapshot, clipUrl, compactMatterHit, compactTab, compactWebApp, userActivityView } from "../agents/tools";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

afterAll(cleanupDirs);

const GUIDE_BODY = "Step 7: open the S2B portal and approve the batch. GUIDE_BODY_SECRET_STEP";
const BROWSER_GUIDE_BODY = "# Slack browser login\n\nOpen the Slack web app and sign in with SSO.\n\nBROWSER_GUIDE_BODY_MARKER";

function seedMemory(t: TestDaemon) {
  const { memory, skills } = t.daemon.core;
  const write = (label: string, content: string) => {
    const block = memory.ensureWorkingBlock({ scope: "global", scopeId: "global", label, updatedBy: "owner" });
    return memory.updateWorkingBlock({ id: block.id, content, expectedVersion: block.version, updatedBy: "owner" });
  };
  write("owner-prefs", "Prefers terse replies. PINNED_MARKER");
  // A legacy guide:* runbook (+ its description fact) migrates into a skill; another is authored directly.
  write("guide:s2b-vendor-payments", `# Vendor payments\n\n${GUIDE_BODY}`);
  memory.upsertFact({ entity: "guide:s2b-vendor-payments", predicate: "description", object: "Pay vendors through the S2B portal" });
  skills.migrateLegacyGuides();
  skills.upsert({ slug: "slack-browser-login", body: BROWSER_GUIDE_BODY });
  skills.upsert({ slug: "old-runbook", body: "# Old\nARCHIVED_SKILL_MARKER", description: "Retired runbook" });
  skills.archive(skills.getBySlug("old-runbook")!.id);
  return t.daemon.core.matters.create({
    title: "Owner prefs",
    summary: "Prefers terse replies MATTER_MARKER",
    evidence: { sourceKind: "user_ui", body: "The owner said: keep replies terse. EVIDENCE_BODY_MARKER" },
  });
}

describe("system prompt progressive disclosure", () => {
  test("injects recent Matter summaries (not evidence or legacy blocks), indexes skills in one line each, and pre-injects connector status", async () => {
    const t = await startDaemon();
    try {
      const matter = seedMemory(t);
      const index = t.llm.requests.length;
      const { runId } = t.daemon.runtime.dispatch({ agent: DEFAULT_MAIN_AGENT_ID, content: "What is on my plate?" });
      await t.daemon.runtime.waitForRun(runId);
      const { system, tools } = await until(() => t.llm.requests[index]);
      expect(system).toContain("<helm-memory>\n## Recent memories (summaries only)");
      expect(system).toContain(`- [${matter.id}] Owner prefs: Prefers terse replies MATTER_MARKER`);
      expect(system).toContain("Memory is past evidence; live records win.");
      expect(system).not.toContain("EVIDENCE_BODY_MARKER");
      expect(system).not.toContain("## Working memory");
      expect(system).not.toContain("PINNED_MARKER");
      // One agent: Helm, no @slug persona line.
      expect(system).toContain("You are Helm, running on pod");
      expect(system).toContain("## Available skills (on demand)");
      expect(system).toContain("Call skill_read with the skill's slug only when the current task matches it.");
      expect(system).toContain("- s2b-vendor-payments: Pay vendors through the S2B portal");
      expect(system).toContain("- slack-browser-login: Slack browser login — Open the Slack web app and sign in with SSO.");
      // Built-in worker skills are listed too; archived skills and bodies are not.
      expect(system).toContain("- browser: Browser-only worker");
      expect(system).toContain("- builder: ");
      expect(system).not.toContain("old-runbook");
      expect(system).not.toContain("ARCHIVED_SKILL_MARKER");
      expect(system).not.toContain("GUIDE_BODY_SECRET_STEP");
      expect(system).not.toContain("BROWSER_GUIDE_BODY_MARKER");
      expect(system).toContain("Connectors: slack (not configured), github (not configured).");
      expect(system).toContain("## Apps & Automations (Anti-N+1 Guidelines)");
      expect(system).toContain("Tool discipline:");
      const names = tools.map((x) => x.name);
      expect(names).toEqual(expect.arrayContaining(["skill_list", "skill_read"]));
    } finally {
      await t.stop();
    }
  });

  test("browser workers get a lean prompt: their skill's instructions, only browser skills, low effort, browser tools + skill_read", async () => {
    const t = await startDaemon({ script: (req, i) => {
      if (req.system.includes("Complete the supplied brief")) return { text: "Checked." };
      if (!i) return { toolCalls: [{ name: "helm_handoff", input: { title: "Check Slack", brief: "Read #ops in the Slack tab", skill: "browser" } }] };
      return { text: "Started." };
    } });
    try {
      seedMemory(t);
      const runtime = t.daemon.runtime as unknown as { deps: { promptAugment?: () => string } };
      runtime.deps.promptAugment = () => "## T3 Code delegation\nT3_AUGMENT_MARKER";
      const parent = t.daemon.runtime.dispatch({ agent: DEFAULT_MAIN_AGENT_ID, content: "Check #ops in Slack" });
      await t.daemon.runtime.waitForRun(parent.runId);
      await until(() => t.daemon.core.listThreadMessages(parent.threadId).items.some((m) => m.content.includes("Checked.")));
      const main = t.llm.requests[0]!;
      expect(main.system).toContain("## Apps & Automations (Anti-N+1 Guidelines)");
      expect(main.system).toContain("T3_AUGMENT_MARKER");
      const worker = t.llm.requests.find((r) => r.system.includes("Complete the supplied brief"))!;
      expect(worker.system).toContain("## Skill: browser");
      expect(worker.system).toContain(t.daemon.core.skills.getBySlug("browser")!.body.split("\n")[2]!);
      expect(worker.system).not.toContain("## Apps & Automations (Anti-N+1 Guidelines)");
      expect(worker.system).not.toContain("T3_AUGMENT_MARKER");
      expect(worker.system).toContain("## Available skills (on demand)");
      expect(worker.system).toContain("- slack-browser-login:");
      expect(worker.system).not.toContain("s2b-vendor-payments");
      expect(worker.system).not.toContain("- builder:");
      expect(worker.system).not.toContain("## Recent memories");
      expect(worker.system.length).toBeLessThan(main.system.length);
      expect(worker.config.effort).toBe("low");
      expect(t.daemon.core.listThreads().items.find((x) => x.handoff)?.handoff).toMatchObject({ skill: "browser", effort: "low" });
      const names = worker.tools.map((x) => x.name);
      expect(names).toContain("skill_read");
      expect(names).not.toContain("skill_list");
      expect(names.every((n) => n.startsWith("helm_browser_") || n === "skill_read")).toBe(true);
    } finally {
      await t.stop();
    }
  });

  test("a custom skill's tool scope locks its worker; denied calls are refused at invoke time", async () => {
    const t = await startDaemon({ script: (req, i) => {
      if (req.system.includes("Complete the supplied brief")) return { text: "Done." };
      if (!i) return { toolCalls: [{ name: "helm_handoff", input: { title: "Read docs", brief: "Summarize the payments runbook", skill: "docs-reader" } }] };
      return { text: "Started." };
    } });
    try {
      t.daemon.core.skills.upsert({ slug: "docs-reader", body: "# Docs reader\nDOCS_READER_MARKER", scopeTools: ["skill_*"], defaultEffort: "medium" });
      const parent = t.daemon.runtime.dispatch({ agent: DEFAULT_MAIN_AGENT_ID, content: "Summarize the payments runbook in the background" });
      await t.daemon.runtime.waitForRun(parent.runId);
      await until(() => t.daemon.core.listThreadMessages(parent.threadId).items.some((m) => m.content.includes("Done.")));
      const worker = t.llm.requests.find((r) => r.system.includes("Complete the supplied brief"))!;
      expect(worker.system).toContain("DOCS_READER_MARKER");
      expect(worker.tools.map((x) => x.name).sort()).toEqual(["skill_list", "skill_read"]);
      const job = t.daemon.core.listThreads().items.find((x) => x.handoff)!;
      expect(job.handoff).toMatchObject({ skill: "docs-reader", effort: "medium" });
      const denied = await t.daemon.tools.invoke("helm_task_list", {}, {
        requester: { type: "owner", id: "owner", name: "Owner" }, roleId: DEFAULT_MAIN_AGENT_ID, threadId: job.id,
      });
      expect(denied).toMatchObject({ status: "denied" });
      expect((denied as { reason: string }).reason).toContain("docs-reader");
    } finally {
      await t.stop();
    }
  });

  test("summarizeSkill, skillIndexSection and connectorSummaryLine stay one short line", () => {
    expect(summarizeSkill("---\nname: x\n---\n# Refunds\n\n- Issue refunds from Admin.\n")).toBe("Refunds — Issue refunds from Admin.");
    expect(summarizeSkill(`# Title\n\n${"word ".repeat(100)}`).length).toBeLessThanOrEqual(140);
    const skill = (slug: string, description = "", body = "") => ({ slug, title: slug, description, body });
    expect(skillIndexSection([])).toBeUndefined();
    expect(skillIndexSection([skill("refunds", "Issue refunds"), { ...skill("old", "x"), archivedAt: "2026-01-01T00:00:00.000Z" }]))
      .toBe("## Available skills (on demand)\nCall skill_read with the skill's slug only when the current task matches it.\n- refunds: Issue refunds");
    expect(skillIndexSection([skill("refunds", "Issue refunds"), skill("browser", "Browser-only worker")], { browserOnly: true })).toBeUndefined();
    expect(skillIndexSection([skill("gmail-login", "Sign in to Gmail")], { browserOnly: true })).toContain("- gmail-login: Sign in to Gmail");
    expect(connectorSummaryLine([{ kind: "slack", enabled: true, status: "connected" }, { kind: "github", enabled: false, status: "connected" }]))
      .toStartWith("Connectors: slack (connected), github (disabled).");
  });
});

describe("skill_list / skill_read", () => {
  test("list non-archived skills and read a full body by slug or id; unknown or archived skills error", async () => {
    const t = await startDaemon();
    try {
      seedMemory(t);
      const call = (name: string, args: Record<string, unknown>) =>
        t.rpc("tools.call", { name, arguments: args, asRole: DEFAULT_MAIN_AGENT_ID });
      const list = await call("skill_list", {});
      expect(list.status).toBe("ok");
      const slugs = (list.output.skills as { slug: string; builtin: boolean; title: string; description: string }[]).map((x) => x.slug);
      expect(slugs).toEqual(expect.arrayContaining(["browser", "builder", "general", "s2b-vendor-payments", "slack-browser-login"]));
      expect(slugs).not.toContain("old-runbook");
      expect(list.output.skills.find((x: { slug: string }) => x.slug === "browser")).toMatchObject({ builtin: true, title: "Browser worker" });
      expect(JSON.stringify(list.output)).not.toContain("GUIDE_BODY_SECRET_STEP");

      const read = await call("skill_read", { slug: "s2b-vendor-payments" });
      expect(read.status).toBe("ok");
      expect(read.output).toMatchObject({ slug: "s2b-vendor-payments", title: "Vendor payments", description: "Pay vendors through the S2B portal", builtin: false });
      expect(read.output.body).toContain("GUIDE_BODY_SECRET_STEP");
      expect((await call("skill_read", { id: read.output.id })).output.slug).toBe("s2b-vendor-payments");
      expect(t.daemon.core.listDecisions({}).items).toHaveLength(0);

      const missing = await call("skill_read", { slug: "nope" });
      expect(missing.status).toBe("error");
      expect(missing.error).toContain('unknown skill "nope"');
      expect((await call("skill_read", { slug: "old-runbook" })).status).toBe("error");
      expect((await call("skill_read", {})).status).toBe("error");
      // Not a back door into memory blocks.
      const plain = await call("skill_read", { slug: "owner-prefs" });
      expect(plain.status).toBe("error");
      expect(JSON.stringify(plain)).not.toContain("PINNED_MARKER");
    } finally {
      await t.stop();
    }
  });
});

describe("routeChat effort", () => {
  const role = (effort?: AgentRole["modelConfig"]["effort"]) =>
    ({ id: "agt_1", allowedTools: [], modelConfig: { provider: "anthropic", model: "claude-opus-5-5", ...(effort && { effort }) } }) as unknown as AgentRole;
  const thread = (handoff?: Partial<NonNullable<Thread["handoff"]>>, kind: Thread["kind"] = "side_chat") =>
    ({ id: "thr_1", kind, ...(handoff && { handoff: { originRunId: "run_1", skill: "general", ...handoff } }) }) as unknown as Thread;
  const said = (content: string) => [{ authorType: "owner", content }] as unknown as ThreadMessage[];

  test("browser handoffs default to low and respect an explicit effort", () => {
    expect(routeChat(role("high"), thread({ skill: "browser" }), said("x")).modelConfig.effort).toBe("low");
    expect(routeChat(role("high"), thread({ skill: "browser", effort: "high" }), said("x")).modelConfig.effort).toBe("high");
    expect(routeChat(role("high"), thread({ skill: "builder", effort: "medium" }), said("x")).modelConfig.effort).toBe("medium");
  });

  test("routine chats step high down to medium; deep prompts keep high; lower configs are never upgraded", () => {
    expect(routeChat(role("high"), thread(), said("What did Sam say in #ops about the refund?")).modelConfig.effort).toBe("medium");
    expect(routeChat(role("high"), thread(), said("Debug why the refund webhook fails in prod")).modelConfig.effort).toBe("high");
    expect(routeChat(role("high"), thread(), said("x".repeat(1300))).modelConfig.effort).toBe("high");
    expect(routeChat(role("low"), thread(), said("Refactor the billing module")).modelConfig.effort).toBe("low");
    expect(routeChat(role("medium"), thread(), said("hi")).modelConfig.effort).toBe("medium");
    const none = role("none");
    expect(routeChat(none, thread(), said("hi"))).toBe(none);
    const owner = role("high");
    expect(routeChat(owner, thread(undefined, "task_thread"), said("hi"))).toBe(owner);
    expect(isDeepPrompt("Implement the new importer")).toBe(true);
    expect(isDeepPrompt("Show my unread Slack DMs")).toBe(false);
  });

  test("chat instructions carry concise tool discipline", () => {
    const main = chatInstructions(thread());
    expect(main).toContain("For a quick single-tab read or screenshot, act directly instead of handing off.");
    expect(main).toContain("never repeat discovery");
    expect(chatInstructions(thread({ skill: "browser" }))).toContain("Tool discipline:");
  });
});

describe("compact tool outputs", () => {
  test("browser tabs drop favicons and default flags and bound long URLs", () => {
    const url = `https://app.slack.com/client/T1/C1?${"q=1&".repeat(80)}`;
    const tab = compactTab({ tabId: 3, url, title: "Slack", favIconUrl: "data:image/png;base64,AAAA", pinned: false, active: true, loading: false, agentActive: false, paused: false });
    expect(tab).toEqual({ tabId: 3, url: "https://app.slack.com/client/T1/C1?…", title: "Slack", active: true });
    expect(clipUrl(`https://x.dev/${"a".repeat(300)}`, 160).length).toBe(160);
    const app = { id: "slack", name: "Slack", url: "https://app.slack.com", icon: `data:image/png;base64,${"A".repeat(400)}`, order: 0, createdAt: "2026-01-01T00:00:00.000Z" };
    expect(compactWebApp(app)).not.toHaveProperty("icon");
    expect(compactWebApp({ ...app, icon: "💬" })).toHaveProperty("icon", "💬");
  });

  test("matter hits drop bookkeeping fields; ARIA snapshots cap at a line boundary", () => {
    const hit = compactMatterHit({
      id: "mtr_01J00000000000000000000000", title: "T", summary: "S", firstOccurredAt: "2026-01-01T00:00:00.000Z", lastOccurredAt: "2026-01-02T00:00:00.000Z",
      lockVersion: 3, searchRevision: 3, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", eventCount: 1,
      associations: [{ id: "medg_01J00000000000000000000000", matterId: "mtr_01J00000000000000000000000", entityType: "project", entityId: "prj_x", state: "tentative", origin: "model_inference", createdAt: "2026-01-01T00:00:00.000Z" }],
      events: [{ id: "mev_01J00000000000000000000000", sourceKind: "user_ui", sourceKey: "", body: "b", metadata: {}, occurredAt: "2026-01-01T00:00:00.000Z", decision: "remember", createdAt: "2026-01-01T00:00:00.000Z" }],
      links: [],
    });
    expect(hit).toEqual({
      id: "mtr_01J00000000000000000000000", title: "T", summary: "S", lastOccurredAt: "2026-01-02T00:00:00.000Z", lockVersion: 3,
      associations: ["project:prj_x (tentative)"], events: [{ at: "2026-01-01T00:00:00.000Z", source: "user_ui", body: "b" }],
    });
    const snap = Array.from({ length: 2000 }, (_, i) => `- button "Item ${i}" [ref=e${i}]`).join("\n");
    const capped = capAriaSnapshot({ ok: true, ariaSnapshot: snap }, 1000);
    expect(capped.ariaSnapshot.length).toBeLessThan(1200);
    expect(capped.ariaSnapshot).toMatch(/more lines omitted/);
    expect(capAriaSnapshot({ ok: true, ariaSnapshot: "short" })).toEqual({ ok: true, ariaSnapshot: "short" });
  });

  test("helm_user_activity defaults to 10 entries and drops fields the label repeats", async () => {
    const t = await startDaemon();
    try {
      const now = Date.now();
      await t.rpc("activity.record", {
        entries: Array.from({ length: 15 }, (_, i) => ({
          id: `v${i}`, ts: new Date(now - (i + 1) * 1000).toISOString(), kind: "web_app", section: "app", title: `Order #${i}`, appName: "Admin", appId: "app_admin",
          url: `https://manage.example.com/admin/orders/${i}?${"view=full&".repeat(30)}`,
        })),
      });
      const res = await t.rpc("tools.call", { name: "helm_user_activity", arguments: {} });
      expect(res.output.entries).toHaveLength(10);
      const [first] = res.output.entries;
      expect(first).toMatchObject({ id: "v0", label: 'Admin — "Order #0"', appId: "app_admin" });
      expect(first).not.toHaveProperty("title");
      expect(first).not.toHaveProperty("appName");
      expect(first.url.length).toBeLessThanOrEqual(140);
      expect(userActivityView(t.daemon.core, { limit: 15 }).entries).toHaveLength(15);
      expect(JSON.stringify(res.output).length).toBeLessThan(4000);
    } finally {
      await t.stop();
    }
  });
});

/* ------------------------------ MCP payloads ------------------------------ */

const NOSCRUBS_RECORD = {
  id: 71478,
  status: "delivered",
  customer: { id: 9912, name: "Ada Lovelace", email: "ada@example.com", phone: "+1 555 0100" },
  items: Array.from({ length: 24 }, (_, i) => ({ sku: `SKU-${i}`, name: `Scrub set "${i}"`, qty: i + 1, price: 19.5 + i })),
  notes: "Leave at the front desk.\nRing twice.",
  createdAt: "2026-12-01T10:00:00Z",
};

function noscrubsTools(n = 30): McpToolInfo[] {
  return Array.from({ length: n }, (_, i) => ({
    name: i === 0 ? "records_get" : i === 1 ? "record_versions" : `tool_${i}`,
    description: `Reads backend records of kind ${i} by id or filter, with optional includes. ${"Supports pagination, sorting and field selection. ".repeat(4)}`,
    inputSchema: {
      type: "object",
      properties: {
        resource: { type: "string", description: "Resource name, e.g. orders. ".repeat(6) },
        id: { anyOf: [{ type: "string" }, { type: "number" }], description: "Record id" },
        includes: { type: "array", items: { type: "string", enum: ["customer", "items", "payments", "events"] } },
        page_size: { type: "integer", minimum: 1, maximum: 200, default: 25 },
      },
      required: ["resource", "id"],
      additionalProperties: false,
    },
  }));
}

describe("MCP payload size", () => {
  const upstream = (r: McpCallResult): McpCallResult => r;

  test("mcp_call unwraps structuredContent once and drops its duplicate text + meta alias", () => {
    const meta = { helm: { sqlCount: 2, durationMs: 14 } };
    const raw = upstream({ content: [{ type: "text", text: JSON.stringify(NOSCRUBS_RECORD) }], structuredContent: NOSCRUBS_RECORD, _meta: meta, meta });
    const out = compactMcpCallResult(raw);
    expect(out).toEqual({ result: NOSCRUBS_RECORD, _meta: meta });
    // Before: the raw result went through okResult (content text + structuredContent) → ~4× the record.
    const record = JSON.stringify(NOSCRUBS_RECORD).length;
    const before = JSON.stringify(okResultLegacy(raw)).length;
    const after = JSON.stringify(okResult(out)).length;
    const textBefore = String(okResultLegacy(raw).content[0]!.text).length;
    const textAfter = String(okResult(out).content[0]!.text).length;
    console.log(`mcp_call (${record}-char record): wire ${before} → ${after} chars; content text ${textBefore} → ${textAfter} chars`);
    expect(record).toBeGreaterThan(STRUCTURED_CONTENT_MAX_CHARS);
    expect(before).toBeGreaterThan(record * 4);
    // JSON-RPC escaping of the one text copy is the only overhead left.
    expect(after).toBeLessThan(record * 1.4);
    expect(textAfter).toBeLessThan(record + 100);
    // The model-facing text is the record itself, not JSON escaped inside JSON.
    expect(String(okResult(out).content[0]!.text)).not.toContain('\\"id\\"');
  });

  test("mcp_call parses a lone JSON text block once, keeps plain text, isError, prose and images", () => {
    expect(compactMcpCallResult({ content: [{ type: "text", text: JSON.stringify([{ id: 1 }]) }] })).toEqual({ result: [{ id: 1 }] });
    expect(compactMcpCallResult({ content: [{ type: "text", text: "Not found: order 9" }], isError: true })).toEqual({ ok: false, isError: true, text: "Not found: order 9" });
    expect(compactMcpCallResult({ content: [{ type: "text", text: "{broken" }] })).toEqual({ text: "{broken" });
    expect(compactMcpCallResult({ content: [{ type: "text", text: "Found 1 order" }], structuredContent: { rows: [1] } })).toEqual({ result: { rows: [1] }, text: "Found 1 order" });
    expect(compactMcpCallResult({ content: [] })).toEqual({ result: null });
    const withImage = compactMcpCallResult({
      content: [{ type: "text", text: "chart" }, { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }, { type: "resource", resource: { uri: "file:///a" } }],
    });
    expect(withImage).toEqual({ text: "chart", screenshot: { mimeType: "image/png", base64: "iVBORw0KGgo=" }, content: [{ type: "resource", resource: { uri: "file:///a" } }] });
    const mcp = okResult(withImage);
    expect(mcp.content[1]).toEqual({ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
    expect(String(mcp.content[0]!.text)).not.toContain("iVBORw0KGgo=");
  });

  test("okResult mirrors structuredContent only for small outputs", () => {
    const small = okResult({ ok: true, id: 1 });
    expect(small.structuredContent).toEqual({ ok: true, id: 1 });
    const big = { rows: Array.from({ length: 40 }, (_, i) => ({ id: i, name: `row ${i}`, status: "delivered" })) };
    const res = okResult(big);
    expect(JSON.stringify(big).length).toBeGreaterThan(STRUCTURED_CONTENT_MAX_CHARS);
    expect(res).not.toHaveProperty("structuredContent");
    expect(JSON.parse(String(res.content[0]!.text))).toEqual(big);
    expect(okResult({ ok: false, error: "x".repeat(2000) }).isError).toBe(true);
  });

  test("mcp_list_tools is compact by default and returns full schemas on request", async () => {
    const t = await startDaemon();
    try {
      await t.rpc("mcp.servers.register", { id: "noscrubs", name: "NoScrubs", transport: "http", url: "https://api.noscrubs.test/mcp" });
      const tools = noscrubsTools(30);
      (t.daemon.mcpClients as unknown as { discoverTools: () => Promise<McpToolInfo[]> }).discoverTools = async () => tools;
      const legacy = JSON.stringify({ servers: { noscrubs: tools.map((x) => ({ name: x.name, description: x.description, inputSchema: x.inputSchema })) } }).length;

      const compact = await t.rpc("tools.call", { name: "mcp_list_tools", arguments: { server: "noscrubs" } });
      const summaries = compact.output.servers.noscrubs;
      expect(summaries).toHaveLength(30);
      expect(summaries[0]).toBe("records_get(resource*, id*, includes: [], page_size): Reads backend records of kind 0 by id or filter, with optional includes.");
      const size = JSON.stringify(compact.output).length;
      console.log(`mcp_list_tools (30 tools): legacy ${legacy} chars → compact ${size} chars`);
      expect(size).toBeLessThan(4000);
      expect(size).toBeLessThan(legacy / 5);

      const one = await t.rpc("tools.call", { name: "mcp_list_tools", arguments: { server: "noscrubs", tool: "record_versions" } });
      expect(one.output.servers.noscrubs).toEqual([{ name: "record_versions", description: tools[1]!.description, inputSchema: tools[1]!.inputSchema }]);
      const fuzzy = await t.rpc("tools.call", { name: "mcp_list_tools", arguments: { tool: "RECORD" } });
      expect(fuzzy.output.servers.noscrubs.map((x: { name: string }) => x.name)).toEqual(["records_get", "record_versions"]);
      const missing = await t.rpc("tools.call", { name: "mcp_list_tools", arguments: { server: "noscrubs", tool: "nope" } });
      expect(missing.output.servers.noscrubs).toMatchObject({ error: "tool_not_found" });
      const full = await t.rpc("tools.call", { name: "mcp_list_tools", arguments: { server: "noscrubs", full: true } });
      expect(full.output.servers.noscrubs[5].inputSchema).toEqual(tools[5]!.inputSchema);
    } finally {
      await t.stop();
    }
  });

  test("mcp_call returns the unwrapped upstream result", async () => {
    const t = await startDaemon();
    try {
      await t.rpc("mcp.servers.register", { id: "noscrubs", name: "NoScrubs", transport: "http", url: "https://api.noscrubs.test/mcp" });
      (t.daemon.mcpClients as unknown as { callTool: () => Promise<McpCallResult> }).callTool = async () =>
        ({ content: [{ type: "text", text: JSON.stringify(NOSCRUBS_RECORD) }], structuredContent: NOSCRUBS_RECORD, _meta: { helm: { sqlCount: 1 } }, meta: { helm: { sqlCount: 1 } } });
      const res = await t.rpc("tools.call", { name: "mcp_call", arguments: { server: "noscrubs", tool: "records_get", arguments: { resource: "orders", id: 71478 } } });
      expect(res.output).toEqual({ result: NOSCRUBS_RECORD, _meta: { helm: { sqlCount: 1 } } });
    } finally {
      await t.stop();
    }
  });

  test("the prompt names cached MCP tools on one line for allowed servers only", () => {
    const servers: McpServerConfig[] = [
      { id: "noscrubs", name: "NoScrubs", transport: "http", url: "https://api.noscrubs.test/mcp", enabled: true, env: {}, headers: {}, args: [] } as unknown as McpServerConfig,
      { id: "crm", name: "CRM", transport: "http", url: "https://crm.test/mcp", enabled: true, env: {}, headers: {}, args: [] } as unknown as McpServerConfig,
    ];
    const names = ["schema_describe", "records_get", "records_list", "record_versions", "record_comments"];
    const inv = mcpServerInventory(servers, undefined, { allowedMcpServers: ["noscrubs"] }, (id) => (id === "noscrubs" || id === "crm" ? names : undefined));
    expect(inv[0]!.tools).toEqual(names);
    expect(inv[1]).not.toHaveProperty("tools");
    const prompt = appsAndAutomationsPromptSection({ mcpServers: inv });
    expect(prompt).toContain("- noscrubs (NoScrubs, http): auth static auth; agent access allowed\n  tools: schema_describe, records_get, records_list, record_versions, record_comments");
    expect(prompt.match(/ {2}tools: /g)).toHaveLength(1);
    expect(prompt).toContain("page_size 10-15");
    const many = Array.from({ length: 40 }, (_, i) => `t${i}`);
    expect(promptToolNames(many)).toBe(`${many.slice(0, 25).join(", ")} …(+15)`);
  });

  test("system prompt lists tools the daemon already discovered", async () => {
    const t = await startDaemon();
    try {
      await t.rpc("mcp.servers.register", { id: "noscrubs", name: "NoScrubs", transport: "http", url: "https://api.noscrubs.test/mcp" });
      (t.daemon.mcpClients as unknown as { toolCache: Map<string, McpToolInfo[]> }).toolCache.set("noscrubs", noscrubsTools(3));
      expect(t.daemon.mcpClients.cachedTools("noscrubs")?.map((x) => x.name)).toEqual(["records_get", "record_versions", "tool_2"]);
      const index = t.llm.requests.length;
      const { runId } = t.daemon.runtime.dispatch({ agent: DEFAULT_MAIN_AGENT_ID, content: "Look up order 71478 in noscrubs" });
      await t.daemon.runtime.waitForRun(runId);
      const { system } = await until(() => t.llm.requests[index]);
      expect(system).toContain("- noscrubs (NoScrubs, http): auth static auth; agent access allowed\n  tools: records_get, record_versions, tool_2");
    } finally {
      await t.stop();
    }
  });
});

/** The pre-fix `okResult` (always mirrors structuredContent), to measure the old payload. */
function okResultLegacy(output: unknown) {
  const text = JSON.stringify(output);
  return { content: [{ type: "text", text }], structuredContent: output, isError: false };
}

describe("compact MCP tool summaries", () => {
  test("required params come first with *, descriptions keep only the first sentence", () => {
    expect(compactToolParams({ type: "object", properties: { a: {}, b: {}, c: {} }, required: ["c"] })).toEqual(["c*", "a", "b"]);
    // Names alone made agents send `filters` as an object: shapes they cannot guess are spelled out.
    expect(compactToolParams({ type: "object", required: ["resource"], properties: {
      resource: { type: "string" }, page: { type: "integer" }, scopes: { type: "array", items: { type: "string" } },
      filters: { type: "array", items: { type: "object", required: ["field", "op"], properties: { field: { type: "string" }, op: { enum: ["eq", "in"] }, value: {} } } },
      sort: { anyOf: [{ type: "object", properties: { dir: { enum: ["asc", "desc"] } } }, { type: "null" }] },
    } })).toEqual(["resource*", "page", "scopes: []", "filters: [{field*, op*: eq|in, value}]", "sort: {dir: asc|desc}"]);
    expect(compactToolParams(undefined as unknown as Record<string, unknown>)).toEqual([]);
    expect(compactToolSummary({ name: "ping", inputSchema: { type: "object" } })).toBe("ping()");
    const long = compactToolSummary({ name: "x", description: "a".repeat(300), inputSchema: {} });
    expect(long.length).toBeLessThanOrEqual("x(): ".length + 100);
    expect(long.endsWith("…")).toBe(true);
  });
});
