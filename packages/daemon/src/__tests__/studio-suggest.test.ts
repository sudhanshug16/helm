import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmError } from "@helm/core";
import {
  type AgentRole,
  type AppDoc,
  applyStudioEdit,
  createBlankApp,
  type StudioConnectionMetadata,
  type StudioOp,
  type StudioSuggestInput,
} from "@helm/protocol";
import { LlmError, type LlmRequest, type MockTurn } from "../llm/router";
import { StudioSuggestError, suggestStudioEdit } from "../studio/suggest";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const MOCK_ACP = join(import.meta.dir, "fixtures", "mock-acp-agent.ts");

// ---------------------------------------------------------------------------
// Fixtures: an Orientations App with Home (filters + table + count) and Roll call
// (record detail + roster table whose batch action reads the shared record query).
// ---------------------------------------------------------------------------

const HOME = "pg_home0001" as const;
const ROLL = "pg_roll0001" as const;
const FILTERS = "cmp_filters01" as const;
const TABLE = "cmp_table0001" as const;
const DETAIL = "cmp_detail001" as const;
const ROSTER = "cmp_roster001" as const;
const Q_LIST = "qry_list0001" as const;
const Q_COUNT = "qry_count001" as const;
const Q_SESSION = "qry_session1" as const;
const Q_ROSTER = "qry_roster01" as const;

function orientationsApp(): AppDoc {
  return {
    schemaVersion: 1,
    id: "app_orient001",
    name: "Orientations",
    revision: 3,
    homePageId: HOME,
    pages: {
      [HOME]: { name: "Orientations", components: [FILTERS, TABLE] },
      [ROLL]: { name: "Roll call", params: { sessionId: { type: "id" } }, components: [DETAIL, ROSTER], returnTo: HOME },
    },
    components: {
      [FILTERS]: { type: "filters", fields: [{ key: "lead", label: "Lead", input: "text" }] },
      [TABLE]: {
        type: "table",
        query: Q_LIST,
        columns: [
          { label: "Starts", field: "starts_at", format: "datetime", sortable: true },
          { label: "Lead", field: "lead_name" },
          { label: "Attendees", field: "count", from: Q_COUNT, format: "number" },
        ],
        rowButtons: [{ label: "Open roll call", link: { kind: "page", pageId: ROLL, params: { sessionId: { row: "id" } } } }],
      },
      [DETAIL]: { type: "detail", query: Q_SESSION, titleField: "lead_name", fields: [{ label: "Starts", field: "starts_at", format: "datetime" }] },
      [ROSTER]: {
        type: "table",
        query: Q_ROSTER,
        columns: [{ label: "Scrubber", field: "id", format: "mono" }],
        selection: { when: [{ field: "status", op: "eq", value: "ORIENTATION_SCHEDULED" }] },
        batchAction: {
          label: "Mark attended",
          connection: "backend",
          tool: "mark_attended",
          input: { id: { param: "sessionId" }, scrubber_ids: { selection: true } },
          record: Q_SESSION,
          confirm: { title: "Mark {count} attended?" },
        },
      },
    },
    queries: {
      [Q_LIST]: {
        kind: "list",
        pageId: HOME,
        connection: "backend",
        resource: "sessions",
        fields: ["id", "starts_at", "lead_name"],
        filters: [{ field: "lead_name", op: "ilike", value: { input: FILTERS, key: "lead" } }],
        sort: { field: "starts_at", dir: "asc" },
        pageSize: 25,
      },
      [Q_COUNT]: {
        kind: "aggregate",
        pageId: HOME,
        connection: "backend",
        resource: "scrubbers",
        via: { parent: Q_LIST, parentField: "id", field: "session_id" },
        metrics: ["count"],
      },
      [Q_SESSION]: { kind: "get", pageId: ROLL, connection: "backend", resource: "sessions", id: { param: "sessionId" } },
      [Q_ROSTER]: {
        kind: "list",
        pageId: ROLL,
        connection: "backend",
        resource: "scrubbers",
        fields: ["id", "status"],
        filters: [{ field: "session_id", op: "eq", value: { param: "sessionId" } }],
        pageSize: 100,
      },
    },
  };
}

