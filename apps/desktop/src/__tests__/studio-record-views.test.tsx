import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { STUDIO_RECORD_WIDGET_KINDS, type StudioRecordWidget, type StudioRow } from "@helm/protocol";
import { formatValue } from "../views/studio/model";
import {
  calendarTargetDay, codeText, initialCalendarMonth, jsonFieldValue, parseRecordDate, RECORD_VIEW_LIMITS, recordFields, recordTags, rovingIndex,
  sampleRecordRows, StudioRecordView, visibleJsonNodes,
} from "../views/studio/StudioRecordViews";

const Q = "qry_events";
const DETAIL = "pg_detail";
const widget = (kind: StudioRecordWidget["kind"], extra: Partial<StudioRecordWidget> = {}): StudioRecordWidget =>
  ({ type: "widget", kind, label: "Records", ...extra });
const link = { kind: "page", pageId: DETAIL, params: { id: { row: "id" } } } as const;
const rows: StudioRow[] = [
  { id: 1, title: "Kickoff", when: "2026-05-04", type: "Meeting", payload: { a: 1, nested: { b: [1, 2] } }, body: "select 1;\nselect 2;" },
  { id: 2, title: "Launch <b>day</b>", when: "2026-05-20T15:30:00", type: "Launch", payload: "{\"ok\":true}", body: "<script>alert(1)</script>" },
  { id: 3, title: "Undated", when: "not a date", type: "Meeting", payload: null, body: "" },
];
const html = (c: StudioRecordWidget, r: readonly StudioRow[] = rows, mode: "edit" | "preview" | "live" = "live", onRow?: (row: StudioRow) => void) =>
  renderToStaticMarkup(<StudioRecordView component={c} rows={r} mode={mode} {...(onRow ? { onRow } : {})} />);
const bound: Record<StudioRecordWidget["kind"], Partial<StudioRecordWidget>> = {
  calendar: { query: Q, labelField: "title", valueField: "when", categoryField: "type" },
  timeline: { query: Q, labelField: "title", valueField: "when", categoryField: "type" },
  recordTabs: { query: Q, labelField: "title", valueField: "type" },
  accordion: { query: Q, labelField: "title", valueField: "type", categoryField: "type" },
  tagList: { query: Q, labelField: "type" },
  jsonExplorer: { query: Q, labelField: "title", valueField: "payload" },
  codeViewer: { query: Q, labelField: "title", valueField: "body", categoryField: "type" },
};

