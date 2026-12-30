import { z } from "zod";
import { BrowserAction, newId, type BrowserActionResult, type BrowserCapability, type PodId } from "@helm/protocol";
import type { Logger } from "../util/log";
import { BrowserError, type ExtensionHub } from "./extension-hub";
import type { CdpBrowserPod } from "./cdp-browser";
import type { PlaywrightPod } from "./playwright-pod";

export const BrowserMode = z.enum(["user-chrome", "managed-pod", "auto"]);
export type BrowserMode = z.infer<typeof BrowserMode>;

export const BrowserRouteRequest = z.object({
  mode: BrowserMode.default("auto"),
  /** Run on this pod (forwarded over the mesh when remote). */
  affinityPodId: z.string().optional(),
  tabId: z.number().int().optional(),
  action: BrowserAction,
  runId: z.string().optional(),
  timeoutMs: z.number().int().positive().max(120_000).default(15_000),
  /** Set by forwarding pods: execute locally only, never re-forward. */
  noForward: z.boolean().default(false),
});
export type BrowserRouteRequest = z.input<typeof BrowserRouteRequest>;

export interface BrowserRouteResult extends BrowserActionResult {
  podId: string;
  via: BrowserCapability;
  tabId?: number;
  /** Pods tried before success (failover trail). */
  attempts: { podId: string; via?: BrowserCapability; error: string }[];
  /** The tab is under human control; the agent should wait or ask the owner. */
  humanTakeover?: boolean;
}

export interface BrowserPeer {
  podId: string;
  baseUrl: string;
  browsers: BrowserCapability[];
}

export interface BrowserPeerDirectory {
  /** Online peers (excluding self) and their advertised browser capabilities. */
  browserPeers(): BrowserPeer[];
  /** Authenticated POST to a peer. */
  postToPeer(baseUrl: string, path: string, body: unknown, timeoutMs: number): Promise<Response>;
}

/** Someone pressed Stop: another browser must not do the step instead. */
const isStopped = (error: unknown): boolean => error instanceof BrowserError && error.code === "stopped";

/**
 * Declarative browser requests routed across the mesh: local preferred
 * capability first (user's delegated Chrome tab or managed Playwright), then
 * any healthy peer advertising the needed capability. Human takeover is a
 * terminal, non-failover outcome — the human is driving that tab.
 */
export class BrowserRouter {
  constructor(
    private readonly opts: {
      podId: PodId;
      hub: ExtensionHub;
      playwright: PlaywrightPod;
      cdpBrowser?: CdpBrowserPod;
      peers: () => BrowserPeerDirectory | undefined;
      logger: Logger;
    },
  ) {}

  /** Capabilities this pod can currently serve. */
  localCapabilities(): BrowserCapability[] {
    const caps: BrowserCapability[] = [];
    if (this.opts.hub.connected) caps.push("chrome_extension");
    if (this.opts.cdpBrowser?.available || this.opts.playwright.available) caps.push("managed_playwright");
    return caps;
  }

  /** Only for the browser the person uses: nobody sees the pod's own. */
  requestTakeover(tabId: number, reason: string): void {
    const { hub, cdpBrowser, playwright } = this.opts;
    if (!hub.tabs().some((tab) => tab.tabId === tabId) && (cdpBrowser?.hasTab(tabId) || playwright.hasTab(tabId))) {
      throw new BrowserError(`Tab ${tabId} is in the pod's own browser, which the person can't see. Open the page with mode "user-chrome" and ask for help there.`, "unavailable");
    }
    hub.requestTakeover(tabId, reason);
  }

  private wanted(mode: BrowserMode): BrowserCapability[] {
    if (mode === "user-chrome") return ["chrome_extension"];
    if (mode === "managed-pod") return ["managed_playwright"];
    return ["chrome_extension", "managed_playwright"];
  }

