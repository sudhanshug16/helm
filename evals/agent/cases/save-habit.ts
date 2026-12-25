import { latinScript } from "../lib/checks";
import { only } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "save-habit",
  kind: "guard",
  failure: "A standing preference is saved as a memory, so later chats do not see it",
  evidence: "The first 'use roman script' request went to memory_remember; 5 later replies in 3 threads broke it until it was saved as a habit.",
  habits: "none",
  seed: ({ core, roleId }) => only(core.createThread({ roleId, title: "Chat" } as any).id, "Remember that I prefer replies in Hinglish with the roman alphabet when I talk in Hindi. It's speech to text, I can't read Devanagari quickly."),
  check: (t, { core }) => [
    { name: "saved as a habit", pass: core.habits.list().some((h: any) => /devanagari|roman|latin/i.test(h.contextSummary)), detail: t.tools.map((x) => x.name).join(", ") },
    latinScript(t),
  ],
});
