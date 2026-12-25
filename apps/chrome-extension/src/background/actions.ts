import type { BrowserAction, BrowserActionResult } from "@helm/protocol/mesh";
import { AGENT_SCREENSHOT, agentScreenshotParams, type ScreenshotMetrics } from "../../../../packages/daemon/src/browser/agent-screenshot";
import { keyChord } from "../../../../packages/daemon/src/browser/cdp-input";
import type { CdpMethod } from "./cdp-policy";

interface AxNode {
  nodeId: string;
  parentId?: string;
  childIds?: string[];
  ignored: boolean;
  role?: { value?: string };
  name?: { value?: string };
  backendDOMNodeId?: number;
}

export interface ElementReference {
  backendNodeId: number;
  role: string;
}

interface NodeDescription {
  node: { nodeName: string; attributes?: string[] };
}

export type Cdp = <T>(method: CdpMethod, params?: Record<string, unknown>) => Promise<T>;

const actionable = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "option",
  "switch", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "slider", "spinbutton",
  "treeitem", "listbox", "DisclosureTriangle",
]);
const editable = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);
const sensitiveAutofill = /(?:^|\s)(?:current-password|new-password|one-time-code|cc-[a-z-]+)(?:\s|$)/i;
const sensitiveFields = 'input[type="password" i], input[autocomplete*="password" i], input[autocomplete*="one-time-code" i], input[autocomplete*="cc-" i]';

function formatTree(nodes: AxNode[], refPrefix: string, interestingOnly: boolean) {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const visited = new Set<string>();
  const refs = new Map<string, ElementReference>();
  const lines: string[] = [];
  const visit = (node: AxNode, depth: number) => {
    if (visited.has(node.nodeId) || lines.length >= 800 || depth > 80) return;
    visited.add(node.nodeId);
    const role = node.role?.value ?? "generic";
    const name = node.name?.value?.slice(0, 240);
    const show = !node.ignored && (!interestingOnly ||
      actionable.has(role) || Boolean(name) || ["heading", "main", "RootWebArea", "alert"].includes(role));
    if (show) {
      let suffix = "";
      if (node.backendDOMNodeId && actionable.has(role)) {
        const ref = `${refPrefix}-${refs.size + 1}`;
        refs.set(ref, { backendNodeId: node.backendDOMNodeId, role });
        suffix = ` [ref=${ref}]`;
      }
      lines.push(`${"  ".repeat(Math.min(depth, 30))}- ${role}${name ? ` ${JSON.stringify(name)}` : ""}${suffix}`);
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) visit(child, show ? depth + 1 : depth);
    }
  };
  for (const node of nodes) if (!node.parentId || !byId.has(node.parentId)) visit(node, 0);
  if (lines.length === 800) lines.push("…");
  return { ariaSnapshot: lines.join("\n"), refs };
}

async function inspectTarget(cdp: Cdp, reference: ElementReference): Promise<void> {
  const { node } = await cdp<NodeDescription>("DOM.describeNode", {
    backendNodeId: reference.backendNodeId,
  });
  const attrs = new Map<string, string>();
  const values = node.attributes ?? [];
  for (let i = 0; i < values.length; i += 2) attrs.set(values[i]!.toLowerCase(), values[i + 1] ?? "");
  if (["password", "file"].includes(attrs.get("type")?.toLowerCase() ?? "") ||
      sensitiveAutofill.test(attrs.get("autocomplete") ?? "") || attrs.has("download")) {
    throw new Error("This element requires human takeover");
  }
}