  async route(input: BrowserRouteRequest): Promise<BrowserRouteResult> {
    const req = BrowserRouteRequest.parse(input);
    const attempts: BrowserRouteResult["attempts"] = [];
    const selfId = this.opts.podId;

    if (req.affinityPodId && req.affinityPodId !== selfId && !req.noForward) {
      const peer = this.opts.peers()?.browserPeers().find((p) => p.podId === req.affinityPodId);
      if (!peer) throw new BrowserError(`pod ${req.affinityPodId} is not online`, "unavailable");
      return this.forward(peer, req, attempts);
    }

    const { cdpBrowser, playwright } = this.opts;
    const wanted: BrowserCapability[] = req.tabId !== undefined && req.mode === "auto"
      ? [cdpBrowser?.hasTab(req.tabId) || playwright.hasTab(req.tabId) ? "managed_playwright" : "chrome_extension"]
      : this.wanted(req.mode);
    for (const cap of wanted) {
      try {
        return { ...(await this.runLocal(cap, req)), attempts };
      } catch (e) {
        if (e instanceof BrowserError && e.code === "human_takeover") {
          return {
            requestId: newId("browserAction"),
            ok: false,
            error: e.message,
            podId: selfId,
            via: cap,
            tabId: req.tabId,
            attempts,
            humanTakeover: true,
          };
        }
        if (isStopped(e)) throw e;
        attempts.push({ podId: selfId, via: cap, error: (e as Error).message });
      }
    }

    if (!req.noForward && !req.affinityPodId && req.tabId === undefined) {
      const peers = (this.opts.peers()?.browserPeers() ?? []).filter((p) => p.browsers.some((b) => wanted.includes(b)));
      // Prefer peers with the user's real Chrome when the mode allows it.
      peers.sort((a, b) => Number(b.browsers.includes("chrome_extension")) - Number(a.browsers.includes("chrome_extension")));
      for (const peer of peers) {
        try {
          return await this.forward(peer, req, attempts);
        } catch (e) {
          if (isStopped(e)) throw e;
          attempts.push({ podId: peer.podId, error: (e as Error).message });
        }
      }
    }
    const summary = attempts.map((a) => `${a.podId}${a.via ? `/${a.via}` : ""}: ${a.error}`).join("; ");
    throw new BrowserError(`no browser available for mode ${req.mode}${summary ? ` (${summary})` : ""}`, "unavailable");
  }

  private async runLocal(cap: BrowserCapability, req: z.output<typeof BrowserRouteRequest>): Promise<Omit<BrowserRouteResult, "attempts">> {
    if (cap === "chrome_extension") {
      if (!this.opts.hub.connected) throw new BrowserError("no Chrome extension connected", "no_session");
      const tab = this.opts.hub.pickTab(req.tabId);
      if (!tab) throw new BrowserError(req.tabId !== undefined ? `tab ${req.tabId} is not delegated` : "no delegated Chrome tab", "no_tab");
      if (tab.paused) throw new BrowserError("Human takeover is active on this tab", "human_takeover");
      const result = await this.opts.hub.action({
        tabId: tab.tabId,
        action: req.action,
        timeoutMs: req.timeoutMs,
        ...(req.runId && /^run_/.test(req.runId) ? { runId: req.runId as `run_${string}` } : {}),
      }, tab.sessionId);
      return { ...result, podId: this.opts.podId, via: "chrome_extension", tabId: tab.tabId };
    }
    const { cdpBrowser, playwright } = this.opts;
    const input = { requestId: newId("browserAction"), tabId: req.tabId, action: req.action, timeoutMs: req.timeoutMs };
    let cdpFailure: unknown;
    if (cdpBrowser && (req.tabId === undefined ? (await cdpBrowser.detect()).available : cdpBrowser.hasTab(req.tabId))) {
      try {
        const result = await cdpBrowser.action(input);
        return { ...result, podId: this.opts.podId, via: "managed_playwright" };
      } catch (error) {
        if (req.tabId !== undefined || cdpBrowser.running || isStopped(error)) throw error;
        cdpFailure = error;
      }
    }
    if (req.tabId !== undefined && !playwright.hasTab(req.tabId)) throw new BrowserError(`No managed tab ${req.tabId}`, "no_tab");
    if (!(await playwright.detect())) {
      throw cdpFailure ?? new BrowserError("Managed browser unavailable on this pod", "unavailable");
    }
    const result = await playwright.action(input);
    return { ...result, podId: this.opts.podId, via: "managed_playwright" };
  }

  private async forward(peer: BrowserPeer, req: z.output<typeof BrowserRouteRequest>, attempts: BrowserRouteResult["attempts"]): Promise<BrowserRouteResult> {
    const dir = this.opts.peers();
    if (!dir) throw new BrowserError("mesh is not running", "unavailable");
    const res = await dir.postToPeer(peer.baseUrl, "/api/mesh/browser/action", { ...req, noForward: true, affinityPodId: undefined }, req.timeoutMs + 10_000);
    const body = (await res.json().catch(() => ({}))) as Partial<BrowserRouteResult> & { error?: string; code?: string };
    if (!res.ok) throw new BrowserError(body.error ?? `peer HTTP ${res.status}`, body.code === "stopped" ? "stopped" : "unavailable");
    this.opts.logger.info("browser action served by peer", { peer: peer.podId, via: body.via });
    return { ...(body as BrowserRouteResult), attempts: [...attempts, ...(body.attempts ?? [])] };
  }
}
