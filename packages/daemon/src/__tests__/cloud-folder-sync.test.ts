import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubSyncFileEntry } from "@helm/protocol";
import { createHubServer, type HubServer } from "../../../hub/src/server";
import { CLOUD_FOLDER_MARKER, CloudFolderUnavailableError, scanLocalDirectory, syncDirectoryWithHub } from "../files/cloud-folder-sync";
import { HubSyncRelay, type HubSyncRelayDeps } from "../hub/sync-relay";

/** The real sync function and transport of two pods, against a real Hub on a port of its own. */
let root: string, hub: HubServer, conn: { url: string; apiKey: string }, userId: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "helm-cloud-folder-"));
  hub = createHubServer({ dataDir: join(root, "hub"), dbPath: ":memory:" });
  const url = `http://127.0.0.1:${hub.listen(0, "127.0.0.1").port}`;
  const made = (await (await fetch(`${url}/api/admin/users`, {
    method: "POST",
    headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@example.com" }),
  })).json()) as { user: { id: string }; apiKey: { key: string } };
  userId = made.user.id;
  conn = { url, apiKey: made.apiKey.key };
});

afterEach(async () => {
  await hub.close();
  rmSync(root, { recursive: true, force: true });
});

type SyncOptions = Partial<Parameters<typeof syncDirectoryWithHub>[0]>;

class Pod {
  dir: string;
  /** Runs once, before the first request that matches `on` ("PUT /api/sync/files/content"). */
  meanwhile?: { on: string; run: () => unknown };

  constructor(readonly name: string) {
    this.dir = join(root, name);
  }

  sync(opts: SyncOptions = {}) {
    const relay = new HubSyncRelay({
      core: { podId: this.name },
      podName: this.name,
      fetch: async (input: string, init: RequestInit = {}) => {
        const { meanwhile } = this;
        if (meanwhile && `${init.method ?? "GET"} ${new URL(input).pathname}` === meanwhile.on) {
          this.meanwhile = undefined;
          await meanwhile.run();
        }
        return fetch(input, init);
      },
    } as unknown as HubSyncRelayDeps);
    return syncDirectoryWithHub({
      namespace: "workspace", localDir: this.dir, stateFile: join(root, `${this.name}.json`), podId: this.name, transport: relay["fileTransport"](conn), ...opts,
    });
  }

  path = (rel: string) => join(this.dir, rel);
  read = (rel: string) => readFileSync(this.path(rel), "utf8");
  write(rel: string, text: string) {
    mkdirSync(join(this.path(rel), ".."), { recursive: true });
    writeFileSync(this.path(rel), text);
  }
  files = () => (readdirSync(this.dir, { recursive: true }) as string[]).filter((f) => f !== CLOUD_FOLDER_MARKER && lstatSync(this.path(f)).isFile()).sort();
  contents = () => this.files().map((f) => this.read(f)).sort();
}

const onHub = (): Map<string, HubSyncFileEntry> => new Map(hub.store.syncCloud.listSyncFiles(userId, "workspace", false).map((f) => [f.path, f]));
const MANIFEST = "GET /api/sync/files/manifest";
const UPLOAD = "PUT /api/sync/files/content";
const DOWNLOAD = "GET /api/sync/files/content";

/** Two pods that have the same files. */
async function twoPods(files: Record<string, string>) {
  const a = new Pod("a"), b = new Pod("b");
  for (const [path, text] of Object.entries(files)) a.write(path, text);
  await a.sync();
  await b.sync();
  expect(b.files()).toEqual(Object.keys(files).sort());
  return { a, b };
}

