import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubSyncFileEntry } from "@helm/protocol";
import { createHubServer, type HubServer } from "../../../hub/src/server";
import { CLOUD_FOLDER_MARKER, CloudFolderUnavailableError, scanLocalDirectory, syncDirectoryWithHub, unsentFiles } from "../files/cloud-folder-sync";
import { HubSyncRelay, type HubSyncRelayDeps } from "../hub/sync-relay";
import { makeMember } from "./hub-helper";

/** The real sync function and transport of two pods, against a real Hub on a port of its own. */
let root: string, hub: HubServer, conn: { url: string; apiKey: string }, userId: string;

const hubs: HubServer[] = [];

/** From here on the pods use this Hub. */
async function useNewHub() {
  startHub(`hub${hubs.length}`);
  await useNewAccount(`http://127.0.0.1:${hub.listen(0, "127.0.0.1").port}`, "owner@example.com");
}

function startHub(name: string) {
  hub = createHubServer({ dataDir: join(root, name) });
  hubs.push(hub);
}

/** Stop the Hub, copy its /data or put a copy back, and start it again at the same address. */
async function whileHubIsStopped(copy: (data: string, backup: string) => void) {
  await hub.close();
  copy(join(root, "hub0"), join(root, "backup"));
  hubs.pop();
  startHub("hub0");
  hub.listen(Number(new URL(conn.url).port), "127.0.0.1");
}
const backUpHub = () => whileHubIsStopped((data, backup) => cpSync(data, backup, { recursive: true }));
const putHubBack = () => whileHubIsStopped((data, backup) => {
  rmSync(data, { recursive: true });
  cpSync(backup, data, { recursive: true });
});

async function useNewAccount(url: string, email: string) {
  conn = { url, apiKey: await makeMember(hub, { email }) };
  userId = hub.store.getUserByEmail(email)!.id;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "helm-cloud-folder-"));
  await useNewHub();
});

afterEach(async () => {
  for (const used of hubs.splice(0)) await used.close();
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

/** macOS and Windows; the disks of Linux tell `Notes.txt` and `notes.txt` apart. */
const caseMakesNoDifference = (() => {
  const dir = mkdtempSync(join(tmpdir(), "helm-Case-"));
  try { return existsSync(dir.toUpperCase().replace(tmpdir().toUpperCase(), tmpdir())); } finally { rmSync(dir, { recursive: true }); }
})();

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

describe("what was synced with one Hub or account says nothing about another", () => {
  const files = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`f${i}.md`, `mine ${i}`]));
  const others = [
    { name: "another Hub", choose: useNewHub },
    { name: "another account on the same Hub", choose: () => useNewAccount(conn.url, "second@example.com") },
  ];

  for (const { name, choose } of others) {
    test(`${name}: its deletes take nothing here`, async () => {
      const { a } = await twoPods(files);
      await choose();
      const other = new Pod("other");
      for (const path of Object.keys(files)) other.write(path, "theirs");
      await other.sync();
      for (const path of Object.keys(files)) rmSync(other.path(path));
      await other.sync({ confirmDeletes: 15 });
      expect(onHub().size).toBe(0);

      expect(await a.sync()).toMatchObject({ deleted: 0, uploaded: 15, problems: [] });
      expect(a.contents()).toEqual(Object.values(files).sort());
      expect(onHub().size).toBe(15);
      // From here on a delete is one again.
      rmSync(a.path("f0.md"));
      expect((await a.sync()).deleted).toBe(1);
      await other.sync();
      expect(other.files()).toHaveLength(14);
      rmSync(other.path("f1.md"));
      await other.sync();
      expect((await a.sync()).deleted).toBe(1);
      expect(a.files()).toHaveLength(13);
    });

    test(`${name}: what is gone here stays there, and an edit there stays beside the one here`, async () => {
      const { a } = await twoPods({ "gone.md": "same", "plan.md": "v1" });
      await choose();
      const other = new Pod("other");
      other.write("gone.md", "same");
      other.write("plan.md", "theirs");
      await other.sync();
      rmSync(a.path("gone.md"));

      expect(await a.sync()).toMatchObject({ deleted: 0, conflicts: 1 });
      expect(a.contents()).toEqual(["same", "theirs", "v1"]);
      expect(onHub().has("gone.md")).toBe(true);
    });
  }

  test("passes over files of different sizes, one of which began before the change", async () => {
    const { a } = await twoPods({ "small.md": "s", "large.bin": "x".repeat(100) });
    const small = { over: -1, upTo: 10 }, large = { over: 10, upTo: Infinity };
    await useNewHub();
    a.meanwhile = { on: MANIFEST, run: () => a.sync({ sizes: small }) };
    expect(await a.sync({ sizes: large })).toMatchObject({ uploaded: 1, fileCount: 2 });
    rmSync(a.path("small.md"));
    expect((await a.sync()).deleted).toBe(1);
  });

  test("an answer that is no list of files changes nothing", async () => {
    const { a } = await twoPods({ "1.txt": "1" });
    const hubConn = conn;
    const portal = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("<html>Sign in to this network</html>") });
    try {
      conn = { ...hubConn, url: `http://127.0.0.1:${portal.port}` };
      await expect(a.sync()).rejects.toThrow("did not say which files");
    } finally {
      await portal.stop(true);
    }
    conn = hubConn;
    rmSync(a.path("1.txt"));
    expect((await a.sync()).deleted).toBe(1);
  });
});