const backendMeta: StudioConnectionMetadata = {
  connection: "backend",
  fetchedAt: "2026-12-12T00:00:00.000Z",
  tools: [
    { name: "records_query" },
    { name: "records_get" },
    { name: "records_aggregate" },
    { name: "schema_describe" },
    { name: "mark_attended", arrayMaxItems: { scrubber_ids: 100 } },
  ],
  resources: [
    {
      resource: "sessions",
      columns: ["id", "starts_at", "lead_name", "region_id", "language"].map((name) => ({ name, type: "string" })),
      enums: { language: ["en", "es"] },
      includes: [{ name: "region", resource: "regions" }],
      scopes: ["upcoming"],
      extraFields: [],
    },
    {
      resource: "scrubbers",
      columns: ["id", "user_id", "session_id", "status"].map((name) => ({ name, type: "string" })),
      includes: [],
      scopes: [],
      extraFields: [],
    },
    { resource: "regions", columns: [{ name: "id", type: "int" }, { name: "name", type: "string" }], includes: [], scopes: [], extraFields: [] },
  ],
};

const billingMeta: StudioConnectionMetadata = {
  connection: "billing",
  fetchedAt: "2026-12-12T00:00:00.000Z",
  tools: [{ name: "records_query" }, { name: "refund_all" }],
  resources: [{ resource: "invoices", columns: [{ name: "id", type: "int" }, { name: "SECRET_MARKER_COLUMN", type: "string" }], includes: [], scopes: [], extraFields: [] }],
};

const suggestInput = (doc: AppDoc, anchor: StudioSuggestInput["anchor"], prompt = "Show the region name too"): StudioSuggestInput => ({
  appId: doc.id,
  baseRevision: doc.revision,
  anchor,
  prompt,
  metadata: [backendMeta, billingMeta],
});

const reply = (summary: string, ops: unknown[]): MockTurn => ({ text: JSON.stringify({ summary, ops }) });

/** The design context JSON the engine sent to the model. */
function sentContext(req: LlmRequest): any {
  const text = req.messages[0]?.content.map((b) => (b.type === "text" ? b.text : "")).join("") ?? "";
  const m = /```json\n([\s\S]*?)\n```/.exec(text);
  if (!m?.[1]) throw new Error("no context block");
  return JSON.parse(m[1]);
}

async function expectFailure(p: Promise<unknown>, reason: string): Promise<StudioSuggestError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(StudioSuggestError);
    const err = e as StudioSuggestError;
    expect(err.reason).toBe(reason as StudioSuggestError["reason"]);
    expect(err.code).toBe("unavailable");
    expect(err.message).toContain("Nothing was changed");
    return err;
  }
  throw new Error(`expected a ${reason} failure`);
}

// ---------------------------------------------------------------------------

let t: TestDaemon;
let builder: AgentRole;
let mcpCalls = 0;

beforeAll(async () => {
  t = await startDaemon();
  const d = t.daemon;
  d.mcpClients.register({ id: "backend", name: "Backend", transport: "http", url: "http://127.0.0.1:9/mcp" });
  d.mcpClients.register({ id: "billing", name: "Billing", transport: "http", url: "http://127.0.0.1:9/billing" });
  // Spy: suggestions must never reach an MCP server (no rows, no discovery, no writes).
  d.mcpClients.callTool = async () => {
    mcpCalls++;
    throw new Error("unexpected MCP call");
  };
  d.mcpClients.discoverTools = async () => {
    mcpCalls++;
    throw new Error("unexpected MCP discovery");
  };
  const main = d.core.roles.get(d.core.getDefaultRoleId() as string) as AgentRole;
  const { id: _id, createdAt: _c, updatedAt: _u, ...template } = main;
  builder = d.core.upsertRole({
    // Helm (the one agent) with MCP access narrowed to one server: Studio offers only that connection.
    role: { ...template, allowedMcpServers: ["backend"] },
  }).role;
});

afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

beforeEach(() => {
  t.llm.requests.length = 0;
  mcpCalls = 0;
});