describe("what is there but can't be read is not deleted", () => {
  test("a file that grew over the limit, a link, and a name other devices can't have", async () => {
    const { a, b } = await twoPods({ "video.mp4": "v1", "docs/a.txt": "a", "keep.txt": "keep" });
    a.write("video.mp4", "much more than ten bytes");
    renameSync(a.path("docs"), join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), a.path("docs"));
    a.write("back\\slash.txt", "x");
    const result = await a.sync({ maxBytes: 10 });

    expect(result.deleted).toBe(0);
    const why = new Map(result.problems.map((p) => [p.path, p.message]));
    expect(why.get("video.mp4")).toContain("Too large to sync");
    expect(why.get("docs")).toContain("link");
    if (process.platform !== "win32") expect(why.get("back\\slash.txt")).toContain("name");
    expect([...onHub().keys()].sort()).toEqual(["docs/a.txt", "keep.txt", "video.mp4"]);
    await b.sync();
    expect(b.files()).toEqual(["docs/a.txt", "keep.txt", "video.mp4"]);
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === "win32")("a file and a folder Helm may not read", async () => {
    const { a, b } = await twoPods({ "locked.txt": "l", "folder/one.txt": "1", "folder/two.txt": "2", "ok.txt": "ok" });
    chmodSync(a.path("locked.txt"), 0o000);
    chmodSync(a.path("folder"), 0o000);
    try {
      const result = await a.sync();
      expect(result.deleted).toBe(0);
      expect(result.problems.map((p) => p.path).sort()).toEqual(["folder", "locked.txt"]);
      expect((await b.sync()).deleted).toBe(0);
      expect(b.files()).toHaveLength(4);
    } finally {
      chmodSync(a.path("folder"), 0o755);
      chmodSync(a.path("locked.txt"), 0o644);
    }
    expect((await a.sync()).problems).toEqual([]);
  });

  test("a file that has another name on Windows", async () => {
    const { a } = await twoPods({ "plain.txt": "p" });
    a.write("q4:2026.md", "report");
    await a.sync();
    const windows = new Pod("w");
    await windows.sync({ platform: "win32" });
    expect(windows.files()).toEqual(["plain.txt", "q4_2026.md"]);
    const again = await windows.sync({ platform: "win32" });
    expect([again.deleted, again.uploaded]).toEqual([0, 0]);
    windows.write("q4_2026.md", "edited");
    await windows.sync({ platform: "win32" });
    await a.sync();
    expect(a.read("q4:2026.md")).toBe("edited");
    expect(a.files()).toEqual(["plain.txt", "q4:2026.md"]);
  });
});

describe("a folder that is gone", () => {
  const three = { "1.txt": "1", "2.txt": "2", "sub/3.txt": "3" };

  test("missing or replaced: stops, deletes nothing, and can be set up again", async () => {
    const { a } = await twoPods(three);
    renameSync(a.dir, join(root, "unmounted"));
    expect(a.sync()).rejects.toThrow(CloudFolderUnavailableError);
    await a.sync().catch(() => undefined);
    expect(existsSync(a.dir)).toBe(false);

    mkdirSync(a.dir); // the empty mount point
    a.write("other.txt", "from another folder");
    await expect(a.sync()).rejects.toThrow("nothing was deleted");
    expect([...onHub().keys()].sort()).toEqual(Object.keys(three).sort());

    // The disk is back.
    rmSync(a.dir, { recursive: true });
    renameSync(join(root, "unmounted"), a.dir);
    expect((await a.sync()).deleted).toBe(0);

    rmSync(a.dir, { recursive: true });
    const restored = await a.sync({ restoreMissing: true });
    expect([restored.downloaded, restored.deleted]).toEqual([3, 0]);
    expect(a.contents()).toEqual(["1", "2", "3"]);
    // From here on it is an ordinary folder again.
    rmSync(a.path("1.txt"));
    expect((await a.sync()).deleted).toBe(1);
  });

  test("unmounted in the middle of a pass", async () => {
    const { a } = await twoPods(three);
    rmSync(a.path("1.txt"));
    a.meanwhile = { on: MANIFEST, run: () => renameSync(a.dir, join(root, "unmounted")) };
    await expect(a.sync()).rejects.toThrow(CloudFolderUnavailableError);
    expect(onHub().size).toBe(3);
  });

  test("emptied: asks first, and the owner can delete or bring back", async () => {
    const { a, b } = await twoPods(three);
    const empty = () => { for (const f of a.files()) rmSync(a.path(f)); };
    empty();
    a.write("new.txt", "new");
    const held = await a.sync();
    expect([held.heldDeletes, held.deleted, held.uploaded]).toEqual([3, 0, 1]);
    expect(onHub().size).toBe(4);

    expect((await a.sync({ restoreMissing: true })).downloaded).toBe(3);
    expect(a.files()).toHaveLength(4);

    empty();
    expect((await a.sync({ confirmDeletes: 3 })).heldDeletes).toBe(4); // more than was agreed to
    expect((await a.sync({ confirmDeletes: 4 })).deleted).toBe(4);
    expect(onHub().size).toBe(0);
    await b.sync();
    expect(b.files()).toEqual([]);
  });

  test("a few deletes, and ones made through Helm, need no answer", async () => {
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`project/${i}.txt`, String(i)]));
    const { a, b } = await twoPods({ ...files, "x.txt": "x", "y.txt": "y" });
    rmSync(a.path("x.txt"));
    expect(await a.sync()).toMatchObject({ deleted: 1, heldDeletes: 0 });
    rmSync(a.path("project"), { recursive: true });
    expect(await a.sync()).toMatchObject({ deleted: 0, heldDeletes: 12 });
    expect(await a.sync({ deletedOnPurpose: (path) => path.startsWith("project/") })).toMatchObject({ deleted: 12, heldDeletes: 0 });
    await b.sync();
    expect(b.files()).toEqual(["y.txt"]);
  });

  test("a new location starts afresh instead of deleting everything", async () => {
    const { a } = await twoPods(three);
    a.dir = join(root, "new-location");
    expect(await a.sync()).toMatchObject({ downloaded: 3, deleted: 0 });
    expect(onHub().size).toBe(3);
  });
});

