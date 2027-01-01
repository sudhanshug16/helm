/**
 * `helm://` deep links: chat debug links (`helm://chat/thread/<id>`, `helm://chat/studio/<appId>`), and
 * `helm://join?link=…` from the page of a Hub's join link.
 *
 * They arrive as macOS `open-url`, as a `second-instance` argv (Linux), or in this
 * process's own argv on a cold start.
 */
import { parseChatDebugUri, parseHubJoinLink } from "@helm/protocol";

export const HELM_PROTOCOL = "helm";

/** A supported `helm://` link (validated), or `undefined`. */
export function normalizeDeepLink(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (text.length > 1_024 || !/^helm:\/\//i.test(text)) return undefined;
  return parseChatDebugUri(text) || parseHubJoinLink(text) ? text : undefined;
}

/** The first supported `helm://` link in a process argv (cold start / `second-instance`). */
export function deepLinkFromArgv(argv: readonly string[]): string | undefined {
  for (const arg of argv) {
    const link = normalizeDeepLink(arg);
    if (link) return link;
  }
  return undefined;
}

/**
 * Register Helm as the OS handler for `helm://`. Packaged builds only by default, so a dev checkout
 * or a test run never steals the scheme from the installed app (`HELM_REGISTER_PROTOCOL=1` opts in;
 * dev registrations pass the entry script so the OS relaunches `electron <script>`).
 */
export function registerHelmProtocol(app: {
  isPackaged: boolean;
  setAsDefaultProtocolClient(protocol: string, path?: string, args?: string[]): boolean;
}, env: NodeJS.ProcessEnv = process.env, argv: readonly string[] = process.argv, execPath = process.execPath): boolean {
  if (env.HELM_REGISTER_PROTOCOL === "0") return false;
  if (app.isPackaged) return app.setAsDefaultProtocolClient(HELM_PROTOCOL);
  if (env.HELM_REGISTER_PROTOCOL !== "1" || !argv[1]) return false;
  return app.setAsDefaultProtocolClient(HELM_PROTOCOL, execPath, [argv[1]]);
}
