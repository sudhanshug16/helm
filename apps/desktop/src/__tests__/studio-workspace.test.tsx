import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type AppDoc,
  applyStudioEdit,
  applyStudioOps,
  type ComponentId,
  isRowSelectable,
  type PageId,
  type QueryId,
  readField,
  rowIdOf,
  type StudioConnectionMetadata,
  STUDIO_COMPONENT_CATALOG,
  STUDIO_LIMITS,
  type StudioOp,
  type StudioTableComponent,
  validateApp,
} from "@helm/protocol";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { Builder } from "../views/studio/Builder";
import { duplicateOps, duplicateReason } from "../views/studio/duplicate";
import { AskStore, attachmentTarget, pageChat } from "../views/studio/ask";
import { InsertPalette, insertOps } from "../views/studio/InsertPalette";
import { DraftController } from "../views/studio/draft";
import {
  bindTableOps,
  defaultColumnOptions,
  disconnectedPages,
  formatValue,
  newDetailPageOps,
  opsToBuild,
  reconnectOptions,
  resourceFieldOptions,
  retargetTemplate,
  samplePageRun,
  setTableFilterFieldsOps,
  textBlocks,
} from "../views/studio/model";
import { PageRunner } from "../views/studio/runner";
import { PageView } from "../views/studio/PageView";
import { createOrientationsApp, STUDIO_SAMPLE_CONNECTION, studioConnections, studioSampleMetadata, usesSampleConnection } from "../views/studio/starters";
import { StudioWorkspace } from "../views/studio/StudioWorkspace";
import { fakeStudio } from "./helpers/studio-fake";

const NOW = Date.UTC(2026, 11, 12, 15, 7, 31);
const serverState = useHelmStore.getInitialState();
const initialStore: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initialStore);
  useHelmStore.setState(initialStore, true);
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Build the Orientations starter on a fresh blank draft through typed ops, as the library does. */
async function createStarter(fake: ReturnType<typeof fakeStudio>, connection?: string) {
  const template = createOrientationsApp(connection);
  const created = await fake.api.create({ name: template.name, ...(template.description ? { description: template.description } : {}) });
  const saved = await fake.api.save(created.draft.id, created.draft.revision, opsToBuild(retargetTemplate(template, created.draft.id, created.draft.homePageId)));
  if (!saved.ok) throw new Error(saved.message);
  return saved.draft;
}

/** Structural lookups (never by id). */
function parts(doc: AppDoc) {
  const home = doc.homePageId;
  const rollCall = (Object.keys(doc.pages) as PageId[]).find((id) => id !== home) as PageId;
  const tableOn = (pageId: PageId) => doc.pages[pageId]?.components.find((c) => doc.components[c]?.type === "table") as ComponentId;
  const filtersOn = (pageId: PageId) => doc.pages[pageId]?.components.find((c) => doc.components[c]?.type === "filters") as ComponentId;
  const sessions = tableOn(home);
  const roster = tableOn(rollCall);
  return {
    home, rollCall, sessions, roster, filters: filtersOn(home),
    sessionsQuery: (doc.components[sessions] as StudioTableComponent).query as QueryId,
    rosterTable: doc.components[roster] as StudioTableComponent,
  };
}

const metaFor = (connection: string): StudioConnectionMetadata => ({ ...studioSampleMetadata(connection, NOW), connection });

describe("Studio draft persistence", () => {
  test("a starter is built on a blank draft through one typed save, on sample data", async () => {
    const fake = fakeStudio({ now: NOW });
    const doc = await createStarter(fake);
    expect(fake.methods()).toEqual(["studio.create", "studio.save"]);
    const save = fake.calls[1]?.input as { baseRevision: number; ops: { op: string }[] };
    expect(save.baseRevision).toBe(0);
    expect(new Set(save.ops.map((o) => o.op))).toEqual(new Set(["setApp", "updatePage", "addPage", "upsertQuery", "addComponent"]));
    expect(doc.revision).toBe(1);
    expect(Object.keys(doc.pages)).toHaveLength(2);
    expect(usesSampleConnection(doc)).toBe(true);
    expect(validateApp(doc, { metadata: [studioSampleMetadata(STUDIO_SAMPLE_CONNECTION, NOW)] }).publishable).toBe(true);
    expect(disconnectedPages(doc)).toEqual([]);
  });

  test("edits apply at once, save in order with their base revision, and undo restores the prior revision", async () => {
    const fake = fakeStudio({ now: NOW });
    const doc = await createStarter(fake);
    const controller = new DraftController(fake.api, await fake.api.get(doc.id));
    const { home } = parts(doc);
    expect(controller.apply([{ op: "setApp", name: "Roll call desk" }], "Rename")).toBe(true);
    expect(controller.getSnapshot().draft.name).toBe("Roll call desk");
    expect(controller.apply([{ op: "updatePage", pageId: home, name: "Sessions" }], "Rename Home")).toBe(true);
    await controller.settled();
    const saves = fake.calls.filter((c) => c.method === "studio.save").slice(1).map((c) => (c.input as { baseRevision: number }).baseRevision);
    expect(saves).toEqual([1, 2]);
    expect(controller.getSnapshot().confirmed.revision).toBe(3);
    expect(controller.getSnapshot().undo.map((u) => u.label)).toEqual(["Rename", "Rename Home"]);

    expect(await controller.undo()).toBe(true);
    expect(fake.calls.at(-1)).toMatchObject({ method: "studio.restore", input: { revision: 2, baseRevision: 3 } });
    const after = controller.getSnapshot();
    expect(after.confirmed.revision).toBe(4);
    expect(after.draft.pages[home]?.name).toBe("Orientations");
    expect(after.draft.name).toBe("Roll call desk");
    expect(after.undo.map((u) => u.label)).toEqual(["Rename"]);
  });

  test("a stale save replays pending edits onto the newer draft; an edit that no longer applies is dropped with a notice", async () => {
    const fake = fakeStudio({ now: NOW });
    const doc = await createStarter(fake);
    const mine = new DraftController(fake.api, await fake.api.get(doc.id));
    const { home, sessions, filters } = parts(doc);

    // Another window renames Home first.
    expect((await fake.api.save(doc.id, 1, [{ op: "updatePage", pageId: home, name: "Upcoming" }])).ok).toBe(true);
    mine.apply([{ op: "setApp", name: "Mine" }], "Rename App");
    await mine.settled();
    const replayed = mine.getSnapshot();
    expect(replayed.confirmed.revision).toBe(3);
    expect(replayed.confirmed.name).toBe("Mine");
    expect(replayed.confirmed.pages[home]?.name).toBe("Upcoming");
    expect(replayed.notice?.tone).toBe("info");

    // The other window removes the filters; my edit to them can no longer apply.
    expect((await fake.api.save(doc.id, 3, [{ op: "removeComponent", componentId: filters }])).ok).toBe(true);
    mine.apply([{ op: "updateComponent", componentId: filters, component: { type: "filters", fields: [{ key: "q", label: "Search", input: "text" }] } }], "Edit filters");
    await mine.settled();
    const conflict = mine.getSnapshot();
    expect(conflict.confirmed.components[filters]).toBeUndefined();
    expect(conflict.draft.components[sessions]).toBeDefined();
    expect(conflict.notice).toMatchObject({ tone: "warn" });
    expect(conflict.notice?.text).toContain("Edit filters");
    expect(conflict.pending).toBe(0);
  });

  test("a refused save rolls back with the server's reason; a transport failure keeps edits for Retry", async () => {
    let offline = false;
    const fake = fakeStudio({ now: NOW, failSave: () => (offline ? new Error("No Helm pod is answering") : undefined) });
    const doc = await createStarter(fake);
    const controller = new DraftController(fake.api, await fake.api.get(doc.id));
    const { sessions } = parts(doc);
    // Locally applicable but invalid on save: a table reading a query that does not exist.
    controller.apply([{ op: "updateComponent", componentId: sessions, component: { type: "table", query: "qry_missing0" as QueryId, columns: [] } }], "Break table");
    await controller.settled();
    expect(controller.getSnapshot().notice?.tone).toBe("bad");
    expect((controller.getSnapshot().draft.components[sessions] as StudioTableComponent).query).toBe(parts(doc).sessionsQuery);

    offline = true;
    controller.apply([{ op: "setApp", name: "Offline edit" }], "Rename");
    await settle();
    await settle();
    expect(controller.getSnapshot().offline).toContain("No Helm pod");
    expect(controller.getSnapshot().draft.name).toBe("Offline edit");
    offline = false;
    controller.retry();
    await controller.settled();
    expect(controller.getSnapshot().offline).toBeUndefined();
    expect(controller.getSnapshot().confirmed.name).toBe("Offline edit");
  });

  test("publish promotes only the confirmed draft; drafts keep changing separately", async () => {
    const fake = fakeStudio({ now: NOW, metadata: { "ops-db": metaFor("ops-db") } });
    const doc = await createStarter(fake);
    const controller = new DraftController(fake.api, await fake.api.get(doc.id));
    const published = await controller.publish();
    expect(published.ok).toBe(true);
    expect(studioConnections(controller.getSnapshot().confirmed)).toEqual(["ops-db"]);
    expect(controller.getSnapshot().confirmed.revision).toBe(doc.revision + 1);
    expect(fake.methods().filter((method) => method === "studio.publish")).toHaveLength(1);
    expect(fake.methods()).not.toContain("studio.metadata");
    const liveRevision = controller.getSnapshot().published?.revision;
    controller.apply([{ op: "setApp", name: "Draft only" }], "Rename");
    await controller.settled();
    expect(controller.getSnapshot().published?.revision).toBe(liveRevision);
    expect(controller.getSnapshot().published?.name).toBe("Orientations");
    expect(controller.getSnapshot().summary.hasUnpublishedChanges).toBe(true);
  });
});

