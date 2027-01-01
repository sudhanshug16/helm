import { formatChatDebugUri, type ChatDebugTarget, type HubStatus } from "@helm/protocol";
import type { CallSystemFn } from "./helm-client";

/**
 * "Copy debug link" for any Helm chat (Agent threads, the Agent drawer, Board tasks, Studio chat):
 * a Hub link another agent on any machine can open (`https://<hub>/d/<token>`), the local
 * `helm://chat/...` link (this pod / Helm Desktop), or the full redacted Markdown report.
 */
export type DebugLinkMode = "auto" | "hub" | "local" | "markdown";

export interface DebugLinkDeps {
  callSystem: CallSystemFn;
  notify(message: string): void;
  /** Clipboard writer (default `navigator.clipboard.writeText`). */
  copy?(text: string): Promise<void>;
}

export interface DebugLinkResult {
  ok: boolean;
  /** What actually landed on the clipboard. */
  copied?: "hub" | "local" | "markdown";
  text?: string;
  error?: string;
}

/** A Hub that `debug.publishChat` can upload to: URL + key configured and enabled. */
export const hubUsable = (status: Pick<HubStatus, "configured" | "config"> | null | undefined): boolean =>
  Boolean(status?.configured && status.config.enabled);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const defaultCopy = async (text: string) => {
  await navigator.clipboard.writeText(text);
};

export async function readHubStatus(callSystem: CallSystemFn): Promise<HubStatus | null> {
  try {
    return await callSystem("hub.status", {});
  } catch {
    return null;
  }
}

function shortDate(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/**
 * Copy a debug link for `target`. `auto` (the primary click) uploads to the Hub when one is
 * configured and falls back to the local `helm://` link when it isn't or the upload fails. Never
 * throws: every outcome is reported through `notify`.
 */
export async function copyChatDebugLink(target: ChatDebugTarget, mode: DebugLinkMode, deps: DebugLinkDeps): Promise<DebugLinkResult> {
  const copy = deps.copy ?? defaultCopy;
  const uri = formatChatDebugUri(target);
  const put = async (kind: "hub" | "local" | "markdown", text: string, message: string): Promise<DebugLinkResult> => {
    try {
      await copy(text);
    } catch {
      deps.notify("Couldn’t copy to the clipboard");
      return { ok: false, error: "clipboard" };
    }
    deps.notify(message);
    return { ok: true, copied: kind, text };
  };

  if (mode === "local") return put("local", uri, "Copied local debug link (helm://)");

  if (mode === "markdown") {
    try {
      const { markdown } = await deps.callSystem("debug.inspectChat", { ref: uri });
      return put("markdown", markdown, "Copied debug report (Markdown, redacted)");
    } catch (error) {
      deps.notify(`Couldn’t build the debug report: ${errorText(error)}`);
      return { ok: false, error: errorText(error) };
    }
  }

  const status = await readHubStatus(deps.callSystem);
  if (!hubUsable(status)) {
    if (mode === "hub") {
      deps.notify("Connect your company in Settings › Company to share debug links across computers.");
      return { ok: false, error: "hub_not_configured" };
    }
    return put("local", uri, "Copied local debug link (helm://). Connect a Helm Hub to share it across machines.");
  }
  try {
    const published = await deps.callSystem("debug.publishChat", { ref: uri });
    return put("hub", published.hubUrl, `Copied Hub debug link · redacted · expires ${shortDate(published.expiresAt)}`);
  } catch (error) {
    if (mode === "hub") {
      deps.notify(`Hub upload failed: ${errorText(error)}`);
      return { ok: false, error: errorText(error) };
    }
    const fallback = await put("local", uri, `Hub upload failed (${errorText(error)}). Copied the local helm:// link instead.`);
    return { ...fallback, error: errorText(error) };
  }
}
