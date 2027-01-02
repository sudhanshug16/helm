import type { HelmCore } from "@helm/core";
import type { AppConnectionMatch, AppDoc, AppSourceErrorKind } from "@helm/protocol";
import type { McpCallResult, McpToolInfo } from "../tools/mcp-client";
import type { McpOAuthManager } from "../tools/mcp-oauth";
import { toolUiMeta, toolUndoableHint } from "./schema-watch";
import { matchAppConnections, type RuntimeMcpClient } from "./sources";

export type AppMcpDoorErrorCode =
  | "not_declared"
  | "missing"
  | "needs_signin"
  | "needs_consent"
  | "tool_missing"
  | "not_read_only"
  | "needs_confirm";

export interface MappedDoorError {
  errorKind: AppSourceErrorKind;
  helmCode: "bad_request" | "forbidden" | "unauthorized";
  canRetry: boolean;
  canFixWithHelm: boolean;
}

/**
 * Single canonical mapping from `AppMcpDoorErrorCode` to `AppSourceErrorKind` & retry/fix flags.
 * Used by records/tool/script sources, actions, history, comments, and pictures so every surface
 * speaks the exact same language for the same connection state.
 */
export function mapDoorErrorCode(code: AppMcpDoorErrorCode): MappedDoorError {
  switch (code) {
    case "missing":
    case "needs_signin":
    case "needs_consent":
      return { errorKind: "not_signed_in", helmCode: "unauthorized", canRetry: true, canFixWithHelm: false };
    case "not_read_only":
      return { errorKind: "broken", helmCode: "bad_request", canRetry: false, canFixWithHelm: true };
    case "not_declared":
    case "tool_missing":
    case "needs_confirm":
      return { errorKind: "not_allowed", helmCode: "forbidden", canRetry: false, canFixWithHelm: false };
  }
}

export interface SlotConnectionProblem {
  code: "missing" | "needs_signin" | "needs_consent";
  errorKind: "not_signed_in";
  message: string;
  canRetry: true;
  canFixWithHelm: false;
}

/**
 * Single canonical mapping from a connection slot's match state (`missing`, `needs_signin`,
 * `needs_consent`, `ambiguous`) to its error code, `errorKind` ("not_signed_in"), and plain-English prompt.
 * Returns `null` when the slot is matched and ready to call.
 */
export function slotProblemForMatch(
  match: AppConnectionMatch | undefined,
  fallbackLabel: string,
  verb: "load" | "run" = "load",
): SlotConnectionProblem | null {
  const label = match?.name || fallbackLabel;
  if (!match || match.state === "missing") {
    return {
      code: "missing",
      errorKind: "not_signed_in",
      message: verb === "run" ? `Connect "${label}" before running this.` : `Connect "${label}" to load this.`,
      canRetry: true,
      canFixWithHelm: false,
    };
  }
  if (match.state === "needs_signin") {
    return {
      code: "needs_signin",
      errorKind: "not_signed_in",
      message: verb === "run" ? `Sign in to ${label} before running this.` : `Sign in to ${label} to see this.`,
      canRetry: true,
      canFixWithHelm: false,
    };
  }
  if (match.state !== "matched" || !match.boundConnectionId) {
    return {
      code: "needs_consent",
      errorKind: "not_signed_in",
      message:
        verb === "run"
          ? `Choose which "${label}" connection this app may use before running this.`
          : `Choose which "${label}" connection this app may read from.`,
      canRetry: true,
      canFixWithHelm: false,
    };
  }
  return null;
}

export class AppMcpDoorError extends Error {
  constructor(
    public readonly code: AppMcpDoorErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AppMcpDoorError";
  }
}

export type AppMcpTarget =
  | {
      kind: "app";
      doc: AppDoc;
      slotBindings: Readonly<Record<string, string>>;
      slot: string;
    }
  | {
      kind: "direct";
      connectionId: string;
    };

export interface AppMcpDoorDeps {
  core?: HelmCore;
  mcp: RuntimeMcpClient;
  mcpOAuth?: Pick<McpOAuthManager, "status" | "hasTokens">;
}