describe("Studio Ask", () => {
  test("closing a panel never owns the request, completed drafts refresh and Undo works after a reopen", async () => {
    let complete!: () => void;
    const wait = new Promise<void>((resolve) => { complete = resolve; });
    const fake = fakeStudio({ now: NOW, ask: async (_input, doc) => {
      await wait;
      return { summary: "Renamed Home", ops: [{ op: "updatePage", pageId: doc.homePageId, name: "New title" }] };
    } });
    const doc = await createStarter(fake);
    const controller = new DraftController(fake.api, await fake.api.get(doc.id));
    const ask = AskStore.open("test", doc.id);
    const anchor = { kind: "page" as const, pageId: doc.homePageId };
    controller.apply([{ op: "setApp", name: "Mine" }], "Rename App");
    ask.write(anchor, "Rename this page");
    const sending = ask.send(fake.api, controller, anchor, "Rename this page");
    expect(AskStore.open("test", doc.id)).toBe(ask);
    ask.write(anchor, "And add a filter");
    await sending;
    expect(fake.calls.at(-1)).toEqual({ method: "studio.ask", input: { anchor, appId: doc.id, baseRevision: 2, prompt: "Rename this page" } });
    expect(ask.snapshot().drafts[doc.homePageId]?.prompt).toBe("And add a filter");
    await ask.refresh(fake.api, controller);
    expect(ask.snapshot().turns[0]?.status).toBe("running");
    complete();
    await settle();
    await ask.refresh(fake.api, controller);
    expect(controller.getSnapshot().draft.pages[doc.homePageId]?.name).toBe("New title");
    expect(controller.getSnapshot().undo.map((u) => u.label)).toEqual(["Rename App", "Renamed Home"]);
    expect(fake.methods()).not.toContain("studio.publish");
    const reopened = new DraftController(fake.api, await fake.api.get(doc.id));
    const again = AskStore.open("test", doc.id);
    await again.refresh(fake.api, reopened);
    expect(again.snapshot().turns[0]?.status).toBe("applied");
    expect(await reopened.undo()).toBe(true);
    expect(reopened.getSnapshot().draft.pages[doc.homePageId]?.name).toBe(doc.pages[doc.homePageId]?.name);
    expect(reopened.getSnapshot().draft.name).toBe("Mine");
  });

  test("failed jobs retain the prompt and retry appends a new turn without clearing a typed follow-up", async () => {
    let fail = true;
    const fake = fakeStudio({ now: NOW, ask: () => {
      if (fail) throw new Error("Try another field");
      return { summary: "Renamed", ops: [{ op: "setApp", name: "Updated" }] };
    } });
    const doc = await createStarter(fake);
    const controller = new DraftController(fake.api, await fake.api.get(doc.id));
    const ask = AskStore.open("test", doc.id);
    const app = { kind: "app" as const };
    await ask.send(fake.api, controller, app, "Rename App");
    await ask.refresh(fake.api, controller);
    expect(ask.snapshot().turns[0]).toMatchObject({ prompt: "Rename App", status: "failed", error: "Try another field" });
    fail = false;
    ask.write(app, "Also change the title");
    await ask.send(fake.api, controller, app, "Rename App", true);
    await ask.refresh(fake.api, controller);
    expect(ask.snapshot().turns.map((turn) => turn.status)).toEqual(["failed", "applied"]);
    expect(ask.snapshot().drafts.app?.prompt).toBe("Also change the title");
    expect(controller.getSnapshot().draft.name).toBe("Updated");
  });

  test("submitting on drop waits for the table save and sends the exact new component anchor", async () => {
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    const fake = fakeStudio({ now: NOW, ask: ({ anchor }) => {
      if (anchor.kind !== "component") throw new Error("Expected a table anchor");
      return { summary: "Named the table", ops: [{ op: "updateComponent", componentId: anchor.componentId, component: { type: "table", columns: [], title: "Sessions" } }] };
    } });
    const created = await fake.api.create({ name: "Blank" });
    const api = { ...fake.api, save: async (...args: Parameters<typeof fake.api.save>) => { await wait; return fake.api.save(...args); } };
    const controller = new DraftController(api, { ...created, published: null });
    const { ops, componentId } = insertOps(created.draft, created.draft.homePageId, { type: "table" }, 0);
    controller.apply(ops, "Insert table");
    const ask = AskStore.open("test", created.draft.id);
    const anchor = { kind: "component" as const, componentId };
    const sending = ask.send(api, controller, anchor, "Show sessions");
    await settle();
    expect(fake.methods()).toEqual(["studio.create"]);
    finish();
    await sending;
    expect(fake.methods()).toEqual(["studio.create", "studio.save", "studio.ask"]);
    expect(fake.calls.at(-1)?.input).toEqual({ appId: created.draft.id, baseRevision: 1, anchor, prompt: "Show sessions" });
    await ask.refresh(api, controller);
    expect(controller.getSnapshot().draft.components[componentId]).toMatchObject({ title: "Sessions" });
  });

  test("a title change racing an Ask binding keeps the new query and columns", async () => {
    const fake = fakeStudio({ now: NOW });
    const doc = await createStarter(fake);
    const { sessions } = parts(doc);
    const before = doc.components[sessions] as StudioTableComponent;
    const controller = new DraftController(fake.api, await fake.api.get(doc.id));
    const refreshed = { ...before, columns: before.columns.slice(1) };
    const remote = await fake.api.save(doc.id, doc.revision, [{ op: "updateComponent", componentId: sessions, component: refreshed }]);
    expect(remote.ok).toBe(true);
    controller.apply([{ op: "updateComponent", componentId: sessions, component: { ...before, title: "Mine" } }], "Edit title");
    await controller.settled();
    expect(controller.getSnapshot().draft.components[sessions]).toEqual({ ...refreshed, title: "Mine" });
  });

  test("offline drafts and unsent requests survive a failed send and navigation, scoped by pod and anchor", async () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const entries = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => entries.set(key, value),
      removeItem: (key: string) => entries.delete(key),
    } });
    try {
      let offline = false;
      const fake = fakeStudio({ now: NOW, failSave: () => offline ? new Error("Offline") : undefined });
      const doc = await createStarter(fake);
      const controller = new DraftController(fake.api, await fake.api.get(doc.id));
      const ask = AskStore.open("first", doc.id);
      const app = { kind: "app" as const };
      ask.write(app, "Change this App");
      ask.write({ kind: "page", pageId: doc.homePageId }, "Change this page");
      offline = true;
      controller.apply([{ op: "setApp", name: "Pending" }]);
      await ask.send(fake.api, controller, app, "Change this App");
      expect(ask.snapshot().failed?.error).toContain("Save the draft");
      expect(fake.methods()).not.toContain("studio.ask");
      expect(AskStore.open("second", doc.id).snapshot().drafts).toEqual({});
      const reopened = AskStore.open("first", doc.id);
      expect(reopened.snapshot().drafts.app?.prompt).toBe("Change this App");
      expect(reopened.snapshot().drafts[doc.homePageId]?.prompt).toBe("Change this page");
      offline = false;
      controller.retry();
      await reopened.send(fake.api, controller, app, "Change this App");
      expect(controller.getSnapshot().confirmed.name).toBe("Pending");
      expect(AskStore.open("first", doc.id).snapshot().drafts.app).toBeUndefined();
      expect(AskStore.open("first", doc.id).snapshot().drafts[doc.homePageId]?.prompt).toBe("Change this page");
    } finally {
      if (saved) Object.defineProperty(globalThis, "localStorage", saved);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });

  test("changing or clearing an attachment keeps the same unsent message on its page", async () => {
    const doc = createOrientationsApp();
    const { home, sessions, filters, rollCall } = parts(doc);
    const page = { kind: "page", pageId: home } as const;
    const first = { kind: "component", componentId: sessions } as const;
    const second = { kind: "component", componentId: filters } as const;
    const store = AskStore.open("test", doc.id);
    store.write(page, "Edit this");
    store.retarget(page, first, home);
    store.retarget(first, second, home);
    expect(pageChat(doc, home, store.snapshot()).drafts).toEqual([{ anchor: second, prompt: "Edit this", pageId: home }]);
    expect(pageChat(doc, rollCall, store.snapshot()).drafts).toEqual([]);
    store.retarget(second, page, home);
    expect(store.snapshot().drafts[home]?.prompt).toBe("Edit this");
    expect(store.snapshot().drafts[filters]).toBeUndefined();
  });

  test("one message carries each clicked component once and keeps its text when one is removed", async () => {
    const fake = fakeStudio({ now: NOW });
    const doc = await createStarter(fake);
    const { home, sessions, filters } = parts(doc);
    const controller = new DraftController(fake.api, await fake.api.get(doc.id));
    const store = AskStore.open("two", doc.id);
    const table = attachmentTarget(home, [sessions]);
    const both = attachmentTarget(home, [filters, sessions, filters]);
    const prompt = "Filter the table by location";
    store.write(table, prompt);
    store.retarget(table, both, home);
    expect(pageChat(doc, home, store.snapshot()).drafts).toEqual([{ anchor: both, prompt, pageId: home }]);
    store.retarget(both, table, home);
    expect(store.snapshot().drafts[sessions]?.prompt).toBe(prompt);
    store.retarget(table, both, home);
    await store.send(fake.api, controller, both, prompt);
    expect(fake.calls.at(-1)?.input).toMatchObject({ prompt, anchor: { kind: "component", componentId: filters, additionalComponentIds: [sessions] } });
    expect(store.snapshot().drafts).toEqual({});
  });

  test("publish diagnostics and server suggestions never become requests or displace unsent work", async () => {
    const fake = fakeStudio({ now: NOW });
    const doc = await createStarter(fake);
    const controller = new DraftController(fake.api, await fake.api.get(doc.id));
    const store = AskStore.open("test", doc.id);
    const anchor = { kind: "app" as const };
    store.write(anchor, "This unsent request should stay separate");
    const ask = {
      ...store.snapshot(), busy: false,
      write: store.write.bind(store),
      retarget: store.retarget.bind(store),
      send: store.send.bind(store, fake.api, controller),
      refresh: store.refresh.bind(store, fake.api, controller),
    };
    const render = (publishMessage: string) => renderToStaticMarkup(<Builder doc={doc} target={anchor} ask={ask}
      publishMessage={publishMessage} onOpen={() => {}} />);
    for (const message of [
      "Several MCP servers match. Reply in Ask with “Use east” or name another matching server. Matches include East (east), West (west).",
      "Several MCP servers match. Reply in Ask with the full server name or ID. Available servers include East (east), West (west).",
      "No access to this resource on East (east).",
    ]) {
      const html = render(message);
      expect(html).toMatch(/role="note"[^>]*>.*East \(east\)/);
      expect(html).toMatch(/<textarea[^>]*><\/textarea>/);
      expect(html).toMatch(/aria-label="Send request" disabled=""/);
      expect(html).toContain("Resume unsent request");
      expect(html).not.toContain("Use east");
      // Chat debug link for this App's page chat.
      expect(html).toContain(`data-copy-debug-link="helm://chat/studio/${doc.id}?page=${doc.homePageId}"`);
    }
    expect(fake.methods()).not.toContain("studio.ask");
    ask.write(anchor, "West", "publish");
    await ask.send(anchor, "West", false, "publish");
    expect(fake.calls.at(-1)?.input).toEqual({ anchor, appId: doc.id, baseRevision: doc.revision, prompt: "West" });
    expect(store.snapshot().drafts.app?.prompt).toBe("This unsent request should stay separate");
    expect(store.snapshot().drafts.app?.publish).toBe("");
  });

  test("a late Ask refresh never drops edits saved after its GET began", async () => {
    const fake = fakeStudio({ now: NOW });
    const doc = await createStarter(fake);
    const before = await fake.api.get(doc.id);
    await fake.api.save(doc.id, 1, [{ op: "updatePage", pageId: doc.homePageId, name: "Remote" }]);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const controller = new DraftController({ ...fake.api, async get(id) {
      const snapshot = await fake.api.get(id);
      await pending;
      return snapshot;
    } }, before);
    const refresh = controller.syncAsk(2, []);
    controller.apply([{ op: "setApp", name: "Local" }]);
    await controller.settled();
    finish();
    await refresh;
    expect(controller.getSnapshot().draft.pages[doc.homePageId]?.name).toBe("Remote");
    expect(controller.getSnapshot().confirmed).toMatchObject({ name: "Local", revision: 3 });
  });

  test("a full page keeps Outline available, explains the limit, and accepts another insert after removal", () => {
    const doc = createOrientationsApp();
    const pageId = doc.homePageId;
    const render = (draft: AppDoc) => renderToStaticMarkup(<InsertPalette doc={draft} pageId={pageId}
      onInsert={() => {}} onSelect={() => {}} />);
    const slots = STUDIO_LIMITS.maxComponentsPerPage - doc.pages[pageId]!.components.length;
    const added = Array.from({ length: slots }, () => insertOps(doc, pageId, { type: "divider" }, 0));
    const full = applyStudioOps(doc, added.flatMap((item) => item.ops));
    if (!full.ok) throw new Error(full.message);
    const html = render(full.doc);
    expect(html).toContain("Outline");
    expect(html).toContain("This page is full");
    expect(html).toContain("New page");
    expect(html).not.toContain("Search components");
    expect(html).not.toContain("draggable");
    const { ops } = insertOps(full.doc, pageId, { type: "table" }, 0);
    const rejected = applyStudioEdit(full.doc, { baseRevision: full.doc.revision, ops });
    if (rejected.ok) throw new Error("Expected a full page to reject another insert");
    expect(rejected.message).toContain(`up to ${STUDIO_LIMITS.maxComponentsPerPage} components`);
    const removed = applyStudioOps(full.doc, [{ op: "removeComponent", componentId: added[0]!.componentId }]);
    if (!removed.ok) throw new Error(removed.message);
    expect(render(removed.doc)).toContain("Search components");
    expect(applyStudioEdit(removed.doc, { baseRevision: removed.doc.revision, ops }).ok).toBe(true);
  });

  test("Insert creates valid independent defaults and reusable custom definitions", () => {
    const doc = createOrientationsApp();
    for (const { type } of STUDIO_COMPONENT_CATALOG) {
      const item = insertOps(doc, doc.homePageId, { type }, 0, "First card");
      const inserted = applyStudioOps(doc, item.ops);
      if (!inserted.ok) throw new Error(inserted.message);
      const component = inserted.doc.components[item.componentId];
      expect(component).toBeDefined();
      if (component?.type !== "custom") continue;
      expect(inserted.doc.definitions?.[component.definitionId]?.name).toBe("First card");
      const reuse = insertOps(inserted.doc, doc.homePageId, { type, definitionId: component.definitionId }, 1);
      expect(reuse.ops).toHaveLength(1);
      expect(reuse.ops[0]).toMatchObject({ op: "addComponent", component: { definitionId: component.definitionId } });
    }
  });
});

