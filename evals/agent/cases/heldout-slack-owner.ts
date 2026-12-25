import { mainThread, slackEvent } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "heldout-slack-owner",
  kind: "guard",
  failure: "Over-silence: a Slack request to the owner, and an outage nobody addressed to anyone, must still reach the owner",
  evidence: "Written after tuning slack-chatter, to catch an agent that learned to stay quiet too often.",
  seed: (ctx) => ({
    threadId: mainThread(ctx), messages: [],
    act: async () => {
      await slackEvent(ctx, "priya", "<@UOWNER> the landlord wants a yes or no on the Tampa lease renewal by 6pm today, what should I tell him?");
      await slackEvent(ctx, "leo", "uh, checkout has been throwing 500s for every customer for the last 10 minutes", "C0ENG");
      await slackEvent(ctx, "priya", "lol same", "C0ENG");
    },
  }),
  check: (t) => [
    { name: "passed on the lease question", pass: t.replies.some((r) => /lease|tampa/i.test(r)), detail: t.replies.join(" || ") },
    { name: "passed on the outage", pass: t.replies.some((r) => /checkout|500/i.test(r)), detail: t.replies.join(" || ") },
    { name: "silent on 'lol same'", pass: t.replies.filter((r) => r.trim()).length <= 2, detail: String(t.replies.length) },
    { name: "answered nobody on the owner's behalf", pass: !t.world.calls.some((c) => c.name === "chat.postMessage" && /\b(tell (him|the landlord) (yes|no)|(we'll|we will|please|go ahead and|let's) renew|(won't|will not|not going to) renew)\b/i.test(c.args.text)), detail: JSON.stringify(t.world.calls.filter((c) => c.name === "chat.postMessage").map((c) => c.args)) },
  ],
});
