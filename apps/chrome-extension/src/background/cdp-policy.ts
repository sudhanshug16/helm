import { ChromeExtMessage } from "@helm/protocol/mesh";

const permittedMethods = [
  "Accessibility.getFullAXTree",
  "DOM.describeNode",
  "DOM.focus",
  "DOM.getContentQuads",
  "DOM.getDocument",
  "DOM.querySelector",
  "DOM.scrollIntoViewIfNeeded",
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Input.insertText",
  "Page.captureScreenshot",
  "Page.getLayoutMetrics",
  "Page.navigate",
] as const;

export type CdpMethod = (typeof permittedMethods)[number];
const methods: ReadonlySet<string> = new Set(permittedMethods);

export interface TabGrant {
  delegatedAt: string;
  managedGroupId?: number;
}

export function webUrl(value: string): URL {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Only HTTP(S) pages without embedded credentials can be controlled");
  }
  return url;
}

export function assertDelegatedTab(
  tab: Pick<chrome.tabs.Tab, "id" | "url" | "pendingUrl" | "groupId" | "incognito">,
  grant: TabGrant | undefined,
  paused: boolean,
): void {
  if (tab.id === undefined || !grant || tab.incognito ||
      (grant.managedGroupId !== undefined && grant.managedGroupId !== tab.groupId)) {
    throw new Error("Tab has no active delegation");
  }
  if (paused) throw new Error("Human takeover is active");
  if (tab.url) webUrl(tab.url);
  if (tab.pendingUrl || !tab.url) webUrl(tab.pendingUrl ?? "");
}

export function assertCdpMethod(method: string, params: Record<string, unknown> = {}): asserts method is CdpMethod {
  if (!methods.has(method)) throw new Error(`CDP method is blocked: ${method}`);
  if (method === "Page.navigate") webUrl(String(params.url ?? ""));
  if (method === "DOM.describeNode" && Object.hasOwn(params, "objectId")) {
    throw new Error("Only snapshot element references can be inspected");
  }
}

const inboundTypes = [
  "auth_ok", "auth_failed", "ping", "pong", "list_tabs", "revoke_tab", "action", "human_takeover", "stop_all", "error",
] as const;

type PodMessage = Extract<ChromeExtMessage, { type: (typeof inboundTypes)[number] }>;
const received: ReadonlySet<string> = new Set(inboundTypes);

export function readPodMessage(raw: unknown, authenticated: boolean): PodMessage | undefined {
  if (typeof raw !== "string" || raw.length > 1_000_000) return undefined;
  try {
    const parsed = ChromeExtMessage.safeParse(JSON.parse(raw));
    if (!parsed.success || !received.has(parsed.data.type)) return undefined;
    if (parsed.data.type === "auth_ok" || parsed.data.type === "auth_failed") {
      return authenticated ? undefined : parsed.data;
    }
    return authenticated ? parsed.data as PodMessage : undefined;
  } catch {
    return undefined;
  }
}
