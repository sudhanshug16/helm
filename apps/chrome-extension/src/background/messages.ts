import type { BrowserTabInfo } from "@helm/protocol/mesh";

export const DEFAULT_POD_URL = "ws://127.0.0.1:4242/ws/chrome-ext";
export interface Settings {
  podUrl: string;
  token: string;
}

export type ConnectionState = "unpaired" | "connecting" | "connected" | "disconnected" | "rejected";

export type PopupRequest =
  | { kind: "status"; tabId?: number }
  | { kind: "pair"; settings: Settings }
  | { kind: "delegate"; tabId: number }
  | { kind: "revoke"; tabId: number }
  | { kind: "managed_tab"; windowId?: number; url?: string }
  | { kind: "takeover"; tabId: number; active: boolean }
  | { kind: "stop_all" };

export interface PopupStatus {
  state: ConnectionState;
  endpoint: string;
  paired: boolean;
  error?: string;
  current?: BrowserTabInfo;
  delegated: (BrowserTabInfo & { paused: boolean })[];
}

export type PopupResponse = { ok: true; status?: PopupStatus } | { ok: false; error: string };

export function podEndpoint(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol === "http:") url.protocol = "ws:";
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "wss:" && !(url.protocol === "ws:" && local)) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("Use a secure WebSocket URL or a loopback ws:// address");
  }
  if (url.pathname === "/") url.pathname = "/ws/chrome-ext";
  return url.toString();
}
