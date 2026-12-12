import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type AppDoc, createStudioDefinition, type StudioAskTurn, type StudioOp, type StudioSuggestAnchor } from "@helm/protocol";
import { type LlmRequest } from "../llm/router";
import { ambiguous, matchingResources, namedConnections } from "../studio/connections";
import { cleanupDirs, startDaemon, type TestDaemon, until } from "./helpers";

let t: TestDaemon;
let active = false;
afterEach(async () => {
  if (active) await t.stop();
  active = false;
  cleanupDirs();
});

const app = { kind: "app" } as const;
const anchor = { kind: "component", componentId: "cmp_title" } as const;
const change = (text: string): StudioOp => ({ op: "updateComponent", componentId: anchor.componentId, component: { type: "text", text } });
const reply = (summary: string, ...ops: StudioOp[]) => ({ text: JSON.stringify({ summary, ops }) });
const context = (req: LlmRequest) => {
  const content = req.messages[0]!.content[0]!;
  if (content.type !== "text") throw new Error("missing context");
  return JSON.parse(content.text.split("```json\n")[1]!.split("\n```")[0]!);
};

async function setup() {
  t = await startDaemon();
  active = true;
  const { draft } = t.daemon.studio.create({ name: "Home" });
  const { id: appId, homePageId: pageId } = draft;
  const add = (componentId: `cmp_${string}`): StudioOp => ({ op: "addComponent", componentId, pageId, component: { type: "text", text: "Untitled" } });
  const save = (...ops: StudioOp[]) => t.daemon.studio.save({ appId, baseRevision: t.daemon.studio.draft(appId).revision, ops });
  const ask = async (prompt: string, target: StudioSuggestAnchor = anchor) => {
    const input = { prompt, appId, anchor: target, baseRevision: t.daemon.studio.draft(appId).revision };
    return (await t.rpc<{ turn: StudioAskTurn }>("studio.ask", input)).turn;
  };
  const wait = async (id: string) => until(() => t.daemon.studio.jobs.chat({ appId }).items.find((item) =>
    item.id === id && (item.status === "applied" || item.status === "failed")));
  const get = () => t.daemon.studio.get(appId);
  return { appId, pageId, add, save, ask, wait, get };
}

function gate() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return { release, pending };
}

