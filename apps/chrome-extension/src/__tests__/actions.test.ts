import { expect, test } from "bun:test";
import { runBrowserAction, type Cdp } from "../background/actions";

test("select fails with an actionable error and sends no CDP commands (Runtime.evaluate stays blocked)", async () => {
  const calls: string[] = [];
  const cdp = (async (method: string) => { calls.push(method); return {}; }) as Cdp;
  await expect(runBrowserAction({ kind: "select", ref: "r-1", value: "Canceled" }, cdp, new Map(), "r"))
    .rejects.toThrow('Action "select" is not supported in delegated Chrome tabs');
  expect(calls).toEqual([]);
});

test("hover moves the mouse to the element centre without clicking", async () => {
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  const cdp = (async (method: string, params?: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === "DOM.describeNode") return { node: { nodeName: "BUTTON", attributes: [] } };
    if (method === "DOM.getContentQuads") return { quads: [[10, 20, 30, 20, 30, 40, 10, 40]] };
    return {};
  }) as Cdp;
  await runBrowserAction({ kind: "hover", ref: "r-1" }, cdp, new Map([["r-1", { backendNodeId: 7, role: "button" }]]), "r");
  expect(calls.map((call) => call.method)).toEqual(["DOM.describeNode", "DOM.scrollIntoViewIfNeeded", "DOM.getContentQuads", "Input.dispatchMouseEvent"]);
  expect(calls.at(-1)!.params).toEqual({ type: "mouseMoved", x: 20, y: 30, button: "none" });
  await expect(runBrowserAction({ kind: "hover", ref: "r-9" }, cdp, new Map(), "r")).rejects.toThrow("Element reference expired");
});

test("dialog fails with an actionable error and sends no CDP commands", async () => {
  const calls: string[] = [];
  const cdp = (async (method: string) => { calls.push(method); return {}; }) as Cdp;
  await expect(runBrowserAction({ kind: "dialog", accept: true }, cdp, new Map(), "r"))
    .rejects.toThrow('Action "dialog" is not supported in delegated Chrome tabs');
  expect(calls).toEqual([]);
});
