import { HelmCore } from "../../packages/core/src/index.ts";

const mode = process.argv[2] ?? "seed";
const dbPath = process.argv[3];
if (!dbPath) {
  console.error("usage: seed_helm_db.ts <seed|verify> <dbPath>");
  process.exit(2);
}

const core = new HelmCore({ path: dbPath, podId: "pod_01EXP2TEST0000000000000001", seedDefaults: true });

if (mode === "seed") {
  const thread = core.threads.create({ title: "Blood Exp2 Thread", kind: "side_chat" });
  const msg = core.threads.reply(thread.id, {
    authorType: "owner",
    authorId: "owner",
    content: "Hello from TypeScript HelmCore with searchable zebra_flamingo keyword",
  });
  const matter = core.matters.create({
    title: "Blood Rewrite Matter",
    summary: "Testing FTS5 bm25 compatibility with bsqlite and libsqlite3",
    evidence: {
      sourceKind: "explicit_remember",
      body: "Testing FTS5 bm25 compatibility with bsqlite and libsqlite3",
    },
  });
  const task = core.tasks.create({
    title: "Verify SQLite interop",
    description: "Read and write schema v26 from Blood",
  });
  console.log(JSON.stringify({
    schemaVersion: core.db.schemaVersion,
    journalMode: core.db.get<{ journal_mode: string }>("PRAGMA journal_mode")?.journal_mode,
    threadId: thread.id,
    msgId: msg.id,
    matterId: matter.id,
    taskId: task.id,
  }));
} else if (mode === "verify") {
  const { items: threads } = core.threads.list({});
  const bloodThreads = threads.filter((t) => t.title.includes("From Blood"));
  const matters = await core.matters.search({ query: "zebra_blood_fts_probe" });
  const msgHits = core.threads.search({ query: "zebra_flamingo" });
  const bloodMsgs = bloodThreads.flatMap((t) => core.threads.transcript(t.id));
  console.log(JSON.stringify({
    schemaVersion: core.db.schemaVersion,
    totalThreads: threads.length,
    bloodThreads: bloodThreads.map((t) => ({ id: t.id, title: t.title })),
    bloodMsgs: bloodMsgs.map((m) => ({ id: m.id, content: m.content })),
    tsThreadSearchHits: msgHits.length,
    tsMattersSearchHits: matters.length,
    tsMattersTitles: matters.map((m) => m.title),
  }));
}
core.close();
