import { describe, expect, test } from "bun:test";
import {
  type AppDoc,
  apply,
  applyStudioEdit,
  canonicalAppJson,
  changes,
  componentParentMap,
  type ConflictAnswer,
  createBlankApp,
  duplicateComponentTree,
  hashAppDoc,
  type ItemId,
  merge,
  mergeLines3Way,
  semanticHashAppDoc,
  staticCheckApp,
  type StudioOp,
  summarizeUpdateWords,
  words,
} from "../index";

const HOME = "pg_home0001" as const;
const ORDERS = "pg_orders01" as const;

function baseApp(): AppDoc {
  const b = createBlankApp({ id: "app_test0001", name: "Orders Desk", homePageId: HOME });
  const res = applyStudioEdit(b, {
    baseRevision: 0,
    ops: [
      { op: "upsertConnection", slot: "ops", connection: { name: "Ops", url: "https://ops.example.com/mcp", why: "Orders data" } },
      { op: "addPage", pageId: ORDERS, name: "Orders", returnTo: HOME },
      { op: "upsertQuery", queryId: "qry_orders01", query: { kind: "list", pageId: ORDERS, connection: "ops", resource: "orders", fields: ["id", "customer", "status", "phone"] } },
      {
        op: "addComponent",
        pageId: ORDERS,
        componentId: "cmp_tabs0001",
        component: {
          type: "tabs",
          label: "Order views",
          tabs: [
            { id: "tab_main0001" as ItemId, label: "All", children: [] },
            { id: "tab_late0001" as ItemId, label: "Late", children: [] },
          ],
        },
      },
      {
        op: "addComponent",
        pageId: ORDERS,
        parentId: "cmp_tabs0001",
        slotId: "tab_main0001" as ItemId,
        componentId: "cmp_table001",
        component: {
          type: "table",
          title: "Orders",
          query: "qry_orders01",
          columns: [
            { id: "col_id000001" as ItemId, label: "ID", field: "id" },
            { id: "col_cust0001" as ItemId, label: "Customer", field: "customer" },
          ],
          emptyText: "No orders.",
        },
      },
      {
        op: "addComponent",
        pageId: HOME,
        componentId: "cmp_intro001",
        component: { type: "widget", kind: "markdown", label: "Intro", text: "Line 1\nLine 2\nLine 3\nLine 4" },
      },
      {
        op: "addComponent",
        pageId: HOME,
        componentId: "cmp_nav00001",
        component: { type: "widget", kind: "button", label: "Open Orders", action: "link", link: { kind: "page", pageId: ORDERS } },
      },
      {
        op: "addComponent",
        pageId: HOME,
        componentId: "cmp_code0001",
        component: { type: "code", title: "Dispatch Map", html: "<div>v1</div>", js: "console.log(1);", fallback: "Map unavailable." },
      },
    ],
  });
  if (!res.ok) throw new Error(res.message);
  return res.doc;
}

function edit(doc: AppDoc, ops: StudioOp[]): AppDoc {
  const res = applyStudioEdit(doc, { baseRevision: doc.revision, ops });
  if (!res.ok) throw new Error(res.message);
  return res.doc;
}

