import { z } from "zod";
import { BrowserAction, newId, type BrowserActionResult, type BrowserCapability, type PodBrowserTab, type PodId } from "@helm/protocol";
import type { Logger } from "../util/log";
import { BrowserError, type ArdiaHub } from "./ardia-hub";
import type { CdpBrowserPod } from "./cdp-browser";
import { BLOOD_NOTE } from "./public-page";

export const BrowserMode = z.enum(["user-chrome", "managed-pod", "public", "auto"]);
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
  /** Which of the pod's own browsers did it. */
  engine?: CdpBrowserPod["engine"];
  /** For the agent: Blood shows this page badly, and what to do about it. */
  note?: string;
  tabId?: number;
  /** Pods tried before success (failover trail). */
  attempts: { podId: string; via?: BrowserCapability; error: string }[];
  /** The tab is under human control; the agent should wait or ask the owner. */
  humanTakeover?: boolean;
}

export interface PodTabOpened {
  tab: PodBrowserTab;
  tabs: PodBrowserTab[];
  engine: CdpBrowserPod["engine"];
  /** For the agent: which browser this is and, when Blood should have had the page, why it doesn't. */
  note?: string;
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
 * capability first (a tab agents may use in Ardia, or the managed browser), then
 * any healthy peer advertising the needed capability. Human takeover is a
 * terminal, non-failover outcome — the human is driving that tab.
 */
export class BrowserRouter {
  /** The pod's own browser that got the last page. With mode auto, an action without a tabId is meant for that page. */
  private lastOpened?: CdpBrowserPod;

  constructor(
    private readonly opts: {
      podId: PodId;
      hub: ArdiaHub;
      /** Chromium. */
      cdpBrowser: CdpBrowserPod;
      /** Blood Browser, for signed-out public pages. */
      publicBrowser?: CdpBrowserPod;
      peers: () => BrowserPeerDirectory | undefined;
      logger: Logger;
    },
  ) {}

  /** Capabilities this pod can currently serve. */
  localCapabilities(): BrowserCapability[] {
    const caps: BrowserCapability[] = [];
    if (this.opts.hub.connected) caps.push("chrome_extension");
    if (this.opts.cdpBrowser.available || this.opts.publicBrowser) caps.push("managed_playwright");
    return caps;
  }

  /** Closes a tab of the pod's own, whichever browser it is in. */
  closePodTab(tabId: number): Promise<{ ok: boolean; tabs: PodBrowserTab[] }> {
    const { cdpBrowser, publicBrowser } = this.opts;
    return (publicBrowser?.hasTab(tabId) ? publicBrowser : cdpBrowser).closeTab(tabId);
  }

  hasPodTab(tabId: number): boolean {
    return this.opts.cdpBrowser.hasTab(tabId) || !!this.opts.publicBrowser?.hasTab(tabId);
  }

  /**
   * Opens a page in one of the pod's own browsers. Blood Browser gets every address, unless Chromium is asked for with
   * `managed-pod`, a pinned tab or a saved Web App. Only here can Chromium take over, with a tab of its own, when Blood
   * can't show the page: a tab that is open never changes browsers.
   */
  async openPodTab(input: { url?: string; appId?: string; pinned?: boolean; activate?: boolean; mode: BrowserMode }): Promise<PodTabOpened> {
    const { mode, ...tab } = input;
    const { cdpBrowser, publicBrowser } = this.opts;
    const forBlood = mode !== "managed-pod" && tab.url && !tab.appId && !tab.pinned;
    let why: string | undefined;
    if (forBlood && publicBrowser) {
      let tabId: number | undefined;
      try {
        ({ tab: { tabId } } = await publicBrowser.openTab(tab));
        why = await publicBrowser.checkPublicPage(tabId);
        if (!why) {
          this.lastOpened = publicBrowser;
          return { ...(await publicBrowser.updateTab({ tabId })), engine: publicBrowser.engine, note: BLOOD_NOTE };
        }
      } catch (e) {
        if (isStopped(e)) throw e;
        why = (e as Error).message;
      }
      if (tabId !== undefined) await publicBrowser.closeTab(tabId).catch(() => undefined);
    } else if (mode === "public") {
      why = publicBrowser ? "Web Apps and pinned tabs don't open there" : "this computer doesn't have it";
    }
    try {
      const note = why && `Opened in the pod's Chromium, not in Blood Browser: ${why}. This is a new tab with Chromium's own cookies; nothing was carried over.`;
      const opened = await cdpBrowser.openTab(tab);
      this.lastOpened = cdpBrowser;
      return { ...opened, engine: cdpBrowser.engine, ...(note && { note }) };
    } catch (e) {
      if (!why || isStopped(e)) throw e;
      throw new BrowserError(`${(e as Error).message}. Blood Browser didn't show the page either: ${why}`, "unavailable");
    }
  }

