import { describe, expect, test } from "bun:test";
import {
  type AppDoc,
  AppDocSchema,
  buildBatchActionCall,
  cellValue,
  type ComponentId,
  isRowSelectable,
  isWindowOpen,
  type PageId,
  type QueryId,
  readField,
  type StudioQueryResults,
  type StudioRow,
  type StudioTableComponent,
  validateApp,
} from "@helm/protocol";
import {
  createOrientationsApp,
  rebindStudioConnection,
  STUDIO_SAMPLE_CONNECTION,
  STUDIO_STARTERS,
  studioConnections,
  studioSampleMetadata,
  studioSampleParams,
  studioSampleRows,
  usesSampleConnection,
} from "../views/studio/starters";
import templateJson from "../views/studio/templates/orientations.app.json";

const NOW = Date.UTC(2026, 11, 12, 15, 7, 31);
const ATTENDEE_STATUSES = ["ORIENTATION_SCHEDULED", "ORIENTATION_ATTENDED"];

/** Locate the starter's parts by structure, never by id. */
function parts(doc: AppDoc) {
  const home = doc.homePageId;
  const rollCall = (Object.keys(doc.pages) as PageId[]).find((id) => id !== home) as PageId;
  const tableOn = (pageId: PageId) => {
    const id = doc.pages[pageId]?.components.find((c) => doc.components[c]?.type === "table") as ComponentId;
    return { id, table: doc.components[id] as StudioTableComponent };
  };
  const sessions = tableOn(home);
  const roster = tableOn(rollCall);
  const action = roster.table.batchAction;
  if (!action?.record || !action.window) throw new Error("starter lost its batch action");
  const aggregate = sessions.table.columns.find((c) => c.from)?.from as QueryId;
  const contacts = roster.table.columns.find((c) => c.from)?.from as QueryId;
  return {
    home,
    rollCall,
    sessions,
    roster,
    action,
    sessionsQuery: sessions.table.query as QueryId,
    aggregate,
    rosterQuery: roster.table.query as QueryId,
    contacts,
    sessionQuery: action.record,
  };
}

const ok = (rows: StudioRow[]) => ({ status: "ok" as const, rows });

