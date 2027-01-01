/** Uploads to the Cloud folder over HTTP, as the phone makes them. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupDirs, OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

const folder = mkdtempSync(join(tmpdir(), "helm-cloud-files-"));
let t: TestDaemon;
beforeAll(async () => { t = await startDaemon({ env: { HELM_CLOUD_WORKSPACE_DIR: folder } }); });
afterAll(async () => {
  await t.stop();
  cleanupDirs();
  rmSync(folder, { recursive: true, force: true });
});
const put = (path: string, body: string) => fetch(`${t.url}/api/files/content?path=${encodeURIComponent(path)}`, {
  method: "PUT", body, headers: { authorization: `Bearer ${OWNER_TOKEN}` },
});

test("an upload makes a new file and never replaces one", async () => {
  expect((await put("trip/notes.txt", "mine")).status).toBe(201);
  const refused = await put("trip/notes.txt", "other");
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ exists: true });
  expect(readFileSync(join(folder, "trip", "notes.txt"), "utf8")).toBe("mine");

  mkdirSync(join(folder, "photos"));
  expect((await put("photos", "x")).status).toBe(409);
  expect(readdirSync(join(folder, "trip"))).toEqual(["notes.txt"]);
});

test("a name in another case is the same file where the disk says so", async () => {
  writeFileSync(join(folder, "Photo.jpg"), "original");
  const same = existsSync(join(folder, "photo.jpg"));
  expect((await put("photo.jpg", "new")).status).toBe(same ? 409 : 201);
  expect(readFileSync(join(folder, "Photo.jpg"), "utf8")).toBe("original");
});

test("of two uploads at once with one name, one is kept whole", async () => {
  const bodies = ["a".repeat(200_000), "b".repeat(200_000)];
  const statuses = await Promise.all(bodies.map(async (body) => (await put("race.txt", body)).status));
  expect([...statuses].sort()).toEqual([201, 409]);
  expect(readFileSync(join(folder, "race.txt"), "utf8")).toBe(bodies[statuses.indexOf(201)]!);
});