describe("studio.ask and studio.chat", () => {
  test("accepts offline work before the model returns, serializes follow-ups and remembers the conversation across restart", async () => {
    const { appId, add, save, ask, wait, get } = await setup();
    save(add("cmp_title"));
    await t.rpc("studio.publish", { appId, revision: 1 });
    const first = gate();
    t.llm.setScript(async (_req, index) => {
      if (index === 0) await first.pending;
      return index === 0 ? reply("Updated the heading.", change("First")) : reply("Changed case.", change("FIRST"));
    });
    const job = await ask("Replace title with First");
    expect(job.status).toBe("queued");
    const next = await ask("Now capitalize it");
    const chat = await t.rpc("studio.chat", { appId, anchor });
    expect(chat.items.map((item: StudioAskTurn) => item.status)).toEqual(["running", "queued"]);
    expect(t.llm.requests).toHaveLength(1);
    // Both HTTP calls have ended. Do not keep a chat subscription open.
    first.release();
    await until(() => get().draft.revision === 3);
    expect(await wait(next.id)).toMatchObject({ status: "applied", baseRevision: 2, revision: 3 });
    expect(get().draft.components.cmp_title).toMatchObject({ text: "FIRST" });
    expect(get().published?.components.cmp_title).toMatchObject({ text: "Untitled" });
    const ctx = context(t.llm.requests[1]!);
    expect(ctx.previous).toEqual([{ anchor, prompt: job.prompt, status: "applied", summary: "Updated the heading.", revision: 2 }]);
    expect(ctx.app.components.cmp_title.text).toBe("First");
    const dataDir = t.daemon.config.dataDir;
    await t.stop();
    t = await startDaemon({ config: { dataDir } });
    const reopened = await t.rpc("studio.chat", { appId });
    expect(reopened.revision).toBe(3);
    expect(reopened.items.map((item: StudioAskTurn) => item.id)).toEqual([job.id, next.id]);
    expect((await t.rpc("studio.chat", { appId, anchor: app })).items).toEqual([]);
    t.llm.setScript([reply("Renamed.", { op: "setApp", name: "New name" })]);
    expect((await wait((await ask("Rename the app", app)).id)).status).toBe("applied");
    expect(context(t.llm.requests[0]!).previous).toEqual([]);
  });

  test("one page shares follow-ups across targets without granting edits to the previous target or mixing pages", async () => {
    const { appId, pageId, add, save, ask, wait, get } = await setup();
    const page = { kind: "page", pageId } as const;
    const other = { kind: "page", pageId: "pg_other" } as const;
    const footer = { kind: "component", componentId: "cmp_footer" } as const;
    save(add("cmp_title"), add("cmp_footer"), { op: "addPage", pageId: other.pageId, name: "Other" });
    t.llm.setScript([
      reply("Title edited", change("Blue")),
      reply("Other page edited", { op: "updatePage", pageId: other.pageId, name: "Elsewhere" }),
      reply("Out of scope", change("Forbidden")),
      reply("Page edited", { op: "updatePage", pageId, name: "Summary" }),
    ]);
    const first = await ask("Make the title blue");
    expect(first.pageId).toBe(pageId);
    expect(await wait(first.id)).toMatchObject({ status: "applied" });
    expect(await wait((await ask("Rename this other page", other)).id)).toMatchObject({ status: "applied" });
    expect(context(t.llm.requests[1]!).previous).toEqual([]);
    const second = await ask("Do the same here", footer);
    expect(await wait(second.id)).toMatchObject({ status: "failed" });
    const ctx = context(t.llm.requests[2]!);
    expect(ctx.anchor).toMatchObject({ ...footer, pageId });
    expect(ctx.previous.map((m: StudioAskTurn) => m.anchor)).toEqual([anchor]);
    expect(get().draft.components.cmp_title).toMatchObject({ text: "Blue" });
    expect(save({ op: "removeComponent", componentId: anchor.componentId }).ok).toBe(true);
    const third = await ask("Rename this page", page);
    expect(await wait(third.id)).toMatchObject({ status: "applied" });
    expect(context(t.llm.requests[3]!).previous.map((m: StudioAskTurn) => m.anchor)).toEqual([anchor, footer]);
    const thread = await t.rpc("studio.chat", { appId, anchor: page });
    expect(thread.items.map((m: StudioAskTurn) => m.id)).toEqual([first.id, second.id, third.id]);
  });

  test("recovers the page of a legacy message after the component was deleted and the pod restarted", async () => {
    const { appId, pageId, add, save } = await setup();
    save(add("cmp_title"));
    const now = new Date().toISOString();
    t.daemon.studio.store.putTurn({
      id: "legacy", appId, anchor, baseRevision: 1, prompt: "Edit title", status: "applied",
      createdAt: now, updatedAt: now,
    });
    expect(save({ op: "removeComponent", componentId: anchor.componentId }).ok).toBe(true);
    const dataDir = t.daemon.config.dataDir;
    await t.stop();
    t = await startDaemon({ config: { dataDir } });
    const { items } = await t.rpc("studio.chat", { appId, anchor: { kind: "page", pageId } });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: "legacy", pageId, anchor, prompt: "Edit title" });
    expect(t.llm.requests).toHaveLength(0);
  });

  test("keeps disjoint drops, refuses to overwrite a concurrent edit to the same component, and allows retry", async () => {
    const { add, save, ask, wait, get } = await setup();
    save(add("cmp_title"));
    for (const disjoint of [true, false]) {
      const model = gate();
      t.llm.setScript(async () => { await model.pending; return reply("Title adjusted.", change("Model")); });
      const job = await ask("Edit title");
      await until(() => t.llm.callCount === 1);
      expect(save(disjoint ? add("cmp_footer") : change("Manual")).ok).toBe(true);
      model.release();
      const done = await wait(job.id);
      if (disjoint) expect(done).toMatchObject({ status: "applied", revision: 3 });
      else expect(done).toMatchObject({ status: "failed", error: expect.stringContaining("draft changed") });
      expect(get().draft.components.cmp_title).toMatchObject({ text: disjoint ? "Model" : "Manual" });
      expect(get().draft.components.cmp_footer).toBeDefined();
    }
    t.llm.setScript([reply("Out of scope", { op: "setApp", name: "Unasked" }), reply("Done.", change("Retried"))]);
    expect((await wait((await ask("Edit title")).id)).status).toBe("failed");
    expect(get().draft.revision).toBe(4);
    expect(await wait((await ask("Edit title again")).id)).toMatchObject({ status: "applied", revision: 5 });
    expect(get().draft.name).toBe("Home");
  });

  test("interrupts accepted work explicitly on restart, never replays or resurrects a deleted App", async () => {
    const { appId, add, save, ask, get } = await setup();
    save(add("cmp_title"));
    const model = gate();
    const pending = async () => { await model.pending; return reply("Too late.", change("late")); };
    t.llm.setScript(pending);
    await ask("First");
    await ask("Second");
    const dataDir = t.daemon.config.dataDir;
    await t.stop();
    t = await startDaemon({ config: { dataDir } });
    expect(get().draft.revision).toBe(1);
    const { items } = await t.rpc("studio.chat", { appId });
    expect(items).toHaveLength(2);
    for (const item of items) expect(item).toMatchObject({ status: "failed", error: expect.stringContaining("restarted") });
    expect(t.llm.requests).toHaveLength(0);
    t.llm.setScript(pending);
    await ask("Third");
    await until(() => t.llm.callCount === 1);
    await t.rpc("studio.delete", { appId });
    model.release();
    expect((await t.rpcRaw("studio.chat", { appId })).body.error.code).toBe("not_found");
    expect(existsSync(join(dataDir, "studio", "apps", appId))).toBe(false);
  });

  test("a queued follow-up stays on the same anchor through an unrelated drop without rebasing another edited anchor", async () => {
    const { add, save, ask, wait, get } = await setup();
    save(add("cmp_title"), add("cmp_other"));
    const model = gate();
    t.llm.setScript(async (_req, i) => {
      if (i === 0) await model.pending;
      return reply("Updated.", change(i === 0 ? "One" : "Two"));
    });
    const first = await ask("First");
    const second = await ask("Second");
    const other = await ask("Other", { kind: "component", componentId: "cmp_other" });
    save(add("cmp_footer"), { op: "updateComponent", componentId: "cmp_other", component: { type: "text", text: "Manual" } });
    model.release();
    expect(await wait(first.id)).toMatchObject({ status: "applied", revision: 3 });
    expect(await wait(second.id)).toMatchObject({ status: "applied", baseRevision: 3, revision: 4 });
    expect((await wait(other.id)).status).toBe("failed");
    expect(get().draft.components.cmp_title).toMatchObject({ text: "Two" });
    expect(get().draft.components.cmp_other).toMatchObject({ text: "Manual" });
    expect(t.llm.callCount).toBe(2);
  });

  test("supports custom definition edits and limits the model to six recent turns on the page", async () => {
    const { add, save, ask, wait, get } = await setup();
    save(add("cmp_title"));
    const definitionId = "def_example";
    t.llm.setScript([reply("Made reusable.",
      { op: "upsertDefinition", definitionId, definition: createStudioDefinition() },
      { op: "updateComponent", componentId: "cmp_title", component: { type: "custom", definitionId } }),
      reply("Renamed the layout.", { op: "upsertDefinition", definitionId, definition: createStudioDefinition("Summary") }),
    ]);
    for (const prompt of ["Make this reusable", "Call it Summary"]) {
      expect(await wait((await ask(prompt)).id)).toMatchObject({ status: "applied" });
    }
    expect(get().draft.definitions?.[definitionId]?.name).toBe("Summary");
    for (const kind of ["kanban", "barChart", "map", "upsertDefinition"]) expect(t.llm.requests[0]?.system).toContain(kind);
    t.llm.setScript([{ text: "bad format" }]);
    for (let i = 0; i < 6; i++) expect((await wait((await ask(`Request ${i}`)).id)).status).toBe("failed");
    expect(context(t.llm.requests.at(-1)!).previous).toHaveLength(6);
    expect(get().draft.revision).toBe(3);
  });
});

