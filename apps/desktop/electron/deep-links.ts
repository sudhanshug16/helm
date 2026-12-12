/**
 * `helm://` deep links (chat debug links: `helm://chat/thread/<id>`, `helm://chat/studio/<appId>`).
 *
 * They arrive as macOS `open-url`, as a `second-instance` argv (Linux / Windows), or in this
 * process's own argv on a cold start — usually before the renderer has subscribed. The queue holds
 * them until the shell calls `take()` once it is ready, then forwards new links live.
 */
import { parseChatDebugUri } from "@helm/protocol";

export const HELM_PROTOCOL = "helm";

/** A supported `helm://` link (validated), or `undefined`. */
export function normalizeDeepLink(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (text.length > 1_024 || !/^helm:\/\//i.test(text)) return undefined;
  return parseChatDebugUri(text) ? text : undefined;
}

/** The first supported `helm://` link in a process argv (cold start / `second-instance`). */
export function deepLinkFromArgv(argv: readonly string[]): string | undefined {
  for (const arg of argv) {
    const link = normalizeDeepLink(arg);
    if (link) return link;
  }
  return undefined;
}

export class DeepLinkQueue {
  private pending: string[] = [];
  private ready = false;

  constructor(private readonly send: (url: string) => boolean) {}

  /** Deliver now when the renderer is listening, else buffer (newest 10). Returns false for unsupported links. */
  push(raw: unknown): boolean {
    const url = normalizeDeepLink(raw);
    if (!url) return false;
    if (this.ready && this.send(url)) return true;
    this.pending.push(url);
    if (this.pending.length > 10) this.pending.splice(0, this.pending.length - 10);
    return true;
  }

  /** The renderer is subscribed: hand over everything buffered and deliver live from now on. */
  take(): string[] {
    this.ready = true;
    const out = this.pending;
    this.pending = [];
    return out;
  }

  /** The renderer went away (reload / window closed): buffer again until the next `take()`. */
  reset(): void {
    this.ready = false;
  }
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