  /** Only for the browser the person uses: nobody sees the pod's own. */
  requestTakeover(tabId: number, reason: string): void {
    const { hub } = this.opts;
    if (!hub.tabs().some((tab) => tab.tabId === tabId) && this.hasPodTab(tabId)) {
      throw new BrowserError(`Tab ${tabId} is in the pod's own browser, which the person can't see. Open the page with mode "user-chrome" and ask for help there.`, "unavailable");
    }
    hub.requestTakeover(tabId, reason);
  }

  private wanted(mode: BrowserMode): BrowserCapability[] {
    if (mode === "user-chrome") return ["chrome_extension"];
    if (mode === "managed-pod" || mode === "public") return ["managed_playwright"];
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

    const wanted: BrowserCapability[] = req.tabId !== undefined && req.mode === "auto"
      ? [this.hasPodTab(req.tabId) ? "managed_playwright" : "chrome_extension"]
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
      // Prefer peers where Ardia is connected when the mode allows it.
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
      this.opts.hub.assertConnected();
      const tab = this.opts.hub.pickTab(req.tabId);
      if (!tab) throw new BrowserError(req.tabId !== undefined ? `tab ${req.tabId} is not delegated` : "no tab in Ardia is open to agents: open one with helm_browser_open, mode user-chrome", "no_tab");
      if (tab.paused) throw new BrowserError("Human takeover is active on this tab", "human_takeover");
      const result = await this.opts.hub.action({
        tabId: tab.tabId,
        action: req.action,
        timeoutMs: req.timeoutMs,
        ...(req.runId && /^run_/.test(req.runId) ? { runId: req.runId as `run_${string}` } : {}),
      }, tab.sessionId);
      return { ...result, podId: this.opts.podId, via: "chrome_extension", tabId: tab.tabId };
    }
    const { cdpBrowser, publicBrowser } = this.opts;
    const inBlood = req.tabId !== undefined ? publicBrowser?.hasTab(req.tabId)
      : req.mode === "public" || (req.mode === "auto" && !!publicBrowser?.hasTab() && this.lastOpened === publicBrowser);
    const browser = inBlood ? publicBrowser : cdpBrowser;
    if (!browser) throw new BrowserError("Blood Browser is not on this pod", "unavailable");
    if (!(await browser.detect()).available) throw new BrowserError("Managed browser unavailable on this pod", "unavailable");
    const result = await browser.action({ requestId: newId("browserAction"), tabId: req.tabId, action: req.action, timeoutMs: req.timeoutMs });
    const why = inBlood && result.ok && req.action.kind === "navigate" ? await browser.checkPublicPage(result.tabId) : undefined;
    return {
      ...result, podId: this.opts.podId, via: "managed_playwright", engine: browser.engine,
      ...(why && { note: `Blood Browser can't show this page: ${why}. Open it again with helm_browser_open, mode managed-pod: that is Chromium, with its own cookies.` }),
    };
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
