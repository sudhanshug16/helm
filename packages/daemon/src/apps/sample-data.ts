import {
  hashAppDoc,
  pageAllComponentIds,
  type AppConnectionMatch,
  type AppDoc,
  type AppSourceState,
  type AppsPageResult,
  type PageId,
  type QueryId,
  type StudioFormat,
  type StudioRow,
} from "@helm/protocol";

const SAMPLE_NAMES = [
  "Alex Rivera",
  "Jordan Lee",
  "Samira Patel",
  "Casey Morgan",
  "Taylor Kim",
];

const SAMPLE_ADDRESSES = [
  "101 Oak Street, Northside",
  "204 Pine Ave, Midtown",
  "318 Cedar Blvd, Westpark",
  "422 Birch Rd, Eastview",
  "509 Maple Ct, Riverside",
];

const SAMPLE_STATUSES = ["Ready", "In progress", "Pending", "Completed", "Scheduled"];
const SAMPLE_PRIORITIES = ["Standard", "Rush", "Standard", "High", "Standard"];
const SAMPLE_ZONES = ["North", "Central", "South", "West", "East"];
const SAMPLE_DATES = [
  "2026-06-15T09:30:00.000Z",
  "2026-06-15T11:15:00.000Z",
  "2026-06-15T13:00:00.000Z",
  "2026-06-15T15:45:00.000Z",
  "2026-06-15T17:20:00.000Z",
];
const SAMPLE_AMOUNTS = [24.5, 38.0, 19.75, 52.0, 31.25];
const SAMPLE_CENTS = [2450, 3800, 1975, 5200, 3125];
const SAMPLE_NOTES = [
  "Leave at front desk",
  "Ring bell on arrival",
  "Gate code 4820",
  "Call 10 minutes ahead",
  "Standard drop-off",
];

interface FieldHint {
  field: string;
  label?: string;
  format?: StudioFormat;
  options?: string[];
}

function collectFilterOptions(doc: AppDoc, pageId: PageId): Map<string, string[]> {
  const byField = new Map<string, string[]>();
  const cids = pageAllComponentIds(doc, pageId);
  for (const cid of cids) {
    const comp = doc.components[cid];
    if (!comp) continue;
    if (comp.type === "filters") {
      for (const f of comp.fields) {
        const vals = (f.options ?? []).map((o) => String(o.value)).filter(Boolean);
        if (vals.length > 0) {
          byField.set(f.key.toLowerCase(), vals);
          byField.set(f.label.toLowerCase(), vals);
        }
      }
    } else if (comp.type === "widget" && ("options" in comp) && Array.isArray(comp.options)) {
      const vals = comp.options.map((o) => String(o.value)).filter(Boolean);
      if (vals.length > 0) byField.set(comp.label.toLowerCase(), vals);
    }
  }
  return byField;
}

function setNested(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".").filter(Boolean);
  if (parts.length === 0) return;
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    const existing = cur[key];
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      cur[key] = {};
    }
    cur = cur[key] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}

