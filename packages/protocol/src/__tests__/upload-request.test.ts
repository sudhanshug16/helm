import { afterEach, beforeEach, expect, test } from "bun:test";
import { uploadLimitMs, uploadRequest } from "../upload-request";
import { FakeXhr } from "./fake-xhr";

let restore: () => void;
beforeEach(() => { restore = FakeXhr.install(); });
afterEach(() => restore());

test("sends the request, reports progress both ways and answers like fetch", async () => {
  let moves = 0;
  const run = uploadRequest("http://pod/api", { headers: { authorization: "Bearer t" }, body: "abc" }, () => { moves++; });
  const xhr = FakeXhr.all[0]!;
  expect(xhr).toMatchObject({ method: "POST", url: "http://pod/api", headers: { authorization: "Bearer t" }, body: "abc" });
  xhr.upload.onprogress!();
  xhr.onprogress!();
  expect(moves).toBe(2);
  xhr.answer({ error: "no" }, 413);
  const response = await run;
  expect([response.status, response.ok, await response.json()]).toEqual([413, false, { error: "no" }]);
});

test("a broken connection and an abort both reject, and an abort stops the transfer", async () => {
  const broken = uploadRequest("http://pod/api", { body: "abc" }, () => {});
  FakeXhr.all[0]!.onerror!();
  await expect(broken).rejects.toThrow("Network request failed");

  const caller = new AbortController();
  const run = uploadRequest("http://pod/api", { body: "abc", signal: caller.signal }, () => {});
  caller.abort(new Error("enough"));
  await expect(run).rejects.toThrow("enough");
  expect(FakeXhr.all[1]!.aborted).toBe(true);

  await expect(uploadRequest("http://pod/api", { body: "abc", signal: caller.signal }, () => {})).rejects.toThrow("enough");
  expect(FakeXhr.all[2]!.body).toBeUndefined();
});

test("the cap leaves room for a slow link: 25 MB at 64 kbit/s", () => {
  expect(uploadLimitMs(25 * 1024 * 1024, 120_000)).toBeGreaterThan(25 * 1024 * 1024 * 8 / 64);
});
