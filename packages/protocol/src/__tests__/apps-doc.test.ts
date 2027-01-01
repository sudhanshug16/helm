import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  type AppDoc,
  appActionId,
  AppDocSchema,
  applyStudioEdit,
  applyStudioOps,
  canonicalAppDoc,
  canonicalAppJson,
  componentParentMap,
  createBlankApp,
  duplicateComponentTree,
  duplicatePageTree,
  fromLegacyStudioDoc,
  hashAppDoc,
  isLegacyStudioDoc,
  type ItemId,
  pageAllComponentIds,
  pageOfComponent,
  prettyAppJson,
  scanAppSecrets,
  semanticHashAppDoc,
  sha256Hex,
  staticCheckApp,
  type StudioOp,
} from "../index";

describe("canonicalJson and pure-JS sha256Hex", () => {
  test("matches node:crypto sha256 bit-for-bit across empty, ASCII, UTF-8, and multi-block inputs", () => {
    const samples = [
      "",
      "abc",
      "hello world",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "a".repeat(1000),
      "FreshFold Orders — 日本語 & 🧺🚀",
    ];
    for (const s of samples) {
      expect(sha256Hex(s)).toBe(createHash("sha256").update(s).digest("hex"));
    }
  });
});

describe("unified AppDoc: containers, sources, actions, forms, code parts, canonical hash", () => {
  const HOME = "pg_home0001" as const;
  const DETAIL = "pg_detail01" as const;

  function richApp(): AppDoc {
    const base = createBlankApp({ id: "app_laundry01", name: "Orders Desk", icon: "shirt", homePageId: HOME });
    const ops: StudioOp[] = [
      { op: "upsertConnection", slot: "ops", connection: { name: "FreshFold Ops", url: "https://ops.example.com/mcp", why: "Load and update orders" } },
      { op: "addPage", pageId: DETAIL, name: "Order Detail", params: { orderId: { type: "id" } }, returnTo: HOME },
      {
        op: "upsertQuery",
        queryId: "qry_orders01",
        query: { kind: "list", pageId: HOME, connection: "ops", resource: "orders", fields: ["id", "customer", "status"] },
      },
      {
        op: "upsertQuery",
        queryId: "qry_report01",
        query: { kind: "tool", pageId: HOME, connection: "ops", tool: "orders_summary", args: { region: { const: "west" } }, resultPath: "data.items" },
      },
      {
        op: "upsertQuery",
        queryId: "qry_script01",
        query: { kind: "script", pageId: HOME, automationId: "late-orders-calc", args: { limit: { const: 20 } } },
      },
      {
        op: "upsertAction",
        actionId: "act_notify01",
        action: {
          label: "Notify driver",
          connection: "ops",
          tool: "drivers_send_sms",
          input: { order_id: { const: "100" }, text: { const: "On the way" } },
          confirm: { title: "Send message to driver?" },
          after: { say: "Driver notified.", refresh: true },
        },
      },
      {
        op: "addComponent",
        pageId: HOME,
        componentId: "cmp_tabs0001",
        component: {
          type: "tabs",
          label: "Views",
          tabs: [
            { id: "tab_list0001" as ItemId, label: "Orders", children: [] },
            { id: "tab_code0001" as ItemId, label: "Dispatch Board", children: [] },
          ],
        },
      },
      {
        op: "addComponent",
        pageId: HOME,
        parentId: "cmp_tabs0001",
        slotId: "tab_list0001" as ItemId,
        componentId: "cmp_table001",
        component: {
          type: "table",
          title: "Orders",
          query: "qry_orders01",
          columns: [
            { id: "col_id000001" as ItemId, label: "ID", field: "id", format: "mono" },
            { id: "col_cust0001" as ItemId, label: "Customer", field: "customer" },
          ],
          rowLink: { kind: "page", pageId: DETAIL, params: { orderId: { row: "id" } } },
          rowButtons: [
            {
              id: "btn_open0001" as ItemId,
              label: "Record",
              link: { kind: "record", connection: "ops", resource: "orders", id: { row: "id" } },
            },
            {
              id: "btn_flag0001" as ItemId,
              label: "Mark urgent",
              action: {
                label: "Mark urgent",
                connection: "ops",
                tool: "orders_mark_urgent",
                input: { id: { row: "id" } },
                confirm: { title: "Mark urgent?" },
                after: { refresh: true },
              },
            },
          ],
          emptyText: "No orders yet.",
        },
      },
      {
        op: "addComponent",
        pageId: HOME,
        parentId: "cmp_tabs0001",
        slotId: "tab_code0001" as ItemId,
        componentId: "cmp_code0001",
        component: {
          type: "code",
          title: "Live board",
          html: "<div id='board'></div>",
          js: "window.helmApp.onData((d) => console.log(d));",
          sources: { summary: "qry_report01", late: "qry_script01" },
          actions: ["act_notify01"],
          height: 320,
          fallback: "Dispatch board summary unavailable.",
        },
      },
      {
        op: "upsertQuery",
        queryId: "qry_order001",
        query: { kind: "get", pageId: DETAIL, connection: "ops", resource: "orders", id: { param: "orderId" } },
      },
      {
        op: "addComponent",
        pageId: DETAIL,
        componentId: "cmp_detail01",
        component: {
          type: "detail",
          query: "qry_order001",
          titleField: "customer",
          fields: [{ id: "fld_status01" as ItemId, label: "Status", field: "status", format: "badge" }],
          actions: [
            {
              id: "btn_cancel01" as ItemId,
              label: "Cancel order",
              connection: "ops",
              tool: "orders_cancel",
              input: { id: { param: "orderId" } },
              confirm: { title: "Cancel this order?" },
              tone: "danger",
            },
          ],
          emptyText: "Order not found.",
        },
      },
      {
        op: "addComponent",
        pageId: DETAIL,
        componentId: "cmp_form0001",
        component: {
          type: "form",
          title: "Update note",
          connection: "ops",
          tool: "orders_update_note",
          record: "qry_order001",
          fixedInput: { id: { param: "orderId" } },
          fields: [
            { id: "fld_note0001" as ItemId, name: "note", label: "Note", input: "textarea", required: true, help: "Shown to the driver." },
            { id: "fld_photo001" as ItemId, name: "bag_photo", label: "Bag photo", input: "photo" },
          ],
          submitLabel: "Save note",
        },
      },
      {
        op: "addComponent",
        pageId: DETAIL,
        componentId: "cmp_hist0001",
        component: { type: "recordHistory", label: "Order history", connection: "ops", resource: "orders", query: "qry_order001" },
      },
      {
        op: "addComponent",
        pageId: DETAIL,
        componentId: "cmp_comm0001",
        component: { type: "recordComments", label: "Comments", connection: "ops", resource: "orders", query: "qry_order001", allowAdd: true },
      },
      {
        op: "addComponent",
        pageId: DETAIL,
        componentId: "cmp_photo001",
        component: { type: "media", kind: "photo", label: "Dropoff photo", src: "https://cdn.example.com/bag.jpg", height: 200 },
      },
      {
        op: "addComponent",
        pageId: DETAIL,
        componentId: "cmp_xapp0001",
        component: {
          type: "widget",
          kind: "button",
          label: "Open Customers",
          action: "link",
          link: { kind: "app", hubAppId: "company-customers" },
        },
      },
    ];
    const res = applyStudioEdit(base, { baseRevision: 0, ops });
    if (!res.ok) throw new Error(res.message);
    return res.doc;
  }

  test("passes staticCheckApp with requireConnections and requireCopy, resolves nested placement, and hashes deterministically", () => {
    const doc = richApp();
    const check = staticCheckApp(doc, { requireConnections: true, requireCopy: true });
    expect(check.ok).toBe(true);
    expect(check.releaseReady).toBe(true);
    expect(check.oneLineIssues).toEqual([]);
    expect(check.disconnectedPageIds).toEqual([]);

    expect(pageOfComponent(doc, "cmp_table001")).toBe(HOME);
    expect(pageOfComponent(doc, "cmp_code0001")).toBe(HOME);
    expect(pageAllComponentIds(doc, HOME)).toEqual(["cmp_tabs0001", "cmp_table001", "cmp_code0001"]);
    const parents = componentParentMap(doc);
    expect(parents.get("cmp_table001")).toEqual({
      parent: { kind: "tab", pageId: HOME, containerId: "cmp_tabs0001", slotId: "tab_list0001" },
      index: 0,
    });

    // Canonicalization & hashing are invariant to key insertion order.
    const reordered = { ...doc, components: Object.fromEntries(Object.entries(doc.components).reverse()) };
    expect(canonicalAppJson(reordered)).toBe(canonicalAppJson(doc));
    expect(hashAppDoc(reordered)).toBe(hashAppDoc(doc));
    expect(prettyAppJson(reordered)).toBe(prettyAppJson(doc));
    expect(semanticHashAppDoc({ ...doc, revision: 99 })).toBe(semanticHashAppDoc(doc));
  });

  test("container move prevents cycles and detects duplicate/cyclic structures in staticCheckApp", () => {
    const base = createBlankApp({ id: "app_nest0001", name: "Nested", homePageId: HOME });
    const built = applyStudioEdit(base, {
      baseRevision: 0,
      ops: [
        { op: "addComponent", pageId: HOME, componentId: "cmp_secA0001", component: { type: "section", title: "A", children: [] } },
        { op: "addComponent", pageId: HOME, parentId: "cmp_secA0001", componentId: "cmp_secB0001", component: { type: "section", title: "B", children: [] } },
      ],
    });
    if (!built.ok) throw new Error(built.message);
    // Moving A inside its own child B is refused by applyStudioOps.
    const badMove = applyStudioOps(built.doc, [{ op: "moveComponent", componentId: "cmp_secA0001", parentId: "cmp_secB0001", index: 0 }]);
    expect(badMove.ok).toBe(false);

    // Manually corrupted cycle is caught by staticCheckApp.
    const corrupted = structuredClone(built.doc);
    const secB = corrupted.components.cmp_secB0001!;
    if (secB.type === "section") secB.children.push("cmp_secA0001");
    const check = staticCheckApp(corrupted);
    expect(check.ok).toBe(false);
    expect(check.issues.map((i) => i.code)).toContain("container_cycle");
  });

  test("code part cannot reference undeclared actions", () => {
    const doc = richApp();
    const broken = structuredClone(doc);
    const code = broken.components.cmp_code0001!;
    if (code.type === "code") code.actions = ["act_missing1"];
    const check = staticCheckApp(broken);
    expect(check.ok).toBe(false);
    expect(check.issues.map((i) => i.code)).toContain("dangling_ref");
  });

  test("scanAppSecrets catches embedded API keys, private keys, and URL credentials", () => {
    const doc = richApp();
    const leaked = structuredClone(doc);
    leaked.connections!.ops!.url = "https://admin:hunter2@ops.example.com/mcp";
    const c = leaked.components.cmp_code0001!;
    if (c.type === "code") c.js = "const key = 'sk-live-1234567890abcdef1234567890';";
    const issues = scanAppSecrets(leaked);
    expect(issues.length).toBeGreaterThanOrEqual(2);
    expect(staticCheckApp(leaked).ok).toBe(false);
  });

  test("duplicateComponentTree and duplicatePageTree mint fresh ids for nested children and inner list items", () => {
    const doc = richApp();
    const dupComp = duplicateComponentTree(doc, "cmp_tabs0001");
    expect(dupComp.rootId).not.toBe("cmp_tabs0001");
    const origIds = new Set(Object.keys(doc.components));
    for (const id of Object.keys(dupComp.components)) expect(origIds.has(id)).toBe(false);
    const dupTabs = dupComp.components[dupComp.rootId]!;
    expect(dupTabs.type).toBe("tabs");
    if (dupTabs.type === "tabs") {
      expect(dupTabs.tabs[0]!.id).not.toBe("tab_list0001");
      const dupTableId = dupTabs.tabs[0]!.children[0]!;
      const dupTable = dupComp.components[dupTableId]!;
      expect(dupTable.type).toBe("table");
      if (dupTable.type === "table") {
        expect(dupTable.columns[0]!.id).not.toBe("col_id000001");
        expect(dupTable.rowButtons?.[0]?.id).not.toBe("btn_open0001");
        expect(dupTable.query).not.toBe("qry_orders01");
      }
    }

    const dupPage = duplicatePageTree(doc, HOME, { name: "Orders Copy" });
    expect(dupPage.pageId).not.toBe(HOME);
    expect(dupPage.page.name).toBe("Orders Copy");
    const merged: AppDoc = {
      ...doc,
      pages: { ...doc.pages, [dupPage.pageId]: dupPage.page },
      components: { ...doc.components, ...dupPage.components },
      queries: { ...doc.queries, ...dupPage.queries },
    };
    expect(staticCheckApp(merged).ok).toBe(true);
  });

  test("fromLegacyStudioDoc losslessly converts legacy text, link, image, connections, and inner list ids", () => {
    const legacy = {
      schemaVersion: 1,
      id: "app_legacy01",
      name: "Legacy App",
      description: "Old Studio doc",
      revision: 4,
      homePageId: "pg_home0001",
      pages: {
        pg_home0001: { name: "Home", components: ["cmp_intro001", "cmp_nav00001", "cmp_img00001", "cmp_tbl00001"] },
        pg_sub00001: { name: "Sub", components: ["cmp_det00001"] },
      },
      components: {
        cmp_intro001: { type: "text", text: "# Welcome\nCheck today's queue." },
        cmp_nav00001: { type: "link", label: "Go to Sub", link: { kind: "page", pageId: "pg_sub00001" } },
        cmp_img00001: { type: "widget", kind: "image", label: "Logo", src: "https://cdn.example.com/logo.png", height: 96 },
        cmp_tbl00001: {
          type: "table",
          title: "Queue",
          query: "qry_list0001",
          columns: [{ label: "ID", field: "id" }, { label: "Name", field: "name" }],
          rowButtons: [{ label: "Open", link: { kind: "page", pageId: "pg_sub00001" } }],
        },
        cmp_det00001: {
          type: "detail",
          query: "qry_get00001",
          fields: [{ label: "Name", field: "name" }],
        },
      },
      queries: {
        qry_list0001: { kind: "list", pageId: "pg_home0001", connection: "backend", resource: "items", fields: ["id", "name"] },
        qry_get00001: { kind: "get", pageId: "pg_sub00001", connection: "backend", resource: "items", id: { const: 1 } },
      },
    };
    expect(isLegacyStudioDoc(legacy)).toBe(true);
    const converted = fromLegacyStudioDoc(legacy);
    expect(AppDocSchema.safeParse(converted).success).toBe(true);
    expect(staticCheckApp(converted, { requireConnections: true }).ok).toBe(true);
    expect(converted.revision).toBe(4);
    expect(converted.connections?.backend?.template).toBe("backend");
    expect(converted.components.cmp_intro001).toMatchObject({ type: "widget", kind: "markdown", text: "# Welcome\nCheck today's queue." });
    expect(converted.components.cmp_nav00001).toMatchObject({ type: "widget", kind: "button", action: "link", label: "Go to Sub" });
    expect(converted.components.cmp_img00001).toMatchObject({ type: "media", kind: "photo", label: "Logo", src: "https://cdn.example.com/logo.png", height: 96 });
    const tbl = converted.components.cmp_tbl00001!;
    expect(tbl.type === "table" && tbl.columns.every((c) => Boolean(c.id))).toBe(true);
    expect(tbl.type === "table" && tbl.rowButtons?.every((b) => Boolean(b.id))).toBe(true);
    // Deterministic across runs & idempotent when run twice.
    expect(canonicalAppJson(fromLegacyStudioDoc(legacy))).toBe(canonicalAppJson(converted));
    expect(canonicalAppJson(canonicalAppDoc(converted))).toBe(canonicalAppJson(converted));
  });

  test("appActionId returns the bare saved id with no prefixes, indexes, or labels", () => {
    expect(
      appActionId({
        kind: "rowButton",
        button: {
          id: "btn_rdy001",
          label: "Mark ready",
          action: { id: "itm_act01", label: "Mark ready", connection: "ops", tool: "mark_ready", input: {} },
        },
      }),
    ).toBe("btn_rdy001");

    expect(
      appActionId({
        kind: "rowButton",
        button: {
          label: "Mark ready",
          action: { id: "itm_act01", label: "Mark ready", connection: "ops", tool: "mark_ready", input: {} },
        },
      }),
    ).toBe("itm_act01");

    expect(
      appActionId({
        kind: "batch",
        componentId: "cmp_tbl001",
        batchAction: {
          id: "btn_bat001",
          label: "Mark all",
          connection: "ops",
          tool: "batch_mark",
          input: { ids: { selection: true } },
          confirm: { title: "Mark all?" },
        },
      }),
    ).toBe("btn_bat001");

    expect(
      appActionId({
        kind: "batch",
        componentId: "cmp_tbl001",
        batchAction: {
          label: "Mark all",
          connection: "ops",
          tool: "batch_mark",
          input: { ids: { selection: true } },
          confirm: { title: "Mark all?" },
        },
      }),
    ).toBe("cmp_tbl001");

    expect(
      appActionId({
        kind: "detailAction",
        action: { id: "itm_det001", label: "Mark ready", connection: "ops", tool: "mark_ready", input: {} },
      }),
    ).toBe("itm_det001");

    expect(appActionId({ kind: "form", componentId: "cmp_frm001" })).toBe("cmp_frm001");

    expect(
      appActionId({
        kind: "button",
        componentId: "cmp_btn001",
        component: { type: "widget", kind: "button", label: "Go", action: "tool", actionId: "act_go001" },
      }),
    ).toBe("act_go001");

    expect(
      appActionId({
        kind: "button",
        componentId: "cmp_btn001",
        component: {
          type: "widget",
          kind: "button",
          label: "Go",
          action: "tool",
          toolAction: { id: "itm_go001", label: "Go", connection: "ops", tool: "go", input: {} },
        },
      }),
    ).toBe("itm_go001");

    expect(
      appActionId({
        kind: "button",
        componentId: "cmp_btn001",
        component: {
          type: "widget",
          kind: "button",
          label: "Go",
          action: "tool",
          toolAction: { label: "Go", connection: "ops", tool: "go", input: {} },
        },
      }),
    ).toBe("cmp_btn001");

    expect(appActionId({ kind: "codeAction", actionId: "act_code01" })).toBe("act_code01");
    expect(appActionId({ kind: "action", actionId: "act_top001" })).toBe("act_top001");
  });
});