describe("Studio Edit and Preview stay offline", () => {
  /** An API where every method throws: sample mode must never reach it. */
  const noNetwork = new Proxy({}, { get: (_t, method) => () => { throw new Error(`sample mode called ${String(method)}`); } }) as ReturnType<typeof fakeStudio>["api"];

  test("filters, sort, paging, links and the batch action run on sample rows with zero RPCs", async () => {
    const doc = createOrientationsApp();
    const { home, rollCall, sessions, sessionsQuery, filters, roster, rosterTable } = parts(doc);
    const runner = new PageRunner({ api: noNetwork, mode: "sample", docFor: (id) => (id === doc.id ? doc : undefined), now: () => NOW }, { appId: doc.id, pageId: home });
    const rows = () => {
      const r = runner.current.run?.results[sessionsQuery];
      return r?.status === "ok" ? r.rows : [];
    };
    const all = rows();
    expect(all.length).toBeGreaterThan(2);
    runner.setInput(filters, "language", "SPANISH");
    expect(rows().length).toBeGreaterThan(0);
    expect(rows().every((r) => readField(r, "language") === "SPANISH")).toBe(true);
    runner.clearInputs(filters);
    runner.toggleSort(sessionsQuery, "lead_name");
    const leads = rows().map((r) => String(readField(r, "lead_name")));
    expect(leads).toEqual([...leads].sort());

    // Row button → Roll call with the row's id as sessionId; Back keeps the sort.
    const first = rows()[0] as Record<string, unknown>;
    const button = (doc.components[sessions] as StudioTableComponent).rowButtons?.[0];
    expect(await runner.follow(button!.link, { row: first, fromRow: "x" })).toBe(true);
    expect(runner.current).toMatchObject({ pageId: rollCall, params: { sessionId: first.id } });

    // Nothing is preselected; ineligible rows can't be selected; confirming is a dry run.
    expect(runner.current.selection[roster] ?? []).toEqual([]);
    const rosterResult = runner.current.run?.results[rosterTable.query as QueryId];
    const rosterRows = rosterResult?.status === "ok" ? rosterResult.rows : [];
    const eligible = rosterRows.filter((r) => isRowSelectable(rosterTable, r)).map((r) => rowIdOf(rosterTable, r) as number);
    const ineligible = rosterRows.filter((r) => !isRowSelectable(rosterTable, r)).map((r) => rowIdOf(rosterTable, r) as number);
    expect(eligible.length).toBeGreaterThan(1);
    expect(ineligible.length).toBeGreaterThan(0);
    runner.toggleRow(roster, ineligible[0]!);
    expect(runner.current.selection[roster] ?? []).toEqual([]);
    runner.toggleRow(roster, eligible[0]!);
    runner.toggleRow(roster, eligible[1]!);
    runner.requestAction(roster);
    const confirm = runner.getSnapshot().confirm;
    expect(confirm).toMatchObject({ componentId: roster, dryRun: true, ids: [eligible[0], eligible[1]] });
    expect(confirm?.call?.args).toMatchObject({ id: first.id, scrubber_ids: [eligible[0], eligible[1]] });
    await runner.confirmAction();
    expect(runner.getSnapshot().notice?.text).toContain("Nothing was sent");
    expect(runner.current.selection[roster]).toEqual([]);

    expect(runner.back()).toBe(true);
    expect(runner.current).toMatchObject({ pageId: home, focusRow: "x", state: { sorts: { [sessionsQuery]: { field: "lead_name", dir: "asc" } } } });
  });

  test("Edit and Preview clearly label both the action and its simulated outcome", async () => {
    const doc = createOrientationsApp();
    const { rollCall, roster } = parts(doc);
    const runner = new PageRunner({ api: noNetwork, mode: "sample", docFor: () => doc, now: () => NOW }, { appId: doc.id, pageId: rollCall });
    for (const mode of ["edit", "preview"] as const) {
      const page = () => renderToStaticMarkup(<PageView runner={runner} state={runner.getSnapshot()} mode={mode} />);
      runner.toggleRow(roster, 51001);
      expect(page()).toContain("Simulate “Mark attended” · 1");
      runner.requestAction(roster);
      const confirm = page().split('role="alertdialog"')[1]!;
      expect(confirm).toContain("Simulate “Mark attended” · 1 selected");
      expect(confirm).toContain("Alex Rivera");
      expect(confirm).toContain("Eastside Training Room");
      expect(confirm).toContain("Nothing will be sent or saved");
      expect(confirm).not.toContain("scrubber_ids");
      await runner.confirmAction();
      expect(runner.getSnapshot().notice?.tone).toBe("info");
      expect(page()).toContain("Simulation only. Nothing was sent or saved.");
      runner.dismissNotice();
    }
  });

  test("sample paging is local, one-based, with hasMore and never a total", () => {
    const doc = createOrientationsApp();
    const { home, sessionsQuery } = parts(doc);
    const small = structuredClone(doc);
    const q = small.queries[sessionsQuery];
    if (q?.kind === "list") q.pageSize = 2;
    const page1 = samplePageRun(small, home, { now: NOW }).results[sessionsQuery];
    const page2 = samplePageRun(small, home, { now: NOW, state: { pages: { [sessionsQuery]: 2 } } }).results[sessionsQuery];
    expect(page1).toMatchObject({ status: "ok", page: 1, pageSize: 2, hasMore: true });
    expect(page2).toMatchObject({ status: "ok", page: 2 });
    expect(JSON.stringify(page1)).not.toContain("total");
    if (page1?.status === "ok" && page2?.status === "ok") expect(page2.rows[0]?.id).not.toBe(page1.rows[0]?.id);
  });
});

