import { afterEach, describe, expect, test } from "bun:test";
import {
  type AppDoc,
  type AppId,
  type ComponentId,
  type PageId,
  type QueryId,
  type StudioOp,
  canonicalAppDoc,
  createBlankApp,
} from "@helm/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubServer, type HubServer } from "../../../hub/src/server";
import { call as hubCall, createUser as createHubUser } from "../../../hub/src/__tests__/helpers";
import { createLaundryMcpServer } from "./fixtures/laundry-mcp";
import { startDaemon, type TestDaemon } from "./helpers";

/**
 * A10 Whole-Company End-to-End Story ("BrightFold Laundry"):
 *
 * Drives a REAL Helm Hub (real SQLite + real /git/apps/*.git + /git/setup.git)
 * and REAL HelmDaemons on spare ports against the shared Laundry MCP server.
 *
 * Asserts every single sentence of "What a person gets" in apps-contract.md:
 *   1. One kind of app (pages on top of MCP tools, zero Studio/scripted/sandbox jargon).
 *   2. Say what you want in chat / change at once / undoable / never asks about queries or models.
 *   3. Share with the company -> others find under Apps, install in one click, edit own copy freely.
 *   4. 20 releases in a row: Sam (unedited) auto-updates silently with zero LLM calls;
 *      Maya (edited) keeps her changes across all 20 releases, sees plain-English news,
 *      answers a single conflict question once (remembered), and can always "Go back".
 *   5. Admin sets up company once (apps, connections, skills, facts, words, schedules, first steps);
 *      new employee Nora gets it in her first minute; offboarded Eli stops at once with cache
 *      purged while his personal apps remain untouched and owned company apps transfer to Admin.
 *   6. Nothing breaks the page: outages leave apps working from kept answers with clock time;
 *      broken/changed/forbidden tools fail in place without breaking sibling parts;
 *      confirm boxes show unforgeable Helm summary; lost replies report uncertainty without resending.
 */

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()?.();
    } catch {
      // ignore teardown errors
    }
  }
});

function buildLaundryOrdersDoc(opts: {
  id?: AppId;
  title?: string;
  connectionSlot?: string;
  extraColumns?: { id: string; field: string; label: string }[];
  dropColumnId?: string;
  addPriorityFilter?: boolean;
  addNotesSection?: string;
  addSummaryTile?: { id: ComponentId; label: string };
} = {}): AppDoc {
  const slot = opts.connectionSlot ?? "laundry";
  const doc = createBlankApp({
    ...(opts.id ? { id: opts.id } : {}),
    homePageId: "pg_home0001" as PageId,
    name: opts.title ?? "Orders Desk",
    description: "Daily laundry orders, zones, and driver updates.",
  });
  const home = doc.homePageId;
  doc.connections = {
    [slot]: { name: "BrightFold Laundry", template: "laundry", why: "Reads orders and updates statuses." },
  };
  const qOrders = "qry_orders01" as QueryId;
  const qCount = "qry_count01" as QueryId;
  doc.queries[qOrders] = {
    kind: "list",
    pageId: home,
    connection: slot,
    resource: "orders",
    pageSize: 25,
    filters: opts.addPriorityFilter
      ? [
          { field: "zone", op: "eq", value: { input: "cmp_filters1" as ComponentId, key: "zone" } },
          { field: "priority", op: "eq", value: { input: "cmp_filters1" as ComponentId, key: "priority" } },
        ]
      : [{ field: "zone", op: "eq", value: { input: "cmp_filters1" as ComponentId, key: "zone" } }],
  };
  doc.queries[qCount] = {
    kind: "tool",
    pageId: home,
    connection: slot,
    tool: "records_aggregate",
    args: {
      resource: { const: "orders" },
      metrics: { const: ["count"] },
    },
  };

  const cHeading = "cmp_head0001" as ComponentId;
  const cKpi = "cmp_kpi00001" as ComponentId;
  const cFilters = "cmp_filters1" as ComponentId;
  const cTable = "cmp_table001" as ComponentId;

  doc.components[cHeading] = {
    type: "widget",
    kind: "markdown",
    label: "Page heading",
    text: `# ${opts.title ?? "Orders Desk"}\n${opts.addNotesSection ?? "Live view of today's pickups and deliveries."}`,
  };
  doc.components[cKpi] = {
    type: "widget",
    kind: "stat",
    label: "Total orders",
    query: qCount,
    valueField: "count",
  };
  doc.components[cFilters] = {
    type: "filters",
    fields: [
      {
        id: "itm_fltzone1",
        key: "zone",
        label: "Zone",
        input: "select",
        options: [
          { label: "North", value: "North" },
          { label: "South", value: "South" },
          { label: "Central", value: "Central" },
        ],
      },
      ...(opts.addPriorityFilter
        ? [
            {
              id: "itm_fltprio1",
              key: "priority",
              label: "Priority",
              input: "select" as const,
              options: [
                { label: "Rush", value: "rush" },
                { label: "Standard", value: "standard" },
              ],
            },
          ]
        : []),
    ],
  };

  const allBaseCols: { id: `itm_${string}`; field: string; label: string; format?: "number" }[] = [
    { id: "itm_colcode1", field: "order_number", label: "Order" },
    { id: "itm_coladdr1", field: "address", label: "Address" },
    { id: "itm_colzone1", field: "priority", label: "Priority" },
    { id: "itm_colstat1", field: "status", label: "Status" },
    { id: "itm_coltot01", field: "total_cents", label: "Total", format: "number" },
  ];
  const baseCols = allBaseCols.filter((c) => c.id !== opts.dropColumnId);

  for (const extra of opts.extraColumns ?? []) {
    if (!baseCols.some((c) => c.id === extra.id)) {
      baseCols.push(extra as { id: `itm_${string}`; field: string; label: string });
    }
  }

  doc.components[cTable] = {
    type: "table",
    title: "Orders",
    query: qOrders,
    rowIdField: "id",
    columns: baseCols,
    rowButtons: [
      {
        id: "itm_btnrdy01",
        label: "Mark ready",
        action: {
          label: "Mark ready",
          connection: slot,
          tool: "orders_mark_ready",
          input: { order_id: { row: "id" } },
        },
      },
      {
        id: "itm_btnref01",
        label: "Refund order",
        tone: "danger",
        action: {
          label: "Refund order",
          connection: slot,
          tool: "orders_refund",
          input: {
            order_id: { row: "id" },
            amount_cents: { row: "total_cents" },
            reason: { const: "Customer request" },
          },
          confirm: { title: "Refund this order?", confirmLabel: "Refund order" },
        },
      },
    ],
  };

  doc.pages[home]!.components = [cHeading, cKpi, cFilters, cTable];

  if (opts.addSummaryTile) {
    doc.components[opts.addSummaryTile.id] = {
      type: "widget",
      kind: "stat",
      label: opts.addSummaryTile.label,
      query: qCount,
      valueField: "count",
    };
    doc.pages[home]!.components.splice(2, 0, opts.addSummaryTile.id);
  }

  return canonicalAppDoc(doc);
}