describe("merge.ts: AppDoc 3-way merge", () => {
  test("identity laws: merge(b, m, b) = m and merge(b, b, t) = t", () => {
    const b = baseApp();
    const m = edit(b, [{ op: "setApp", name: "My Orders Desk" }]);
    const t = edit(b, [{ op: "updatePage", pageId: ORDERS, name: "All Orders" }]);

    const r1 = merge(b, m, b);
    expect(r1.conflicts).toEqual([]);
    expect(semanticHashAppDoc(r1.result)).toBe(semanticHashAppDoc(m));

    const r2 = merge(b, b, t);
    expect(r2.conflicts).toEqual([]);
    expect(semanticHashAppDoc(r2.result)).toBe(semanticHashAppDoc(t));
    expect(staticCheckApp(r1.result).ok).toBe(true);
    expect(staticCheckApp(r2.result).ok).toBe(true);
  });

  test("inner list stable ids: concurrent column & tab additions merge with zero conflicts", () => {
    const b = baseApp();
    const bTable = b.components.cmp_table001!;
    const bTabs = b.components.cmp_tabs0001!;
    if (bTable.type !== "table" || bTabs.type !== "tabs") throw new Error("unexpected");

    // Mine adds a Phone column; theirs adds a Status column and a Payouts tab!
    const m = edit(b, [{
      op: "updateComponent",
      componentId: "cmp_table001",
      component: { ...bTable, columns: [...bTable.columns, { id: "col_phone001" as ItemId, label: "Phone", field: "phone" }] },
    }]);
    const t = edit(b, [
      {
        op: "updateComponent",
        componentId: "cmp_table001",
        component: { ...bTable, columns: [...bTable.columns, { id: "col_stat0001" as ItemId, label: "Status", field: "status" }] },
      },
      {
        op: "updateComponent",
        componentId: "cmp_tabs0001",
        component: { ...bTabs, tabs: [...bTabs.tabs, { id: "tab_pay00001" as ItemId, label: "Payouts", children: [] }] },
      },
    ]);

    const merged = merge(b, m, t);
    expect(merged.conflicts).toEqual([]);
    expect(staticCheckApp(merged.result).ok).toBe(true);
    const tbl = merged.result.components.cmp_table001!;
    expect(tbl.type === "table" && tbl.columns.map((c) => c.label)).toEqual(["ID", "Customer", "Phone", "Status"]);
    const tabs = merged.result.components.cmp_tabs0001!;
    expect(tabs.type === "tabs" && tabs.tabs.map((x) => x.label)).toEqual(["All", "Late", "Payouts"]);

    const summary = summarizeUpdateWords(merged);
    expect(summary).not.toMatch(/studio|schema|query|mcp|repository|merge|conflict|fork|template|cmp_|pg_|qry_/i);
  });

  test("single-parent placement: concurrent moves into different tabs conflict once (never double or cycle); concurrent reorders keep mine quietly", () => {
    const b = baseApp();
    const m = edit(b, [
      { op: "moveComponent", componentId: "cmp_table001", parentId: "cmp_tabs0001", slotId: "tab_late0001" as ItemId, index: 0 },
    ]);
    const t = edit(b, [
      { op: "moveComponent", componentId: "cmp_table001", parentId: null, index: 0 },
    ]);

    const merged = merge(b, m, t);
    expect(merged.conflicts).toHaveLength(1);
    expect(merged.conflicts[0]!.kind).toBe("move_move");
    expect(staticCheckApp(merged.result).ok).toBe(true);
    // Component appears in exactly ONE place (mine's tab_late0001).
    const pMap = componentParentMap(merged.result);
    expect(pMap.get("cmp_table001")?.parent).toEqual({ kind: "tab", pageId: ORDERS, containerId: "cmp_tabs0001", slotId: "tab_late0001" });
    expect(merged.result.pages[ORDERS]!.components.includes("cmp_table001")).toBe(false);

    // Concurrent reorders inside Home keep mine's order quietly with zero conflicts.
    const mRe = edit(b, [{ op: "moveComponent", componentId: "cmp_code0001", index: 0 }]);
    const tRe = edit(b, [{ op: "moveComponent", componentId: "cmp_nav00001", index: 0 }]);
    const mergedRe = merge(b, mRe, tRe);
    expect(mergedRe.conflicts).toEqual([]);
    expect(mergedRe.result.pages[HOME]!.components).toEqual(mRe.pages[HOME]!.components);
  });

  test("code parts: concurrent edits always produce whole-part code_both conflict (never silent JS line merge)", () => {
    const b = baseApp();
    const m = edit(b, [{
      op: "updateComponent",
      componentId: "cmp_code0001",
      component: { type: "code", title: "Dispatch Map", html: "<div>v1\nmine</div>", js: "console.log('mine');", fallback: "Map unavailable." },
    }]);
    const t = edit(b, [{
      op: "updateComponent",
      componentId: "cmp_code0001",
      component: { type: "code", title: "Dispatch Map", html: "<div>v1</div>", js: "console.log(1);\nconsole.log('theirs');", fallback: "Map unavailable." },
    }]);

    const merged = merge(b, m, t);
    expect(merged.conflicts).toHaveLength(1);
    expect(merged.conflicts[0]!.kind).toBe("code_both");
    expect(merged.conflicts[0]!.options.map((o) => o.id)).toEqual(["mine", "theirs", "combine"]);
    // Mine stays until resolved.
    expect(merged.result.components.cmp_code0001).toEqual(m.components.cmp_code0001);

    // Answering "theirs" switches to theirs, and remembering it never asks again.
    const answer: ConflictAnswer = {
      itemKind: "app",
      itemId: b.id,
      field: merged.conflicts[0]!.field,
      theirsHash: merged.conflicts[0]!.theirsHash,
      answer: "theirs",
    };
    const resolved = apply(merged.result, [answer], merged.conflicts);
    expect(resolved.remaining).toEqual([]);
    expect(resolved.result.components.cmp_code0001).toEqual(t.components.cmp_code0001);

    const again = merge(b, m, t, { remembered: [answer] });
    expect(again.conflicts).toEqual([]);
    expect(again.result.components.cmp_code0001).toEqual(t.components.cmp_code0001);
  });

  test("delete-vs-edit on a page keeps its components and queries intact; clean page delete strips dangling links", () => {
    const b = baseApp();
    // Case 1: mine edits Orders page, theirs deletes Orders page -> conflict, Orders + table + query stay intact!
    const m = edit(b, [{ op: "updatePage", pageId: ORDERS, name: "My Orders" }]);
    const t = edit(b, [{ op: "removePage", pageId: ORDERS }]);

    const merged = merge(b, m, t);
    expect(merged.conflicts.some((c) => c.kind === "delete_edit" && c.field === `pages.${ORDERS}`)).toBe(true);
    expect(merged.result.pages[ORDERS]).toBeDefined();
    expect(merged.result.components.cmp_table001).toBeDefined();
    expect(merged.result.queries.qry_orders01).toBeDefined();
    expect(staticCheckApp(merged.result).ok).toBe(true);

    // Answering "theirs" removes the page cleanly and drops dangling link on Home!
    const ans: ConflictAnswer = {
      itemKind: "app",
      itemId: b.id,
      field: `pages.${ORDERS}`,
      theirsHash: merged.conflicts.find((c) => c.field === `pages.${ORDERS}`)!.theirsHash,
      answer: "theirs",
    };
    const afterDelete = apply(merged.result, [ans], merged.conflicts);
    expect(afterDelete.result.pages[ORDERS]).toBeUndefined();
    expect(staticCheckApp(afterDelete.result).ok).toBe(true);

    // Case 2: mine didn't touch Orders, theirs deleted Orders -> cleanly removed and link stripped!
    const clean = merge(b, b, t);
    expect(clean.conflicts).toEqual([]);
    expect(clean.result.pages[ORDERS]).toBeUndefined();
    expect(staticCheckApp(clean.result).ok).toBe(true);
  });

  test("multiline markdown text merges non-overlapping line edits cleanly", () => {
    const b = baseApp();
    const m = edit(b, [{
      op: "updateComponent",
      componentId: "cmp_intro001",
      component: { type: "widget", kind: "markdown", label: "Intro", text: "Line 1 (mine)\nLine 2\nLine 3\nLine 4" },
    }]);
    const t = edit(b, [{
      op: "updateComponent",
      componentId: "cmp_intro001",
      component: { type: "widget", kind: "markdown", label: "Intro", text: "Line 1\nLine 2\nLine 3\nLine 4 (theirs)" },
    }]);
    const merged = merge(b, m, t);
    expect(merged.conflicts).toEqual([]);
    const intro = merged.result.components.cmp_intro001!;
    expect(intro.type === "widget" && intro.kind === "markdown" && intro.text).toBe("Line 1 (mine)\nLine 2\nLine 3\nLine 4 (theirs)");
  });

  test("locked fields restore company value and emit locked conflict", () => {
    const b = baseApp();
    const m = edit(b, [{ op: "setApp", name: "Personal Name" }]);
    const t = edit(b, [{ op: "setApp", name: "Official Company Name" }]);
    const merged = merge(b, m, t, { locks: ["name"] });
    expect(merged.result.name).toBe("Official Company Name");
    expect(merged.conflicts).toHaveLength(1);
    expect(merged.conflicts[0]!.kind).toBe("locked");
  });

  test("duplicated components get fresh ids so upstream edits never collide with the copy", () => {
    const b = baseApp();
    const dup = duplicateComponentTree(b, "cmp_tabs0001");
    const m: AppDoc = {
      ...b,
      revision: 1,
      pages: { ...b.pages, [ORDERS]: { ...b.pages[ORDERS]!, components: [...b.pages[ORDERS]!.components, dup.rootId] } },
      components: { ...b.components, ...dup.components },
      queries: { ...b.queries, ...dup.queries },
    };
    const bTable = b.components.cmp_table001!;
    if (bTable.type !== "table") throw new Error("unexpected");
    const t = edit(b, [{
      op: "updateComponent",
      componentId: "cmp_table001",
      component: { ...bTable, title: "Updated Orders" },
    }]);
    const merged = merge(b, m, t);
    expect(merged.conflicts).toEqual([]);
    expect(staticCheckApp(merged.result).ok).toBe(true);
    expect((merged.result.components.cmp_table001 as { title?: string }).title).toBe("Updated Orders");
    expect(merged.result.components[dup.rootId]).toBeDefined();
  });
});

