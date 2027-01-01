/** The phone's database file when it is damaged, on real files, with Expo's calls answered by Bun. */
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { newId } from "@helm/protocol";
import { databases } from "./helpers/native-mocks";
import { threadFixture } from "./helpers/fixtures";

const { openDb } = await import("../lib/open-db");
const { ChatStore } = await import("../lib/chat-store");

const fileSystem = { ...await import("expo-file-system") };
class File {
  private readonly path: string;
  constructor(uri: string) { this.path = fileURLToPath(uri); }
  get exists() { return existsSync(this.path); }
  delete() { rmSync(this.path); }
  move(to: File) {
    if (to.exists) throw new Error("There is a file already"); // as on a phone
    renameSync(this.path, to.path);
  }
}

beforeEach(() => {
  databases.dir = mkdtempSync(join(tmpdir(), "helm-phone-db-"));
  mock.module("expo-file-system", () => ({ ...fileSystem, File }));
});
afterEach(() => {
  rmSync(databases.dir!, { recursive: true, force: true });
  databases.dir = undefined;
  mock.module("expo-file-system", () => fileSystem);
});

test("a file that is no database any more is set aside, each time, and the app goes on with a new one", () => {
  const path = join(databases.dir!, "helm-chats.db");
  for (const junk of ["first ", "second "]) {
    for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
    writeFileSync(path, junk.repeat(2_000));
    const store = new ChatStore(openDb());
    store.save({ threads: [threadFixture()] }, { cursor: { pod_a: 1 } });
    expect([store.durable, store.cursor()]).toEqual([true, { pod_a: 1 }]);
    expect(readFileSync(join(databases.dir!, "helm-chats-damaged.db"), "utf8")).toStartWith(junk);
  }
});

test("a file found to be damaged later is set aside too, and unsent messages move to the new one", () => {
  const sql = openDb()!;
  const store = new ChatStore(sql);
  store.putOutbox({ id: newId("message"), threadId: newId("thread"), content: "hi", files: [], createdAt: new Date().toISOString(), state: "waiting" });
  sql.tx = () => { throw new Error("database disk image is malformed"); };
  store.save({ threads: [threadFixture()] }, { cursor: { pod_a: 1 } });
  store.save({ threads: [threadFixture()] }, { cursor: { pod_a: 2 } });
  expect([store.durable, store.cursor()]).toEqual([true, { pod_a: 2 }]);
  expect(new ChatStore(openDb()).outbox().map(({ content }) => content)).toEqual(["hi"]);
  expect(readdirSync(databases.dir!)).toContain("helm-chats-damaged.db");
});