function synthesizeFieldValue(hint: FieldHint, idx: number, filterOptions: Map<string, string[]>): unknown {
  const rawField = hint.field.split(".").pop() ?? hint.field;
  const key = rawField.toLowerCase();
  const label = (hint.label ?? "").toLowerCase();
  const combined = `${key} ${label}`;

  if (hint.options && hint.options.length > 0) {
    return hint.options[idx % hint.options.length];
  }
  const matchedOpts = filterOptions.get(key) ?? filterOptions.get(label);
  if (matchedOpts && matchedOpts.length > 0) {
    return matchedOpts[idx % matchedOpts.length];
  }

  if (key === "id") return idx + 1;
  if (key.endsWith("_id") || key === "id") return idx + 101;
  if (/(order_number|invoice_number|ticket_number|number|code|ref)$/.test(key) || hint.format === "mono") {
    return `EX-${1001 + idx}`;
  }
  if (/(status|state)/.test(combined)) {
    return SAMPLE_STATUSES[idx % SAMPLE_STATUSES.length];
  }
  if (/(priority|urgency|tier|severity)/.test(combined)) {
    return SAMPLE_PRIORITIES[idx % SAMPLE_PRIORITIES.length];
  }
  if (/(zone|region|area|district|neighborhood)/.test(combined)) {
    return SAMPLE_ZONES[idx % SAMPLE_ZONES.length];
  }
  if (hint.format === "badge") {
    return SAMPLE_STATUSES[idx % SAMPLE_STATUSES.length];
  }
  if (key.endsWith("_cents") || key.endsWith("cents")) {
    return SAMPLE_CENTS[idx % SAMPLE_CENTS.length];
  }
  if (/(price|amount|total|subtotal|cost|fee|revenue|balance|refund|tip|spend|budget|usd)/.test(combined) && !/(count|qty|quantity|bags|items|orders)/.test(combined)) {
    return SAMPLE_AMOUNTS[idx % SAMPLE_AMOUNTS.length];
  }
  if (/(email|mail)/.test(combined)) {
    const slug = SAMPLE_NAMES[idx % SAMPLE_NAMES.length]!.split(" ")[0]!.toLowerCase();
    return `${slug}@example.com`;
  }
  if (/(phone|tel|mobile)/.test(combined)) {
    return `555-01${String(10 + idx).padStart(2, "0")}`;
  }
  if (/(address|street|location|destination|stop)/.test(combined)) {
    return SAMPLE_ADDRESSES[idx % SAMPLE_ADDRESSES.length];
  }
  if (/(customer|driver|owner|assignee|author|person|member|contact|name|client)/.test(combined)) {
    return SAMPLE_NAMES[idx % SAMPLE_NAMES.length];
  }
  if (hint.format === "date" || /(date|day)$/.test(key)) {
    return SAMPLE_DATES[idx % SAMPLE_DATES.length]!.slice(0, 10);
  }
  if (hint.format === "datetime" || /(^|_)at$|time|timestamp|created|updated|due|pickup|deliver/.test(key)) {
    return SAMPLE_DATES[idx % SAMPLE_DATES.length];
  }
  if (key === "lat" || key === "latitude") return 37.76 + idx * 0.012;
  if (key === "lng" || key === "lon" || key === "longitude") return -122.44 + idx * 0.015;
  if (/(note|comment|description|summary|detail|reason|message)/.test(combined)) {
    return SAMPLE_NOTES[idx % SAMPLE_NOTES.length];
  }
  if (hint.format === "number" || /(count|qty|quantity|bags|items|weight|hours|minutes|score|pct|percent|total)/.test(combined)) {
    return (idx + 1) * 3;
  }
  if (/(^is_|^has_|active|enabled|verified|paid|done|completed)/.test(key)) {
    return idx % 2 === 0;
  }
  const nice = (hint.label || rawField.replace(/[_-]+/g, " ")).trim();
  const cap = nice ? nice.charAt(0).toUpperCase() + nice.slice(1) : "Sample";
  return `${cap} ${idx + 1}`;
}

/**
 * Build a 100% synthetic `AppsPageResult` strictly from the app's own `AppDoc` structure.
 * NEVER reads live MCP data, kept answers, or any user records — safe to render into
 * approval preview pictures that are uploaded to Helm Hub.
 */
