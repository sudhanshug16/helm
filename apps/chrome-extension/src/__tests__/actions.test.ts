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

test("screenshot captures a CSS-size JPEG using layout metrics only", async () => {
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  const cdp = (async (method: string, params?: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
    if (method === "DOM.querySelector") return { nodeId: 0 };
    if (method === "Page.getLayoutMetrics") return {
      contentSize: { width: 2000, height: 6000 }, cssContentSize: { width: 1000, height: 3000 },
      cssVisualViewport: { pageX: 0, pageY: 900, clientWidth: 1000, clientHeight: 700, scale: 1, zoom: 1 },
    };
    return { data: "/9j/" };
  }) as Cdp;
  const shot = (fullPage: boolean) => runBrowserAction({ kind: "screenshot", fullPage }, cdp, new Map(), "r");
  expect(await shot(false)).toEqual({ screenshot: { mimeType: "image/jpeg", base64: "/9j/" } });
  expect(calls.map((call) => call.method)).toEqual(["DOM.getDocument", "DOM.querySelector", "Page.getLayoutMetrics", "Page.captureScreenshot"]);
  expect(calls.at(-1)!.params).toEqual({ format: "jpeg", quality: 80, captureBeyondViewport: false, clip: { x: 0, y: 900, width: 1000, height: 700, scale: 0.5 } });
  await shot(true);
  expect(calls.at(-1)!.params).toEqual({ format: "jpeg", quality: 80, captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1000, height: 3000, scale: 0.5 } });
});

test("press sends full key events and type with submit presses Enter", async () => {
  let calls: { method: string; params?: Record<string, unknown> }[] = [];
  const cdp = (async (method: string, params?: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === "DOM.describeNode") return { node: { nodeName: "INPUT", attributes: [] } };
    return {};
  }) as Cdp;
  const refs = new Map([["r-1", { backendNodeId: 7, role: "textbox" }]]);
  const keys = async (action: Parameters<typeof runBrowserAction>[0]) => {
    calls = [];
    await runBrowserAction(action, cdp, refs, "r");
    return calls.filter((call) => call.method === "Input.dispatchKeyEvent").map((call) => call.params);
  };
  const enter = [
    { type: "keyDown", key: "Enter", text: "\r", windowsVirtualKeyCode: 13 },
    { type: "keyUp", key: "Enter", windowsVirtualKeyCode: 13 },
  ];
  expect(await keys({ kind: "press", key: "Enter" })).toMatchObject(enter);
  expect(await keys({ kind: "type", ref: "r-1", text: "hi", submit: true })).toMatchObject(enter);
  expect(await keys({ kind: "press", key: "Backspace" })).toMatchObject([{ type: "rawKeyDown", windowsVirtualKeyCode: 8 }, { type: "keyUp" }]);
  expect(await keys({ kind: "press", key: "a", ref: "r-1" })).toMatchObject([{ type: "keyDown", text: "a", code: "KeyA", windowsVirtualKeyCode: 65 }, { type: "keyUp" }]);
  expect(await keys({ kind: "press", key: "Control+a" })).toMatchObject([{ type: "rawKeyDown", key: "a", modifiers: 2 }, { type: "keyUp", modifiers: 2 }]);
  await expect(keys({ kind: "press", key: "a" })).rejects.toThrow("Pass the ref");
});
