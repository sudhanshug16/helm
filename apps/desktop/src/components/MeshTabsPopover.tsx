import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Laptop, MonitorSmartphone, RefreshCw, Smartphone } from "lucide-react";
import { sanitizeMeshTabUrl, type DeviceTabSnapshot, type PodBrowserTab, type PodTabsSnapshot, type WebApp } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { urlHost } from "../lib/browser";
import { agoShort } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { cx, Spinner, useOverlayModal } from "./ui";
import { WebAppIcon } from "./WebAppIcon";

/**
 * "From other devices": open tabs other pods in the mesh published (`browser.mesh_tabs.list`), each a
 * 1-click open of its URL here. URL-only: nothing about the other device's session, cookies or sign-in
 * comes along; a Web App tab opens in the matching local Web App, which uses this device's own session.
 */

export type MeshTabsLoad =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; pods: PodTabsSnapshot[] };

/** What opening a remote tab needs from the store (injected so it is testable without a window). */
export interface MeshTabOpenContext {
  webApps: readonly WebApp[];
  /** In a pop-out window everything opens as a Browser tab in that window (a Web App lives in its own window). */
  inPopout: boolean;
  openBrowserTab(input: { url?: string; appId?: string; homeUrl?: string; newTab?: boolean; activate?: boolean }): Promise<PodBrowserTab>;
  openBrowser(tabId?: number): void;
  openWebApp(appId: string, tabId?: number): void;
}

const OS_LABEL: Record<NonNullable<PodTabsSnapshot["os"]>, string> = {
  macos: "macOS", linux: "Linux", windows: "Windows", android: "Android", ios: "iOS",
};

