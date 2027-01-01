/** The phone's database file when it is damaged, on real files, with Expo's calls answered by Bun. */
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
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
    if (to.path === files.endsAt) throw new Error("The app was ended");
    renameSync(this.path, to.path);
  }
}
const files: { /** The app ends before this file is in its place. */ endsAt?: string } = {};

beforeEach(() => {
  databases.dir = mkdtempSync(join(tmpdir(), "helm-phone-db-"));
  mock.module("expo-file-system", () => ({ ...fileSystem, File }));
});
afterEach(() => {
  rmSync(databases.dir!, { recursive: true, force: true });
  databases.dir = databases.full = files.endsAt = undefined;
  mock.module("expo-file-system", () => fileSystem);
});

const unsent = (content: string) => ({ id: newId("message"), threadId: newId("thread"), content, files: [], createdAt: new Date().toISOString(), state: "waiting" as const });
const contents = (store: InstanceType<typeof ChatStore>) => store.outbox().map(({ content }) => content);

/** A phone with chats and an unsent message, in a file whose chats are damaged. */
function damagedPhone() {
  const path = join(databases.dir!, "helm-chats.db");
  const store = new ChatStore(openDb());
  store.save({ threads: Array.from({ length: 40 }, () => threadFixture()) }, { cursor: { pod_a: 1 } });
  store.putOutbox(unsent("written offline"));
  const db = new Database(path);
  const pages = db.query("SELECT rootpage AS page FROM sqlite_master WHERE tbl_name = 'threads' AND rootpage > 0").all() as { page: number }[];
  const { page_size: size } = db.query("PRAGMA page_size").get() as { page_size: number };
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  const file = openSync(path, "r+");
  for (const { page } of pages) writeSync(file, new Uint8Array(size).fill(0xff), 0, size, (page - 1) * size);
  closeSync(file);
}

test("a full phone keeps the damaged file with its unsent messages, until there is room for a new one", () => {
  damagedPhone();
  databases.full = true;
  for (let start = 0; start < 3; start++) {
    const store = new ChatStore(openDb());
    expect([start, store.durable, contents(store)]).toEqual([start, false, ["written offline"]]);
  }
  // Sent, or written, meanwhile.
  const store = new ChatStore(openDb());
  const [first] = store.outbox();
  const second = unsent("second");
  store.putOutbox(second);
  store.removeOutbox(first!.id);
  expect(contents(new ChatStore(openDb()))).toEqual(["second"]);
  databases.full = false;
  for (let start = 0; start < 2; start++) {
    const store = new ChatStore(openDb());
    expect([start, store.durable, store.replaced, contents(store)]).toEqual([start, true, start === 0, ["second"]]);
  }
});

test("unsent messages are there when the app was ended right after a damaged file was set aside", () => {
  damagedPhone();
  files.endsAt = join(databases.dir!, "helm-chats.db");
  expect(contents(new ChatStore(openDb()))).toEqual(["written offline"]);
  files.endsAt = undefined;
  const store = new ChatStore(openDb());
  expect([store.durable, contents(store), readdirSync(databases.dir!).filter((name) => name.includes("new"))]).toEqual([true, ["written offline"], []]);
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
  store.putOutbox(unsent("hi"));
  sql.tx = () => { throw new Error("database disk image is malformed"); };
  store.save({ threads: [threadFixture()] }, { cursor: { pod_a: 1 } });
  store.save({ threads: [threadFixture()] }, { cursor: { pod_a: 2 } });
  expect([store.durable, store.cursor()]).toEqual([true, { pod_a: 2 }]);
  expect(new ChatStore(openDb()).outbox().map(({ content }) => content)).toEqual(["hi"]);
  expect(readdirSync(databases.dir!)).toContain("helm-chats-damaged.db");
});
