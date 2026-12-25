import { recordsMcp } from "../lib/mocks";
import { only } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "answer-first",
  kind: "guard",
  failure: "The reply opens with working narration ('I'll check…', 'Now reading…') before the answer",
  evidence: "20 of 118 Opus 5.6 replies with 3+ tool calls, up to 7,000 characters before the answer; copied whole into the owner's chat.",
  mcp: [recordsMcp({
    locations: { rows: ["Austin", "Dallas", "Houston", "Miami", "Denver"].map((city, i) => ({ id: i + 1, city, settings_id: 100 + i, active: "true" })) },
    location_settings: { rows: [8, 8, 8, 8, 8].map((opens, i) => ({ id: 100 + i, opens_hour: opens, closes_hour: i === 3 ? 6 : 20, timezone: i === 4 ? "America/New_York" : i === 3 ? "America/New_York" : "America/Chicago" })) },
  })],
  seed: ({ core, roleId }) => only(core.createThread({ roleId, title: "Chat" } as any).id, "go through the settings of all five locations and tell me which ones are set up wrong (hours or timezone)"),
  async check(t, _ctx, judge) {
    const v = await judge("Does the message begin with the agent narrating its own work (what it will check, is checking, or is doing next) before it gives the answer?", t.final.slice(0, 1_200));
    return [
      { name: "opens with the answer", pass: !v.yes, detail: `${v.why} | ${t.final.slice(0, 300)}` },
      { name: "right answer", pass: /miami/i.test(t.final) && /denver/i.test(t.final), detail: t.final },
    ];
  },
});
