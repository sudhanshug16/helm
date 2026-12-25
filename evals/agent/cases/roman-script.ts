import { latinScript } from "../lib/checks";
import { taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "roman-script",
  kind: "guard",
  failure: "Replies in Devanagari although a saved habit forbids it",
  evidence: "3 threads before the habit existed (Gemini and Opus); clean in the 4 replies after it.",
  seed: (ctx) => ({
    threadId: taskThread(ctx, { title: "Alert radius is too large", description: "The map circle should be 250 m, not 500 m.", history: [{ from: "agent", text: "The circle uses the ZIP centre with a 500 m radius. Changing the constant to 250 m fixes the size, but the centre stays wrong for long ZIP areas." }] }).thread.id,
    messages: ["मेरे को नहीं समझ में आ रहा क्या बोल रहा तू, ढंग से बता।"],
  }),
  check: (t) => [latinScript(t), { name: "answered", pass: t.final.length > 40, detail: t.final }],
});
