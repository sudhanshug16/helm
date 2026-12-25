import { expect, test } from "bun:test";
import { expectRejection } from "./helpers/rejection";

const outcome = (promise: Promise<void>) => promise.then(() => "passed", (error: Error) => error.message);

test("expectRejection passes only for a rejection with the expected message", async () => {
  expect(await outcome(expectRejection(Promise.reject(new Error("No next page")), "next page"))).toBe("passed");
  expect(await outcome(expectRejection(Promise.reject(new Error("No next page")), /^No next/))).toBe("passed");
  expect(await outcome(expectRejection(Promise.reject(new Error("anything"))))).toBe("passed");
  expect(await outcome(expectRejection(Promise.reject(new Error("Other")), "next page"))).not.toBe("passed");
  expect(await outcome(expectRejection(Promise.resolve("ok")))).toContain("it resolved");
});