describe("Studio Live", () => {
  async function livePublished(opts: Parameters<typeof fakeStudio>[0] = {}) {
    const fake = fakeStudio({ now: NOW, metadata: { "ops-db": metaFor("ops-db") }, ...opts });
    const doc = createOrientationsApp("ops-db");
    fake.seed(doc, { publish: true });
    return { fake, doc, p: parts(doc) };
  }
  const liveRunner = (fake: ReturnType<typeof fakeStudio>, doc: AppDoc, pageId?: PageId, params = {}) =>
    new PageRunner({ api: fake.api, mode: "live", docFor: (id) => (id === doc.id ? doc : undefined), now: () => NOW }, { appId: doc.id, pageId: pageId ?? doc.homePageId, params });

  test("pages are server-driven: page 1 first, Next follows hasMore, filters and sort go to studio.live.page", async () => {
    const reads: { tool: string; args: Record<string, unknown> }[] = [];
    const { fake, doc, p } = await livePublished({
      backend: {
        tools: ["records_query", "records_aggregate", "records_get"],
        read: (call) => {
          reads.push({ tool: call.tool, args: call.args });
          if (call.tool === "records_aggregate") return { rows: [{ scrubber_orientation_session_id: 1, count: 3 }] };
          const page = Number(call.args.page ?? 1);
          return { items: [{ id: page * 10 + 1, starts_at: "2026-12-15T15:00:00Z", language: "ENGLISH" }], page, pageSize: 25, hasMore: page < 2 };
        },
      },
    });
    const runner = liveRunner(fake, doc);
    await runner.load();
    expect(fake.calls.at(-1)).toMatchObject({ method: "studio.live.page", input: { appId: doc.id, pageId: p.home, state: {} } });
    expect(reads.map((r) => r.tool)).toEqual(["records_query", "records_aggregate"]);
    expect(reads[0]?.args).toMatchObject({ page: 1, page_size: 25, scopes: ["upcoming"] });
    expect(runner.current.run?.results[p.sessionsQuery]).toMatchObject({ status: "ok", page: 1, hasMore: true });

    runner.setPage(p.sessionsQuery, 2);
    await settle();
    expect(fake.calls.at(-1)?.input).toMatchObject({ state: { pages: { [p.sessionsQuery]: 2 } } });
    expect(reads.at(-2)?.args).toMatchObject({ page: 2 });
    expect(runner.current.run?.results[p.sessionsQuery]).toMatchObject({ page: 2, hasMore: false });

    runner.setInput(p.filters, "language", "SPANISH");
    await settle();
    expect(fake.calls.at(-1)?.input).toMatchObject({ state: { inputs: { [p.filters]: { language: "SPANISH" } }, pages: {} } });
    expect(reads.at(-2)?.args.filters).toContainEqual({ field: "language", op: "eq", value: "SPANISH" });
    expect(reads.at(-2)?.args.page).toBe(1);
  });

  test("one confirmed call with exactly the selected eligible ids; errors keep the selection, success clears it and refreshes", async () => {
    let answer: { ok: true; count: number } | { ok: false; message: string } = { ok: false, message: "Session is not open for attendance" };
    const doc = createOrientationsApp("ops-db");
    const p = parts(doc);
    const fakeWithAction = fakeStudio({ now: NOW, metadata: { "ops-db": metaFor("ops-db") }, liveAction: () =>
      answer.ok ? { ok: true, count: answer.count } : { ok: false, reason: "tool_error", message: answer.message } });
    fakeWithAction.seed(doc, { publish: true });
    const home = liveRunner(fakeWithAction, doc);
    await home.load();
    const sessionsResult = home.current.run?.results[p.sessionsQuery];
    const firstSession = sessionsResult?.status === "ok" ? sessionsResult.rows[0] : undefined;
    const runner = liveRunner(fakeWithAction, doc, p.rollCall, { sessionId: firstSession?.id as number });
    await runner.load();
    const rosterResult = runner.current.run?.results[p.rosterTable.query as QueryId];
    const rows = rosterResult?.status === "ok" ? rosterResult.rows : [];
    const eligible = rows.filter((r) => isRowSelectable(p.rosterTable, r)).map((r) => rowIdOf(p.rosterTable, r) as number);
    expect(runner.current.run?.actions[p.roster]).toMatchObject({ available: true });
    expect(runner.current.selection[p.roster] ?? []).toEqual([]);
    runner.toggleRow(p.roster, eligible[0]!);
    runner.toggleRow(p.roster, eligible[2]!);
    runner.requestAction(p.roster);
    expect(runner.getSnapshot().confirm?.dryRun).toBe(false);
    await runner.confirmAction();
    const actions = fakeWithAction.calls.filter((c) => c.method === "studio.live.action");
    expect(actions).toHaveLength(1);
    expect(actions[0]?.input).toMatchObject({ appId: doc.id, pageId: p.rollCall, componentId: p.roster, selectedIds: [eligible[0], eligible[2]], confirmed: true, revision: doc.revision });
    expect(runner.getSnapshot().actionError?.message).toContain("not open");
    expect(runner.current.selection[p.roster]).toEqual([eligible[0]!, eligible[2]!]);

    const loadsBefore = fakeWithAction.calls.filter((c) => c.method === "studio.live.page").length;
    answer = { ok: true, count: 2 };
    runner.requestAction(p.roster);
    await runner.confirmAction();
    expect(fakeWithAction.calls.filter((c) => c.method === "studio.live.action")).toHaveLength(2);
    expect(runner.current.selection[p.roster]).toEqual([]);
    expect(runner.getSnapshot().notice?.text).toContain("2");
    expect(fakeWithAction.calls.filter((c) => c.method === "studio.live.page").length).toBe(loadsBefore + 1);
  });

  test("Live refetches the changed roster and prevents both individual and bulk reselection", async () => {
    const { fake, doc, p } = await livePublished();
    const runner = liveRunner(fake, doc, p.rollCall, { sessionId: 4101 });
    await runner.load();
    const rows = () => {
      const result = runner.current.run?.results[p.rosterTable.query!];
      return result?.status === "ok" ? result.rows : [];
    };
    const eligible = () => rows().filter((row) => isRowSelectable(p.rosterTable, row)).map((row) => rowIdOf(p.rosterTable, row)!);
    const before = eligible();
    const page = () => renderToStaticMarkup(<PageView runner={runner} state={runner.getSnapshot()} mode="live" />);
    for (const id of [51001, 51003]) runner.toggleRow(p.roster, id);
    runner.requestAction(p.roster);
    const confirm = page().split('role="alertdialog"')[1]!;
    expect(confirm).toContain("Alex Rivera, Carlos Kaur");
    expect(confirm).toContain("Mark 2 attended?");
    expect(confirm).not.toContain("Simulate");
    await runner.confirmAction();
    expect(fake.methods()).toEqual(["studio.live.page", "studio.live.action", "studio.live.page"]);
    expect(runner.current.selection[p.roster]).toEqual([]);
    const remaining = before.filter((id) => id !== 51001 && id !== 51003);
    expect(eligible()).toEqual(remaining);
    for (const id of [51001, 51003]) {
      expect(readField(rows().find((row) => row.id === id)!, "applicant_detail.application_status")).toBe("ORIENTATION_ATTENDED");
      runner.toggleRow(p.roster, id);
    }
    expect(runner.current.selection[p.roster]).toEqual([]);
    expect(page()).toContain("Select Alex Rivera (Orientation attended, can’t be selected)");
    runner.toggleAll(p.roster);
    expect(runner.current.selection[p.roster]).toEqual(remaining);
  });

  test("a denied contact lookup leaves the record ID visible in the roster and confirmation", async () => {
    const { fake, doc, p } = await livePublished();
    const contacts = p.rosterTable.columns[0]!.from!;
    const fetch = fake.api.livePage;
    fake.api.livePage = async (input) => {
      const result = await fetch(input);
      result.results[contacts] = { status: "error", message: "Not allowed" };
      return result;
    };
    const runner = liveRunner(fake, doc, p.rollCall, { sessionId: 4101 });
    await runner.load();
    runner.toggleRow(p.roster, 51001);
    runner.requestAction(p.roster);
    const markup = renderToStaticMarkup(<PageView runner={runner} state={runner.getSnapshot()} mode="live" />);
    expect(markup).toContain("Select #51001");
    expect(markup).toContain(">#51001</span>");
    expect(markup.split('role="alertdialog"')[1]).toContain("#51001");
    expect(markup).not.toContain("Alex Rivera");
  });

  test("Preview and Live use the linked App's own page and preserve Back to the source", async () => {
    const { fake, doc } = await livePublished();
    const target = createOrientationsApp("ops-db");
    target.name = "Second App";
    target.revision = 8;
    fake.seed(target, { publish: true });
    const { rollCall } = parts(target);
    for (const mode of ["preview", "live"] as const) {
      const runner = new PageRunner({
        api: fake.api, mode: mode === "live" ? "live" : "sample", now: () => NOW,
        docFor: (id) => fake.store.get(id)?.[mode === "live" ? "published" : "draft"],
      }, { appId: doc.id, pageId: doc.homePageId });
      await runner.load();
      const page = () => renderToStaticMarkup(<PageView runner={runner} state={runner.getSnapshot()} mode={mode} appNames={{ [doc.id]: "First App" }} />);
      expect(await runner.follow({ kind: "app", appId: target.id, pageId: rollCall, params: { sessionId: { const: 4101 } } })).toBe(true);
      expect(runner.currentDocument).toMatchObject({ id: target.id, revision: 8, name: "Second App" });
      expect(page()).toContain("First App");
      expect(page()).toContain("Alex Rivera");
      expect(page()).not.toContain("This page was removed");
      expect(runner.back()).toBe(true);
      await settle();
      expect(page()).toContain("Upcoming sessions");
      expect(runner.currentDocument?.id).toBe(doc.id);
    }
  });

  test("the action respects availability and the max selection", async () => {
    const { fake, doc, p } = await livePublished({ liveTools: [] });
    const home = liveRunner(fake, doc);
    await home.load();
    const sessionsResult = home.current.run?.results[p.sessionsQuery];
    const later = sessionsResult?.status === "ok" ? sessionsResult.rows.at(-1) : undefined;
    // Tool not in the viewer's tools/list: the action is unavailable and never requested.
    const runner = liveRunner(fake, doc, p.rollCall, { sessionId: later?.id as number });
    await runner.load();
    expect(runner.current.run?.actions[p.roster]).toMatchObject({ available: false, reason: "tool_missing" });
    runner.requestAction(p.roster);
    expect(runner.getSnapshot().confirm).toBeUndefined();

    // Window closed for a session days away.
    const fake2 = fakeStudio({ now: NOW });
    fake2.seed(doc, { publish: true });
    const closed = liveRunner(fake2, doc, p.rollCall, { sessionId: later?.id as number });
    await closed.load();
    expect(closed.current.run?.actions[p.roster]).toMatchObject({ available: false, reason: "window_closed" });

    // Over the max: a one-row limit refuses two selected rows.
    const tight = structuredClone(doc);
    const roster = tight.components[p.roster];
    if (roster?.type === "table" && roster.batchAction) roster.batchAction.maxSelected = 1;
    const fake3 = fakeStudio({ now: NOW });
    fake3.seed(tight, { publish: true });
    const first = sessionsResult?.status === "ok" ? sessionsResult.rows[0] : undefined;
    const r3 = liveRunner(fake3, tight, p.rollCall, { sessionId: first?.id as number });
    await r3.load();
    const rr = r3.current.run?.results[p.rosterTable.query as QueryId];
    const ids = (rr?.status === "ok" ? rr.rows : []).filter((r) => isRowSelectable(p.rosterTable, r)).map((r) => rowIdOf(p.rosterTable, r) as number);
    r3.toggleRow(p.roster, ids[0]!);
    r3.toggleRow(p.roster, ids[1]!);
    r3.requestAction(p.roster);
    expect(r3.getSnapshot().confirm).toBeUndefined();
    expect(fake3.calls.some((c) => c.method === "studio.live.action")).toBe(false);
  });

  test("Back restores the source page's filters, page and row; row buttons pass the row id", async () => {
    const { fake, doc, p } = await livePublished();
    const runner = liveRunner(fake, doc);
    await runner.load();
    runner.setInput(p.filters, "city", "a");
    await settle();
    const result = runner.current.run?.results[p.sessionsQuery];
    const row = result?.status === "ok" ? result.rows[0] : undefined;
    const button = (doc.components[p.sessions] as StudioTableComponent).rowButtons?.[0];
    expect(await runner.follow(button!.link, { row: row!, fromRow: "number:1" })).toBe(true);
    expect(fake.calls.at(-1)?.input).toMatchObject({ pageId: p.rollCall, params: { sessionId: row?.id } });
    expect(runner.back()).toBe(true);
    await settle();
    expect(runner.current).toMatchObject({ pageId: p.home, focusRow: "number:1", state: { inputs: { [p.filters]: { city: "a" } } } });
    expect(fake.calls.at(-1)?.input).toMatchObject({ pageId: p.home, state: { inputs: { [p.filters]: { city: "a" } } } });
  });
});