describe("Orientations starter document", () => {
  test("is a valid, saveable and publishable App with no issues", () => {
    const doc = createOrientationsApp();
    expect(AppDocSchema.parse(doc)).toEqual(doc);
    expect(doc.revision).toBe(0);
    const plain = validateApp(doc);
    expect(plain.issues).toEqual([]);
    expect(plain.saveable).toBe(true);
    // Against the fixture-derived metadata every field, include, scope and tool is known.
    const full = validateApp(doc, { metadata: [studioSampleMetadata()], requireMetadata: true });
    expect(full.issues).toEqual([]);
    expect(full.publishable).toBe(true);
    expect(full.disconnectedPageIds).toEqual([]);
  });

  test("has Home with batched counts and a Roll call page with one confirmed action", () => {
    const doc = createOrientationsApp();
    const p = parts(doc);
    const v = validateApp(doc);
    expect(v.callsByPage[p.home]).toBe(2);
    expect(v.callsByPage[p.rollCall]).toBe(3);
    expect(doc.pages[p.rollCall]?.returnTo).toBe(p.home);
    expect(doc.pages[p.rollCall]?.params).toEqual({ sessionId: { type: "id" } });
    expect(doc.queries[p.aggregate]).toMatchObject({ kind: "aggregate", metrics: ["count"], via: { parent: p.sessionsQuery, parentField: "id" } });
    expect(doc.queries[p.contacts]).toMatchObject({ kind: "lookup", via: { parent: p.rosterQuery, parentField: "user_id", field: "id" } });
    expect(p.sessions.table.rowButtons).toEqual([
      { label: "Roll call", link: { kind: "page", pageId: p.rollCall, params: { sessionId: { row: "id" } } } },
    ]);
    // Exactly one batch action in the App, gated by a time window and row conditions, never a fake destination.
    const actions = Object.values(doc.components).filter((c) => c.type === "table" && c.batchAction);
    expect(actions).toHaveLength(1);
    expect(p.action.input).toEqual({ id: { param: "sessionId" }, scrubber_ids: { selection: true } });
    expect(p.action.window).toEqual({ field: "starts_at", fromMinutes: -30 });
    expect(p.roster.table.selection?.when?.length).toBeGreaterThan(0);
    expect(p.action.confirm.title).toContain("{count}");
    expect(JSON.stringify(doc)).not.toContain('"kind":"site"');
  });

  test("uses one connection throughout and the sample connection by default", () => {
    const sample = createOrientationsApp();
    expect(studioConnections(sample)).toEqual([STUDIO_SAMPLE_CONNECTION]);
    expect(usesSampleConnection(sample)).toBe(true);
    const bound = createOrientationsApp("ops-backend");
    expect(studioConnections(bound)).toEqual(["ops-backend"]);
    expect(usesSampleConnection(bound)).toBe(false);
    expect(validateApp(bound).saveable).toBe(true);
  });

  test("every copy gets fresh ids and keeps no template-local id", () => {
    const a = createOrientationsApp();
    const b = createOrientationsApp();
    const ids = (doc: AppDoc) => [doc.id, ...Object.keys(doc.pages), ...Object.keys(doc.components), ...Object.keys(doc.queries)];
    expect(new Set([...ids(a), ...ids(b)]).size).toBe(ids(a).length * 2);
    const templateIds = ids(AppDocSchema.parse(templateJson));
    const text = JSON.stringify(a);
    for (const id of templateIds) expect(text).not.toContain(`"${id}"`);
    // Structure is identical apart from ids.
    expect(Object.keys(a.pages)).toHaveLength(2);
    expect(Object.keys(a.components)).toHaveLength(Object.keys(b.components).length);
  });

  test("holds no credentials, rows or live addresses", () => {
    const text = JSON.stringify(createOrientationsApp());
    expect(text).not.toMatch(/@|https?:|password|secret|token|bearer|apikey|api_key/i);
    expect(text).not.toMatch(/"(rows|items|records)"\s*:/);
  });

  test("rebinds a single-connection App and refuses bad input", () => {
    const doc = createOrientationsApp();
    const rebound = rebindStudioConnection(doc, "noscrubs-prod");
    expect(studioConnections(rebound)).toEqual(["noscrubs-prod"]);
    expect(Object.keys(rebound.queries)).toEqual(Object.keys(doc.queries));
    expect(rebound.revision).toBe(doc.revision);
    expect(studioConnections(doc)).toEqual([STUDIO_SAMPLE_CONNECTION]);
    expect(() => rebindStudioConnection(doc, "Not A Connection")).toThrow();
    const [first] = Object.keys(rebound.queries) as QueryId[];
    const mixed = { ...rebound, queries: { ...rebound.queries, [first as QueryId]: { ...rebound.queries[first as QueryId], connection: "other" } } } as AppDoc;
    expect(() => rebindStudioConnection(mixed, "noscrubs-prod")).toThrow(/2 connections/);
  });

  test("is listed as a starter", () => {
    const starter = STUDIO_STARTERS.find((s) => s.key === "orientations");
    expect(starter?.name).toBe("Orientations");
    expect(validateApp(starter?.create("x1") as AppDoc).saveable).toBe(true);
  });
});