function mockConnections(resources: Record<string, string[]> = {}, getOnly = new Set<string>()) {
  const mcp = t.daemon.mcpClients;
  const tools: string[] = [];
  const calls: string[] = [];
  const register = (id: string, enabled = true) => mcp.register({ id, name: id, enabled, transport: "http", url: `https://never-connect.invalid/${id}`, headers: { "x-test": "PRIVATE_CREDENTIAL" } });
  for (const id of ["unrelated", "primary", "hidden"]) register(id);
  register("disabled", false);
  mcp.discoverTools = async (id) => {
    tools.push(id);
    return ["schema_describe", getOnly.has(id) ? "records_get" : "records_query"].map((name) => ({ name, inputSchema: {}, description: "PRIVATE_DESCRIPTION" }));
  };
  mcp.callTool = async (id, tool, args = {}) => {
    calls.push(`${tool} ${id} ${args.resource ?? ""}`);
    const facts = args.resource
      ? { resource: args.resource, columns: ["id", "status"], enums: { status: ["delivered", "undelivered"] }, rows: [{ id: "PRIVATE_ROW" }] }
      : { resources: resources[id] ?? (id === "unrelated" ? ["invoices"] : ["orders"]) };
    return { content: [], structuredContent: facts };
  };
  const main = t.daemon.core.roles.get(t.daemon.core.getDefaultRoleId()!)!;
  const { id: _id, createdAt: _c, updatedAt: _u, ...template } = main;
  t.daemon.core.upsertRole({ role: { ...template, slug: "app-builder", name: "App Builder", isDefaultPack: false, allowedMcpServers: ["primary", "unrelated", "alternate", "disabled"] } });
  return { register, tools, calls };
}