export function buildSamplePageResult(doc: AppDoc, pageId: PageId = doc.homePageId): AppsPageResult {
  const filterOptions = collectFilterOptions(doc, pageId);
  const cids = pageAllComponentIds(doc, pageId);
  const fieldsByQuery = new Map<QueryId, Map<string, FieldHint>>();
  const statValueFieldByQuery = new Map<QueryId, string>();
  const singleRowQueries = new Set<QueryId>();

  const registerField = (qid: QueryId | undefined, hint: FieldHint) => {
    if (!qid) return;
    let map = fieldsByQuery.get(qid);
    if (!map) {
      map = new Map();
      fieldsByQuery.set(qid, map);
    }
    const existing = map.get(hint.field);
    if (!existing) {
      map.set(hint.field, hint);
    } else if (!existing.format && hint.format) {
      map.set(hint.field, { ...existing, format: hint.format });
    }
  };

  for (const cid of cids) {
    const comp = doc.components[cid];
    if (!comp) continue;
    switch (comp.type) {
      case "table": {
        if (comp.rowIdField) registerField(comp.query, { field: comp.rowIdField });
        for (const col of comp.columns) {
          const targetQid = col.from ?? comp.query;
          registerField(targetQid, {
            field: col.field,
            label: col.label,
            ...(col.format ? { format: col.format } : {}),
          });
          if (col.from) {
            const joinQ = doc.queries[col.from];
            if (joinQ && (joinQ.kind === "lookup" || joinQ.kind === "aggregate")) {
              registerField(comp.query, { field: joinQ.via.parentField });
              registerField(col.from, { field: joinQ.via.field });
            }
          }
        }
        break;
      }
      case "detail": {
        if (comp.query) singleRowQueries.add(comp.query);
        if (comp.titleField) registerField(comp.query, { field: comp.titleField, label: "Title" });
        for (const f of comp.fields) {
          registerField(comp.query, {
            field: f.field,
            label: f.label,
            ...(f.format ? { format: f.format } : {}),
          });
        }
        break;
      }
      case "widget": {
        if ("query" in comp && comp.query) {
          if (comp.kind === "stat" || comp.kind === "progress") {
            singleRowQueries.add(comp.query);
            const vf = comp.valueField ?? "count";
            statValueFieldByQuery.set(comp.query, vf);
            registerField(comp.query, { field: vf, label: comp.label, format: "number" });
          } else if (
            comp.kind === "barChart" ||
            comp.kind === "lineChart" ||
            comp.kind === "areaChart" ||
            comp.kind === "pieChart" ||
            comp.kind === "donutChart"
          ) {
            registerField(comp.query, { field: comp.labelField ?? "group", label: "Category" });
            registerField(comp.query, { field: comp.valueField ?? "count", label: comp.label, format: "number" });
          } else if (comp.kind === "list" || comp.kind === "cards" || comp.kind === "kanban") {
            if (comp.labelField) registerField(comp.query, { field: comp.labelField, label: comp.label });
            if (comp.valueField) registerField(comp.query, { field: comp.valueField });
            if (comp.categoryField) registerField(comp.query, { field: comp.categoryField, format: "badge" });
          } else if (comp.kind === "map") {
            if (comp.latField) registerField(comp.query, { field: comp.latField });
            if (comp.lngField) registerField(comp.query, { field: comp.lngField });
            if (comp.labelField) registerField(comp.query, { field: comp.labelField });
          }
        }
        break;
      }
      default:
        break;
    }
  }

  const sources: Record<string, AppSourceState> = {};
  const sampleCounts = [24, 6, 14, 9, 18];
  let statCounter = 0;

  for (const [rawQid, q] of Object.entries(doc.queries)) {
    const qid = rawQid as QueryId;
    if (q.pageId && q.pageId !== pageId && !fieldsByQuery.has(qid)) continue;

    const hints = [...(fieldsByQuery.get(qid)?.values() ?? [])];
    const isSingle = q.kind === "get" || singleRowQueries.has(qid) || q.kind === "tool";

    if (statValueFieldByQuery.has(qid) && hints.length <= 1) {
      const vf = statValueFieldByQuery.get(qid)!;
      const val = sampleCounts[statCounter++ % sampleCounts.length]!;
      const row: StudioRow = { [vf]: val };
      sources[qid] = {
        queryId: qid,
        status: "ok",
        rows: [row],
        data: row,
        total: val,
        fetchedAt: SAMPLE_DATES[0],
      };
      continue;
    }

    if (q.kind === "list" && q.pageSize === 1 && !fieldsByQuery.has(qid)) {
      // Stat-style list count query (e.g. pageSize: 1 with filters for rush/ready counts)
      const val = sampleCounts[statCounter++ % sampleCounts.length]!;
      sources[qid] = {
        queryId: qid,
        status: "ok",
        rows: [{ id: 1, count: val }],
        total: val,
        page: 1,
        pageSize: 1,
        hasMore: val > 1,
        fetchedAt: SAMPLE_DATES[0],
      };
      continue;
    }

    const rowCount = isSingle ? 1 : 5;
    const rows: StudioRow[] = [];
    for (let i = 0; i < rowCount; i++) {
      const row: Record<string, unknown> = { id: i + 1 };
      if (hints.length === 0) {
        row.name = SAMPLE_NAMES[i % SAMPLE_NAMES.length];
        row.status = SAMPLE_STATUSES[i % SAMPLE_STATUSES.length];
      } else {
        for (const h of hints) {
          setNested(row, h.field, synthesizeFieldValue(h, i, filterOptions));
        }
      }
      rows.push(row);
    }

    sources[qid] = {
      queryId: qid,
      status: "ok",
      rows,
      ...(isSingle ? { data: rows[0] } : {}),
      total: isSingle ? 1 : 24,
      page: 1,
      pageSize: q.kind === "list" ? (q.pageSize ?? 20) : rowCount,
      hasMore: !isSingle,
      fetchedAt: SAMPLE_DATES[0],
    };
  }

  const connections: AppConnectionMatch[] = Object.entries(doc.connections ?? {}).map(([slot, spec]) => ({
    slot,
    name: spec.name,
    why: spec.why,
    state: "matched",
    connectionId: slot,
    connectionName: spec.name,
    candidates: [],
  }));

  return {
    appId: doc.id,
    pageId,
    docHash: hashAppDoc(doc),
    fetchedAt: SAMPLE_DATES[0]!,
    offline: false,
    sources,
    connections,
    warnings: [],
  };
}