describe("StudioRecordView rendering", () => {
  test("every kind renders bound rows as a labeled, theme-token data view with no sample marker", () => {
    for (const kind of STUDIO_RECORD_WIDGET_KINDS) {
      const out = html(widget(kind, bound[kind]));
      expect(out).toContain(`data-studio-widget="${kind}"`);
      expect(out).toContain('aria-label="Records"');
      expect(out).not.toContain("data-record-sample");
      expect(out).not.toContain(">Sample<");
      expect(out).not.toMatch(/#[0-9a-f]{6}/i);
    }
  });

  test("calendar places dated rows on a keyboard grid and counts undated ones", () => {
    const out = html(widget("calendar", bound.calendar));
    expect(out).toContain('role="grid"');
    expect(out).toContain("May 2026");
    expect(out).toContain("Monday, May 4, 2026, 1 event");
    expect(out).toContain("Wednesday, May 20, 2026, 1 event");
    expect(out.match(/tabindex="0"/g)?.length).toBe(1);
    expect(out).toContain("1 record has no valid date.");
    expect(out).toContain('aria-label="Previous month"');
  });

  test("timeline orders newest first and groups by day", () => {
    const out = html(widget("timeline", bound.timeline));
    expect(out.indexOf("Launch")).toBeLessThan(out.indexOf("Kickoff"));
    expect(out.indexOf("Kickoff")).toBeLessThan(out.indexOf("No date"));
    expect(out).toContain("<ol");
  });

  test("tabs and accordion expose ARIA roles and record fields", () => {
    const tabs = html(widget("recordTabs", bound.recordTabs));
    expect(tabs.match(/role="tab"/g)?.length).toBe(3);
    expect(tabs).toContain('aria-selected="true"');
    expect(tabs).toContain('role="tabpanel"');
    expect(tabs).toContain("Body");
    const acc = html(widget("accordion", bound.accordion));
    expect(acc.match(/aria-expanded="true"/g)?.length).toBe(1);
    expect(acc.match(/aria-expanded="false"/g)?.length).toBe(2);
    expect(acc).toContain('role="region"');
  });

  test("tag list merges labels and counts them", () => {
    const out = html(widget("tagList", bound.tagList));
    expect(out).toContain('aria-label="Meeting, 2"');
    expect(out).toContain('aria-label="Launch, 1"');
    expect(out).toContain('role="listbox"');
  });

  test("JSON explorer renders a bounded tree and the code viewer renders plain text with line numbers", () => {
    const json = html(widget("jsonExplorer", bound.jsonExplorer));
    expect(json).toContain('role="tree"');
    expect(json).toContain('role="treeitem"');
    expect(json).toContain('aria-level="2"');
    expect(json).toContain("Record");
    const code = html(widget("codeViewer", bound.codeViewer), [rows[1]!]);
    expect(code).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(code).not.toContain("<script>");
    expect(code).toContain("Launch");
    expect(code).toContain("1 line");
  });

  test("values are escaped text, never markup", () => {
    for (const kind of STUDIO_RECORD_WIDGET_KINDS) expect(html(widget(kind, bound[kind]))).not.toContain("<b>day</b>");
  });

  test("row links render buttons only with onRow outside Edit", () => {
    const linked = widget("timeline", { ...bound.timeline, link });
    expect(html(linked, rows, "live", () => {})).toContain('aria-label="Open Kickoff"');
    expect(html(linked, rows, "edit", () => {})).not.toContain('aria-label="Open Kickoff"');
    expect(html(linked, rows, "live")).not.toContain('aria-label="Open Kickoff"');
    expect(html(widget("timeline", bound.timeline), rows, "live", () => {})).not.toContain('aria-label="Open Kickoff"');
    expect(html(widget("codeViewer", { ...bound.codeViewer, link }), rows, "preview", () => {})).toContain("Open Kickoff");
  });

  test("missing value bindings explain what to choose", () => {
    expect(html(widget("calendar", { query: Q, labelField: "title" }))).toContain("Choose the event date field");
    expect(html(widget("timeline", { query: Q, labelField: "title" }))).toContain("Choose the timestamp field");
    expect(html(widget("jsonExplorer", { query: Q, labelField: "title" }))).toContain("Choose the JSON field to explore");
    expect(html(widget("codeViewer", { query: Q }))).toContain("Choose the text field to show");
    expect(html(widget("jsonExplorer", bound.jsonExplorer), [rows[2]!])).toContain("This record has no value");
    expect(html(widget("calendar", bound.calendar), [])).toContain("No records.");
  });
});

describe("Sample isolation", () => {
  test("unbound views show labeled samples in Edit and Preview, never in Live", () => {
    for (const kind of STUDIO_RECORD_WIDGET_KINDS) {
      for (const mode of ["edit", "preview"] as const) {
        const out = html(widget(kind), [], mode);
        expect(out).toContain('data-record-sample="true"');
        expect(out).toContain(">Sample<");
      }
      const live = html(widget(kind), rows, "live");
      expect(live).not.toContain("data-record-sample");
      expect(live).toContain("Bind a list query to show records.");
      expect(live).not.toContain("Kickoff");
    }
  });

  test("bound views ignore samples even when the query returns nothing", () => {
    const out = html(widget("recordTabs", bound.recordTabs), [], "edit");
    expect(out).not.toContain("data-record-sample");
    expect(out).toContain("No records.");
  });

  test("samples are deterministic and fresh per call", () => {
    for (const kind of STUDIO_RECORD_WIDGET_KINDS) {
      const a = sampleRecordRows(kind);
      expect(a.length).toBeGreaterThan(0);
      expect(sampleRecordRows(kind)).toEqual(a);
      expect(sampleRecordRows(kind)).not.toBe(a);
      expect(html(widget(kind), [], "preview")).toBe(html(widget(kind), [], "preview"));
    }
    expect(html(widget("calendar"), [], "preview")).toContain("March 2026");
  });
});

describe("Record view helpers", () => {
  test("Today selects today's empty date while month navigation still opens the first event", () => {
    const now = new Date(2026, 11, 12, 9);
    const events = [new Date(2026, 11, 21), new Date(2026, 11, 16)];
    expect(calendarTargetDay("today", events, now.getTime())).toEqual(now);
    expect(calendarTargetDay(new Date(2026, 11, 1), events, now.getTime())).toEqual(events[1]!);
    expect(calendarTargetDay(new Date(2027, 0, 1), events, now.getTime())).toEqual(new Date(2027, 0, 1));
  });

  test("record details preserve numeric IDs and localize timestamps without rewriting raw data", () => {
    const timestamp = "2026-12-13T05:30:00.000Z";
    const row = { id: 4102, team_id: 9021, ownerId: 5100, total: 4200, starts_at: timestamp, day: "2026-12-13" };
    expect(recordFields(row, []).map((f) => f.text)).toEqual(["4102", "9021", "5100", "4,200", formatValue(timestamp, "datetime"), row.day]);
    const invalid = "2026-02-30T05:30:00Z";
    expect(recordFields({ starts_at: invalid }, [])[0]?.text).toBe(invalid);
    expect(codeText(row)?.text).toContain(timestamp);
    expect(jsonFieldValue(row)).toEqual({ kind: "parsed", value: row });
  });

  test("dates: ISO date is local midnight, datetimes and epochs parse, junk does not", () => {
    const d = parseRecordDate("2026-05-04")!;
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()]).toEqual([2026, 4, 4, 0]);
    expect(parseRecordDate("2026-05-04T10:00:00Z")?.toISOString()).toBe("2026-05-04T10:00:00.000Z");
    expect(parseRecordDate(1_700_000_000)?.getTime()).toBe(1_700_000_000_000);
    expect(parseRecordDate(1_700_000_000_000)?.getTime()).toBe(1_700_000_000_000);
    for (const bad of ["", "12", "not a date", null, undefined, {}, Number.NaN, "x".repeat(100)]) expect(parseRecordDate(bad)).toBeUndefined();
    const month = initialCalendarMonth([new Date(2026, 0, 5), new Date(2026, 6, 1)], new Date(2026, 5, 20).getTime());
    expect([month.getFullYear(), month.getMonth(), month.getDate()]).toEqual([2026, 6, 1]);
  });

  test("tags sum a numeric value field and sort by count", () => {
    const tags = recordTags([{ t: "a", n: 2 }, { t: "B", n: 5 }, { t: "A", n: "3" }, { t: "", n: 9 }, { t: "c", n: "x" }], { label: "t", value: "n" });
    expect(tags.map((t) => [t.label, t.count])).toEqual([["a", 5], ["B", 5], ["c", 0]]);
  });

  test("JSON parsing is bounded and never evaluates", () => {
    expect(jsonFieldValue("{\"a\":1}")).toEqual({ kind: "parsed", value: { a: 1 } });
    expect(jsonFieldValue("plain")).toEqual({ kind: "text", text: "plain" });
    expect(jsonFieldValue("{broken")).toMatchObject({ kind: "text" });
    expect(jsonFieldValue(`[${"1,".repeat(RECORD_VIEW_LIMITS.jsonParseChars)}1]`)).toMatchObject({ kind: "tooLarge" });
    expect(jsonFieldValue(null)).toEqual({ kind: "missing" });
    const proto = jsonFieldValue("{\"__proto__\":{\"polluted\":1}}");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(proto.kind).toBe("parsed");
  });

  test("JSON tree rows are bounded by children, depth and total", () => {
    const wide = { items: Array.from({ length: 500 }, (_, i) => i) };
    const { nodes } = visibleJsonNodes(wide, new Set(["$", "$.\"items\""]));
    expect(nodes.at(-1)).toMatchObject({ type: "more", size: 300 });
    expect(nodes.length).toBe(2 + RECORD_VIEW_LIMITS.jsonChildren + 1);
    let deep: unknown = 1;
    const open = new Set<string>();
    for (let i = 0; i < 30; i++) deep = { k: deep };
    let path = "$";
    for (let i = 0; i < 30; i++) { open.add(path); path += ".\"k\""; }
    expect(visibleJsonNodes(deep, open).nodes.some((n) => n.type === "deep")).toBe(true);
    const huge = Array.from({ length: 200 }, () => Array.from({ length: 200 }, () => 0));
    const all = new Set(["$", ...huge.map((_, i) => `$[${i}]`)]);
    const r = visibleJsonNodes(huge, all);
    expect(r.truncated).toBe(true);
    expect(r.nodes.length).toBeLessThanOrEqual(RECORD_VIEW_LIMITS.jsonVisibleNodes);
    expect(visibleJsonNodes({ a: 1 }, new Set()).nodes.length).toBe(1);
  });

  test("code text is bounded in characters and lines", () => {
    expect(codeText("a\r\nb")?.lines).toEqual(["a", "b"]);
    expect(codeText({ a: 1 })?.text).toBe("{\n  \"a\": 1\n}");
    expect(codeText("")).toBeUndefined();
    expect(codeText("x\n".repeat(5000))).toMatchObject({ truncated: true });
    expect(codeText("x\n".repeat(5000))!.lines.length).toBe(RECORD_VIEW_LIMITS.codeLines);
    expect(codeText("y".repeat(RECORD_VIEW_LIMITS.codeChars + 10))!.text.length).toBe(RECORD_VIEW_LIMITS.codeChars);
  });

  test("record fields skip bound keys, summarize objects and cap at 30", () => {
    const row: StudioRow = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, i]));
    expect(recordFields(row, []).length).toBe(RECORD_VIEW_LIMITS.recordFields);
    expect(recordFields({ title: "x", meta: { a: 1 }, snake_case: true }, ["title"]))
      .toEqual([{ key: "meta", label: "Meta", text: "{\"a\":1}" }, { key: "snake_case", label: "Snake case", text: "Yes" }]);
  });

  test("roving keys wrap and respect orientation", () => {
    expect(rovingIndex("ArrowRight", 2, 3, "x")).toBe(0);
    expect(rovingIndex("ArrowLeft", 0, 3, "x")).toBe(2);
    expect(rovingIndex("ArrowDown", 0, 3, "x")).toBeUndefined();
    expect(rovingIndex("ArrowDown", 0, 3, "y")).toBe(1);
    expect(rovingIndex("End", 0, 3)).toBe(2);
    expect(rovingIndex("a", 0, 3)).toBeUndefined();
  });
});