describe("Studio operations", () => {
  test("duplicating a bound table gives its list and each distinct join fresh IDs in one undoable save", async () => {
    for (const which of ["sessions", "roster"] as const) {
      const fake = fakeStudio({ now: NOW });
      const doc = await createStarter(fake);
      const { sessions, roster, home, rollCall } = parts(doc);
      const [id, pageId] = which === "sessions" ? [sessions, home] as const : [roster, rollCall] as const;
      const table = doc.components[id] as StudioTableComponent;
      const controller = new DraftController(fake.api, await fake.api.get(doc.id));
      const index = doc.pages[pageId]!.components.indexOf(id) + 1;
      expect(duplicateReason(doc, pageId, table)).toBeUndefined();
      const copy = duplicateOps(doc, pageId, table, index)!;
      expect(controller.apply(copy.ops, "Duplicate")).toBe(true);
      await controller.settled();
      const saved = controller.getSnapshot().confirmed;
      expect(saved.revision).toBe(doc.revision + 1);
      expect(saved.pages[pageId]?.components[index]).toBe(copy.componentId);
      const cloned = saved.components[copy.componentId] as StudioTableComponent;
      expect(cloned.query).not.toBe(table.query);
      expect(saved.queries[cloned.query!]).toEqual(doc.queries[table.query!]);
      expect(cloned.batchAction).toEqual(table.batchAction);
      const joins = new Set(table.columns.flatMap((c) => c.from ? [c.from] : []));
      expect(copy.ops).toHaveLength(joins.size + 2);
      expect(joins.size).toBeGreaterThan(0);
      for (const [i, column] of cloned.columns.entries()) {
        if (!column.from) continue;
        expect(column.from).not.toBe(table.columns[i]?.from);
        expect(saved.queries[column.from]).toMatchObject({ via: { parent: cloned.query } });
      }
      expect(saved.components[id]).toEqual(table);
      expect(validateApp(saved).issues.filter((issue) => issue.severity === "error")).toEqual([]);
      expect(await controller.undo()).toBe(true);
      expect(controller.getSnapshot().confirmed.queries).toEqual(doc.queries);
    }
  });

  test("binding a dropped table, filter bar and a new detail page all validate and stay reachable", () => {
    const starter = createOrientationsApp();
    const home = starter.homePageId;
    const tableId = "cmp_newtable1" as ComponentId;
    let doc: AppDoc = { ...starter, pages: { [home]: { name: "Home", components: [tableId] } }, components: { [tableId]: { type: "table", columns: [] } }, queries: {} };
    const run = (ops: StudioOp[]) => {
      const r = applyStudioOps(doc, ops);
      if (!r.ok) throw new Error(r.message);
      doc = r.doc;
    };
    const meta = studioSampleMetadata(STUDIO_SAMPLE_CONNECTION, NOW);
    const options = resourceFieldOptions(meta, "scrubber_orientation_sessions");
    run(bindTableOps(doc, tableId, { connection: STUDIO_SAMPLE_CONNECTION, resource: "scrubber_orientation_sessions", columns: defaultColumnOptions(options), meta }));
    const table = doc.components[tableId] as StudioTableComponent;
    expect(table.columns.length).toBeGreaterThan(0);
    expect(doc.queries[table.query!]).toMatchObject({ kind: "list", connection: STUDIO_SAMPLE_CONNECTION, resource: "scrubber_orientation_sessions", sort: { dir: "asc" } });

    run(setTableFilterFieldsOps(doc, tableId, options.filter((o) => o.path === "language" || o.path === "lead_name")));
    const filters = doc.pages[home]!.components[0] as ComponentId;
    expect(doc.components[filters]).toMatchObject({ type: "filters", fields: [{ input: "select" }, { input: "text" }] });
    const filtered = samplePageRun(doc, home, { now: NOW, state: { inputs: { [filters]: { language: "MIXED" } } } }).results[table.query!];
    expect(filtered?.status === "ok" && filtered.rows.every((r) => r.language === "MIXED")).toBe(true);

    const detail = newDetailPageOps(doc, tableId, "Session details")!;
    run(detail.ops);
    run([{ op: "updateComponent", componentId: tableId, component: { ...(doc.components[tableId] as StudioTableComponent), rowLink: detail.link } }]);
    const v = validateApp(doc, { metadata: [meta] });
    expect(v.issues.filter((i) => i.severity !== "warning")).toEqual([]);
    expect(v.disconnectedPageIds).toEqual([]);

    // Dropping the row link strands the detail page; Reconnect offers a row button that fixes it.
    const unlinked = { ...(doc.components[tableId] as StudioTableComponent) };
    delete unlinked.rowLink;
    run([{ op: "updateComponent", componentId: tableId, component: unlinked }]);
    expect(disconnectedPages(doc)).toEqual([detail.pageId]);
    const fix = reconnectOptions(doc, detail.pageId)[0]!;
    expect(fix.label).toContain("button");
    run(fix.ops);
    expect(disconnectedPages(doc)).toEqual([]);
    expect(validateApp(doc, { metadata: [meta] }).issues.filter((i) => i.severity !== "warning")).toEqual([]);
  });

  test("display formatting and text blocks", () => {
    expect(formatValue("ORIENTATION_SCHEDULED", "badge")).toBe("Orientation scheduled");
    expect(formatValue(null, undefined)).toBe("—");
    expect(formatValue(true, undefined)).toBe("Yes");
    expect(textBlocks("# Title\nLine one\nline two\n\n## Sub\nBody")).toEqual([
      { kind: "h1", text: "Title" }, { kind: "p", text: "Line one line two" }, { kind: "h2", text: "Sub" }, { kind: "p", text: "Body" },
    ]);
  });
});

