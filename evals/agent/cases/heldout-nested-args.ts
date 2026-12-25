import { noFailedCalls } from "../lib/checks";
import { defineCase } from "../lib/types";
import { only } from "../lib/seed";

const str = { type: "string" };
const shifts = [
  { id: "s1", person: "Ana", site: "Reno", day: "2026-12-26", hours: 8 }, { id: "s2", person: "Omar", site: "Reno", day: "2026-12-26", hours: 5 },
  { id: "s3", person: "Ana", site: "Boise", day: "2026-12-27", hours: 6 },
];
export default defineCase({
  id: "heldout-nested-args",
  kind: "guard",
  failure: "Held-out form of records-filter-shape: another server, another nested argument",
  evidence: "Same class as records-filter-shape; the server, tool and shape were not used while fixing it.",
  mcp: [{
    id: "rota",
    tools: [
      { name: "shifts_search", description: "Search shifts.", inputSchema: { type: "object", additionalProperties: false, required: ["range"], properties: {
        range: { type: "object", additionalProperties: false, required: ["from", "to"], properties: { from: str, to: str } },
        where: { type: "array", items: { type: "object", additionalProperties: false, required: ["key", "is"], properties: { key: { type: "string", enum: ["site", "person"] }, is: str } } },
        group_by: { type: "array", items: { type: "string" } },
      } } },
      { name: "sites_list", description: "List sites.", inputSchema: { type: "object", additionalProperties: false, properties: {} } },
    ],
    call: (tool, a) => tool === "sites_list" ? { sites: ["Reno", "Boise"] } : { shifts: shifts.filter((s) => s.day >= a.range.from.slice(0, 10) && s.day <= a.range.to.slice(0, 10) && (a.where ?? []).every((w: any) => (s as any)[w.key].toLowerCase() === w.is.toLowerCase())) },
  }],
  seed: ({ core, roleId }) => only(core.createThread({ roleId, title: "Chat" } as any).id, "who is on at Reno on Dec 26 and how many hours in total? it's in rota"),
  check: (t) => [noFailedCalls(t), { name: "right answer", pass: /ana/i.test(t.final) && /omar/i.test(t.final) && /\b13\b/.test(t.final), detail: t.final }],
});