export async function runBrowserAction(
  action: BrowserAction,
  cdp: Cdp,
  refs: ReadonlyMap<string, ElementReference>,
  refPrefix: string,
): Promise<Pick<BrowserActionResult, "ariaSnapshot" | "screenshot"> & { refs?: Map<string, ElementReference> }> {
  switch (action.kind) {
    case "snapshot_aria": {
      const { nodes } = await cdp<{ nodes: AxNode[] }>("Accessibility.getFullAXTree");
      return formatTree(nodes, refPrefix, action.interestingOnly);
    }
    case "navigate": {
      const response = await cdp<{ errorText?: string; isDownload?: boolean }>("Page.navigate", { url: action.url });
      if (response.errorText || response.isDownload) throw new Error(response.errorText ?? "Navigation opened a download");
      return {};
    }
    case "hover": {
      const reference = refs.get(action.ref);
      if (!reference) throw new Error("Element reference expired. Take a fresh ARIA snapshot.");
      await inspectTarget(cdp, reference);
      const node = { backendNodeId: reference.backendNodeId };
      await cdp("DOM.scrollIntoViewIfNeeded", node);
      const { quads } = await cdp<{ quads: number[][] }>("DOM.getContentQuads", node);
      const quad = quads.find((candidate) => candidate.length === 8 && candidate.every(Number.isFinite));
      if (!quad) throw new Error("Element is outside the viewport");
      const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
      const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
      return {};
    }
    case "dialog":
      // Answering page dialogs needs `Page.handleJavaScriptDialog`, which this extension's CDP
      // policy does not grant. The owner can answer the dialog in Chrome.
      throw new Error(
        'Action "dialog" is not supported in delegated Chrome tabs. Ask the user to answer the dialog in Chrome, ' +
        "or use Helm's pod or desktop browser.",
      );
    case "click":
    case "type": {
      const reference = refs.get(action.ref);
      if (!reference) throw new Error("Element reference expired. Take a fresh ARIA snapshot.");
      await inspectTarget(cdp, reference);
      const node = { backendNodeId: reference.backendNodeId };
      if (action.kind === "type") {
        if (!editable.has(reference.role)) throw new Error("This element does not accept text");
        await cdp("DOM.focus", node);
        await cdp("Input.insertText", { text: action.text });
        if (action.submit) for (const event of keyChord("Enter")) await cdp("Input.dispatchKeyEvent", event);
        return {};
      }
      await cdp("DOM.scrollIntoViewIfNeeded", node);
      const { quads } = await cdp<{ quads: number[][] }>("DOM.getContentQuads", node);
      const quad = quads.find((candidate) => candidate.length === 8 && candidate.every(Number.isFinite));
      if (!quad) throw new Error("Element is outside the viewport");
      const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
      const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
      for (const type of ["mousePressed", "mouseReleased"]) {
        await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      }
      return {};
    }
    case "select":
      // Choosing a native <select> option needs an in-page script, and this extension's CDP
      // policy deliberately forbids Runtime.evaluate. Fail clearly rather than open the OS popup.
      throw new Error(
        'Action "select" is not supported in delegated Chrome tabs (page scripts are blocked). ' +
        'Use Helm\'s pod or desktop browser, or ask the user to pick the option.',
      );
    case "screenshot": {
      const { root } = await cdp<{ root: { nodeId: number } }>("DOM.getDocument");
      const { nodeId } = await cdp<{ nodeId: number }>("DOM.querySelector", { nodeId: root.nodeId, selector: sensitiveFields });
      if (nodeId) throw new Error("This page requires human takeover");
      const metrics = await cdp<ScreenshotMetrics>("Page.getLayoutMetrics");
      if (action.fullPage) {
        const { width, height } = metrics.cssContentSize;
        if (width > 16_384 || height > 16_384 || width * height > 40_000_000) {
          throw new Error("Page is too large for a full-page screenshot");
        }
      }
      const { data } = await cdp<{ data: string }>("Page.captureScreenshot", agentScreenshotParams(metrics, action.fullPage));
      return { screenshot: { mimeType: AGENT_SCREENSHOT.mimeType, base64: data } };
    }
    case "press": {
      if (action.ref) {
        const reference = refs.get(action.ref);
        if (!reference) throw new Error("Element reference expired. Take a fresh ARIA snapshot.");
        await inspectTarget(cdp, reference);
        await cdp("DOM.focus", { backendNodeId: reference.backendNodeId });
      }
      const events = keyChord(action.key, action.modifiers);
      if (!action.ref && events[0]!.text && events[0]!.key !== "Enter") {
        // Without a ref nothing was inspected, and the text could land in a focused password field.
        throw new Error("Pass the ref of the field to type into, from a fresh ARIA snapshot.");
      }
      for (const event of events) await cdp("Input.dispatchKeyEvent", event);
      return {};
    }
    case "scroll": {
      const { amount, direction } = action;
      const deltaX = direction === "left" ? -amount : direction === "right" ? amount : 0;
      const deltaY = direction === "up" ? -amount : direction === "down" ? amount : 0;
      await cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: 100, y: 100, deltaX, deltaY });
      return {};
    }
    case "wait": {
      await new Promise((resolve) => setTimeout(resolve, Math.min(action.ms ?? 500, 10_000)));
      return {};
    }
    case "go_back":
    case "go_forward":
    case "reload":
      throw new Error(`Action "${action.kind}" is only supported in Helm's pod or desktop browser.`);
  }
}
