import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "../core";
import { oldEpisode } from "./old-memory";
import type { SyncCursor } from "../oplog/sync";

const CAP = 20_000;
const open: HelmCore[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const c of open.splice(0)) c.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function newCore(path = ":memory:") {
  const core = new HelmCore({ path });
  open.push(core);
  return core;
}
const note = (core: HelmCore, content: string) => oldEpisode(core, content);

/** One pod holding interleaved ops of three pods: mostly small, some near the cap, some far above it. */
function mixedLog() {
  const pods = [newCore(), newCore(), newCore()];
  let n = 0;
  for (let round = 0; round < 6; round++) {
    for (const pod of pods) {
      for (let i = 0; i < 12; i++, n++) note(pod, `${n} ${"x".repeat(n % 31 === 0 ? CAP * 3 : n % 7 === 0 ? CAP * 0.6 : 20)}`);
    }
    pods[round % 3]!.pullFrom(pods[(round + 1) % 3]!);
  }
  pods[0]!.pullFrom(pods[1]!);
  pods[0]!.pullFrom(pods[2]!);
  return pods[0]!;
}

/** Follow `more` like a puller does. */
function drain(core: HelmCore, cursor: SyncCursor, limit: number, maxBytes?: number) {
  const pages = [];
  const seen = { ...cursor };
  for (;;) {
    const page = core.exportOpsPage(seen, limit, maxBytes);
    pages.push(page);
    if (page.more && !page.ops.length) throw new Error("an empty page would be requested forever");
    for (const op of page.ops) seen[op.podId] = op.seq;
    if (!page.more) return pages;
  }
}

describe("byte-capped op pages", () => {
  test("a whole sync returns the same ops in the same order as an uncapped export, for any cursor", () => {
    const core = mixedLog();
    const full = core.getSyncCursor();
    const [first, second, third] = Object.keys(full) as [string, string, string];
    const cursors: SyncCursor[] = [
      {},
      { [first]: 5 },
      { [first]: full[first]!, [second]: 3 },
      { [first]: 7, [second]: 30, [third]: 1 },
      { pod_never_seen: 9 },
      { [first]: -4, [second]: 1.5, [third]: Number.NaN },
      { [first]: full[first]! + 100 },
      { [first]: "8" as unknown as number, [second]: null as unknown as number },
      full,
    ];
    for (const cursor of cursors) {
      const expected = core.exportOpsSince(cursor, 100_000);
      const pages = drain(core, cursor, 40, CAP);
      expect(pages.flatMap((p) => p.ops)).toEqual(expected);
      let left = expected.length;
      for (const page of pages) {
        expect(page.totalAvailable).toBe(left);
        left -= page.ops.length;
        expect(page.remaining).toBe(left);
        expect(page.more).toBe(left > 0);
      }
    }
  });

  test("a short page is not the last page: only `more` ends a sync", () => {
    const core = mixedLog();
    const pages = drain(core, {}, 40, CAP);
    expect(pages.slice(0, -1).some((p) => p.ops.length < 40)).toBe(true);
    expect(pages.length).toBeGreaterThan(drain(core, {}, 40).length);
  });

  test("pages stay near the cap, and an op above it travels alone", () => {
    const core = mixedLog();
    const pages = drain(core, {}, 40, CAP);
    const size = (ops: unknown[]) => JSON.stringify(ops).length;
    for (const { ops } of pages) if (ops.length > 1) expect(size(ops)).toBeLessThan(CAP * 1.15);
    expect(pages.some((p) => p.ops.length === 1 && size(p.ops) > CAP * 2)).toBe(true);
  });

  test("the cap counts UTF-8 bytes, not characters", () => {
    const core = newCore();
    for (let i = 0; i < 20; i++) note(core, "ह".repeat(1000));
    for (const { ops } of drain(core, {}, 500, CAP)) expect(Buffer.byteLength(JSON.stringify(ops))).toBeLessThan(CAP * 1.15);
  });

  test("rows past the cap are not loaded, and the half-read query does not block checkpoints", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-pages-"));
    dirs.push(dir);
    const core = newCore(join(dir, "helm.db"));
    for (let i = 0; i < 50; i++) note(core, "x".repeat(CAP));
    let loaded = 0;
    const scan = core.db.scan.bind(core.db);
    core.db.scan = ((sql: string, params: never[], visit: (row: unknown) => boolean) => scan(sql, params, (row) => (loaded++, visit(row)))) as typeof core.db.scan;
    const page = core.exportOpsPage({}, 500, CAP);
    expect(page.more).toBe(true);
    expect(loaded).toBe(page.ops.length + 1);
    expect(core.db.get<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)")).toMatchObject({ busy: 0, log: 0 });
  });
});