function orders(pageId: AppDoc["homePageId"], connection: string, field = "status") {
  return reply("Added the order board.", {
    op: "upsertQuery", queryId: "qry_orders", query: { kind: "list", pageId, connection, resource: "orders", fields: ["id", field] },
  }, {
    op: "addComponent", pageId, componentId: "cmp_orders",
    component: { type: "widget", kind: "kanban", label: "Orders", query: "qry_orders", labelField: "id", categoryField: field },
  });
}

describe("Ask source selection", () => {
  test("resolves complete names, rejects negation, and never suggests a specific answer in an ambiguity message", () => {
    const west = { id: "sales-west", name: "Sales West" };
    const servers = [{ id: "sales", name: "Sales" }, west];
    expect(namedConnections(servers, "Use sales west for orders")).toEqual([west]);
    expect(namedConnections(servers, "Show orders using Sales West")).toEqual([west]);
    expect(() => namedConnections(servers, "do not use sales")).toThrow();
    expect(ambiguous(servers)).not.toMatch(/use sales/i);
    expect(namedConnections(servers, ambiguous(servers))).toEqual([]);
  });

  test("prefers a shared resource across alternatives without demoting a specific request", () => {
    const resources = ["orders", "delivered_orders", "undelivered_orders", "order_items"];
    const best = (prompt: string) => matchingResources(resources, prompt)[0]?.name;
    expect(best("List delivered orders and undelivered orders")).toBe("orders");
    expect(best("List undelivered orders or delivered orders")).toBe("orders");
    expect(best("List delivered orders and sort by order date")).toBe("delivered_orders");
    expect(best("List order items")).toBe("order_items");
  });

  test("a new App can get a heading offline, while a bare binding request needs an actual query to bind", async () => {
    const { pageId, ask, wait, get } = await setup();
    const { register, tools } = mockConnections();
    register("alternate");
    t.llm.setScript([reply("Added a heading.", {
      op: "addComponent", pageId, componentId: "cmp_heading", component: { type: "widget", kind: "heading", label: "Title", text: "Orders" },
    })]);
    expect(await wait((await ask("Add an Orders heading", app)).id)).toMatchObject({ status: "applied" });
    expect(tools).toEqual([]);
    expect((await wait((await ask("Use primary", app)).id)).status).toBe("failed");
    expect(get().draft.revision).toBe(1);
  });

  test("matches orders on a blank App, excludes unrelated, disabled and ungranted MCPs, no rows or credentials", async () => {
    const { appId, pageId, ask, wait, get } = await setup();
    const { tools, calls } = mockConnections();
    const prompt = "Show delivered and undelivered orders";
    for (const extra of [{ rows: [] }, { metadata: [] }, { ops: [] }]) {
      const result = await t.rpcRaw("studio.ask", { appId, baseRevision: 0, anchor: app, prompt, ...extra });
      expect(result.body.ok).toBe(false);
    }
    t.llm.setScript([orders(pageId, "hidden"), orders(pageId, "primary", "imaginary"), orders(pageId, "primary")]);
    expect(await wait((await ask(prompt, app)).id)).toMatchObject({ status: "failed", error: expect.stringContaining("not granted") });
    expect(await wait((await ask(prompt, app)).id)).toMatchObject({ status: "failed", error: expect.stringContaining("imaginary") });
    expect(get().draft.revision).toBe(0);
    expect(await wait((await ask(prompt, app)).id)).toMatchObject({ status: "applied", revision: 1 });
    expect(get().draft.queries.qry_orders?.connection).toBe("primary");
    expect(new Set(tools)).toEqual(new Set(["unrelated", "primary"]));
    expect(calls.every((c) => c.startsWith("schema_describe "))).toBe(true);
    expect(calls).toContain("schema_describe primary orders");
    for (const req of t.llm.requests) {
      expect(req.tools).toEqual([]);
      expect(context(req).connections).toEqual([{ id: "primary", name: "primary" }]);
      expect(JSON.stringify(req)).not.toMatch(/PRIVATE_|never-connect|invoices/);
    }
    expect(get().published).toBeNull();
  });

  test("asks which matching server to use, accepts the answer in chat and preserves the resulting binding", async () => {
    const { pageId, ask, wait, get } = await setup();
    const { register, tools } = mockConnections();
    register("alternate");
    const first = await ask("Build an orders board", app);
    expect(await wait(first.id)).toMatchObject({ status: "failed", error: expect.stringContaining("alternate") });
    expect(t.llm.callCount).toBe(0);
    t.llm.setScript([orders(pageId, "alternate"), reply("Renamed the app.", { op: "setApp", name: "Order board" })]);
    tools.length = 0;
    expect(await wait((await ask("Use alternate", app)).id)).toMatchObject({ status: "applied" });
    expect(context(t.llm.requests[0]!).previous[0].prompt).toBe(first.prompt);
    expect(await wait((await ask("Rename it", app)).id)).toMatchObject({ status: "applied" });
    expect(get().draft.queries.qry_orders?.connection).toBe("alternate");
    expect(tools).toEqual(["alternate", "alternate"]);
  });

  test("never substitutes another server for an explicit ungranted one, or applies after a grant is revoked", async () => {
    const { pageId, ask, wait, get } = await setup();
    const { register, tools } = mockConnections();
    register("primary-west", false);
    expect((await wait((await ask("Show orders using primary west", app)).id)).status).toBe("failed");
    expect(await wait((await ask("Use hidden for orders", app)).id)).toMatchObject({ status: "failed", error: expect.stringContaining("unavailable") });
    expect(t.llm.requests).toHaveLength(0);
    expect(tools).toEqual([]);
    const model = gate();
    t.llm.setScript(async () => { await model.pending; return orders(pageId, "primary"); });
    const job = await ask("Show orders", app);
    await until(() => t.llm.callCount === 1);
    register("primary", false);
    model.release();
    expect(await wait(job.id)).toMatchObject({ status: "failed", error: expect.stringContaining("access changed") });
    expect(get().draft.revision).toBe(0);
  });

  test("an empty table requires a usable list query and a full resource match, even with get-only or partial matches", async () => {
    const { pageId, ask, save, wait, get } = await setup();
    const { register } = mockConnections({ unrelated: ["order_items", "delivered_orders", "undelivered_orders"] }, new Set(["alternate"]));
    register("alternate");
    save({ op: "addComponent", pageId, componentId: "cmp_title", component: { type: "table", columns: [] } });
    const prompt = "Show a list of delivered and undelivered orders";
    const columns = [{ label: "Status", field: "status" }];
    t.llm.setScript([reply("Columns.", { op: "updateComponent", componentId: "cmp_title", component: { type: "table", columns } }),
      reply("Connected.",
        { op: "upsertQuery", queryId: "qry_orders", query: { kind: "list", pageId, connection: "primary", resource: "orders" } },
        { op: "updateComponent", componentId: "cmp_title", component: { type: "table", columns, query: "qry_orders" } })]);
    register("primary", false);
    for (const request of [prompt, "List delivered orders and undelivered orders", "List undelivered orders or delivered orders"]) {
      expect(await wait((await ask(request)).id)).toMatchObject({ status: "failed", error: expect.stringContaining("records_query") });
    }
    expect(t.llm.callCount).toBe(0);
    register("primary");
    expect(await wait((await ask(prompt)).id)).toMatchObject({ status: "failed", error: expect.stringContaining("usable query") });
    expect(get().draft.revision).toBe(1);
    expect(await wait((await ask(prompt)).id)).toMatchObject({ status: "applied", revision: 2 });
    expect(context(t.llm.requests[0]!).connections).toEqual([{ id: "primary", name: "primary" }]);
    expect(get().draft.queries.qry_orders?.connection).toBe("primary");
  });

  test("widget anchors may read a table's list but cannot rewrite that shared query", async () => {
    const { pageId, add, ask, save, wait, get } = await setup();
    mockConnections();
    const query = { kind: "list" as const, pageId, connection: "primary", resource: "orders", fields: ["id", "status"] };
    const queryId = "qry_orders";
    const create = save(
      { op: "upsertQuery", queryId, query },
      { op: "addComponent", pageId, componentId: "cmp_table", component: { type: "table", query: queryId, columns: [{ label: "Order", field: "id" }] } },
      add("cmp_title"),
    );
    expect(create.ok).toBe(true);
    t.llm.setScript([reply("Sharing the list.", {
      op: "updateComponent", componentId: "cmp_title", component: { type: "widget", kind: "list", label: "Orders", query: queryId, labelField: "id" },
    }), reply("Change paging.", { op: "upsertQuery", queryId, query: { ...query, pageSize: 10 } })]);
    expect(await wait((await ask("Show the same list")).id)).toMatchObject({ status: "applied" });
    expect(await wait((await ask("Change paging")).id)).toMatchObject({ status: "failed", error: expect.stringContaining("also reads") });
    expect(get().draft.queries[queryId]).toEqual(query);
  });
});