/** Remote pods worth listing: ones with at least one openable tab, most recently updated first. */
export function meshTabPods(pods: readonly PodTabsSnapshot[]): PodTabsSnapshot[] {
  return pods
    .map((pod) => ({ ...pod, tabs: pod.tabs.filter((tab) => !!sanitizeMeshTabUrl(tab.url)) }))
    .filter((pod) => pod.tabs.length > 0)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** The local Web App a remote tab belongs to, when this device has the same Web App configured. */
export const meshTabApp = (tab: Pick<DeviceTabSnapshot, "appId">, webApps: readonly WebApp[]): WebApp | undefined =>
  tab.appId ? webApps.find((app) => app.id === tab.appId) : undefined;

/**
 * Open one remote tab's URL locally. `background` opens it without switching to it (Shift-click / Open all).
 * Returns the opened tab, or undefined when the URL isn't a safe web URL.
 */
export async function openMeshTab(
  tab: Pick<DeviceTabSnapshot, "url" | "appId">,
  ctx: MeshTabOpenContext,
  { background = false }: { background?: boolean } = {},
): Promise<PodBrowserTab | undefined> {
  const url = sanitizeMeshTabUrl(tab.url);
  if (!url) return undefined;
  const app = ctx.inPopout ? undefined : meshTabApp(tab, ctx.webApps);
  if (app) {
    const opened = await ctx.openBrowserTab({ appId: app.id, url, homeUrl: app.url, newTab: true, activate: !background });
    if (!background) ctx.openWebApp(app.id, opened.tabId);
    return opened;
  }
  const opened = await ctx.openBrowserTab({ url, activate: !background });
  if (!background) ctx.openBrowser(opened.tabId);
  return opened;
}

/** "Open all": every tab of a pod, in the background, in order. Returns how many opened. */
export async function openMeshPodTabs(pod: Pick<PodTabsSnapshot, "tabs">, ctx: MeshTabOpenContext): Promise<number> {
  let opened = 0;
  for (const tab of pod.tabs) {
    if (await openMeshTab(tab, ctx, { background: true })) opened += 1;
  }
  return opened;
}

const tabLabel = (tab: Pick<DeviceTabSnapshot, "title" | "url">) => tab.title.trim() || urlHost(tab.url);
const urlPreview = (url: string) => url.replace(/^https?:\/\//i, "").replace(/\/$/, "");

/** The popover body for a given load state (pure; the stateful `MeshTabsPopover` wraps it). */
export function MeshTabsPanel({ load, webApps, onOpenTab, onOpenAll, onRefresh, busyPodId, now = Date.now() }: {
  load: MeshTabsLoad;
  webApps: readonly WebApp[];
  onOpenTab: (pod: PodTabsSnapshot, tab: DeviceTabSnapshot, event: ReactMouseEvent<HTMLButtonElement>) => void;
  onOpenAll: (pod: PodTabsSnapshot) => void;
  onRefresh: () => void;
  busyPodId?: string;
  now?: number;
}) {
  const pods = load.status === "ready" ? meshTabPods(load.pods) : [];
  return <div className="flex max-h-[min(480px,calc(100vh-96px))] flex-col">
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line pr-1.5 pl-3">
      <MonitorSmartphone size={13} className="shrink-0 text-fg-3" />
      <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg">Open tabs from other devices</span>
      <button type="button" className="icon-btn size-7" title="Refresh" aria-label="Refresh" data-mesh-tabs-refresh
        disabled={load.status === "loading"} onClick={onRefresh}>
        {load.status === "loading" ? <Spinner size={12} /> : <RefreshCw size={12} />}
      </button>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto p-1">
      {load.status === "loading" && <div data-mesh-tabs-state="loading" className="flex items-center justify-center gap-2 px-3 py-6 text-xs text-fg-3">
        <Spinner size={12} /> Loading tabs from your mesh…</div>}
      {load.status === "error" && <div data-mesh-tabs-state="error" role="alert" className="flex flex-col gap-1 px-3 py-5 text-center text-xs">
        <span className="font-medium text-bad">Couldn’t load tabs from other devices</span>
        <span className="text-fg-3">{load.message}</span>
      </div>}
      {load.status === "ready" && pods.length === 0 && <div data-mesh-tabs-state="empty" className="px-3 py-6 text-center text-xs text-fg-3">
        No open tabs shared from other pods in your mesh yet.</div>}
      {pods.map((pod) => {
        const mobile = pod.os === "android" || pod.os === "ios";
        const DeviceIcon = mobile ? Smartphone : Laptop;
        return <section key={pod.podId} data-mesh-pod={pod.podId} className="flex flex-col pb-1">
          <header className="flex h-8 items-center gap-1.5 px-2 text-2xs text-fg-3">
            <DeviceIcon size={12} className="shrink-0" />
            <span className="min-w-0 truncate text-xs font-medium text-fg-2" title={pod.podName}>{pod.podName}</span>
            {pod.os && <span className="shrink-0 rounded bg-active px-1.5 py-px text-[10px] font-medium text-fg-2">{OS_LABEL[pod.os]}</span>}
            <span className="tnum shrink-0">· {pod.tabs.length} {pod.tabs.length === 1 ? "tab" : "tabs"} · {agoShort(pod.updatedAt, now)}</span>
            <span className="flex-1" />
            <button type="button" className="btn btn-ghost h-6 shrink-0 px-2 text-2xs" data-mesh-open-all={pod.podId}
              disabled={busyPodId === pod.podId} title={`Open all ${pod.tabs.length} tabs here`}
              onClick={() => onOpenAll(pod)}>{busyPodId === pod.podId ? <Spinner size={10} /> : null} Open all</button>
          </header>
          {pod.tabs.map((tab) => {
            const app = meshTabApp(tab, webApps);
            return <button key={`${tab.id}:${tab.url}`} type="button" data-mesh-tab={tab.url}
              title={`${tab.url}\nClick to open · Shift+click to open in the background`}
              onClick={(event) => onOpenTab(pod, tab, event)}
              className="flex h-[38px] shrink-0 items-center gap-2 rounded-md px-2 text-left text-xs text-fg-2 transition-colors hover:bg-hover hover:text-fg">
              {app ? <WebAppIcon app={app} size={13} /> : <span className="grid size-[13px] shrink-0 place-items-center rounded-sm bg-active text-[8px] font-semibold uppercase text-fg-3">
                {urlHost(tab.url).replace(/^www\./, "").slice(0, 1)}</span>}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium text-fg">{tabLabel(tab)}</span>
                <span className="truncate font-mono text-[10px] text-fg-3">{urlPreview(tab.url)}</span>
              </span>
              {app && <span data-mesh-tab-app={app.id} className="shrink-0 rounded bg-info-soft px-1.5 py-px text-[10px] font-medium text-info">{app.name}</span>}
              {tab.active && <span className="size-1.5 shrink-0 rounded-full bg-ok/80" title="On screen on that device" />}
            </button>;
          })}
        </section>;
      })}
    </div>
  </div>;
}

/**
 * Toolbar button + popover. While open it registers a shell overlay (`useOverlayModal`), which hides the
 * native tab `WebContentsView`s: they always paint above the shell's DOM and would otherwise cover it.
 */
export function MeshTabsPopover({ inPopout = false, initialOpen = false }: { inPopout?: boolean; initialOpen?: boolean }) {
  const { callSystem, webApps, openBrowserTab, openBrowser, openWebApp, notify, session } = useHelmStore(useShallow((state) => ({
    callSystem: state.callSystem, webApps: state.webApps, openBrowserTab: state.openBrowserTab,
    openBrowser: state.openBrowser, openWebApp: state.openWebApp, notify: state.notify, session: state.session,
  })));
  const [open, setOpen] = useState(initialOpen);
  const [load, setLoad] = useState<MeshTabsLoad>({ status: "loading" });
  const [busyPodId, setBusyPodId] = useState<string>();
  const rootRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  useOverlayModal(open);

  const refresh = useCallback(() => {
    const mine = ++seq.current;
    setLoad({ status: "loading" });
    void callSystem("browser.mesh_tabs.list", { includeSelf: false }).then(
      (res) => { if (seq.current === mine) setLoad({ status: "ready", pods: res.pods }); },
      (error: unknown) => { if (seq.current === mine) setLoad({ status: "error", message: errorText(error) }); },
    );
  }, [callSystem]);

  useEffect(() => { if (open) refresh(); }, [open, refresh, session]);

  useEffect(() => {
    if (!open) return;
    const down = (event: MouseEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); }
    };
    document.addEventListener("mousedown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);

  const ctx: MeshTabOpenContext = { webApps, inPopout, openBrowserTab, openBrowser, openWebApp };
  const onOpenTab = (_pod: PodTabsSnapshot, tab: DeviceTabSnapshot, event: ReactMouseEvent<HTMLButtonElement>) => {
    const background = event.shiftKey;
    if (!background) setOpen(false);
    void openMeshTab(tab, ctx, { background }).catch((error) => notify(errorText(error)));
  };
  const onOpenAll = (pod: PodTabsSnapshot) => {
    setBusyPodId(pod.podId);
    void openMeshPodTabs(pod, ctx)
      .then((count) => notify(`Opened ${count} ${count === 1 ? "tab" : "tabs"} from ${pod.podName}`))
      .catch((error) => notify(errorText(error)))
      .finally(() => setBusyPodId((current) => (current === pod.podId ? undefined : current)));
  };

  return <div ref={rootRef} className="relative flex items-center" data-mesh-tabs>
    <button type="button" className={cx("icon-btn relative size-7", open && "bg-active text-fg")}
      title="Open tabs from other devices" aria-label="Open tabs from other devices" aria-haspopup="dialog" aria-expanded={open}
      data-mesh-tabs-button onClick={() => setOpen((value) => !value)}>
      <MonitorSmartphone size={13} />
    </button>
    {open && <div role="dialog" aria-label="Open tabs from other devices" data-mesh-tabs-popover
      className="no-drag absolute top-[calc(100%+6px)] right-0 z-40 w-[380px] max-w-[calc(100vw-24px)] overflow-hidden rounded-[10px] border border-line-2 bg-raised text-fg shadow-pop animate-pop-in">
      <MeshTabsPanel load={load} webApps={webApps} onOpenTab={onOpenTab} onOpenAll={onOpenAll} onRefresh={refresh} busyPodId={busyPodId} />
    </div>}
  </div>;
}
