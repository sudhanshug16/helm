import { afterAll, expect, test } from "bun:test";
import { commitImportedHistory } from "../../../core/src/__tests__/imported-history";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const started: TestDaemon[] = [];
afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  cleanupDirs();
});

test("a pod that joins gets the history imported on another pod, readable through its own methods", async () => {
  const a = await startDaemon({ config: { podName: "one" } });
  const b = await startDaemon({ config: { podName: "two" } });
  started.push(a, b);
  commitImportedHistory(a.daemon.core);

  await b.rpc("mesh.add_peer", { url: a.url });
  const tasks = (await b.rpc("tasks.list", { status: ["shipped", "working"] })).items as { key: string; title: string }[];
  expect(tasks).toContainEqual(expect.objectContaining({ key: "T-1", title: "Fix login redirect" }));
  const blocks = (await b.rpc("memory.blocks.list", {})).blocks as { label: string }[];
  expect(blocks.map((x) => x.label)).toEqual(expect.arrayContaining(["operating-rules", "long-term-memory"]));
  expect((await b.rpc("skills.get", { slug: "deploys" })).skill.body).toContain("Always run migrations first");
  const hits = (await b.rpc("memory.search", { query: "Fridays deploy" })).hits as { fact: { object: string } }[];
  expect(hits.some((h) => h.fact.object === "Never deploy on Fridays")).toBe(true);
});
