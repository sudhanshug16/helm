import { useCallback, useEffect, useRef, useState } from "react";
import { LogIn, LogOut, RefreshCw } from "lucide-react";
import type { McpOAuthStatus, McpServerConfig } from "@helm/protocol";
import type { McpOAuthApi } from "../lib/helm-client";
import { openExternal, Pill, Spinner, useAction, type Tone } from "./ui";

/** Poll cadence and ceiling while the user signs in in their browser. */
export const MCP_OAUTH_POLL_MS = 1500;
export const MCP_OAUTH_POLL_TIMEOUT_MS = 120_000;

/** `"mcp:read mcp:write"` / `"mcp:read, mcp:write"` → `["mcp:read", "mcp:write"]` (deduped). */
export function parseScopes(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
}

/** Status pill for an MCP server's OAuth sign-in (no status yet = sign-in required). */
export function mcpOAuthBadge(status?: Pick<McpOAuthStatus, "state">): { label: string; tone: Tone } {
  switch (status?.state) {
    case "authorized": return { label: "Authorized", tone: "ok" };
    case "pending": return { label: "Pending", tone: "info" };
    case "expired": return { label: "Expired", tone: "warn" };
    case "error": return { label: "Error", tone: "bad" };
    default: return { label: "Sign in required", tone: "warn" };
  }
}

/** HTTP servers with OAuth turned on, or with OAuth state on the pod, get sign-in controls. */
export function showsMcpOAuth(server: Pick<McpServerConfig, "transport" | "oauth">, status?: McpOAuthStatus): boolean {
  return server.transport === "http" && server.oauth?.enabled !== false && (!!server.oauth?.enabled || !!status);
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

export interface McpOAuthPollOptions {
  api: Pick<McpOAuthApi, "mcpOAuthStatus">;
  serverId: string;
  signal?: AbortSignal;
  intervalMs?: number;
  timeoutMs?: number;
  onStatus?: (status: McpOAuthStatus) => void;
  now?: () => number;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Poll `mcp.oauth.status` until the server is `authorized` or `error`, the timeout passes, or `signal` aborts. */
export async function pollMcpOAuth(opts: McpOAuthPollOptions): Promise<McpOAuthStatus | undefined> {
  const { api, serverId, signal } = opts;
  const now = opts.now ?? Date.now;
  const wait = opts.wait ?? sleep;
  const deadline = now() + (opts.timeoutMs ?? MCP_OAUTH_POLL_TIMEOUT_MS);
  let last: McpOAuthStatus | undefined;
  while (!signal?.aborted && now() < deadline) {
    await wait(opts.intervalMs ?? MCP_OAUTH_POLL_MS, signal);
    if (signal?.aborted) break;
    try {
      last = (await api.mcpOAuthStatus(serverId, signal)).statuses.find((s) => s.serverId === serverId) ?? last;
    } catch (error) {
      if (signal?.aborted) break;
      throw error;
    }
    if (last) opts.onStatus?.(last);
    if (last?.state === "authorized" || last?.state === "error") return last;
  }
  return last;
}

/** Start sign-in, open the authorization page in the system browser, and wait for the daemon's callback. */
export async function signInMcpOAuth(opts: Omit<McpOAuthPollOptions, "api"> & {
  api: Pick<McpOAuthApi, "mcpOAuthStart" | "mcpOAuthStatus">;
  scopes?: string[];
  open?: (url: string) => Promise<void>;
}): Promise<McpOAuthStatus | undefined> {
  const { authorizeUrl } = await opts.api.mcpOAuthStart(opts.serverId, opts.scopes, opts.signal);
  await (opts.open ?? openExternal)(authorizeUrl);
  return pollMcpOAuth(opts);
}

/**
 * One browser sign-in at a time per view; polling stops when the view unmounts or another sign-in
 * starts. `onDone` runs with the final status (undefined after a timeout).
 */
export function useMcpOAuthSignIn(api: McpOAuthApi, handlers: {
  onStatus?: (status: McpOAuthStatus) => void;
  onDone?: (serverId: string, status: McpOAuthStatus | undefined) => void | Promise<void>;
  onError?: (error: unknown) => void;
}) {
  const [busyId, setBusyId] = useState<string>();
  const controller = useRef<AbortController | undefined>(undefined);
  const latest = useRef(handlers);
  latest.current = handlers;
  useEffect(() => () => controller.current?.abort(), []);
  const signIn = useCallback(async (serverId: string, scopes?: string[]) => {
    controller.current?.abort();
    const ctl = new AbortController();
    controller.current = ctl;
    setBusyId(serverId);
    try {
      const final = await signInMcpOAuth({ api, serverId, scopes, signal: ctl.signal, onStatus: (s) => latest.current.onStatus?.(s) });
      if (!ctl.signal.aborted) await latest.current.onDone?.(serverId, final);
    } catch (error) {
      if (!ctl.signal.aborted) latest.current.onError?.(error);
    } finally {
      if (controller.current === ctl) {
        controller.current = undefined;
        setBusyId(undefined);
      }
    }
  }, [api]);
  const cancel = useCallback(() => {
    controller.current?.abort();
    controller.current = undefined;
    setBusyId(undefined);
  }, []);
  return { busyId, signIn, cancel };
}

/** Status pill, granted scopes, and Sign in / Refresh / Disconnect for one MCP server. */
export function McpOAuthControls({ serverId, serverName, status, signingIn, onSignIn, onRefresh, onDisconnect }: {
  serverId: string;
  serverName?: string;
  status?: McpOAuthStatus;
  signingIn?: boolean;
  onSignIn: () => void;
  onRefresh: () => Promise<void>;
  onDisconnect: () => Promise<void>;
}) {
  const action = useAction();
  const [confirming, setConfirming] = useState(false);
  const badge = signingIn ? { label: "Waiting for browser…", tone: "info" as Tone } : mcpOAuthBadge(status);
  const authorized = status?.state === "authorized";
  const label = serverName || serverId;
  const tooltip = [status?.authorizationServer && `Issuer ${status.authorizationServer}`, status?.lastError].filter(Boolean).join(" · ") || undefined;
  return <div className="flex items-center gap-1.5" data-oauth-state={status?.state ?? "disconnected"}>
    <Pill tone={badge.tone} title={tooltip}>{signingIn && <Spinner size={9} />}{badge.label}</Pill>
    {authorized && status.scopes.length > 0 && <span className="max-w-[160px] truncate font-mono text-2xs text-fg-3" title={status.scopes.join(" ")}>{status.scopes.join(" ")}</span>}
    {authorized ? <>
      <button type="button" className="icon-btn size-6" title="Refresh token" aria-label={`Refresh OAuth token for ${label}`} disabled={action.busy}
        onClick={() => void action.run(onRefresh)}>{action.busy ? <Spinner size={11} /> : <RefreshCw size={12} />}</button>
      {confirming
        ? <button type="button" className="btn btn-danger h-6 px-2 text-xs" autoFocus disabled={action.busy} onBlur={() => setConfirming(false)}
          onClick={() => void action.run(async () => { setConfirming(false); await onDisconnect(); })}>Disconnect?</button>
        : <button type="button" className="btn btn-ghost h-6 px-2 text-xs" aria-label={`Disconnect ${label}`} onClick={() => setConfirming(true)}><LogOut size={11} /> Disconnect</button>}
    </> : <button type="button" className="btn h-6 px-2 text-xs" aria-label={`Sign in to ${label}`} disabled={signingIn} onClick={onSignIn}>
      <LogIn size={11} /> {status?.state === "expired" || status?.state === "error" ? "Re-sign in" : "Sign in"}</button>}
  </div>;
}