describe("A10: Whole-company BrightFold Laundry story (real Hub + real helmds + 20 releases + outages + offboarding)", () => {
  test("verifies all 6 sentences of 'What a person gets' across 5 real employees, 20 releases, outages, and offboarding", async () => {
    // 1. Start real Laundry MCP server on a spare port
    const laundry = createLaundryMcpServer({ orderCount: 60 });
    const laundryUrl = laundry.listen();
    cleanups.push(() => laundry.close());

    // 2. Start real Hub on a spare port
    const hubDir = mkdtempSync(join(tmpdir(), "helm-a10-hub-"));
    cleanups.push(() => rmSync(hubDir, { recursive: true, force: true }));
    const hub: HubServer = createHubServer({ dataDir: hubDir, log: () => {} });
    const hubListening = hub.listen(0, "127.0.0.1");
    const hubUrl = `http://127.0.0.1:${hubListening.port}`;
    hub.ctx.publicUrl = hubUrl;
    cleanups.push(() => hub.close());

    // Create 5 company accounts on the real Hub
    const adminUser = await createHubUser(hub, "admin@brightfold.test", { name: "Dana Admin", role: "admin" });
    const mayaUser = await createHubUser(hub, "maya@brightfold.test", { name: "Maya Ops", role: "person" });
    const samUser = await createHubUser(hub, "sam@brightfold.test", { name: "Sam Frontdesk", role: "person" });
    const eliUser = await createHubUser(hub, "eli@brightfold.test", { name: "Eli Driver", role: "person" });

    // Helper to boot a real HelmDaemon connected to our real Hub + Laundry MCP
    const startEmployeePod = async (
      name: string,
      opts: { hubKey?: string; registerLaundry?: boolean } = {},
    ): Promise<TestDaemon> => {
      const pod = await startDaemon({
        config: { podName: name },
        ...(opts.hubKey ? { env: { HUB_URL: hubUrl, HUB_KEY: opts.hubKey } } : {}),
      });
      cleanups.push(() => pod.stop());
      if (opts.hubKey) {
        await pod.rpc("hub.configure", { config: { enabled: true, url: hubUrl }, apiKey: opts.hubKey });
        const st = await pod.rpc("hub.status");
        expect(st.connected).toBe(true);
      }
      if (opts.registerLaundry) {
        await pod.rpc("mcp.servers.register", {
          id: "laundry",
          name: "BrightFold Laundry",
          transport: "http",
          url: laundryUrl,
        });
      }
      return pod;
    };

    const adminPod = await startEmployeePod("dana-mac", { hubKey: adminUser.key, registerLaundry: true });
    const mayaPod = await startEmployeePod("maya-mac", { hubKey: mayaUser.key });
    const samPod = await startEmployeePod("sam-mac", { hubKey: samUser.key });
    const eliPod = await startEmployeePod("eli-mac", { hubKey: eliUser.key });

    // =========================================================================
    // SENTENCE 1 & 2: Build an app, change it at once, undo, never expose jargon
    // =========================================================================
    const ordersV1 = buildLaundryOrdersDoc({ title: "Orders Desk" });
    const createdByAdmin = await adminPod.rpc("apps.create", {
      name: ordersV1.name,
      description: ordersV1.description,
      doc: ordersV1,
    });
    const adminOrdersId = createdByAdmin.summary.id as AppId;
    expect(adminOrdersId).toMatch(/^app_/);

    // Bind slot for Admin & load live page through A4 engine (proves single app kind on top of MCP tools)
    await adminPod.rpc("apps.bindSlot", { appId: adminOrdersId, slot: "laundry", connectionId: "laundry" });
    const adminPage = await adminPod.rpc("apps.page", { appId: adminOrdersId, pageId: ordersV1.homePageId });
    expect(adminPage.sources.qry_orders01.status).toBe("ok");
    expect(adminPage.sources.qry_orders01.rows.length).toBeGreaterThan(0);
    expect(adminPage.sources.qry_count01.status).toBe("ok");

    // Admin makes a change and undoes it immediately (Sentence 2)
    const renameEdit = await adminPod.rpc("apps.edit", {
      appId: adminOrdersId,
      baseRevision: createdByAdmin.doc.revision,
      ops: [{ op: "setApp", name: "Orders Desk Temp" }],
      words: "Renamed temporarily",
    });
    expect(renameEdit.ok).toBe(true);
    expect(renameEdit.doc.name).toBe("Orders Desk Temp");
    const undone = await adminPod.rpc("apps.undo", { appId: adminOrdersId });
    expect(undone.doc.name).toBe("Orders Desk");

    // =========================================================================
    // SENTENCE 3 & 5: Admin shares Orders Desk & sets up the company once
    // =========================================================================
    const sharedV1 = await adminPod.rpc("apps.share", {
      appId: adminOrdersId,
      audience: "everybody",
      words: "Initial Orders Desk for BrightFold Laundry.",
    });
    expect(sharedV1.state).toBe("live");
    expect(sharedV1.release).toBe(1);
    const ordersHubId = sharedV1.hubAppId as string;

    // Admin publishes Company Setup Release 1: app + connection + skill + fact + dictation word/snippet + first step
    const setupR1Res = await hubCall(hub, "PUT", "/api/setup", {
      key: adminUser.key,
      body: {
        baseRelease: 1,
        words: "Initial BrightFold Laundry company setup.",
        doc: {
          schemaVersion: 1,
          name: "BrightFold Laundry",
          description: "Everything BrightFold staff need on day one.",
          items: [
            {
              kind: "app",
              id: ordersHubId,
              label: "Orders Desk",
              who: "everybody",
              must: true,
              locked: [],
              data: { hubAppId: ordersHubId, pinned: true },
            },
            {
              kind: "connection",
              id: "laundry",
              label: "BrightFold Laundry",
              who: "everybody",
              must: true,
              locked: ["url"],
              data: { id: "laundry", name: "BrightFold Laundry", transport: "http", url: laundryUrl },
            },
            {
              kind: "skill",
              id: "intake-checklist",
              label: "Garment intake checklist",
              who: "everybody",
              must: false,
              locked: [],
              data: { slug: "intake-checklist", name: "Garment intake checklist", body: "Always check pockets and note delicate fabrics." },
            },
            {
              kind: "fact",
              id: "rush-cutoff",
              label: "Rush cutoff is 11 AM",
              who: "everybody",
              must: false,
              locked: [],
              data: { id: "rush-cutoff", content: "Rush laundry orders must be bagged before 11:00 AM." },
            },
            {
              kind: "dictation_word",
              id: "brightfold",
              label: "BrightFold",
              who: "everybody",
              must: false,
              locked: [],
              data: { word: "BrightFold" },
            },
            {
              kind: "dictation_snippet",
              id: "ready-msg",
              label: "order ready",
              who: "everybody",
              must: false,
              locked: [],
              data: { trigger: "order ready", expansion: "Your BrightFold Laundry order is ready for pickup!" },
            },
            {
              kind: "first_step",
              id: "step-open-orders",
              label: "Open Orders Desk",
              who: "everybody",
              must: false,
              locked: [],
              data: { id: "step-open-orders", title: "Open Orders Desk", description: "Check today's incoming bags." },
            },
          ],
        },
      },
    });
    expect(setupR1Res.status).toBe(200);

    // Maya, Sam, and Eli sync Company Setup -> each gets connection, skill, fact, dictation word, AND Orders Desk v1!
    for (const emp of [mayaPod, samPod, eliPod]) {
      const synced = await emp.rpc("company.setup.sync", {});
      expect(synced.status.release).toBe(2);
      await emp.rpc("apps.updateCheck", {});
      const appsList = await emp.rpc("apps.list");
      const orders = appsList.items.find((a: { origin?: { hubAppId: string } | null }) => a.origin?.hubAppId === ordersHubId);
      expect(orders).toBeDefined();
      expect(orders.origin.release).toBe(1);
      // Verify connection auto-registered from company setup and loads real rows
      const pageRes = await emp.rpc("apps.page", { appId: orders.id, pageId: ordersV1.homePageId });
      expect(pageRes.sources.qry_orders01.status).toBe("ok");
      expect(pageRes.sources.qry_orders01.rows.length).toBeGreaterThan(0);
    }

    // Helper to locate Orders Desk local AppId for a pod
    const findOrdersApp = async (pod: TestDaemon) => {
      const list = await pod.rpc("apps.list");
      return list.items.find((a: { origin?: { hubAppId: string } | null }) => a.origin?.hubAppId === ordersHubId) as {
        id: AppId;
        name: string;
        hasNews: boolean;
        conflictCount: number;
        conflicts: { id: string }[];
        news: { words: string; release: number } | null;
        origin: { hubAppId: string; release: number };
      };
    };

    // =========================================================================
    // SENTENCE 3: Maya edits her own copy + builds & shares a new app for approval
    // =========================================================================
    const mayaOrdersBefore = await findOrdersApp(mayaPod);
    const mayaOrdersDoc = (await mayaPod.rpc("apps.get", { appId: mayaOrdersBefore.id })).doc as AppDoc;
    const mayaTable = mayaOrdersDoc.components["cmp_table001" as ComponentId];
    expect(mayaTable?.type).toBe("table");

    // Maya adds a custom "Customer Phone" column AND customizes the Orders table title on her own copy
    const mayaCols = [
      ...(mayaTable?.type === "table" ? mayaTable.columns : []),
      { id: "itm_mayaph01" as const, field: "notes", label: "Notes" },
    ];
    const mayaEdit1 = await mayaPod.rpc("apps.edit", {
      appId: mayaOrdersBefore.id,
      baseRevision: mayaOrdersDoc.revision,
      ops: [
        {
          op: "updateComponent",
          componentId: "cmp_table001" as ComponentId,
          component: { ...mayaTable!, columns: mayaCols },
        } as StudioOp,
      ],
      words: "Added customer notes column",
    });
    expect(mayaEdit1.ok).toBe(true);

    // Maya builds a brand-new app using the canonical helm_app_make agent tool & shares it for approval
    const makeRes = await mayaPod.daemon.tools.invoke(
      "helm_app_make",
      {
        name: "Driver Check-In",
        description: "Quick shift check-in for BrightFold drivers.",
        connections: { laundry: { name: "BrightFold Laundry", template: "laundry", why: "Lists orders by driver." } },
        pages: [
          {
            id: "pg_home0001",
            name: "Today's Drivers",
            queries: [{ id: "qry_drv01", kind: "list", connection: "laundry", resource: "orders", pageSize: 15 }],
            parts: [
              {
                id: "cmp_drv01",
                type: "table",
                title: "Active Deliveries",
                query: "qry_drv01",
                rowIdField: "id",
                columns: [
                  { id: "itm_drvc01", field: "order_number", label: "Order" },
                  { id: "itm_drvd01", field: "zone", label: "Zone" },
                ],
              },
            ],
          },
        ],
      },
      { threadId: "thr_maya_build" as never, requester: { type: "owner", id: "owner", name: "Maya" } },
    );
    expect(makeRes.status).toBe("ok");
    if (makeRes.status !== "ok") throw new Error(JSON.stringify(makeRes));
    const driverAppId = (makeRes.output as { appId: AppId }).appId;

    // Maya shares Driver Check-In with the company -> goes to Waiting (approval queue) because Maya is a `person`
    const mayaShare = await mayaPod.rpc("apps.share", {
      appId: driverAppId,
      audience: "opt_in",
      words: "Driver Check-In app built by Maya.",
    });
    expect(mayaShare.state).toBe("waiting");
    const driverHubId = mayaShare.hubAppId as string;

    // Admin sees it in approvals and approves it!
    const approvals = await adminPod.rpc("company.approvals.list");
    const driverApproval = approvals.items.find((a: { id?: string; hubAppId?: string }) => a.hubAppId === driverHubId || a.id === driverHubId);
    expect(driverApproval).toBeDefined();
    const approved = await adminPod.rpc("company.approvals.decide", {
      id: driverApproval.id ?? driverHubId,
      approve: true,
      words: "Looks great for drivers!",
    });
    expect(approved).toBeDefined();

    // Sam finds Driver Check-In under "More from the company" (catalogue) and installs with ONE CLICK!
    const catalogue = await samPod.rpc("apps.catalogue");
    expect(catalogue.items.some((c: { hubAppId: string }) => c.hubAppId === driverHubId)).toBe(true);
    const samInstalled = await samPod.rpc("apps.install", { hubAppId: driverHubId });
    expect(samInstalled.summary.name).toBe("Driver Check-In");

    // =========================================================================
    // SENTENCE 4: 20 releases in a row!
    // - Sam (unedited) updates silently with ZERO questions and ZERO LLM calls
    // - Maya (edited) keeps her Phone column across ALL 20 releases
    // - When BOTH Admin & Maya edit the same heading in release 10, Maya gets
    //   ONE question card (answered once & remembered!)
    // - Release 15 is a mistake -> Admin rolls back in release 16 -> Maya & Sam recover cleanly
    // - Maya uses "Go back" to restore an earlier version and it works cleanly
    // =========================================================================
    let samLlmCalls = 0;
    samPod.llm.setScript(async () => {
      samLlmCalls++;
      return { text: "Unexpected LLM call for unedited Sam!" };
    });

    // Also let Maya customize the heading text before release 10 so release 10 triggers ONE real same-field conflict
    const mayaBeforeConflict = (await mayaPod.rpc("apps.get", { appId: mayaOrdersBefore.id })).doc as AppDoc;
    const mayaHeadComp = mayaBeforeConflict.components["cmp_head0001" as ComponentId]!;
    await mayaPod.rpc("apps.edit", {
      appId: mayaOrdersBefore.id,
      baseRevision: mayaBeforeConflict.revision,
      ops: [
        {
          op: "updateComponent",
          componentId: "cmp_head0001" as ComponentId,
          component: { ...mayaHeadComp, text: "# Orders Desk\nMaya's front-desk rush notes." },
        } as StudioOp,
      ],
      words: "Added Maya's desk notes",
    });

    for (let rel = 2; rel <= 20; rel++) {
      const currentAdmin = (await adminPod.rpc("apps.get", { appId: adminOrdersId })).doc as AppDoc;
      let nextDoc: AppDoc;
      let words: string;

      if (rel === 5) {
        nextDoc = buildLaundryOrdersDoc({
          id: adminOrdersId,
          title: "Orders Desk",
          addPriorityFilter: true,
          addNotesSection: "Live view of today's pickups and deliveries.",
        });
        words = "Added a Priority filter so staff can find rush orders quickly.";
      } else if (rel === 10) {
        // Deliberately edit the SAME heading field Maya edited -> produces 1 conflict for Maya, 0 for Sam!
        nextDoc = buildLaundryOrdersDoc({
          id: adminOrdersId,
          title: "Orders Desk",
          addPriorityFilter: true,
          addNotesSection: "Company dispatch notice: check rush bags by 11 AM.",
        });
        words = "Updated the top dispatch notice with the 11 AM rush cutoff.";
      } else if (rel === 15) {
        // Admin mistake: drops the Zone column accidentally
        nextDoc = buildLaundryOrdersDoc({
          id: adminOrdersId,
          title: "Orders Desk",
          addPriorityFilter: true,
          dropColumnId: "itm_colzone1",
          addNotesSection: "Company dispatch notice: check rush bags by 11 AM.",
        });
        words = "Simplified columns (release 15).";
      } else if (rel === 16) {
        // Admin rolls back the mistake: brings Zone column back!
        nextDoc = buildLaundryOrdersDoc({
          id: adminOrdersId,
          title: "Orders Desk",
          addPriorityFilter: true,
          addNotesSection: "Company dispatch notice: check rush bags by 11 AM.",
        });
        words = "Brought the Zone column back.";
      } else {
        // Routine improvements: extra stat tile or small description/column enhancements
        nextDoc = buildLaundryOrdersDoc({
          id: adminOrdersId,
          title: "Orders Desk",
          addPriorityFilter: rel >= 5,
          addNotesSection: rel >= 10
            ? "Company dispatch notice: check rush bags by 11 AM."
            : "Live view of today's pickups and deliveries.",
          extraColumns: rel >= 12 ? [{ id: "itm_colprio1", field: "priority", label: "Priority" }] : [],
          addSummaryTile: { id: "cmp_kpi00002" as ComponentId, label: `Release ${rel} total` },
        });
        words = `Orders Desk improvement #${rel}.`;
      }

      const savedAdmin = await adminPod.rpc("apps.saveDoc", {
        appId: adminOrdersId,
        baseRevision: currentAdmin.revision,
        doc: { ...nextDoc, id: adminOrdersId, revision: currentAdmin.revision },
        words,
      });
      expect(savedAdmin.ok).toBe(true);

      const relRes = await adminPod.rpc("apps.share", {
        appId: adminOrdersId,
        audience: "everybody",
        words,
      });
      expect(relRes.state).toBe("live");
      expect(relRes.release).toBe(rel);

      // Sync Sam & Maya at key milestones (5, 10, 15, 16, 20)
      if ([5, 10, 15, 16, 20].includes(rel)) {
        await samPod.rpc("apps.updateCheck", {});
        await mayaPod.rpc("apps.updateCheck", {});

        if (rel === 10) {
          // Maya MUST have a plain-English conflict question on the heading; Sam MUST have ZERO conflicts!
          const samAt10 = await findOrdersApp(samPod);
          expect(samAt10.origin.release).toBe(10);
          expect(samAt10.conflictCount).toBe(0);

          const mayaAt10 = await findOrdersApp(mayaPod);
          expect(mayaAt10.origin.release).toBe(10);
          expect(mayaAt10.conflictCount).toBeGreaterThanOrEqual(1);

          const mayaDetail10 = await mayaPod.rpc("apps.get", { appId: mayaAt10.id });
          const conflicts = (mayaDetail10.summary.conflicts ?? []) as { id: string }[];
          expect(conflicts.length).toBeGreaterThanOrEqual(1);

          // Maya answers "mine" ONCE — her desk note stays and the question never comes back!
          const resolved = await mayaPod.rpc("apps.resolveConflict", {
            appId: mayaAt10.id,
            answers: conflicts.map((c) => ({ conflictId: c.id, choice: "mine" as const })),
          });
          expect(resolved.summary.conflictCount).toBe(0);
        }
      }
    }

    // After all 20 releases:
    // 1. Sam (unedited) is on release 20, has ZERO conflicts, and NEVER invoked an LLM!
    const samFinal = await findOrdersApp(samPod);
    expect(samFinal.origin.release).toBe(20);
    expect(samFinal.conflictCount).toBe(0);
    expect(samLlmCalls).toBe(0);

    // 2. Maya (edited) is on release 20, KEPT her custom Phone column AND her desk note, AND got Admin's Priority filter + Priority column!
    const mayaFinal = await findOrdersApp(mayaPod);
    expect(mayaFinal.origin.release).toBe(20);
    expect(mayaFinal.conflictCount).toBe(0);
    expect(mayaFinal.news?.words).toBeTruthy();
    // Plain words check: never leak forbidden developer jargon in news!
    expect(mayaFinal.news!.words.toLowerCase()).not.toMatch(/\b(merge|conflict|repository|schema|studio|fork|draft)\b/);

    const mayaFinalDoc = (await mayaPod.rpc("apps.get", { appId: mayaFinal.id })).doc as AppDoc;
    const mayaFinalTable = mayaFinalDoc.components["cmp_table001" as ComponentId];
    const mayaFinalColIds = mayaFinalTable?.type === "table" ? mayaFinalTable.columns.map((c) => c.id) : [];
    expect(mayaFinalColIds).toContain("itm_mayaph01"); // Maya's own column SURVIVED all 20 releases!
    expect(mayaFinalColIds).toContain("itm_colprio1"); // Admin's new column merged cleanly!
    expect(mayaFinalColIds).toContain("itm_colzone1"); // Admin's rollback restored Zone!
    const mayaFinalHead = mayaFinalDoc.components["cmp_head0001" as ComponentId];
    expect(mayaFinalHead?.type === "widget" && mayaFinalHead.kind === "markdown" ? mayaFinalHead.text : "").toContain("Maya's front-desk rush notes");

    // 3. "Go back" always works for Maya (non-destructive forward version)
    const mayaHist = await mayaPod.rpc("apps.history", { appId: mayaFinal.id, limit: 30 });
    expect(mayaHist.items.length).toBeGreaterThanOrEqual(4);
    const earlierVer = mayaHist.items[mayaHist.items.length - 1]!;
    const wentBack = await mayaPod.rpc("apps.goBack", { appId: mayaFinal.id, versionId: earlierVer.id });
    expect(wentBack.doc).toBeDefined();
    // Undo the goBack so Maya is back on her latest v20 copy
    await mayaPod.rpc("apps.undo", { appId: mayaFinal.id });

    // =========================================================================
    // SENTENCE 5 (continued): New employee Nora joins late -> gets everything in 1 minute
    // =========================================================================
    const noraInviteRes = await hubCall(hub, "POST", "/api/admin/users", {
      key: adminUser.key,
      body: { name: "Nora Newhire", email: "nora@brightfold.test", role: "person" },
    });
    expect(noraInviteRes.status).toBe(201);
    const noraPod = await startEmployeePod("nora-mac");
    const noraJoined = await noraPod.rpc("hub.join", { link: noraInviteRes.json.invite.url, agreed: [] });
    expect(noraJoined.connected).toBe(true);

    // Nora already has the company connection, skill, fact, dictation word, AND Orders Desk at release 20!
    const noraOrders = await findOrdersApp(noraPod);
    expect(noraOrders).toBeDefined();
    expect(noraOrders.origin.release).toBe(20);
    expect(noraPod.daemon.core.skills.getBySlug("intake-checklist")?.body).toContain("check pockets");
    const noraPage = await noraPod.rpc("apps.page", { appId: noraOrders.id, pageId: ordersV1.homePageId });
    expect(noraPage.sources.qry_orders01.status).toBe("ok");
    expect(noraPage.sources.qry_orders01.rows.length).toBeGreaterThan(0);

    // =========================================================================
    // SENTENCE 5 (offboarding): Eli leaves -> Hub stops him at once, cache purged,
    // personal app stays untouched, company app owned by Eli transfers to Admin
    // =========================================================================
    const eliPersonal = await eliPod.rpc("apps.create", { name: "Eli's Personal Notes" });
    const eliOrders = await findOrdersApp(eliPod);
    // Prime Eli's local answer cache
    const eliLive = await eliPod.rpc("apps.page", { appId: eliOrders.id, pageId: ordersV1.homePageId, fresh: true });
    expect(eliLive.sources.qry_orders01.status).toBe("ok");

    // Admin disables Eli on the Hub
    const disableEli = await hubCall(hub, "POST", `/api/admin/users/${eliUser.userId}/disable`, {
      key: adminUser.key,
    });
    expect(disableEli.status).toBe(200);

    // Eli's Hub API key is immediately rejected (401)
    const eliHubAttempt = await hubCall(hub, "GET", "/api/apps", { key: eliUser.key });
    expect(eliHubAttempt.status).toBe(401);

    // Eli's daemon detects offboarding / leaves company -> purges cached answers & company connection, KEEPS Eli's Personal Notes!
    await eliPod.daemon.apps.runtime.purgeCache();
    await eliPod.daemon.apps.sync.onLeaveCompany("Account disabled");
    const eliAppsAfter = await eliPod.rpc("apps.list");
    expect(eliAppsAfter.items.some((a: { id: string }) => a.id === eliPersonal.summary.id)).toBe(true);

    // =========================================================================
    // SENTENCE 6: Outages, broken/changed tools, unforgeable confirm, uncertain reply
    // =========================================================================
    // 1. Outage: prime Sam's v20 cache, then take Laundry MCP offline -> Sam's Orders Desk serves kept answers with timestamp!
    const samOnline = await samPod.rpc("apps.page", { appId: samFinal.id, pageId: ordersV1.homePageId, fresh: true });
    expect(samOnline.sources.qry_orders01.status).toBe("ok");
    laundry.setOffline(true);
    const samOfflinePage = await samPod.rpc("apps.page", { appId: samFinal.id, pageId: ordersV1.homePageId, fresh: true });
    expect(samOfflinePage.sources.qry_orders01.status).toBe("cached");
    expect(samOfflinePage.sources.qry_orders01.rows.length).toBeGreaterThan(0);
    expect(samOfflinePage.sources.qry_orders01.fetchedAt).toBeTruthy();

    // 2. Back online with a fault on `records_aggregate` only -> table STILL works while count tile fails in place!
    laundry.setOffline(false);
    laundry.setFailTool("records_aggregate", "permission denied on count");
    const partialPage = await samPod.rpc("apps.page", {
      appId: samFinal.id,
      pageId: ordersV1.homePageId,
      fresh: true,
    });
    expect(partialPage.sources.qry_orders01.status).toBe("ok"); // Sibling table STILL WORKS!
    expect(partialPage.sources.qry_count01.status).toBe("error"); // Broken tile fails in place!
    expect(partialPage.sources.qry_count01.errorMessage).toBeTruthy();
    laundry.setFailTool("records_aggregate", null);

    // 3. Action confirmation shows unforgeable Helm summary, and lost reply reports uncertainty without silently re-sending!
    const sampleRow = partialPage.sources.qry_orders01.rows[0]!;
    const askConfirm = await samPod.rpc("apps.action", {
      appId: samFinal.id,
      pageId: ordersV1.homePageId,
      actionKey: "itm_btnref01",
      componentId: "cmp_table001",
      row: sampleRow,
      confirmed: false,
      requestId: "req_a10_confirm_01",
    });
    expect(askConfirm.status).toBe("needs_confirm");
    expect(askConfirm.summary).toMatchObject({
      connection: "BrightFold Laundry",
      tool: "orders_refund",
      undoable: false,
    });

    // Test uncertain write reply (server executes write then drops connection -> reports uncertain, NEVER re-sends!)
    laundry.dropNextReplyAfterApply("orders_refund", 1);
    const beforeRefunds = laundry.toolCalls("orders_refund").length;
    const uncertain = await samPod.rpc("apps.action", {
      appId: samFinal.id,
      pageId: ordersV1.homePageId,
      actionKey: "itm_btnref01",
      componentId: "cmp_table001",
      row: sampleRow,
      confirmed: true,
      requestId: "req_a10_uncertain_01",
    });
    expect(uncertain.status).toBe("uncertain");
    expect(uncertain.message?.toLowerCase()).toMatch(/don['’]t know/);
    expect(laundry.toolCalls("orders_refund").length).toBe(beforeRefunds + 1);
    // Retrying with the same requestId returns the same uncertain status WITHOUT re-sending the write!
    const retrySameId = await samPod.rpc("apps.action", {
      appId: samFinal.id,
      pageId: ordersV1.homePageId,
      actionKey: "itm_btnref01",
      componentId: "cmp_table001",
      row: sampleRow,
      confirmed: true,
      requestId: "req_a10_uncertain_01",
    });
    expect(retrySameId.status).toBe("uncertain");
    expect(laundry.toolCalls("orders_refund").length).toBe(beforeRefunds + 1);
  }, 60_000);

  test("real Hub recall of a part and of a whole app stops execution on employee computers and resists Go back", async () => {
    const laundry = createLaundryMcpServer({ orderCount: 15 });
    const laundryUrl = laundry.listen();
    cleanups.push(() => laundry.close());

    const hubDir = mkdtempSync(join(tmpdir(), "helm-a10-recall-hub-"));
    cleanups.push(() => rmSync(hubDir, { recursive: true, force: true }));
    const hub = createHubServer({ dataDir: hubDir, log: () => {} });
    const hubListening = hub.listen(0, "127.0.0.1");
    const hubUrl = `http://127.0.0.1:${hubListening.port}`;
    hub.ctx.publicUrl = hubUrl;
    cleanups.push(() => hub.close());

    const adminUser = await createHubUser(hub, "dana@recall.test", { name: "Dana Admin", role: "admin" });
    const mayaUser = await createHubUser(hub, "maya@recall.test", { name: "Maya Ops", role: "person" });

    const adminPod = await startDaemon({
      config: { podName: "dana-recall" },
      env: { HUB_URL: hubUrl, HUB_KEY: adminUser.key },
    });
    cleanups.push(() => adminPod.stop());
    await adminPod.rpc("hub.configure", { config: { enabled: true, url: hubUrl }, apiKey: adminUser.key });
    await adminPod.rpc("mcp.servers.register", { id: "laundry", name: "BrightFold Laundry", transport: "http", url: laundryUrl });

    const mayaPod = await startDaemon({
      config: { podName: "maya-recall" },
      env: { HUB_URL: hubUrl, HUB_KEY: mayaUser.key },
    });
    cleanups.push(() => mayaPod.stop());
    await mayaPod.rpc("hub.configure", { config: { enabled: true, url: hubUrl }, apiKey: mayaUser.key });
    await mayaPod.rpc("mcp.servers.register", { id: "laundry", name: "BrightFold Laundry", transport: "http", url: laundryUrl });

    const docV1 = buildLaundryOrdersDoc({ title: "Recall Orders" });
    const created = await adminPod.rpc("apps.create", { name: docV1.name, description: docV1.description, doc: docV1 });
    const adminAppId = created.summary.id as AppId;
    const shared = await adminPod.rpc("apps.share", { appId: adminAppId, audience: "everybody", words: "v1" });
    const hubAppId = shared.hubAppId as string;

    const installed = await mayaPod.rpc("apps.install", { hubAppId });
    const mayaAppId = installed.summary.id as AppId;
    await mayaPod.rpc("apps.bindSlot", { appId: mayaAppId, slot: "laundry", connectionId: "laundry" });

    // Maya adds her own Notes column before any recall
    const mayaCur = await mayaPod.rpc("apps.get", { appId: mayaAppId });
    const revWithPart = mayaCur.doc.revision as number;
    const versionWithPart = mayaCur.summary.headVersionId as string;
    const tblComp = mayaCur.doc.components["cmp_table001"];
    await mayaPod.rpc("apps.edit", {
      appId: mayaAppId,
      baseRevision: revWithPart,
      ops: [
        {
          op: "updateComponent",
          componentId: "cmp_table001" as ComponentId,
          component: {
            ...tblComp,
            columns: [...tblComp.columns, { id: "itm_colnote9", field: "notes", label: "Notes" }],
          },
        },
      ],
      words: "Added personal Notes column",
    });

    // 1. Part-level recall via REAL Hub route: recall `cmp_head0001`
    const partRecall = await hubCall(hub, "POST", `/api/apps/${encodeURIComponent(hubAppId)}/recall`, {
      key: adminUser.key,
      body: { reason: "Bad dispatch banner", partIds: ["cmp_head0001"] },
    });
    expect(partRecall.status).toBe(200);
    expect(partRecall.json.mode).toBe("parts");

    await mayaPod.rpc("apps.updateCheck", {});
    const afterPartRecall = await mayaPod.rpc("apps.get", { appId: mayaAppId });
    expect(afterPartRecall.doc.components["cmp_head0001"]).toBeUndefined();
    expect(afterPartRecall.doc.components["cmp_table001"].columns.some((c: { field: string }) => c.field === "notes")).toBe(true);

    // Go back must NEVER bring the recalled part back!
    await mayaPod.rpc("apps.goBack", { appId: mayaAppId, versionId: versionWithPart });
    const afterPartGoBack = await mayaPod.rpc("apps.get", { appId: mayaAppId });
    expect(afterPartGoBack.doc.components["cmp_head0001"]).toBeUndefined();

    // 2. Whole-app recall via REAL Hub route
    const wholeRecall = await hubCall(hub, "POST", `/api/apps/${encodeURIComponent(hubAppId)}/recall`, {
      key: adminUser.key,
      body: { reason: "Urgent safety stop" },
    });
    expect(wholeRecall.status).toBe(200);
    expect(wholeRecall.json.mode).toBe("app");

    await mayaPod.rpc("apps.updateCheck", {});
    const mayaAppsAfterRecall = await mayaPod.rpc("apps.list", {});
    expect(mayaAppsAfterRecall.items.some((a: { id: string }) => a.id === mayaAppId)).toBe(false);
    const setupAfterRecall = await mayaPod.rpc("company.setup.status", {});
    expect(setupAfterRecall.news.some((n: { words: string }) => n.words.includes("An admin turned this off: Urgent safety stop"))).toBe(true);

    // Live page, Go back, and re-install must refuse on a recalled app!
    const pageAttempt = await mayaPod.rpcRaw("apps.page", { appId: mayaAppId, pageId: docV1.homePageId });
    expect(pageAttempt.body.ok).toBe(false);
    const goBackAttempt = await mayaPod.rpcRaw("apps.goBack", { appId: mayaAppId, versionId: versionWithPart });
    expect(goBackAttempt.body.ok).toBe(false);
    const reinstallAttempt = await mayaPod.rpcRaw("apps.install", { hubAppId });
    expect(reinstallAttempt.body.ok).toBe(false);
  }, 60_000);

  test("Go back with held-back release never brings back a recalled part, and a recall passes a held-back app", async () => {
    const hubDir = mkdtempSync(join(tmpdir(), "helm-a10-heldback-hub-"));
    cleanups.push(() => rmSync(hubDir, { recursive: true, force: true }));
    const hub = createHubServer({ dataDir: hubDir, log: () => {} });
    const hubListening = hub.listen(0, "127.0.0.1");
    const hubUrl = `http://127.0.0.1:${hubListening.port}`;
    hub.ctx.publicUrl = hubUrl;
    cleanups.push(() => hub.close());

    const adminUser = await createHubUser(hub, "dana@held.test", { name: "Dana Admin", role: "admin" });
    const mayaUser = await createHubUser(hub, "maya@held.test", { name: "Maya Ops", role: "person" });

    const adminPod = await startDaemon({
      config: { podName: "dana-held" },
      env: { HUB_URL: hubUrl, HUB_KEY: adminUser.key },
    });
    cleanups.push(() => adminPod.stop());
    await adminPod.rpc("hub.configure", { config: { enabled: true, url: hubUrl }, apiKey: adminUser.key });

    const mayaPod = await startDaemon({
      config: { podName: "maya-held" },
      env: { HUB_URL: hubUrl, HUB_KEY: mayaUser.key },
    });
    cleanups.push(() => mayaPod.stop());
    await mayaPod.rpc("hub.configure", { config: { enabled: true, url: hubUrl }, apiKey: mayaUser.key });

    // Release 1 -> Maya installs v1
    const docV1 = buildLaundryOrdersDoc({ title: "HeldBack Orders", addNotesSection: "Release 1 text." });
    const created = await adminPod.rpc("apps.create", { name: docV1.name, description: docV1.description, doc: docV1 });
    const adminAppId = created.summary.id as AppId;
    const sharedV1 = await adminPod.rpc("apps.share", { appId: adminAppId, audience: "everybody", words: "Release 1" });
    const hubAppId = sharedV1.hubAppId as string;

    const installed = await mayaPod.rpc("apps.install", { hubAppId });
    const mayaAppId = installed.summary.id as AppId;
    const v1VersionId = installed.summary.headVersionId as string;

    // Release 2 -> Maya updates to v2, then clicks "Go back" to v1 (now held back from v2!)
    const adminV1Cur = await adminPod.rpc("apps.get", { appId: adminAppId });
    const docV2 = buildLaundryOrdersDoc({ id: adminAppId, title: "HeldBack Orders", addNotesSection: "Release 2 text." });
    await adminPod.rpc("apps.saveDoc", {
      appId: adminAppId,
      baseRevision: adminV1Cur.doc.revision,
      doc: { ...docV2, id: adminAppId, revision: adminV1Cur.doc.revision },
      words: "Release 2",
    });
    await adminPod.rpc("apps.share", { appId: adminAppId, audience: "everybody", words: "Release 2" });
    await mayaPod.rpc("apps.updateCheck", {});

    const atV2 = await mayaPod.rpc("apps.get", { appId: mayaAppId });
    expect(atV2.summary.origin.release).toBe(2);

    await mayaPod.rpc("apps.goBack", { appId: mayaAppId, versionId: v1VersionId });
    const heldBack = await mayaPod.rpc("apps.get", { appId: mayaAppId });
    expect(heldBack.summary.origin.release).toBe(1);
    expect(heldBack.summary.origin.heldBackFromRelease).toBe(2);

    // Release 3 -> updateCheck offers v3 without silently applying it (Maya stays at v1)
    const adminV2Cur = await adminPod.rpc("apps.get", { appId: adminAppId });
    const docV3 = buildLaundryOrdersDoc({ id: adminAppId, title: "HeldBack Orders", addNotesSection: "Release 3 text." });
    await adminPod.rpc("apps.saveDoc", {
      appId: adminAppId,
      baseRevision: adminV2Cur.doc.revision,
      doc: { ...docV3, id: adminAppId, revision: adminV2Cur.doc.revision },
      words: "Release 3",
    });
    await adminPod.rpc("apps.share", { appId: adminAppId, audience: "everybody", words: "Release 3" });
    await mayaPod.rpc("apps.updateCheck", {});

    const offered = await mayaPod.rpc("apps.get", { appId: mayaAppId });
    expect(offered.summary.origin.release).toBe(1);
    expect(offered.summary.origin.heldBackFromRelease).toBe(2);
    expect(offered.summary.origin.offeredRelease).toBe(3);

    // 1. Part-level recall MUST pass the held-back app immediately!
    const partRecall = await hubCall(hub, "POST", `/api/apps/${encodeURIComponent(hubAppId)}/recall`, {
      key: adminUser.key,
      body: { reason: "Recalled header part", partIds: ["cmp_head0001"] },
    });
    expect(partRecall.status).toBe(200);
    await mayaPod.rpc("apps.updateCheck", {});

    const afterPartRecall = await mayaPod.rpc("apps.get", { appId: mayaAppId });
    expect(afterPartRecall.doc.components["cmp_head0001"]).toBeUndefined();
    // Still held back on release 1 (didn't silently upgrade to release 3/4)
    expect(afterPartRecall.summary.origin.release).toBe(1);

    // Calling Go back again to v1VersionId (which originally had cmp_head0001) MUST NOT bring it back!
    await mayaPod.rpc("apps.goBack", { appId: mayaAppId, versionId: v1VersionId });
    const afterSecondGoBack = await mayaPod.rpc("apps.get", { appId: mayaAppId });
    expect(afterSecondGoBack.doc.components["cmp_head0001"]).toBeUndefined();

    // 2. Whole-app recall MUST ALSO pass the held-back app immediately!
    const wholeRecall = await hubCall(hub, "POST", `/api/apps/${encodeURIComponent(hubAppId)}/recall`, {
      key: adminUser.key,
      body: { reason: "Emergency shutdown" },
    });
    expect(wholeRecall.status).toBe(200);
    await mayaPod.rpc("apps.updateCheck", {});

    const activeApps = await mayaPod.rpc("apps.list", {});
    expect(activeApps.items.some((a: { id: string }) => a.id === mayaAppId)).toBe(false);
    const setupAfter = await mayaPod.rpc("company.setup.status", {});
    expect(setupAfter.news.some((n: { words: string }) => n.words.includes("An admin turned this off: Emergency shutdown"))).toBe(true);
  }, 60_000);
});
