import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AppDoc,
  type ComponentId,
  type PageId,
  type QueryId,
  canonicalAppDoc,
  canonicalAppJson,
  createBlankApp,
  hashAppDoc,
  newStudioId,
  prettyCanonicalJson,
} from "@helm/protocol";
import { appRepoPath, ensureHookedBareRepo, gitRun, readRefOidFast } from "../apps-git";
import { createHubServer, type HubServer } from "../server";
import { createUser } from "./helpers";

const dirs: string[] = [];
const hubs: HubServer[] = [];

afterEach(async () => {
  while (hubs.length > 0) await hubs.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function buildBenchmarkAppDoc(appIndex: number, release: number): AppDoc {
  const doc = createBlankApp({
    name: `Laundry App ${appIndex}`,
    description: `Operational app #${appIndex} (release ${release}) for orders, customers, drivers, and orientations.`,
  });
  const pg = doc.homePageId as PageId;
  doc.connections = {
    laundry: { name: "Laundry Ops", url: "https://laundry.example.test/mcp", why: "Reads orders and drivers." },
  };
  const qid = newStudioId("query") as QueryId;
  doc.queries[qid] = { kind: "list", pageId: pg, connection: "laundry", resource: "orders", pageSize: 25 };
  const tbl = newStudioId("component") as ComponentId;
  doc.components[tbl] = {
    type: "table",
    title: `Orders r${release}`,
    query: qid,
    columns: [
      { id: "col_0001", field: "id", label: "Order" },
      { id: "col_0002", field: "customer_name", label: "Customer" },
      { id: "col_0003", field: "driver_name", label: "Driver" },
      { id: "col_0004", field: "status", label: `Status r${release}` },
    ],
    emptyText: "No orders to show.",
  };
  doc.pages[pg]!.components.push(tbl);
  return canonicalAppDoc(doc);
}

/**
 * Write 50 real git commits + 50 real tags `r1..r50` into one bare repo in a single
 * `git fast-import` stream, and return the commit SHAs + docs so SQLite can index all 50.
 */
function seedAppRepoWith50Releases(
  repoPath: string,
  appIndex: number,
  releasesPerApp: number,
): { release: number; docJson: string; hash: string; words: string }[] {
  ensureHookedBareRepo(repoPath);
  const chunks: Buffer[] = [];
  const meta: { release: number; docJson: string; hash: string; words: string }[] = [];
  const baseTs = 1767225600 + appIndex * 100;

  for (let r = 1; r <= releasesPerApp; r++) {
    const doc = buildBenchmarkAppDoc(appIndex, r);
    const docJson = canonicalAppJson(doc);
    const hash = hashAppDoc(doc);
    const words = `Release ${r} for Laundry App ${appIndex}`;
    meta.push({ release: r, docJson, hash, words });

    const appJsonBytes = Buffer.from(prettyCanonicalJson(doc), "utf8");
    const msgBytes = Buffer.from(`Release ${r}: ${words}\n\nHelm-Release: ${r}\nHelm-Words: ${words}\n`, "utf8");
    const ts = baseTs + r;

    chunks.push(Buffer.from(`commit refs/heads/main\nmark :${r}\n`, "utf8"));
    chunks.push(Buffer.from(`author Ops <ops@laundry.test> ${ts} +0000\n`, "utf8"));
    chunks.push(Buffer.from(`committer Ops <ops@laundry.test> ${ts} +0000\n`, "utf8"));
    chunks.push(Buffer.from(`data ${msgBytes.byteLength}\n`, "utf8"));
    chunks.push(msgBytes);
    chunks.push(Buffer.from("\n", "utf8"));
    if (r > 1) chunks.push(Buffer.from(`from :${r - 1}\n`, "utf8"));
    chunks.push(Buffer.from(`M 100644 inline app.json\ndata ${appJsonBytes.byteLength}\n`, "utf8"));
    chunks.push(appJsonBytes);
    chunks.push(Buffer.from(`\nreset refs/tags/r${r}\nfrom :${r}\n`, "utf8"));
  }
  chunks.push(Buffer.from("done\n", "utf8"));
  gitRun(repoPath, ["fast-import", "--quiet", "--done"], { input: Buffer.concat(chunks) });
  return meta;
}

describe("Scale & memory benchmark: 200 apps × 50 releases (= 10,000 releases) on a small 2 GB machine", () => {
  test(
    "stays well under 2 GB RAM and serves fast startup, catalogue, release history, and 20 concurrent ETag readers",
    async () => {
      const APP_COUNT = 200;
      const RELEASES_PER_APP = 50;
      Bun.gc(true);
      const baseMem = process.memoryUsage();
      const dir = mkdtempSync(join(tmpdir(), "helm-hub-scale-"));
      dirs.push(dir);

      const hub1 = createHubServer({ dataDir: dir, adminKey: "hka_scale_admin_key_1234567890", log: () => {} });
      hubs.push(hub1);
      const people = await Promise.all(
        Array.from({ length: 20 }, (_, i) => createUser(hub1, `worker${i + 1}@laundry.test`, { name: `Worker ${i + 1}`, role: "person" })),
      );

      const seedStart = performance.now();
      for (let i = 1; i <= APP_COUNT; i++) {
        const appId = `laundry-app-${String(i).padStart(3, "0")}`;
        const repoPath = appRepoPath(hub1.ctx, appId);
        const rels = seedAppRepoWith50Releases(repoPath, i, RELEASES_PER_APP);

        // Read all 50 tag OIDs in one call per repo.
        const tagOut = gitRun(repoPath, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/tags"]).stdout;
        const oidByRelease = new Map<number, string>();
        for (const line of tagOut.split("\n")) {
          const sp = line.indexOf(" ");
          if (sp <= 0) continue;
          const m = /^r(\d+)$/.exec(line.slice(0, sp));
          if (m?.[1]) oidByRelease.set(Number.parseInt(m[1], 10), line.slice(sp + 1).trim());
        }

        const latest = rels.at(-1)!;
        const latestCommit = readRefOidFast(repoPath, "refs/heads/main")!;
        const at = new Date(1767225600_000 + i * 1000).toISOString();

        hub1.store.raw.transaction(() => {
          hub1.store.upsertHubApp({
            id: appId,
            name: `Laundry App ${i}`,
            about: `Ops tool #${i}`,
            icon: "",
            ownerId: null,
            ownerName: "Ops",
            audience: "everybody",
            state: "live",
            recalled: false,
            stateReason: "",
            release: RELEASES_PER_APP,
            latestCommit,
            latestHash: latest.hash,
            at,
          });
          for (const rel of rels) {
            hub1.store.insertHubAppRelease({
              appId,
              number: rel.release,
              commitSha: oidByRelease.get(rel.release)!,
              hash: rel.hash,
              words: rel.words,
              authorId: null,
              authorName: "Ops",
              approvedBy: "admin@laundry.test",
              docJson: rel.docJson,
              at,
            });
          }
        })();
      }
      const seedMs = performance.now() - seedStart;

      // Close and restart Hub to measure cold startup reconciliation across 200 bare repos + 10,000 indexed releases!
      await hub1.close();
      hubs.pop();

      const bootStart = performance.now();
      const hub2 = createHubServer({ dataDir: dir, adminKey: "hka_scale_admin_key_1234567890", log: () => {} });
      hubs.push(hub2);
      const bootMs = performance.now() - bootStart;

      // Verify exact counts in SQLite.
      const appCountRow = hub2.store.raw.query("SELECT COUNT(*) AS c FROM hub_apps").get() as { c: number };
      const relCountRow = hub2.store.raw.query("SELECT COUNT(*) AS c FROM hub_releases").get() as { c: number };
      expect(appCountRow.c).toBe(APP_COUNT);
      expect(relCountRow.c).toBe(APP_COUNT * RELEASES_PER_APP);

      // Measure 20 concurrent people fetching catalogue (cold 200 + warm 304) and release 50 (cold 200 + warm 304).
      const catColdStart = performance.now();
      const catCold = await Promise.all(
        people.map((p) => hub2.fetch(new Request("http://hub.test/api/apps", { headers: { authorization: `Bearer ${p.key}` } }))),
      );
      const catColdMs = performance.now() - catColdStart;
      expect(catCold.every((r) => r.status === 200)).toBe(true);
      const catEtags = catCold.map((r) => r.headers.get("etag")!);

      const catWarmStart = performance.now();
      const catWarm = await Promise.all(
        people.map((p, idx) =>
          hub2.fetch(new Request("http://hub.test/api/apps", { headers: { authorization: `Bearer ${p.key}`, "if-none-match": catEtags[idx]! } })),
        ),
      );
      const catWarmMs = performance.now() - catWarmStart;
      expect(catWarm.every((r) => r.status === 304)).toBe(true);

      const relListStart = performance.now();
      const relListRes = await hub2.fetch(
        new Request("http://hub.test/api/apps/laundry-app-100/releases?limit=50", {
          headers: { authorization: `Bearer ${people[0]!.key}` },
        }),
      );
      const relListMs = performance.now() - relListStart;
      expect(relListRes.status).toBe(200);
      expect(((await relListRes.json()) as { releases: unknown[] }).releases.length).toBe(50);

      const relColdStart = performance.now();
      const relCold = await Promise.all(
        people.map((p) =>
          hub2.fetch(new Request("http://hub.test/api/apps/laundry-app-200/releases/50", { headers: { authorization: `Bearer ${p.key}` } })),
        ),
      );
      const relColdMs = performance.now() - relColdStart;
      expect(relCold.every((r) => r.status === 200)).toBe(true);
      const relEtags = relCold.map((r) => r.headers.get("etag")!);

      const relWarmStart = performance.now();
      const relWarm = await Promise.all(
        people.map((p, idx) =>
          hub2.fetch(
            new Request("http://hub.test/api/apps/laundry-app-200/releases/50", {
              headers: { authorization: `Bearer ${p.key}`, "if-none-match": relEtags[idx]! },
            }),
          ),
        ),
      );
      const relWarmMs = performance.now() - relWarmStart;
      expect(relWarm.every((r) => r.status === 304)).toBe(true);

      const mem = process.memoryUsage();
      const rssMb = Math.round((mem.rss / (1024 * 1024)) * 10) / 10;
      const rssDeltaMb = Math.round((Math.max(0, mem.rss - baseMem.rss) / (1024 * 1024)) * 10) / 10;
      const heapMb = Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10;
      const heapDeltaMb = Math.round((Math.max(0, mem.heapUsed - baseMem.heapUsed) / (1024 * 1024)) * 10) / 10;

      console.info(
        `[scale 200x50] seed=${Math.round(seedMs)}ms boot=${bootMs.toFixed(1)}ms ` +
          `cat200x20=${catColdMs.toFixed(1)}ms cat304x20=${catWarmMs.toFixed(1)}ms ` +
          `relList50=${relListMs.toFixed(1)}ms rel200x20=${relColdMs.toFixed(1)}ms rel304x20=${relWarmMs.toFixed(1)}ms ` +
          `rss=${rssMb}MB (+${rssDeltaMb}MB) heap=${heapMb}MB (+${heapDeltaMb}MB)`,
      );

      // Guardrails for a 2 GB small machine: measure Hub's own RSS/heap growth (so prior
      // test files sharing a `bun test --isolate` process do not skew the Hub measurement),
      // while also keeping total process RSS well below 2 GB.
      expect(rssDeltaMb).toBeLessThan(300);
      expect(heapDeltaMb).toBeLessThan(150);
      expect(rssMb).toBeLessThan(1500);
      expect(bootMs).toBeLessThan(2000);
      expect(catWarmMs).toBeLessThan(1000);
      expect(relWarmMs).toBeLessThan(1000);
    },
    60_000,
  );
});