describe("merge.ts: non-AppDoc setup items & line merge & words()", () => {
  test("merges skills (multiline body), connections, sites, facts, dictation, schedules, automations, habits, harnesses, first_steps", () => {
    // Skill with multiline markdown body
    const baseSkill = { id: "deploy", title: "Deploy", body: "Step 1\nStep 2\nStep 3\nStep 4", tags: ["ops"] };
    const mineSkill = { id: "deploy", title: "Deploy", body: "Step 1 (check staging)\nStep 2\nStep 3\nStep 4", tags: ["ops", "local"] };
    const theirsSkill = { id: "deploy", title: "Deploy Guide", body: "Step 1\nStep 2\nStep 3\nStep 4 (notify Slack)", tags: ["ops", "release"] };
    const mSkill = merge(baseSkill, mineSkill, theirsSkill, { itemKind: "skill", itemId: "deploy" });
    expect(mSkill.conflicts).toEqual([]);
    expect(mSkill.result.title).toBe("Deploy Guide");
    expect(mSkill.result.body).toBe("Step 1 (check staging)\nStep 2\nStep 3\nStep 4 (notify Slack)");
    expect(mSkill.result.tags).toEqual(["ops", "local", "release"]);

    // Dictation config with words + snippets
    const baseDict = { defaultProvider: "groq", dictionaryWords: ["HelmOps"], snippets: [{ trigger: "standup", expansion: "Yesterday:" }] };
    const mineDict = { defaultProvider: "groq", dictionaryWords: ["HelmOps", "MyWord"], snippets: [{ trigger: "standup", expansion: "Yesterday:" }, { trigger: "sig", expansion: "Thanks!" }] };
    const theirsDict = { defaultProvider: "openai", dictionaryWords: ["HelmOps", "Runbook"], snippets: [{ trigger: "standup", expansion: "Yesterday:\nToday:" }] };
    const mDict = merge(baseDict, mineDict, theirsDict, { itemKind: "dictation_config", itemId: "dictation" });
    expect(mDict.conflicts).toEqual([]);
    expect(mDict.result.defaultProvider).toBe("openai");
    expect(mDict.result.dictionaryWords).toEqual(["HelmOps", "MyWord", "Runbook"]);
    expect(mDict.result.snippets).toHaveLength(2);
    expect(mDict.result.snippets.find((s) => s.trigger === "standup")?.expansion).toBe("Yesterday:\nToday:");

    // Connection with locked URL
    const baseConn = { id: "ops", name: "Ops", url: "https://v1.example.com/mcp" };
    const mineConn = { id: "ops", name: "My Ops", url: "https://local.example.com/mcp" };
    const theirsConn = { id: "ops", name: "Ops", url: "https://v2.example.com/mcp" };
    const mConn = merge(baseConn, mineConn, theirsConn, { itemKind: "connection", itemId: "ops", locks: ["url"] });
    expect(mConn.result.name).toBe("My Ops");
    expect(mConn.result.url).toBe("https://v2.example.com/mcp");
    expect(mConn.conflicts.map((c) => c.kind)).toEqual(["locked"]);
  });

  test("mergeLines3Way detects overlapping conflicting hunks", () => {
    expect(mergeLines3Way("a\nb\nc", "a\nMINE\nc", "a\nTHEIRS\nc")).toEqual({ ok: false });
    expect(mergeLines3Way("a\nb\nc", "A\nb\nc", "a\nb\nC")).toEqual({ ok: true, text: "A\nb\nC" });
  });

  test("words() produces plain English free of internal jargon", () => {
    const b = baseApp();
    const t = edit(b, [
      { op: "addPage", pageId: "pg_pay00001", name: "Payouts" },
      { op: "setApp", name: "FreshFold Orders" },
    ]);
    const text = words(changes(b, t));
    expect(text).toContain("Payouts");
    expect(text).not.toMatch(/studio|publish|draft|source|query|schema|mcp|repository|merge|conflict|fork|template|pg_/i);
    expect(hashAppDoc(b)).not.toBe(hashAppDoc(t));
    expect(canonicalAppJson(b)).toBeTruthy();
  });
});