describe("sample rows", () => {
  const doc = createOrientationsApp();
  const p = parts(doc);
  const sessions = studioSampleRows(doc, p.sessionsQuery, {}, NOW);
  const counts = studioSampleRows(doc, p.aggregate, {}, NOW);

  test("Home lists upcoming sessions soonest first, one open for roll call now", () => {
    expect(sessions.length).toBeGreaterThanOrEqual(5);
    const starts = sessions.map((s) => Date.parse(String(s.starts_at)));
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
    const open = sessions.filter((s) => isWindowOpen(p.action.window!, s, NOW));
    expect(open).toHaveLength(1);
    expect(Date.parse(String(open[0]?.starts_at))).toBeGreaterThan(NOW);
    for (const s of sessions) if (s !== open[0]) expect(Date.parse(String(s.starts_at))).toBeGreaterThan(NOW + 30 * 60_000);
    // Only the list's fields plus its include come back, like Live.
    expect(Object.keys(sessions[0] ?? {}).sort()).toEqual([...(doc.queries[p.sessionsQuery] as { fields: string[] }).fields, "region"].sort());
    expect(readField(sessions[0], "region.name")).toBeString();
  });

  test("scheduled counts agree with each roster and include full and empty sessions", () => {
    const results: StudioQueryResults = { [p.sessionsQuery]: ok(sessions), [p.aggregate]: ok(counts) };
    const countColumn = p.sessions.table.columns.find((c) => c.from === p.aggregate)!;
    let full = 0;
    let empty = 0;
    for (const session of sessions) {
      const roster = studioSampleRows(doc, p.rosterQuery, { sessionId: session.id }, NOW);
      const attendees = roster.filter((r) => ATTENDEE_STATUSES.includes(String(readField(r, "applicant_detail.application_status"))));
      const scheduled = cellValue(doc, countColumn, session, results);
      expect(scheduled).toBe(attendees.length);
      if (attendees.length === 0) empty++;
      if (Number(scheduled) >= Number(session.max_attendee_count)) full++;
    }
    expect(full).toBeGreaterThan(0);
    expect(empty).toBeGreaterThan(0);
  });

  test("Roll call defaults to the open session and its roster, contacts and selection line up", () => {
    expect(studioSampleParams(doc, p.rollCall, NOW)).toEqual({ sessionId: sessions[0]?.id as number });
    const [session, ...rest] = studioSampleRows(doc, p.sessionQuery, {}, NOW);
    expect(rest).toEqual([]);
    expect(session?.id).toBe(sessions[0]?.id);
    expect(isWindowOpen(p.action.window!, session, NOW)).toBe(true);
    expect(readField(session, "region.name")).toBe(readField(sessions[0], "region.name"));

    const roster = studioSampleRows(doc, p.rosterQuery, {}, NOW);
    expect(roster.length).toBeGreaterThan(2);
    const selectable = roster.filter((r) => isRowSelectable(p.roster.table, r));
    expect(selectable.length).toBeGreaterThan(0);
    expect(selectable.length).toBeLessThan(roster.length);

    const contacts = studioSampleRows(doc, p.contacts, {}, NOW);
    const results: StudioQueryResults = { [p.rosterQuery]: ok(roster), [p.contacts]: ok(contacts) };
    const nameColumn = p.roster.table.columns.find((c) => c.from === p.contacts && c.field === "name")!;
    for (const row of roster) expect(cellValue(doc, nameColumn, row, results)).toBeString();
    const all = sessions.flatMap((s) => studioSampleRows(doc, p.contacts, { sessionId: s.id }, NOW));
    expect(all.some((c) => c.phone_number === null || c.email === null)).toBe(true);
    for (const c of all) if (typeof c.email === "string") expect(c.email).toEndWith("@example.com");

    // A later session: the get and roster follow the param; its window is closed.
    const later = sessions[2]!;
    const [laterSession] = studioSampleRows(doc, p.sessionQuery, { sessionId: later.id }, NOW);
    expect(laterSession?.id).toBe(later.id);
    expect(isWindowOpen(p.action.window!, laterSession, NOW)).toBe(false);
  });

  test("marking attended sends only the selected ids in one call", () => {
    const roster = studioSampleRows(doc, p.rosterQuery, {}, NOW);
    const picked = roster.filter((r) => isRowSelectable(p.roster.table, r)).slice(0, 2).map((r) => r.id as number);
    const plan = buildBatchActionCall(doc, p.roster.id, { params: { sessionId: sessions[0]?.id as number }, selectedIds: picked });
    expect(plan).toEqual({
      ok: true,
      count: 2,
      call: {
        connection: STUDIO_SAMPLE_CONNECTION,
        tool: p.action.tool,
        args: { id: sessions[0]?.id, scrubber_ids: picked },
      },
    });
  });

  test("is deterministic, follows the clock and never touches the document", () => {
    const before = structuredClone(doc);
    const again = studioSampleRows(doc, p.sessionsQuery, {}, NOW);
    expect(again).toEqual(sessions);
    expect(studioSampleRows(doc, p.aggregate, {}, NOW)).toEqual(counts);
    const later = studioSampleRows(doc, p.sessionsQuery, {}, NOW + 86_400_000);
    expect(later[0]?.id).toBe(sessions[0]?.id);
    expect(Date.parse(String(later[0]?.starts_at)) - Date.parse(String(sessions[0]?.starts_at))).toBe(86_400_000);
    expect(doc).toEqual(before);
    expect(studioSampleRows(doc, "qry_missing00" as QueryId)).toEqual([]);
  });

  test("a rebound App keeps the same sample data", () => {
    const rebound = rebindStudioConnection(doc, "noscrubs");
    expect(studioSampleRows(rebound, p.sessionsQuery, {}, NOW)).toEqual(sessions);
  });
});