describe("App Builder proposals", () => {
  test("component anchor: one tool-less request, scoped context, checked proposal, nothing saved", async () => {
    const doc = orientationsApp();
    const before = structuredClone(doc);
    t.llm.setScript([
      reply("Add the region name to the sessions table.", [
        {
          op: "upsertQuery",
          queryId: Q_LIST,
          query: { ...doc.queries[Q_LIST], fields: ["id", "starts_at", "lead_name"], includes: ["region"] },
        },
        {
          op: "updateComponent",
          componentId: TABLE,
          component: { ...doc.components[TABLE], columns: [...(doc.components[TABLE] as any).columns, { label: "Region", field: "region.name" }] },
        },
      ]),
    ]);

    const proposal = await suggestStudioEdit(t.daemon, doc, suggestInput(doc, { kind: "component", componentId: TABLE }));

    expect(proposal.baseRevision).toBe(3);
    expect(proposal.anchor).toEqual({ kind: "component", componentId: TABLE });
    expect(proposal.ops.map((o) => o.op)).toEqual(["upsertQuery", "updateComponent"]);
    expect(proposal.summary).toContain("Add the region name");
    expect(proposal.summary).toContain(`- Update table ${TABLE}`);
    expect(proposal.issues.filter((i) => i.severity === "error")).toEqual([]);

    // Exactly one model request, no tools offered, owner's configured model.
    expect(t.llm.requests).toHaveLength(1);
    const req = t.llm.requests[0] as LlmRequest;
    expect(req.tools).toEqual([]);
    expect(req.config).toEqual(builder.modelConfig);
    expect(req.system).toContain("upsertQuery");
    const ctx = sentContext(req);
    expect(ctx.anchor.kind).toBe("component");
    expect(ctx.anchor.ownedQueries.sort()).toEqual([Q_COUNT, Q_LIST].sort());
    expect(ctx.connections).toEqual([{ id: "backend", name: "Backend" }]);
    expect(ctx.metadata.map((m: any) => m.connection)).toEqual(["backend"]);
    expect(ctx.pages.find((p: any) => p.id === ROLL)).toMatchObject({ reachableFromHome: true, returnTo: HOME });
    expect(ctx.freshIds.query.length).toBeGreaterThan(0);
    const wire = JSON.stringify(req);
    // Ungranted connection metadata never reaches the model; nor do server URLs.
    expect(wire).not.toContain("SECRET_MARKER_COLUMN");
    expect(wire).not.toContain("refund_all");
    expect(wire).not.toContain("127.0.0.1:9");

    // Zero edits until acceptance: the draft is untouched and no MCP call happened.
    expect(doc).toEqual(before);
    expect(mcpCalls).toBe(0);

    // Accepting goes through the normal save path with the same base revision.
    const saved = applyStudioEdit(doc, { baseRevision: proposal.baseRevision, ops: proposal.ops }, { metadata: [backendMeta] });
    expect(saved.ok).toBe(true);
    if (saved.ok) expect((saved.doc.components[TABLE] as any).columns.at(-1)).toMatchObject({ label: "Region", field: "region.name" });
  });

  test("blank App: app anchor builds pages with the fresh ids it was given (code-fenced reply)", async () => {
    const doc = createBlankApp({ name: "Sessions", id: "app_blank0001", homePageId: "pg_blankhome" });
    t.llm.setScript((req) => {
      const { freshIds } = sentContext(req);
      const [list] = freshIds.query;
      const [filters, table] = freshIds.component;
      const ops: StudioOp[] = [
        { op: "addComponent", pageId: "pg_blankhome", componentId: filters, component: { type: "filters", fields: [{ key: "lead", label: "Lead", input: "text" }] } },
        {
          op: "upsertQuery",
          queryId: list,
          query: {
            kind: "list",
            pageId: "pg_blankhome",
            connection: "backend",
            resource: "sessions",
            scopes: ["upcoming"],
            fields: ["id", "starts_at", "lead_name"],
            filters: [{ field: "lead_name", op: "ilike", value: { input: filters, key: "lead" } }],
          },
        },
        {
          op: "addComponent",
          pageId: "pg_blankhome",
          componentId: table,
          component: { type: "table", query: list, columns: [{ label: "Starts", field: "starts_at", format: "datetime", sortable: true }, { label: "Lead", field: "lead_name" }] },
        },
      ];
      return { text: `Here you go:\n\`\`\`json\n${JSON.stringify({ summary: "Upcoming sessions with a lead filter.", ops })}\n\`\`\`` };
    });
    const proposal = await suggestStudioEdit(t.daemon, doc, suggestInput(doc, { kind: "app" }, "List upcoming sessions"));
    expect(proposal.ops).toHaveLength(3);
    expect(proposal.baseRevision).toBe(0);
    expect(proposal.issues.filter((i) => i.severity !== "warning")).toEqual([]);
    expect(proposal.summary).toContain("Add table to \"Home\"");
  });

  test("stale draft and missing anchors are refused before any model request", async () => {
    const doc = orientationsApp();
    const stale = suggestStudioEdit(t.daemon, doc, { ...suggestInput(doc, { kind: "app" }), baseRevision: 2 });
    await expect(stale).rejects.toBeInstanceOf(HelmError);
    await stale.catch((e: HelmError) => {
      expect(e.code).toBe("conflict");
      expect(e.data).toEqual({ reason: "stale_revision", currentRevision: 3 });
    });
    await expect(suggestStudioEdit(t.daemon, doc, suggestInput(doc, { kind: "component", componentId: "cmp_gone0001" }))).rejects.toMatchObject({ code: "not_found" });
    await expect(suggestStudioEdit(t.daemon, doc, suggestInput(doc, { kind: "page", pageId: "pg_gone0001" }))).rejects.toMatchObject({ code: "not_found" });
    await expect(suggestStudioEdit(t.daemon, doc, { ...suggestInput(doc, { kind: "app" }), appId: "app_other001" })).rejects.toMatchObject({ code: "bad_request" });
    expect(t.llm.requests).toHaveLength(0);
  });

  describe("authorization", () => {
    test("a query on an ungranted connection is refused", async () => {
      const doc = orientationsApp();
      t.llm.setScript([reply("Switch to billing.", [{ op: "upsertQuery", queryId: Q_LIST, query: { ...doc.queries[Q_LIST], connection: "billing", resource: "invoices", fields: ["id"], filters: undefined, sort: undefined } }])]);
      const err = await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, { kind: "component", componentId: TABLE })), "not_allowed");
      expect(err.message).toContain('"billing"');
    });

    test("a new batch action may only call a discovered, non-reserved tool on a granted connection", async () => {
      const doc = orientationsApp();
      const table = doc.components[TABLE] as any;
      const withAction = (connection: string, tool: string) => [
        {
          op: "updateComponent",
          componentId: TABLE,
          component: {
            ...table,
            selection: {},
            batchAction: { label: "Do it", connection, tool, input: { ids: { selection: true } }, confirm: { title: "Sure?" } },
          },
        },
      ];
      const anchor = { kind: "component", componentId: TABLE } as const;
      t.llm.setScript([reply("Refund.", withAction("billing", "refund_all"))]);
      await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor)), "not_allowed");
      t.llm.setScript([reply("Delete.", withAction("backend", "delete_everything"))]);
      const unknownTool = await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor)), "not_allowed");
      expect(unknownTool.message).toContain("delete_everything");
      t.llm.setScript([reply("Query as action.", withAction("backend", "records_query"))]);
      await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor)), "not_allowed");
      // Without discovered metadata the builder cannot pick a write tool at all.
      t.llm.setScript([reply("Mark.", withAction("backend", "mark_attended"))]);
      await expectFailure(suggestStudioEdit(t.daemon, doc, { ...suggestInput(doc, anchor), metadata: [] }), "not_allowed");
    });

    test("an existing action on its own tool stays editable", async () => {
      const doc = orientationsApp();
      const roster = doc.components[ROSTER] as any;
      t.llm.setScript([
        reply("Rename the button.", [{ op: "updateComponent", componentId: ROSTER, component: { ...roster, batchAction: { ...roster.batchAction, label: "Check in" } } }]),
      ]);
      const proposal = await suggestStudioEdit(t.daemon, doc, suggestInput(doc, { kind: "component", componentId: ROSTER }));
      expect(proposal.ops).toHaveLength(1);
    });
  });

  describe("scope", () => {
    test("editing a different component than the anchor is refused", async () => {
      const doc = orientationsApp();
      t.llm.setScript([reply("Also tweak the detail.", [{ op: "updateComponent", componentId: DETAIL, component: { ...doc.components[DETAIL], titleField: "id" } }])]);
      await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, { kind: "component", componentId: ROSTER })), "out_of_scope");
    });

    test("rewriting a query another component also reads is refused", async () => {
      const doc = orientationsApp();
      // The roster's batch action reads the record query, which the detail also shows.
      t.llm.setScript([reply("Load the region too.", [{ op: "upsertQuery", queryId: Q_SESSION, query: { ...doc.queries[Q_SESSION], includes: ["region"] } }])]);
      const err = await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, { kind: "component", componentId: ROSTER })), "out_of_scope");
      expect(err.message).toContain(DETAIL);
    });

    test("taking over another component's query by id is refused", async () => {
      const doc = orientationsApp();
      const roster = doc.components[ROSTER] as any;
      t.llm.setScript([
        reply("Point the roster at the sessions list and change it.", [
          { op: "updateComponent", componentId: ROSTER, component: { ...roster, query: Q_LIST, batchAction: undefined, selection: undefined } },
          { op: "upsertQuery", queryId: Q_LIST, query: { ...doc.queries[Q_LIST], fields: ["id"] } },
        ]),
      ]);
      await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, { kind: "component", componentId: ROSTER })), "out_of_scope");
    });

    test("page anchor refuses ops on another page", async () => {
      const doc = orientationsApp();
      t.llm.setScript([reply("Rename.", [{ op: "updatePage", pageId: ROLL, name: "Attendance" }, { op: "setApp", name: "Other" }])]);
      await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, { kind: "page", pageId: ROLL })), "out_of_scope");
    });
  });

  describe("malformed or unusable replies", () => {
    const doc = orientationsApp();
    const anchor = { kind: "app" } as const;
    const cases: [string, MockTurn][] = [
      ["prose", { text: "Sure! I'd add a region column to the table." }],
      ["empty ops", reply("Nothing to do.", [])],
      ["unknown op", reply("Hack.", [{ op: "runSql", sql: "select 1" }])],
      ["extra keys", { text: JSON.stringify({ summary: "x", ops: [{ op: "setApp", name: "X" }], tools: ["shell"] }) }],
      ["bad id", reply("Add.", [{ op: "addPage", pageId: "home2", name: "Two" }])],
      ["missing summary", { text: JSON.stringify({ ops: [{ op: "setApp", name: "X" }] }) }],
    ];
    for (const [name, turn] of cases) {
      test(`${name} → malformed`, async () => {
        t.llm.setScript([turn]);
        await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor)), "malformed");
      });
    }

    test("truncated reply → malformed", async () => {
      t.llm.setScript([{ text: '{"summary": "Add', stopReason: "max_tokens" }]);
      await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor)), "malformed");
    });

    test("ops that do not apply → invalid", async () => {
      t.llm.setScript([reply("Remove.", [{ op: "removePage", pageId: "pg_missing01" }])]);
      const err = await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor)), "invalid");
      expect(err.data).toMatchObject({ reason: "invalid", opIndex: 0 });
    });

    test("a result with error issues → invalid, with the issues", async () => {
      t.llm.setScript([
        reply("Sort by region.", [{ op: "upsertQuery", queryId: Q_LIST, query: { ...doc.queries[Q_LIST], sort: { field: "region.name", dir: "asc" } } }]),
      ]);
      const err = await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor)), "invalid");
      expect((err.data as any).issues.some((i: any) => i.code === "unsafe_sort")).toBe(true);
    });
  });

  describe("model failures", () => {
    const doc = orientationsApp();
    const anchor = { kind: "app" } as const;

    test("provider error → model_unavailable without leaking more than the sanitized message", async () => {
      t.llm.setScript(() => {
        throw new LlmError("anthropic HTTP 401: invalid x-api-key", 401, "anthropic");
      });
      const err = await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor)), "model_unavailable");
      expect(err.message).toContain("HTTP 401");
    });

    test("caller abort → model_unavailable (cancelled)", async () => {
      const ctl = new AbortController();
      t.llm.setScript(async (req) => {
        ctl.abort();
        await new Promise((r) => setTimeout(r, 5));
        if (req.signal?.aborted) throw new Error("aborted");
        return { text: "{}" };
      });
      const err = await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor), ctl.signal), "model_unavailable");
      expect(err.message).toContain("cancelled");
    });

    test("runs through AgentRuntime.complete: a recorded run on the hidden studio_suggest thread", async () => {
      t.llm.setScript([reply("Rename.", [{ op: "setApp", name: "Orientation sessions" }])]);
      await suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor));
      const hidden = t.daemon.core.listThreads({ kind: "system_internal" }).items.filter((x) => x.title === "internal:studio_suggest");
      expect(hidden).toHaveLength(1);
      expect(hidden[0]!.roleId).toBe(builder.id);
      expect(t.daemon.core.listThreads({}).items.some((x) => x.id === hidden[0]!.id)).toBe(false);
      const runs = t.daemon.core.listRuns({ threadId: hidden[0]!.id }).items;
      expect(runs.length).toBeGreaterThan(0);
      expect(runs.every((r) => r.agentId === builder.id)).toBe(true);
      expect(runs.some((r) => r.status === "completed" && r.inputTokens > 0)).toBe(true);
    });

    test("missing ACP harness → model_unavailable", async () => {
      t.daemon.core.upsertRole({
        id: builder.id,
        role: { ...builder, modelConfig: { provider: "acp", model: "default", acpCommand: "/nonexistent/helm-acp-harness" } },
      });
      try {
        await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor)), "model_unavailable");
      } finally {
        t.daemon.core.upsertRole({ id: builder.id, role: builder });
      }
    });

    test("ACP harness runs bare: no MCP servers, empty temp cwd, torn down when it reaches for a tool", async () => {
      const logDir = mkdtempSync(join(tmpdir(), "helm-suggest-acp-log-"));
      const log = join(logDir, "acp.log");
      // Internal harnesses inherit the daemon's environment (not this test process's).
      const env = (t.daemon as unknown as { env: Record<string, string | undefined> }).env;
      const prev = env.MOCK_ACP_LOG;
      env.MOCK_ACP_LOG = log;
      t.daemon.core.upsertRole({
        id: builder.id,
        role: { ...builder, modelConfig: { provider: "acp", model: "default", acpCommand: process.execPath, acpArgs: [MOCK_ACP] } },
      });
      try {
        // The mock harness answers with a read tool call before any text.
        const err = await expectFailure(suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor)), "model_unavailable");
        expect(err.message).toContain("tried to use a tool");
        const frames = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { dir: string; m: any });
        const sessionNew = frames.find((f) => f.dir === "in" && f.m.method === "session/new");
        expect(sessionNew?.m.params.mcpServers).toEqual([]);
        expect(String(sessionNew?.m.params.cwd)).toContain("helm-internal-studio_suggest-");
        expect(existsSync(sessionNew?.m.params.cwd)).toBe(false);
        expect(frames.filter((f) => f.dir === "in" && f.m.method === "session/prompt")).toHaveLength(1);
      } finally {
        if (prev === undefined) delete env.MOCK_ACP_LOG;
        else env.MOCK_ACP_LOG = prev;
        t.daemon.core.upsertRole({ id: builder.id, role: builder });
        rmSync(logDir, { recursive: true, force: true });
      }
    });

    test("Helm's MCP grants scope Studio's connections: a wildcard offers every server", async () => {
      const { id: _i, createdAt: _c, updatedAt: _u, ...template } = builder;
      t.daemon.core.upsertRole({ id: builder.id, role: { ...template, allowedMcpServers: ["*"] } });
      try {
        t.llm.setScript([reply("Rename.", [{ op: "setApp", name: "Orientation sessions" }])]);
        const proposal = await suggestStudioEdit(t.daemon, doc, suggestInput(doc, anchor));
        expect(proposal.ops).toEqual([{ op: "setApp", name: "Orientation sessions" }]);
        expect(sentContext(t.llm.requests[0] as LlmRequest).connections.map((c: any) => c.id).sort()).toEqual(["backend", "billing"]);
      } finally {
        builder = t.daemon.core.upsertRole({ id: builder.id, role: template }).role;
      }
    });

  });
});
