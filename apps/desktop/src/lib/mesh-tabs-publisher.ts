import { MESH_TABS_MAX_PER_POD, sanitizeMeshTabUrl, type DeviceTabSnapshot, type PodBrowserTab } from "@helm/protocol";

/**
 * Mesh Open Tabs (Desktop): publish this device's open Browser / Web App tab URLs to the pod
 * (`browser.mesh_tabs.publish`) so other pods in the mesh can offer them as 1-click opens.
 * URL + title only: never cookies, sessions, storage or credentials.
 */

/** The parts of a native tab the mesh snapshot needs. */
export type MeshPublishableTab = Pick<PodBrowserTab, "tabId" | "url" | "title"> & Partial<Pick<PodBrowserTab, "appId" | "pinned" | "active">>;

const MAX_TITLE = 300;

/** Sanitize, dedupe (same URL in the same Web App / Browser) and cap open tabs for the mesh. */
export function buildMeshTabSnapshots(tabs: readonly MeshPublishableTab[]): DeviceTabSnapshot[] {
  const out: DeviceTabSnapshot[] = [];
  const seen = new Map<string, DeviceTabSnapshot>();
  for (const tab of tabs) {
    const url = sanitizeMeshTabUrl(tab.url);
    if (!url) continue;
    const key = `${tab.appId ?? ""}\u0000${url}`;
    const dupe = seen.get(key);
    if (dupe) {
      // Keep the first copy, but never lose that one of the duplicates is pinned / on screen.
      if (tab.pinned) dupe.pinned = true;
      if (tab.active) dupe.active = true;
      continue;
    }
    if (out.length >= MESH_TABS_MAX_PER_POD) continue;
    const snapshot: DeviceTabSnapshot = {
      id: String(tab.tabId),
      url,
      title: (tab.title || "").slice(0, MAX_TITLE),
      ...(tab.appId ? { appId: tab.appId.slice(0, 120) } : {}),
      ...(tab.pinned ? { pinned: true } : {}),
      ...(tab.active ? { active: true } : {}),
    };
    seen.set(key, snapshot);
    out.push(snapshot);
  }
  return out;
}

export interface MeshTabsPublisher {
  /** Feed the latest open tabs; publishes after `debounceMs` of quiet, and only when the snapshot changed. */
  update(tabs: readonly MeshPublishableTab[]): void;
  /** Publish a pending snapshot right away (no-op when nothing is pending). */
  flush(): Promise<void>;
  /** Forget what was last published (pod switch / reconnect) so the next `flush` re-sends the latest snapshot. */
  reset(): void;
  dispose(): void;
}

export function createMeshTabsPublisher({ publish, debounceMs = 2000 }: {
  publish: (input: { tabs: DeviceTabSnapshot[] }) => Promise<unknown>;
  debounceMs?: number;
}): MeshTabsPublisher {
  let latest: { key: string; tabs: DeviceTabSnapshot[] } | undefined;
  let sentKey: string | undefined;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  const send = async () => {
    clearTimer();
    if (disposed || !pending || !latest) return;
    pending = false;
    const { key, tabs } = latest;
    if (key === sentKey) return;
    const previous = sentKey;
    sentKey = key;
    try {
      await publish({ tabs });
    } catch {
      // Offline / pod restarting: forget the attempt so the next change or reconnect retries it.
      if (sentKey === key) sentKey = previous;
    }
  };

  return {
    update(tabs) {
      if (disposed) return;
      const snapshots = buildMeshTabSnapshots(tabs);
      const key = JSON.stringify(snapshots);
      latest = { key, tabs: snapshots };
      if (key === sentKey) {
        // Back to what the pod already has: drop any queued publish.
        pending = false;
        clearTimer();
        return;
      }
      pending = true;
      clearTimer();
      timer = setTimeout(() => { void send(); }, debounceMs);
    },
    flush: send,
    reset() {
      sentKey = undefined;
      pending = !!latest;
      clearTimer();
    },
    dispose() {
      disposed = true;
      pending = false;
      clearTimer();
    },
  };
}

/** Store state the main-window wiring reads. */
export interface MeshTabsStoreState {
  popoutTarget?: unknown;
  nativeBrowser?: unknown;
  browserEngine?: string;
  browserTabs: readonly MeshPublishableTab[];
  mode: string;
  session: number;
  callSystem(method: "browser.mesh_tabs.publish", params: { tabs: DeviceTabSnapshot[] }): Promise<unknown>;
}

/**
 * Main window only: mirror Helm Desktop's native tabs (kept live in the store from `listTabs` +
 * `onTabsChanged`) to the connected pod. Pop-out windows never publish (they host a subset of the
 * same tabs, and the main window already covers them). Every reconnect / pod switch re-sends at once.
 */
export function startMeshTabsPublishing(
  store: { getState(): MeshTabsStoreState; subscribe(listener: (state: MeshTabsStoreState) => void): () => void },
  options: { debounceMs?: number } = {},
): () => void {
  if (store.getState().popoutTarget) return () => {};
  const publisher = createMeshTabsPublisher({
    publish: (input) => store.getState().callSystem("browser.mesh_tabs.publish", input),
    ...(options.debounceMs !== undefined && { debounceMs: options.debounceMs }),
  });
  let connection: string | undefined;
  let lastTabs: MeshTabsStoreState["browserTabs"] | undefined;

  const observe = (state: MeshTabsStoreState) => {
    if (state.popoutTarget) return;
    // Only this device's own Electron tabs (never a remote pod browser listed over RPC), once listed.
    const ready = !!state.nativeBrowser && state.browserEngine === "electron";
    const live = state.mode === "live";
    const nextConnection = live && ready ? String(state.session) : undefined;
    if (nextConnection !== connection) {
      connection = nextConnection;
      if (!connection) return;
      publisher.reset();
      lastTabs = state.browserTabs;
      publisher.update(state.browserTabs);
      void publisher.flush();
      return;
    }
    if (!connection || state.browserTabs === lastTabs) return;
    lastTabs = state.browserTabs;
    publisher.update(state.browserTabs);
  };

  observe(store.getState());
  const unsubscribe = store.subscribe(observe);
  return () => {
    unsubscribe();
    publisher.dispose();
  };
}