export interface CallAppMcpToolInput {
  target: AppMcpTarget;
  tool: string;
  args: Record<string, unknown>;
  mode: "read" | "write";
  /** Required for `mode === "write"` unless the tool is read-only or `allowUndoableSkip` applies. */
  confirmed?: boolean;
  /** True only when the action is non-code, non-destructive, undoable, and explicitly opted into `skipIfUndoable`. */
  allowUndoableSkip?: boolean;
  /** True only for a native page-record comment (`record_comment_add`) whose UI showed the person's bound connection name. */
  allowCommentSkip?: boolean;
  /** Pre-discovered tools for the resolved connection to avoid redundant `tools/list` round trips. */
  tools?: readonly McpToolInfo[];
  meta?: Record<string, unknown>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Single enforcement door for EVERY MCP tool call made by Helm Apps.
 *
 * Checks before any tool runs:
 *  1. Connection is declared by the app, matched, enabled, signed in, and allowed by the person.
 *  2. Tool exists on that connection.
 *  3. Reading (`mode: "read"`) only runs tools explicitly marked `readOnlyHint: true` and not `destructiveHint: true`.
 *  4. Writing (`mode: "write"`) requires `confirmed: true` unless the tool is read-only or explicitly allowed to skip as non-destructive undoable.
 */
export async function callAppMcpTool(
  input: CallAppMcpToolInput,
  deps: AppMcpDoorDeps,
): Promise<McpCallResult> {
  let connId: string;
  let connLabel: string;

  if (input.target.kind === "app") {
    const target = input.target;
    if (!deps.core) {
      throw new AppMcpDoorError("not_declared", "App connection checks require local core state.");
    }
    const matches = matchAppConnections(target.doc, target.slotBindings, {
      core: deps.core,
      mcp: deps.mcp,
      mcpOAuth: deps.mcpOAuth,
    });
    const slotMatch = matches.find((m) => m.slot === target.slot);
    if (!slotMatch) {
      throw new AppMcpDoorError("not_declared", `Connection "${target.slot}" is not declared by this app.`);
    }
    connLabel = slotMatch.name;
    const problem = slotProblemForMatch(slotMatch, connLabel, input.mode === "write" ? "run" : "load");
    if (problem) {
      throw new AppMcpDoorError(problem.code, problem.message);
    }
    connId = slotMatch.boundConnectionId!;
  } else {
    connId = input.target.connectionId;
    connLabel = connId;
  }

  const cfg = deps.mcp.get(connId);
  if (!cfg || !cfg.enabled) {
    throw new AppMcpDoorError("missing", `Connection "${connLabel}" is not connected.`);
  }
  connLabel = cfg.name || cfg.id;

  if (input.target.kind === "direct" && cfg.oauth?.enabled && deps.mcpOAuth) {
    const status = deps.mcpOAuth.status(cfg.id);
    if (status?.state !== "authorized") {
      throw new AppMcpDoorError("needs_signin", `Sign in to ${connLabel} before using this.`);
    }
  }

  const tools =
    input.tools ??
    (await deps.mcp.discoverTools(connId, {
      timeoutMs: input.timeoutMs ?? 15_000,
      ...(input.signal ? { signal: input.signal } : {}),
    }));

  const toolDef = tools.find((t) => t.name === input.tool);
  if (!toolDef) {
    throw new AppMcpDoorError("tool_missing", `Tool "${input.tool}" is not available on "${connLabel}".`);
  }

  const isDestructive = toolDef.annotations?.destructiveHint === true;
  const isReadOnly = toolDef.annotations?.readOnlyHint === true && !isDestructive;

  if (input.mode === "read") {
    if (!isReadOnly) {
      throw new AppMcpDoorError(
        "not_read_only",
        `"${toolDef.name}" is not marked read-only, so Helm will not run it while reading.`,
      );
    }
  } else {
    const isUndoable = !isDestructive && toolUndoableHint(toolDef);
    const hasServerConfirm = Boolean(toolUiMeta(toolDef)?.confirm);
    const canSkipComment =
      input.allowCommentSkip === true &&
      toolDef.name === "record_comment_add" &&
      !isDestructive &&
      !hasServerConfirm;
    const canSkipConfirm =
      isReadOnly ||
      canSkipComment ||
      (input.allowUndoableSkip === true && isUndoable && !isDestructive && !hasServerConfirm);
    if (!canSkipConfirm && input.confirmed !== true) {
      throw new AppMcpDoorError(
        "needs_confirm",
        `Confirm "${toolDef.name}" on ${connLabel} before running it.`,
      );
    }
  }

  return await deps.mcp.callTool(connId, toolDef.name, input.args, {
    ...(input.meta ? { meta: input.meta } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}