describe("a Hub that is put back to a backup", () => {
  test("takes nothing here that is newer: changed, made again, or new since", async () => {
    const { a, b } = await twoPods({ "plan.md": "v1", "gone.md": "old", "same.md": "same" });
    rmSync(a.path("gone.md"));
    await a.sync();
    await backUpHub();
    a.write("plan.md", "v2 a week of work");
    a.write("gone.md", "made again");
    a.write("new.md", "new");
    await a.sync();
    await b.sync();
    expect(b.contents()).toEqual(["made again", "new", "same", "v2 a week of work"]);

    await putHubBack();
    expect(await a.sync()).toMatchObject({ deleted: 0, conflicts: 1, problems: [] });
    expect(await b.sync()).toMatchObject({ deleted: 0, problems: [] });
    for (const pod of [a, b]) {
      expect(pod.read("plan.md")).toBe("v1");
      expect(new Set(pod.contents())).toEqual(new Set(["v1", "v2 a week of work", "made again", "new", "same"]));
    }
    expect(onHub().has("gone.md")).toBe(true);
    // From here on a delete is one again.
    rmSync(a.path("gone.md"));
    expect((await a.sync()).deleted).toBe(1);
    await b.sync();
    expect(b.files()).not.toContain("gone.md");
  });

  test("and has counted up to the same version again, with something else", async () => {
    const { a, b } = await twoPods({ "plan.md": "v1", "other.md": "o" });
    await backUpHub();
    a.write("plan.md", "from a");
    await a.sync();
    await putHubBack();
    b.write("plan.md", "from b");
    await b.sync();
    expect(await a.sync()).toMatchObject({ conflicts: 1, problems: [] });
    expect(a.contents()).toEqual(["from a", "from b", "o"]);
  });

  test("without the content, which is kept elsewhere (S3): what is here goes to the Hub", async () => {
    const { a, b } = await twoPods({ "plan.md": "v1", "other.md": "o" });
    await backUpHub();
    a.write("plan.md", "v2 a week of work");
    await a.sync();
    await putHubBack();
    rmSync(join(root, "hub0", "sync-blobs"), { recursive: true });
    expect(await a.sync()).toMatchObject({ uploaded: 1, conflicts: 0, problems: [] });
    await b.sync();
    expect([a, b].map((pod) => pod.read("plan.md"))).toEqual(["v2 a week of work", "v2 a week of work"]);
    expect(a.files()).toEqual(["other.md", "plan.md"]);
  });

  test("what is gone here since comes back rather than going there too", async () => {
    const { a } = await twoPods({ "plan.md": "v1", "other.md": "o" });
    await backUpHub();
    for (const text of ["v2", "v1"]) {
      a.write("plan.md", text);
      await a.sync();
    }
    rmSync(a.path("plan.md"));
    await putHubBack();
    expect(await a.sync()).toMatchObject({ downloaded: 1, deleted: 0 });
  });

  test("while passes over files of different sizes run: what one agrees on anew, the other keeps", async () => {
    const { a } = await twoPods({ "small.md": "v1" });
    await backUpHub();
    a.write("small.md", "v2");
    await a.sync();
    await putHubBack();
    a.write("large.bin", "more than ten bytes");
    a.meanwhile = { on: UPLOAD, run: () => a.sync({ sizes: { over: -1, upTo: 10 } }) };
    await a.sync({ sizes: { over: 10, upTo: Infinity } });
    rmSync(a.path("small.md"));
    expect(await a.sync()).toMatchObject({ deleted: 1, downloaded: 0 });
  });

  test.skipIf(!caseMakesNoDifference)("from before a file was respelled", async () => {
    const { a } = await twoPods({ "Notes.txt": "v1", "other.txt": "o" });
    await backUpHub();
    renameSync(a.path("Notes.txt"), a.path("notes.txt"));
    await a.sync();
    a.write("notes.txt", "v2 a week of work");
    await a.sync();
    await putHubBack();
    expect(await a.sync()).toMatchObject({ conflicts: 1, problems: [] });
    expect(a.contents()).toEqual(["o", "v1", "v2 a week of work"]);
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

test("a file replaced by a folder of its name, and the other way round", async () => {
  const { a, b } = await twoPods({ report: "a longer text", "docs/x.txt": "x", "other.txt": "o" });
  rmSync(a.path("report"));
  a.write("report/x.txt", "in it");
  rmSync(a.path("docs"), { recursive: true });
  a.write("docs", "now a file");
  for (const pod of [a, b]) {
    expect(await pod.sync()).toMatchObject({ deleted: 2, conflicts: 0, problems: [] });
    expect(pod.files()).toEqual(["docs", "other.txt", "report/x.txt"]);
  }
  expect([...onHub().keys()].sort()).toEqual(["docs", "other.txt", "report/x.txt"]);
});

test("a file replaced by a folder while it was edited elsewhere: both stay, and it says why", async () => {
  const { a, b } = await twoPods({ report: "v1", "other.txt": "o" });
  rmSync(a.path("report"));
  a.write("report/x.txt", "in it");
  b.write("report", "edited on b");
  await a.sync();
  for (let i = 0; i < 2; i++) for (const pod of [b, a]) {
    expect(await pod.sync()).toMatchObject({ deleted: 0, problems: [{ message: "Another file or folder here is in its way." }] });
  }
  expect([a.read("report/x.txt"), b.read("report")]).toEqual(["in it", "edited on b"]);
});

test("a file named .git that an old Helm put on the Hub is left alone there and here", async () => {
  const { a, b } = await twoPods({ "notes.txt": "n" });
  const pointer = "gitdir: ../repo/.git/worktrees/app\n";
  // As an old Helm did, on the Hub and in its own record.
  await hub.app.request(`/api/sync/files/content?${new URLSearchParams({ namespace: "workspace", path: "app/.git", expectedVersion: "0", sha256: createHash("sha256").update(pointer).digest("hex") })}`, {
    method: "PUT", headers: { authorization: `Bearer ${conn.apiKey}` }, body: pointer,
  });
  const { version, sha256 } = onHub().get("app/.git")!;
  const record = JSON.parse(readFileSync(join(root, "a.json"), "utf8"));
  record.files["app/.git"] = { sha256, version, executable: false };
  writeFileSync(join(root, "a.json"), JSON.stringify(record));
  a.write("app/.git", "gitdir: somewhere else\n");
  b.write("app/.git", "gitdir: here\n");
  for (const pod of [a, b, a]) expect(await pod.sync()).toMatchObject({ uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0, problems: [] });
  expect([a.read("app/.git"), b.read("app/.git"), onHub().get("app/.git")?.sha256]).toEqual(["gitdir: somewhere else\n", "gitdir: here\n", sha256]);
  // And a device that doesn't have it doesn't get it.
  const c = new Pod("c");
  expect(await c.sync()).toMatchObject({ downloaded: 1, problems: [] });
  expect(c.files()).toEqual(["notes.txt"]);
});

describe.skipIf(!caseMakesNoDifference)("names that differ only in upper and lower case", () => {
  const idle = { uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0, problems: [], heldDeletes: 0 };
  const settle = async (...pods: Pod[]) => {
    for (let i = 0; i < 3; i++) for (const pod of pods) await pod.sync();
    for (const pod of pods) expect(await pod.sync()).toMatchObject(idle);
  };

  test("a respelled file is still one file, and later edits arrive both ways", async () => {
    const { a, b } = await twoPods({ "Notes.txt": "v1", "other.txt": "o" });
    renameSync(a.path("Notes.txt"), a.path("notes.txt"));
    expect(await a.sync()).toMatchObject({ uploaded: 1, deleted: 1, problems: [] });
    expect([...onHub().keys()].sort()).toEqual(["notes.txt", "other.txt"]);
    expect(await b.sync()).toMatchObject({ conflicts: 0, problems: [] });
    expect(b.files()).toEqual(["notes.txt", "other.txt"]);

    a.write("notes.txt", "from a");
    await a.sync();
    await b.sync();
    expect(b.read("notes.txt")).toBe("from a");
    b.write("notes.txt", "from b");
    await b.sync();
    await a.sync();
    expect(a.read("notes.txt")).toBe("from b");
    await settle(a, b);
  });

  test("a link is a link however the Hub spells it: nothing is written behind it", async () => {
    const { a, b } = await twoPods({ "keep.txt": "keep" });
    mkdirSync(join(root, "outside"));
    symlinkSync(join(root, "outside"), a.path("Docs"));
    b.write("docs/new.txt", "new");
    await b.sync();
    const { downloaded, problems } = await a.sync();
    expect([downloaded, problems.map((p) => p.path).sort()]).toEqual([0, ["Docs", "docs/new.txt"]]);
    expect(readdirSync(join(root, "outside"))).toEqual([]);
  });

  test("a respelled folder takes its files along without a question", async () => {
    const { a, b } = await twoPods(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`Docs/Sub/${i}.txt`, String(i)])));
    renameSync(a.path("Docs"), a.path("docs"));
    const expected = Array.from({ length: 12 }, (_, i) => `docs/Sub/${i}.txt`).sort();
    expect(await a.sync()).toMatchObject({ deleted: 12, heldDeletes: 0, problems: [] });
    expect([...onHub().keys()].sort()).toEqual(expected);
    b.write("Docs/Sub/3.txt", "edited on b");
    expect(await b.sync()).toMatchObject({ conflicts: 0, problems: [] });
    expect(b.files()).toEqual(expected);
    await a.sync();
    expect(a.read("docs/Sub/3.txt")).toBe("edited on b");
    await settle(a, b);
  });

  test("respelled and edited elsewhere after many versions: still no conflict when the edit arrives a pass later", async () => {
    const { a, b } = await twoPods({ "Notes.txt": "v1", "other.txt": "o" });
    for (const text of ["v2", "v3"]) {
      a.write("Notes.txt", text);
      await a.sync();
    }
    await b.sync();
    renameSync(a.path("Notes.txt"), a.path("notes.txt"));
    a.write("notes.txt", "v4");
    await a.sync();
    b.meanwhile = { on: DOWNLOAD, run: () => { throw new Error("the connection broke"); } };
    await b.sync().catch(() => undefined);
    expect(await b.sync()).toMatchObject({ downloaded: 1, conflicts: 0, problems: [] });
    expect(b.contents()).toEqual(["o", "v4"]);
  });

  test("respelled here while it was edited elsewhere: the edit arrives", async () => {
    const { a, b } = await twoPods({ "Notes.txt": "v1", "other.txt": "o" });
    renameSync(a.path("Notes.txt"), a.path("notes.txt"));
    b.write("Notes.txt", "edited on b");
    await b.sync();
    expect(await a.sync()).toMatchObject({ conflicts: 0, problems: [] });
    expect(a.read("notes.txt")).toBe("edited on b");
    await settle(a, b);
    expect(onHub().size).toBe(2);
  });

  test("respelled differently on both", async () => {
    const { a, b } = await twoPods({ "Notes.txt": "v1", "other.txt": "o" });
    renameSync(a.path("Notes.txt"), a.path("notes.txt"));
    renameSync(b.path("Notes.txt"), b.path("NOTES.txt"));
    await settle(a, b);
    expect([a.files(), b.files()]).toEqual([["notes.txt", "other.txt"], ["notes.txt", "other.txt"]]);
  });

  test("two new files with one name keep both contents", async () => {
    const a = new Pod("a"), b = new Pod("b");
    a.write("Todo.md", "from a");
    b.write("todo.md", "from b");
    await settle(a, b);
    expect([a.contents(), b.contents()]).toEqual([["from a", "from b"], ["from a", "from b"]]);
  });

  test("two folders made apart stay as each device spells them", async () => {
    const a = new Pod("a"), b = new Pod("b");
    a.write("Docs/a.txt", "a");
    b.write("docs/b.txt", "b");
    await settle(a, b);
    expect([...onHub().keys()].sort()).toEqual(["Docs/a.txt", "docs/b.txt"]);
    expect([a.files(), b.files()]).toEqual([["Docs/a.txt", "Docs/b.txt"], ["docs/a.txt", "docs/b.txt"]]);
    a.write("Docs/b.txt", "edited on a");
    rmSync(b.path("docs/a.txt"));
    await settle(a, b);
    expect([a.contents(), b.contents()]).toEqual([["edited on a"], ["edited on a"]]);
  });

  test("the Hub has both, from a device that can: one syncs, the other is named", async () => {
    const { a } = await twoPods({ "Notes.txt": "one", "other.txt": "o" });
    const sha256 = new Bun.CryptoHasher("sha256").update("two").digest("hex");
    await fetch(`${conn.url}/api/sync/files/content?namespace=workspace&path=notes.txt&expectedVersion=0&sha256=${sha256}`, { method: "PUT", headers: { authorization: `Bearer ${conn.apiKey}` }, body: "two" });
    for (let i = 0; i < 2; i++) {
      expect(await a.sync()).toMatchObject({ ...idle, problems: [{ path: "notes.txt", message: expect.stringContaining("upper and lower case") }] });
    }
    expect([a.read("Notes.txt"), onHub().size]).toEqual(["one", 3]);
  });
});

describe("passes over files of different sizes", () => {
  const small = { sizes: { over: -1, upTo: 10 } }, large = { sizes: { over: 10, upTo: Infinity } };

  test("one while the other runs: both are remembered", async () => {
    const a = new Pod("a");
    a.write("video.mp4", "more than ten bytes");
    expect(await a.sync(small)).toMatchObject({ uploaded: 0, larger: [19] });
    a.write("early.txt", "early");
    a.meanwhile = { on: UPLOAD, run: async () => { expect(await a.sync(small)).toMatchObject({ uploaded: 1 }); } };
    expect(await a.sync(large)).toMatchObject({ uploaded: 1, fileCount: 2 });
    expect([...onHub().keys()].sort()).toEqual(["early.txt", "video.mp4"]);
    await Bun.sleep(2_100); // a hash is remembered once the file has settled
    await a.sync(large);
    expect(await a.sync(small)).toMatchObject({ uploaded: 0, larger: [] });

    rmSync(a.path("early.txt"));
    rmSync(a.path("video.mp4"));
    a.write("new.txt", "new");
    expect(await a.sync({ ...small, confirmDeletes: 2 })).toMatchObject({ uploaded: 1, deleted: 2 });
  });

  test("when the time is up, the next pass takes what is new and smaller first", async () => {
    const a = new Pod("a");
    a.write("2.txt", "22");
    a.write("3.txt", "333");
    a.meanwhile = { on: UPLOAD, run: () => Bun.sleep(5) };
    expect(await a.sync({ maxMs: 0 })).toMatchObject({ uploaded: 1, unfinished: true });
    a.write("1.txt", "1");
    a.meanwhile = { on: UPLOAD, run: () => Bun.sleep(5) };
    expect(await a.sync({ maxMs: 0 })).toMatchObject({ uploaded: 1, unfinished: true });
    expect([...onHub().keys()].sort()).toEqual(["1.txt", "2.txt"]);
    expect(await a.sync({ maxMs: 0 })).toMatchObject({ uploaded: 1, unfinished: false });
  });
});

test.skipIf(caseMakesNoDifference)("where upper and lower case do make a difference, two spellings are two files", async () => {
  const { a, b } = await twoPods({ "Notes.txt": "one", "notes.txt": "two", "other.txt": "o" });
  renameSync(a.path("Notes.txt"), a.path("NOTES.txt"));
  await a.sync();
  expect(await b.sync()).toMatchObject({ conflicts: 0, problems: [] });
  expect(b.files()).toEqual(["NOTES.txt", "notes.txt", "other.txt"]);
  expect(b.contents()).toEqual(["o", "one", "two"]);
});

test("unsentFiles scans asynchronously without holding the event loop in one block", async () => {
  const a = new Pod("a");
  for (let i = 0; i < 400; i++) a.write(`sub${i % 10}/f${i}.txt`, `file ${i}`);
  await a.sync();
  a.write("sub0/fresh.txt", "brand new");
  let ticks = 0;
  const probe = setInterval(() => { ticks++; }, 0);
  const found = await unsentFiles(a.dir, join(root, `${a.name}.json`), 1024 * 1024);
  clearInterval(probe);
  expect(found.map((f) => f.path)).toEqual(["sub0/fresh.txt"]);
  expect(ticks).toBeGreaterThan(0);
});