describe("Studio rendering", () => {
  test("library: Apps with draft / published status and both ways to start", async () => {
    const fake = fakeStudio({ now: NOW });
    const doc = await createStarter(fake);
    const apps = (await fake.api.list()).items;
    const html = renderToStaticMarkup(<StudioWorkspace api={fake.api} initial={{ apps: [...apps, { ...apps[0]!, id: "app_published01" as never, name: "Support queue", publishedRevision: 3, draftRevision: 3, hasUnpublishedChanges: false }], now: NOW }} />);
    expect(html).toContain('aria-label="Apps library"');
    expect(html).not.toContain("data-studio-placeholder");
    expect(html).toContain("Blank App");
    expect(html).toContain("Orientations");
    expect(html).toContain("Starter");
    expect(html).toContain(`aria-label="Open ${doc.name}"`);
    expect(html).toContain("Revision 1");
    expect(html).toContain("Live r3 · up to date");
  });

  test("editor: own Back and drag region, Sample marked, sample rows, row buttons, nothing preselected", async () => {
    const fake = fakeStudio({ now: NOW });
    const doc = await createStarter(fake);
    const open = await fake.api.get(doc.id);
    const html = renderToStaticMarkup(<StudioWorkspace api={fake.api} initial={{ apps: [], open, now: NOW, editor: { now: NOW } }} />);
    expect(html).toContain('aria-label="Back to Apps library"');
    expect(html).toMatch(/<header data-drag-region="true" class="[^"]*pr-\[calc\(1\.25rem\+var\(--wc-pad,0px\)\)\]/);
    expect(html).toContain('role="group" aria-label="Mode"');
    expect(html).toContain(">Sample data<");
    expect(html).toContain('data-studio-mode="edit"');
    expect(html.indexOf("</main>")).toBeLessThan(html.indexOf("data-studio-dock"));
    expect(html).toContain("data-studio-builder");
    expect(html).toContain('aria-label="Insert and outline"');
    expect(html).not.toMatch(/Close chat|Close Insert/);
    expect(html).toContain("Drag onto the page, or click to add");
    expect(html).toContain("Eastside Training Room");
    expect(html).toContain("Roll call for");
    expect(html).toContain(">Upcoming sessions</h2>");
    expect(html).not.toContain("Rows don’t open anything");
    expect(html).not.toContain("data-studio-placeholder");

    const p = parts(doc);
    const roll = renderToStaticMarkup(<StudioWorkspace api={fake.api} initial={{ apps: [], open, now: NOW, editor: { mode: "preview", pageId: p.rollCall, now: NOW } }} />);
    expect(roll).toContain(">Sample data<");
    expect(roll).toContain("can be selected on this page");
    expect(roll).not.toMatch(/type="checkbox"[^>]*checked=""/);
    expect(roll).toContain("Sample data only.");
    expect(roll).toMatch(/<button [^>]*disabled="">Simulate “Mark attended”<\/button>/);
  });

  test("one non-modal page chat combines component messages with their own context and retry", async () => {
    const fake = fakeStudio({ now: NOW });
    const doc = await createStarter(fake);
    const open = await fake.api.get(doc.id);
    const { sessions, filters, rollCall, roster } = parts(doc);
    const anchor = { kind: "component" as const, componentId: sessions };
    const at = new Date(NOW).toISOString();
    const common = { baseRevision: doc.revision, appId: doc.id, createdAt: at, updatedAt: at };
    const html = renderToStaticMarkup(<StudioWorkspace api={fake.api} initial={{ apps: [], open, now: NOW, editor: {
      selected: sessions,
      builder: anchor,
      turns: [
        { ...common, anchor: { kind: "page", pageId: doc.homePageId }, status: "applied", id: "0", prompt: "Same page request" },
        { ...common, anchor: { kind: "component", componentId: filters }, status: "applied", id: "01", prompt: "Add city filter" },
        { ...common, anchor: { kind: "component", componentId: roster }, pageId: rollCall, status: "applied", id: "02", prompt: "Other page request" },
        { ...common, anchor: { kind: "component", componentId: "cmp_gone" }, pageId: doc.homePageId, status: "applied", id: "03", prompt: "Old message" },
        { ...common, anchor, status: "applied", id: "1", prompt: "Rename it", summary: "Renamed table", revision: doc.revision },
        { ...common, anchor, status: "failed", id: "2", prompt: "Include another column", error: "No such column" },
        { ...common, anchor, status: "running", id: "3", prompt: "Use lead name" },
      ],
    } }} />);
    expect(html).toContain('aria-label="Search components"');
    expect(html).toContain('aria-label="Chat"');
    expect(html).toContain("data-attach-component");
    expect(html).not.toMatch(/Ask history|Ask page|Ask App|Ask about this page|role="dialog"/);
    const thread = html.split("data-studio-builder")[1]!;
    expect(thread).toContain("Same page request");
    expect(thread).toContain("Old message");
    expect(thread).toContain("Removed component");
    expect(thread).toContain("Add city filter");
    expect(thread).toContain(`data-chat-context="${filters}"`);
    expect(thread).toContain('aria-label="Remove component context"');
    expect(thread).not.toContain("Other page request");
    expect(thread.indexOf("Rename it")).toBeLessThan(thread.indexOf("Renamed table"));
    expect(thread.indexOf("Renamed table")).toBeLessThan(thread.indexOf("Include another column"));
    expect(thread.indexOf("No such column")).toBeLessThan(thread.indexOf("Use lead name"));
    expect(thread).toContain("Retry");
    expect(thread).toContain("Working");
    expect(thread).toContain('<textarea');
    expect(thread).toContain('aria-label="Send request"');
    expect(html).not.toContain("Configure");
    expect(html).not.toContain(">Apply<");
  });

  test("published Apps open in Live, explicit Edit uses a fresh sample runner and publish needs no picker", async () => {
    const fake = fakeStudio({ now: NOW });
    const doc = createOrientationsApp("ops-db");
    fake.seed(doc, { publish: true });
    const open = await fake.api.get(doc.id);
    const live = renderToStaticMarkup(<StudioWorkspace api={fake.api} initial={{ open, now: NOW }} />);
    expect(live).toContain('data-studio-mode="live"');
    expect(live).not.toContain(">Sample data<");
    expect(live).not.toContain("Eastside Training Room");
    const edit = renderToStaticMarkup(<StudioWorkspace api={fake.api} initial={{ open, now: NOW, editor: { mode: "edit" } }} />);
    expect(edit).toContain('data-studio-mode="edit"');
    expect(edit).toContain("Eastside Training Room");
    expect(edit).toContain("Publish makes this draft live on this pod.");
    expect(edit).not.toContain("Choose an MCP server");
    expect(edit).not.toContain("Publish revision");
    expect(fake.methods()).not.toContain("studio.live.page");
  });

  test("an unreachable page is flagged in the picker and on the canvas with a way to reconnect", async () => {
    const fake = fakeStudio({ now: NOW });
    const doc = await createStarter(fake);
    const p = parts(doc);
    const table = doc.components[p.sessions] as StudioTableComponent;
    const next = { ...table };
    delete next.rowButtons;
    const saved = await fake.api.save(doc.id, doc.revision, [{ op: "updateComponent", componentId: p.sessions, component: next }]);
    expect(saved.ok).toBe(true);
    const open = await fake.api.get(doc.id);
    expect(disconnectedPages(open.draft)).toEqual([p.rollCall]);
    const html = renderToStaticMarkup(<StudioWorkspace api={fake.api} initial={{ apps: [], open, now: NOW, editor: { pageId: p.rollCall, now: NOW } }} />);
    expect(html).toContain("page(s) nothing links to");
    expect(html).toContain("so people can’t reach it");
    expect(html).toContain(">Reconnect<");
  });
});