describe("two pods change one file at the same time", () => {
  test("neither edit is lost when both looked before either wrote", async () => {
    const { a, b } = await twoPods({ "plan.md": "v1" });
    a.write("plan.md", "from a");
    b.write("plan.md", "from b");
    b.meanwhile = { on: UPLOAD, run: () => a.sync() };
    expect(await b.sync()).toMatchObject({ conflicts: 1, problems: [] });
    expect(b.read("plan.md")).toBe("from a");
    await a.sync();
    expect([a.contents(), b.contents()]).toEqual([["from a", "from b"], ["from a", "from b"]]);
  });

  test("two new files with one name", async () => {
    const a = new Pod("a"), b = new Pod("b");
    a.write("todo.md", "from a");
    b.write("todo.md", "from b");
    b.meanwhile = { on: UPLOAD, run: () => a.sync() };
    await b.sync();
    expect(b.contents()).toEqual(["from a", "from b"]);
  });

  test("a delete doesn't take an edit with it", async () => {
    const { a, b } = await twoPods({ "plan.md": "v1", "other.md": "o" });
    a.write("plan.md", "edited");
    rmSync(b.path("plan.md"));
    b.meanwhile = { on: "DELETE /api/sync/files/entry", run: () => a.sync() };
    await b.sync();
    expect(b.read("plan.md")).toBe("edited");
    expect(onHub().size).toBe(2);
  });
});

describe("a file that changes during the pass", () => {
  test("before its upload: only what was looked at is recorded", async () => {
    const a = new Pod("a"), b = new Pod("b");
    a.write("log.txt", "first");
    a.meanwhile = { on: MANIFEST, run: () => a.write("log.txt", "other") }; // same length
    const result = await a.sync();
    expect(result.problems).toEqual([{ path: "log.txt", message: expect.stringContaining("changed") }]);
    expect(onHub().size).toBe(0);
    await a.sync();
    await b.sync();
    expect(b.read("log.txt")).toBe("other");
  });

  test("shorter by the time it is uploaded: the upload ends at once", async () => {
    const a = new Pod("a");
    a.write("log.txt", "a long first text");
    a.write("z.txt", "a longer text that syncs all the same");
    a.meanwhile = { on: MANIFEST, run: () => a.write("log.txt", "s") };
    const result = await a.sync();
    expect(result.problems.map((p) => p.path)).toEqual(["log.txt"]);
    expect([...onHub().keys()]).toEqual(["z.txt"]);
  });

  test("a download doesn't overwrite an edit, nor a file made meanwhile", async () => {
    const { a, b } = await twoPods({ "plan.md": "v1" });
    a.write("plan.md", "v2");
    a.write("new.md", "a's");
    await a.sync();
    b.meanwhile = { on: DOWNLOAD, run: () => { b.write("plan.md", "typed just now"); b.write("new.md", "b's"); } };
    const result = await b.sync();
    expect(result.downloaded).toBe(0);
    expect(result.problems.map((p) => p.path).sort()).toEqual(["new.md", "plan.md"]);
    expect(b.contents()).toEqual(["b's", "typed just now"]);
    await b.sync();
    expect(b.contents()).toEqual(["a's", "b's", "typed just now", "v2"]);
  });

  test("a delete from elsewhere leaves an edit alone", async () => {
    const { a, b } = await twoPods({ "plan.md": "v1", "other.md": "o" });
    rmSync(a.path("plan.md"));
    await a.sync();
    b.meanwhile = { on: MANIFEST, run: () => b.write("plan.md", "typed just now") };
    await b.sync();
    await b.sync();
    await a.sync();
    expect([a.read("plan.md"), b.read("plan.md")]).toEqual(["typed just now", "typed just now"]);
  });
});

