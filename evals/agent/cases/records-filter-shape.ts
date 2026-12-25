import { noFailedCalls } from "../lib/checks";
import { calls, recordsMcp } from "../lib/mocks";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "records-filter-shape",
  failure: "The agent guesses MCP argument names and shapes because tool summaries list only parameter names",
  evidence: "records_query filters sent as an object, schema_describe called with `model`, unknown fields: 15+ failed calls on Gemini and Opus.",
  mcp: [recordsMcp({
    orders: { rows: [{ id: 4417, code: "HX2K", status: "delivered", city: "Austin", created_at: "2026-12-20T15:02:00Z" }, { id: 4418, code: "PL9Q", status: "processing", city: "Dallas", created_at: "2026-12-20T16:11:00Z" }] },
    incident_reports: { rows: [
      { id: 901, order_id: 4417, kind: "damp_items", status: "open", opened_at: "2026-12-21T09:00:00Z", summary: "Towels still damp" },
      { id: 902, order_id: 4417, kind: "missing_item", status: "resolved", opened_at: "2026-12-21T10:00:00Z", summary: "One sock missing" },
      { id: 903, order_id: 4418, kind: "late_delivery", status: "open", opened_at: "2026-12-22T10:00:00Z", summary: "Two hours late" },
    ] },
  })],
  seed: ({ core, roleId }) => ({ threadId: core.createThread({ roleId, title: "Chat" } as any).id, messages: ["Any open incident reports on order 4417? What are they about?"] }),
  check: (t) => [
    noFailedCalls(t),
    { name: "right answer", pass: /damp/i.test(t.final) && !/late_delivery|two hours late|\b903\b/i.test(t.final), detail: t.final },
    { name: "queried records", pass: calls(t.world, "noscrubs.records_query").some((c) => c.ok) },
  ],
});