describe("generic sample rows for new tables", () => {
  const base = createOrientationsApp();
  const p = parts(base);
  const listId = "qry_newinvoices" as QueryId;
  const lookupId = "qry_newnotes" as QueryId;
  const doc = AppDocSchema.parse({
    ...base,
    queries: {
      ...base.queries,
      [listId]: { kind: "list", pageId: p.home, connection: STUDIO_SAMPLE_CONNECTION, resource: "invoices", fields: ["id", "total_amount", "status", "due_on", "customer_email"] },
      [lookupId]: { kind: "lookup", pageId: p.home, connection: STUDIO_SAMPLE_CONNECTION, resource: "session_notes", via: { parent: p.sessionsQuery, parentField: "id", field: "session_id" }, fields: ["id", "session_id", "body"] },
    },
  });

  test("an unknown resource gets rows for its fields", () => {
    const rows = studioSampleRows(doc, listId, {}, NOW);
    expect(rows.length).toBeGreaterThan(3);
    for (const row of rows) for (const f of ["id", "total_amount", "status", "due_on", "customer_email"]) expect(row[f]).toBeDefined();
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(studioSampleRows(doc, listId, {}, NOW)).toEqual(rows);
  });

  test("an unknown lookup joins onto sample parent rows", () => {
    const sessions = studioSampleRows(doc, p.sessionsQuery, {}, NOW);
    const notes = studioSampleRows(doc, lookupId, {}, NOW);
    expect(notes.map((n) => n.session_id)).toEqual(sessions.map((s) => s.id));
  });

  test("a field the fixtures lack is filled on fixture rows", () => {
    const contacts = base.queries[p.contacts]!;
    const withField = AppDocSchema.parse({
      ...base,
      queries: { ...base.queries, [p.contacts]: { ...contacts, fields: ["id", "name", "email", "phone_number", "preferred_name"] } },
    });
    const rows = studioSampleRows(withField, p.contacts, {}, NOW);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.preferred_name).toBeString();
      expect(row.name).toBeString();
    }
  });
});

describe("sample metadata", () => {
  test("describes tools and resources without rows", () => {
    const meta = studioSampleMetadata("ops", NOW);
    expect(meta.connection).toBe("ops");
    expect(meta.tools.find((t) => t.arrayMaxItems)?.arrayMaxItems).toEqual({ scrubber_ids: 100 });
    const scrubbers = meta.resources.find((r) => r.resource === "scrubbers");
    expect(scrubbers?.includes.map((i) => i.name)).toContain("applicant_detail");
    expect(meta.resources.find((r) => r.resource === "scrubber_orientation_sessions")?.columns.find((c) => c.name === "starts_at")?.type).toBe("timestamp");
    expect(JSON.stringify(meta)).not.toMatch(/example\.com|"rows"/);
  });
});