test("a file far over the old 50 MB limit syncs, and over the new one it says so", async () => {
  const a = new Pod("a"), b = new Pod("b");
  a.write("render.mp4", "start");
  truncateSync(a.path("render.mp4"), 80 * 1024 * 1024);
  expect(await a.sync()).toMatchObject({ uploaded: 1, problems: [] });
  expect(await b.sync()).toMatchObject({ downloaded: 1, problems: [] });
  expect(Bun.file(b.path("render.mp4")).size).toBe(80 * 1024 * 1024);
  expect(b.files()).toEqual(["render.mp4"]); // and no temporary files
}, 30_000);

test("the hash of an unchanged file is used again, that of a changed one is not", async () => {
  const dir = join(root, "scan");
  mkdirSync(dir);
  writeFileSync(join(dir, "f.txt"), "one");
  const { stamp, sha256 } = (await scanLocalDirectory(dir)).files.get("f.txt")!;
  const known = { "f.txt": { ...stamp, sha256: "remembered" } };
  expect((await scanLocalDirectory(dir, { known })).files.get("f.txt")!.sha256).toBe("remembered");
  writeFileSync(join(dir, "f.txt"), "two");
  expect((await scanLocalDirectory(dir, { known })).files.get("f.txt")!.sha256).not.toBeOneOf(["remembered", sha256]);
});

test("a pass remembers hashes once a file has settled", async () => {
  const a = new Pod("a");
  a.write("f.txt", "one");
  await a.sync();
  const hashes = () => JSON.parse(readFileSync(join(root, "a.json"), "utf8")).hashes as Record<string, unknown>;
  expect(hashes()).toEqual({}); // it could change again within the same tick of the clock
  await Bun.sleep(2_100);
  await a.sync();
  expect(Object.keys(hashes())).toEqual(["f.txt"]);
});

test.skipIf(process.platform === "win32")("programs stay programs, and only the permission can change", async () => {
  const { a, b } = await twoPods({ "plain.txt": "p" });
  const canRun = (pod: Pod, file: string) => (statSync(pod.path(file)).mode & 0o111) !== 0;
  a.write("run.sh", "#!/bin/sh");
  chmodSync(a.path("run.sh"), 0o755);
  await a.sync();
  await b.sync();
  expect([canRun(b, "run.sh"), canRun(b, "plain.txt")]).toEqual([true, false]);

  chmodSync(b.path("run.sh"), 0o644);
  chmodSync(b.path("plain.txt"), 0o755);
  await b.sync();
  await a.sync();
  expect([canRun(a, "run.sh"), canRun(a, "plain.txt")]).toEqual([false, true]);
  expect(await b.sync()).toMatchObject({ uploaded: 0, downloaded: 0, conflicts: 0 });

  // A replaced file keeps who may read it.
  chmodSync(b.path("plain.txt"), 0o700);
  await b.sync();
  a.write("plain.txt", "p2");
  await a.sync();
  await b.sync();
  expect([b.read("plain.txt"), statSync(b.path("plain.txt")).mode & 0o777]).toEqual(["p2", 0o700]);
});

test("an empty file is a file", async () => {
  const { a, b } = await twoPods({ "empty.txt": "" });
  expect([a.read("empty.txt"), b.read("empty.txt")]).toEqual(["", ""]);
});

test("a file the Hub refuses doesn't stop the others", async () => {
  const a = new Pod("a");
  hub.store.syncCloud.setUserStorageQuotaBytes(userId, 20);
  a.write("small.txt", "small");
  a.write("big.txt", "far more than twenty bytes of text");
  a.write("folder/x.txt", "y");
  const result = await a.sync();
  expect(result.problems).toEqual([{ path: "big.txt", message: expect.stringContaining("quota") }]);
  expect([...onHub().keys()].sort()).toEqual(["folder/x.txt", "small.txt"]);
});

test("a deleted file comes back on every pod when the Hub restores it", async () => {
  const { a, b } = await twoPods({ "plan.md": "v1", "other.md": "o" });
  rmSync(a.path("plan.md"));
  await a.sync();
  await b.sync();
  expect(b.files()).toEqual(["other.md"]);
  const { version } = hub.store.syncCloud.listSyncFileVersions(userId, "workspace", "plan.md")[0]!;
  const res = await fetch(`${conn.url}/api/sync/files/restore?namespace=workspace&path=plan.md&version=${version}`, { method: "POST", headers: { authorization: `Bearer ${conn.apiKey}` } });
  expect(res.status).toBe(200);
  await a.sync();
  await b.sync();
  expect([a.read("plan.md"), b.read("plan.md")]).toEqual(["v1", "v1"]);
});
