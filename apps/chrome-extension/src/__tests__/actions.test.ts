import { expect, test } from "bun:test";
import { runBrowserAction, type Cdp } from "../background/actions";

test("select fails with an actionable error and sends no CDP commands (Runtime.evaluate stays blocked)", async () => {
  const calls: string[] = [];
  const cdp = (async (method: string) => { calls.push(method); return {}; }) as Cdp;
  await expect(runBrowserAction({ kind: "select", ref: "r-1", value: "Canceled" }, cdp, new Map(), "r"))
    .rejects.toThrow('Action "select" is not supported in delegated Chrome tabs');
  expect(calls).toEqual([]);
});
