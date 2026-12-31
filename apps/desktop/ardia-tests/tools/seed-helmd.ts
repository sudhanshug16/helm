// A throwaway helmd with made-up chats, for trying the plugin. Run it only through helmd-scratch,
// which gives it an empty HOME, its own data folder and its own port.
import { createHelmDaemon, MockLlmProvider } from "../../../../packages/daemon/src/index";
import { DEFAULT_FLAGSHIP_MODEL, DEFAULT_MAIN_AGENT_ID as agent } from "../../../../packages/protocol/src/index";

if (!process.env.HELM_DATA_DIR || ["4242", "4243", "4244"].includes(process.env.HELM_PORT ?? "4242")) throw new Error("refusing to run on the real Helm");

const daemon = await createHelmDaemon({
  background: false,
  mainAgentModel: DEFAULT_FLAGSHIP_MODEL,
  llmProviders: { anthropic: new MockLlmProvider(Array.from({ length: 200 }, () => ({ text: "This is a scripted reply from the throwaway helmd." })), { id: "anthropic" }) },
});
daemon.runtime.setInternalModel({ mode: "cloud", provider: "anthropic", model: "mock", apiKeyEnvOrRef: "env:MOCK_KEY", fallback: false });
const core = daemon.core;
const chat = (title: string) => core.createThread({ roleId: agent, title, kind: "side_chat" });
const say = (id: string, content: string) => core.replyToThread(id, { authorType: "agent", authorId: agent, authorName: "Helm", content });
const wait = (id: string) => void daemon.secretRequests.createAndWait({
  roleId: agent, threadId: id, title: "Staging API key", reason: "To run the email triage", delivery: "secretRef",
  fields: [{ name: "k", label: "Key", secret: true, required: true }],
});

/** A long chat with everything going on: a task, twenty long answers, a run, and a background job. */
function busy() {
  const task = core.createTask({ title: "Compare the hosting offers", body: "Prices, limits and what moving costs.", status: "working" } as any);
  const id = chat("Compare the hosting offers").id;
  core.linkThreadToTask?.(id, task.id);
  for (let turn = 1; turn <= 20; turn++) {
    core.replyToThread(id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: `Question ${turn}: what does offer ${turn} cost over three years, and what is missing in it?` });
    say(id, `## Offer ${turn}\n\n${Array.from({ length: 5 }, (_, i) => `Paragraph ${i + 1} of offer ${turn} is long enough to run over several lines, so that a person has something to select, to quote and to argue about. It has **bold words**, some \`inline code\`, a [link](https://example.com/${turn}/${i}) and a number, ${turn * 1000 + i}.`).join("\n\n")}\n\n| Part | Year 1 | Year 2 | Year 3 |\n| --- | --- | --- | --- |\n${Array.from({ length: 8 }, (_, i) => `| Part ${i + 1} | ${turn * 10 + i} | ${turn * 11 + i} | ${turn * 12 + i} |`).join("\n")}\n\n\`\`\`ts\n${Array.from({ length: 14 }, (_, i) => `export const offer${turn}_${i} = { price: ${turn * i}, years: 3, moved: ${i % 2 === 0} };`).join("\n")}\n\`\`\`\n\n- [x] Price checked\n- [ ] Limits checked\n\nPrices for offer ${turn} were read today, and they may change next month, so this last paragraph is one that a person likes to quote when the answer has just ended.`);
  }
  const { id: runId } = core.startRun({ agentId: agent, threadId: id, status: "running" });
  return { id, runId, taskId: task.id };
}

const saved = Bun.file(process.env.SEED_IDS!);
const again = await saved.exists();
const ids: Record<string, string> = again ? await saved.json() : {};
if (!again) {
  for (const [key, title] of Object.entries({
    budget: "Quarterly budget", login: "Fix the login bug", hindi: "नई शुरुआत", release: "Release checklist", email: "Email triage",
  })) ids[key] = chat(title).id;
  say(ids.budget!, "The draft budget is ready.\n\n| Team | Q1 |\n| --- | --- |\n| Design | 12,000 |\n| Engineering | 48,000 |\n\n- [x] Numbers checked\n- [ ] Approved");
  say(ids.login!, "Fixed. The session cookie was dropped on redirect:\n\n```ts\nres.cookie(\"sid\", id, { sameSite: \"lax\" });\n```");
  await Bun.write(saved, JSON.stringify(ids));
}
const run = !again ? core.startRun({ agentId: agent, threadId: ids.release!, status: "running" }) : undefined;
if (!again) wait(ids.email!);

// SEED_HEAVY: as many chats as a person has after some months, and one long one, for measuring speed.
if (process.env.SEED_HEAVY && !again) {
  for (let i = 0; i < 300; i++) say(chat(`Older chat ${i}`).id, "Done.");
  ids.long = chat("Long chat").id;
  for (let i = 0; i < 160; i++) {
    core.replyToThread(ids.long, { authorType: "owner", authorId: "owner", authorName: "Owner", content: `Question ${i}: how does part ${i} work?` });
    say(ids.long, `Part ${i} works like this:\n\n\`\`\`ts\nexport function part${i}(input: string) {\n  return input.split("").reverse().join("");\n}\n\`\`\`\n\n| Step | Result |\n| --- | --- |\n| ${i} | fine |\n\nThat is **all** for part ${i}.`);
  }
  for (const t of core.listThreads?.({ limit: 500 })?.items ?? []) if (/^Older/.test(t.title)) core.markThreadRead?.(t.id);
  await Bun.write(saved, JSON.stringify(ids));
}

// Changes the test driver asks for while Ardia is running.
Bun.serve({
  hostname: "127.0.0.1", port: Number(process.env.SEED_CONTROL_PORT),
  async fetch(req) {
    const { op, id, text, event } = await req.json() as { op: string; id?: string; text?: string; event?: any };
    if (op === "ids") return Response.json(ids);
    if (op === "chat") return Response.json({ id: chat(text!).id });
    if (op === "say") say(id!, text!);
    else if (op === "asked") core.replyToThread(id!, { authorType: "owner", authorId: "owner", authorName: "Owner", content: text! });
    else if (op === "failed") core.updateRunStatus(id!, "failed", { error: text! });
    else if (op === "busy") return Response.json(busy());
    else if (op === "event") daemon.hub.publish(event);
    else if (op === "title") core.retitleThread(id!, text!);
    else if (op === "wait") wait(id!);
    else if (op === "run") return Response.json({ id: core.startRun({ agentId: agent, threadId: id!, status: "running" }).id });
    else if (op === "done") core.updateRunStatus(id ?? run!.id, "completed");
    else return new Response("unknown op", { status: 400 });
    return Response.json({ ok: true });
  },
});
console.log("ready", daemon.url);
process.on("SIGTERM", async () => { await daemon.stop(); process.exit(0); });
