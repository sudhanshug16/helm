import { afterAll, expect, test } from "bun:test";
import { commitImportedHistory } from "../../../core/src/__tests__/imported-history";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const started: TestDaemon[] = [];
afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  cleanupDirs();
});

test("a pod that joins gets the history imported on another pod, readable through its own methods", async () => {
  const a = await startDaemon({ config: { podName: "one" } });
  const b = await startDaemon({ config: { podName: "two" }, oldMemorySettleMs: 20 });
  started.push(a, b);
  commitImportedHistory(a.daemon.core);

  await b.rpc("mesh.add_peer", { url: a.url });
  const tasks = (await b.rpc("tasks.list", { status: ["shipped", "working"] })).items as { key: string; title: string }[];
  expect(tasks).toContainEqual(expect.objectContaining({ key: "T-1", title: "Fix login redirect" }));
  expect((await b.rpc("skills.get", { slug: "deploys" })).skill.body).toContain("Always run migrations first");
  const found = async () => ((await b.rpc("memory.matters.search", { query: "Fridays deploy" })).matters as { summary: string }[]).map((m) => m.summary);
  await until(async () => (await found()).length > 0);
  expect(await found()).toContain("rule:safety: Never deploy on Fridays");
  expect((await b.rpc("memory.matters.list", {})).items.map((m: { title: string }) => m.title)).toEqual(expect.arrayContaining(["operating-rules", "long-term-memory"]));
});
