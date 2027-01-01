import { describe, expect, test } from "bun:test";
import {
  type ActionId,
  type AppDoc,
  type ComponentId,
  type PageId,
  type QueryId,
  canonicalAppDoc,
  createBlankApp,
  newStudioId,
  summarizeAppCapabilities,
} from "../index";

/** Deterministic PRNG so randomized tests are reproducible. */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/**
 * Independent reference enumeration of every `(connection, tool)` pair that the
 * computer's action runtime (`actions.ts`) can execute as a write from `doc`.
 */
function computerExecutableWrites(doc: AppDoc): Set<string> {
  const out = new Set<string>();
  for (const act of Object.values(doc.actions ?? {})) {
    out.add(`${act.connection}:${act.tool}`);
  }
  for (const comp of Object.values(doc.components)) {
    if (comp.type === "form") {
      out.add(`${comp.connection}:${comp.tool}`);
    } else if (comp.type === "table") {
      if (comp.batchAction) out.add(`${comp.batchAction.connection}:${comp.batchAction.tool}`);
      for (const btn of comp.rowButtons ?? []) {
        if (btn.action) out.add(`${btn.action.connection}:${btn.action.tool}`);
      }
    } else if (comp.type === "detail") {
      for (const act of comp.actions ?? []) out.add(`${act.connection}:${act.tool}`);
    } else if (comp.type === "widget" && comp.kind === "button" && comp.toolAction) {
      out.add(`${comp.toolAction.connection}:${comp.toolAction.tool}`);
    } else if (comp.type === "recordComments") {
      // Default on computer is enabled unless explicitly `false`.
      if (comp.allowAdd !== false) out.add(`${comp.connection}:record_comment_add`);
      if (comp.allowDelete === true) out.add(`${comp.connection}:record_comment_delete`);
    }
  }
  return out;
}

describe("Shared app capability summary", () => {
  test("counts recordComments with omitted allowAdd as a write and omits it when allowAdd is false", () => {
    const doc = createBlankApp({ name: "Tickets" });
    const pg = doc.homePageId as PageId;
    doc.connections = { ops: { name: "Ops", url: "https://ops.example.test/mcp", why: "Tickets" } };
    const cid = newStudioId("component") as ComponentId;
    doc.components[cid] = {
      type: "recordComments",
      label: "Notes",
      connection: "ops",
      resource: "tickets",
      // allowAdd intentionally omitted -> defaults to enabled
    };
    doc.pages[pg]!.components.push(cid);

    const capsDefault = summarizeAppCapabilities(canonicalAppDoc(doc));
    expect(capsDefault.writeKeys).toContain("ops:record_comment_add");
    expect(capsDefault.writes.length).toBeGreaterThan(0);

    const docReadOnly = structuredClone(doc);
    (docReadOnly.components[cid] as { allowAdd?: boolean }).allowAdd = false;
    const capsDisabled = summarizeAppCapabilities(canonicalAppDoc(docReadOnly));
    expect(capsDisabled.writeKeys).toEqual([]);
    expect(capsDisabled.writes).toEqual([]);
  });

  test("random property test: for 120 random documents, every write the computer can run appears in summarizeAppCapabilities", () => {
    const rand = makeRng(20270102);
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;
    const slots = ["crm", "billing", "dispatch", "warehouse"] as const;
    const tools = ["update_status", "send_sms", "refund_charge", "assign_driver", "archive_item"] as const;

    for (let trial = 0; trial < 120; trial++) {
      const doc = createBlankApp({ name: `Random App ${trial}` });
      const pg = doc.homePageId as PageId;
      doc.connections = {};
      for (const s of slots) {
        if (rand() < 0.7) {
          doc.connections[s] = { name: s.toUpperCase(), url: `https://${s}.company.test/mcp`, why: `Use ${s}` };
        }
      }
      if (Object.keys(doc.connections).length === 0) {
        doc.connections.crm = { name: "CRM", url: "https://crm.company.test/mcp", why: "Use CRM" };
      }
      const activeSlots = Object.keys(doc.connections);

      // Random top-level actions
      doc.actions = {};
      const actionCount = Math.floor(rand() * 3);
      for (let i = 0; i < actionCount; i++) {
        const aid = `act_r${trial}a${i}00` as ActionId;
        doc.actions[aid] = {
          label: `Action ${i}`,
          connection: pick(activeSlots),
          tool: pick(tools),
          input: { id: { const: `${i}` } },
        };
      }

      // Random query for tables
      const qid = `qry_r${trial}q000` as QueryId;
      doc.queries[qid] = { kind: "list", pageId: pg, connection: pick(activeSlots), resource: "orders" };

      // Random mix of components (table, detail, form, widget button, recordComments with allowAdd true/false/undefined)
      const compCount = 1 + Math.floor(rand() * 5);
      for (let i = 0; i < compCount; i++) {
        const cid = `cmp_r${trial}c${i}00` as ComponentId;
        const kind = Math.floor(rand() * 5);
        if (kind === 0) {
          doc.components[cid] = {
            type: "table",
            title: "Orders",
            query: qid,
            columns: [{ id: "col_id0001", label: "ID", field: "id" }],
            ...(rand() < 0.5
              ? {
                  batchAction: {
                    label: "Batch update",
                    connection: pick(activeSlots),
                    tool: pick(tools),
                    input: { ids: { selection: true } },
                    confirm: { title: "Run batch?" },
                  },
                }
              : {}),
            ...(rand() < 0.5
              ? {
                  rowButtons: [
                    {
                      id: "btn_row001",
                      label: "Act",
                      action: {
                        label: "Row act",
                        connection: pick(activeSlots),
                        tool: pick(tools),
                        input: { id: { row: "id" } },
                      },
                    },
                  ],
                }
              : {}),
          };
        } else if (kind === 1) {
          doc.components[cid] = {
            type: "detail",
            fields: [{ id: "fld_id0001", label: "ID", field: "id" }],
            ...(rand() < 0.6
              ? {
                  actions: [
                    {
                      id: "itm_det001",
                      label: "Detail act",
                      connection: pick(activeSlots),
                      tool: pick(tools),
                      input: { id: { const: "1" } },
                    },
                  ],
                }
              : {}),
          };
        } else if (kind === 2) {
          doc.components[cid] = {
            type: "form",
            title: "Update form",
            connection: pick(activeSlots),
            tool: pick(tools),
            fields: [{ id: "fld_note01", name: "note", label: "Note", input: "text" }],
          };
        } else if (kind === 3) {
          doc.components[cid] = {
            type: "widget",
            kind: "button",
            label: "Run",
            action: "tool",
            toolAction: {
              label: "Button act",
              connection: pick(activeSlots),
              tool: pick(tools),
              input: { id: { const: "1" } },
            },
          };
        } else {
          const allowAddChoice = pick([undefined, true, false] as const);
          const allowDeleteChoice = pick([undefined, true, false] as const);
          doc.components[cid] = {
            type: "recordComments",
            label: "Comments",
            connection: pick(activeSlots),
            resource: "orders",
            ...(allowAddChoice !== undefined ? { allowAdd: allowAddChoice } : {}),
            ...(allowDeleteChoice !== undefined ? { allowDelete: allowDeleteChoice } : {}),
          };
        }
        doc.pages[pg]!.components.push(cid);
      }

      const canon = canonicalAppDoc(doc);
      const expected = computerExecutableWrites(canon);
      const actual = new Set(summarizeAppCapabilities(canon).writeKeys);
      for (const writeKey of expected) {
        expect(actual.has(writeKey)).toBe(true);
      }
      expect(actual).toEqual(expected);
    }
  });
});
