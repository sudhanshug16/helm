import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import "./helpers/local-storage";

const { ensureLocalPod, forceRestartLocalPod, localPodStatus, LOCAL_POD_URL, readLocalPodAutoStart, saveLocalPodAutoStart, stopLocalPod, desktopLocalPod } = await import("../lib/local-pod");
type LocalPodRuntime = import("../lib/local-pod").LocalPodRuntime;
type LocalPodStatus = import("../lib/local-pod").LocalPodStatus;
const { useHelmStore } = await import("../store/useHelmStore");
const { restoreServerState } = await import("./helpers/store");
const { useDeveloperMode } = await import("../lib/dev-mode");
const { emptyPodConfig } = await import("../lib/pod-config");
const { DEFAULT_DAEMON } = await import("../lib/helm-client");
const { ConnectPodScreen } = await import("../components/ConnectPodScreen");
const { LocalEngineCard, localEngineState, SettingsLayout } = await import("../views/SettingsView");

const REMOTE = "http://100.75.158.99:4242";

/** A fake sidecar: `ensure` "boots" helmd, after which 127.0.0.1:4242 answers `/health`. */
function fakeRuntime(opts: { bundled?: boolean; failStart?: string; hung?: boolean } = {}) {
  const calls: string[] = [];
  let running = false;
  let hung = opts.hung ?? false;
  const status = (): LocalPodStatus => ({
    bundled: opts.bundled ?? true, running, managed: running, url: LOCAL_POD_URL, ...(running && { pid: 4321 }),
    ...(hung && { unresponsive: true, blockingPid: 999, blockingCommand: "helmd", error: "An unresponsive helmd process (PID 999) is holding port 4242." }),
    ...(opts.failStart && !running && !hung && { error: opts.failStart }),
  });
  const runtime: LocalPodRuntime = {
    available: () => true,
    status: async () => { calls.push("status"); return status(); },
    ensure: async () => { calls.push("ensure"); if (!hung && !opts.failStart && (opts.bundled ?? true)) running = true; return status(); },
    stop: async () => { calls.push("stop"); running = false; return status(); },
    forceRestart: async () => { calls.push("forceRestart"); hung = false; running = true; return status(); },
  };
  return { runtime, calls, get running() { return running; } };
}

const realFetch = globalThis.fetch;
const initial = useHelmStore.getState();
/** SSR renders read zustand's initial (server) snapshot: patch it for render tests, restore after each test. */
const serverState = useHelmStore.getInitialState();
const serverSnapshot = { ...serverState };
const renderState = (patch: Partial<typeof serverState>) => Object.assign(serverState, patch);
let connected: string[];
let probeOrder: string[];

/** Health for the local pod only while the fake sidecar runs; every other URL is unreachable. */
function routeFetch(fake: { running: boolean }) {
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    const url = String(input);
    probeOrder.push(url);
    if (url.startsWith(DEFAULT_DAEMON) && fake.running) return Response.json({ ok: true, service: "helmd", podId: "pod_local", version: "test" });
    throw new TypeError("connection refused");
  }, realFetch);
}

beforeEach(() => {
  connected = [];
  probeOrder = [];
  localStorage.removeItem("helm.pods");
  localStorage.removeItem("helm.localPodAutoStart");
  useHelmStore.setState({ connect: (url: string) => { connected.push(url); } });
});

afterEach(() => {
  restoreServerState(serverState, serverSnapshot);
  useHelmStore.getState().stop();
  useHelmStore.setState({
    connect: initial.connect, localPodRuntime: initial.localPodRuntime, localPod: null, startingLocalPod: false, localPodAutoStart: true,
    podConfig: emptyPodConfig(), podMode: "auto", podProbes: {}, podLatencies: {}, notices: [], mode: "idle", findingPod: false, probing: false,
  });
  globalThis.fetch = realFetch;
  localStorage.removeItem("helm.pods");
  localStorage.removeItem("helm.localPodAutoStart");
});

describe("local-pod bridge", () => {
  test("auto-start preference defaults on and persists", () => {
    expect(readLocalPodAutoStart()).toBe(true);
    saveLocalPodAutoStart(false);
    expect(localStorage.getItem("helm.localPodAutoStart")).toBe("off");
    expect(readLocalPodAutoStart()).toBe(false);
    saveLocalPodAutoStart(true);
    expect(readLocalPodAutoStart()).toBe(true);
  });

  test("outside Helm Desktop every call falls back safely", async () => {
    expect(desktopLocalPod.available()).toBe(false);
    for (const status of [await localPodStatus(), await ensureLocalPod(), await stopLocalPod(), await forceRestartLocalPod()]) {
      expect(status).toMatchObject({ bundled: false, running: false, managed: false, url: "http://127.0.0.1:4242" });
      expect(status.error).toBeString();
    }
  });
});

describe("store: local engine", () => {
  test("auto mode starts the local engine before probing, then connects to it", async () => {
    const fake = fakeRuntime();
    routeFetch(fake);
    useHelmStore.setState({ localPodRuntime: fake.runtime, localPodAutoStart: true });
    await useHelmStore.getState().start();
    expect(fake.calls[0]).toBe("ensure");
    expect(fake.running).toBe(true);
    expect(connected).toEqual([DEFAULT_DAEMON]);
    expect(useHelmStore.getState().localPod).toMatchObject({ running: true, managed: true });
    expect(useHelmStore.getState().startingLocalPod).toBe(false);
  });

  test("auto mode next to a paired remote pod still starts local first", async () => {
    localStorage.setItem("helm.pods", JSON.stringify({ version: 1, mode: "auto", pods: [{ name: "jalebi", baseUrl: REMOTE }] }));
    const fake = fakeRuntime();
    routeFetch(fake);
    useHelmStore.setState({ localPodRuntime: fake.runtime });
    await useHelmStore.getState().start();
    expect(fake.calls).toEqual(["ensure"]);
    expect(connected).toEqual([DEFAULT_DAEMON]);
  });

  test("respects localPodAutoStart: false", async () => {
    const fake = fakeRuntime();
    routeFetch(fake);
    useHelmStore.setState({ localPodRuntime: fake.runtime });
    useHelmStore.getState().setLocalPodAutoStart(false);
    expect(localStorage.getItem("helm.localPodAutoStart")).toBe("off");
    await useHelmStore.getState().start();
    expect(fake.calls).toEqual([]);
    expect(fake.running).toBe(false);
  });

  test("a pod pinned to a remote URL stays pinned and nothing local starts", async () => {
    localStorage.setItem("helm.pods", JSON.stringify({ version: 1, mode: "pinned", pinnedUrl: REMOTE, pods: [{ name: "jalebi", baseUrl: REMOTE }] }));
    const fake = fakeRuntime();
    routeFetch(fake);
    useHelmStore.setState({ localPodRuntime: fake.runtime });
    await useHelmStore.getState().start();
    expect(fake.calls).toEqual([]);
    expect(connected).toEqual([REMOTE]);
  });

  test("a pod pinned to this computer starts the local engine", async () => {
    localStorage.setItem("helm.pods", JSON.stringify({ version: 1, mode: "pinned", pinnedUrl: DEFAULT_DAEMON, pods: [] }));
    const fake = fakeRuntime();
    routeFetch(fake);
    useHelmStore.setState({ localPodRuntime: fake.runtime });
    await useHelmStore.getState().start();
    expect(fake.calls).toEqual(["ensure"]);
    expect(connected).toEqual([DEFAULT_DAEMON]);
  });

  test("outside Helm Desktop boot never touches the local engine", async () => {
    const fake = fakeRuntime();
    routeFetch(fake);
    useHelmStore.setState({ localPodRuntime: { ...fake.runtime, available: () => false } });
    await useHelmStore.getState().start();
    expect(fake.calls).toEqual([]);
  });

  test("startLocalPod / stopLocalPod update state cleanly", async () => {
    const fake = fakeRuntime();
    useHelmStore.setState({ localPodRuntime: fake.runtime });
    const pending = useHelmStore.getState().startLocalPod();
    expect(useHelmStore.getState().startingLocalPod).toBe(true);
    expect(await pending).toMatchObject({ running: true, managed: true, pid: 4321 });
    expect(useHelmStore.getState()).toMatchObject({ startingLocalPod: false, localPod: { running: true } });
    expect(connected).toEqual([DEFAULT_DAEMON]);

    expect(await useHelmStore.getState().stopLocalPod()).toMatchObject({ running: false, managed: false });
    expect(useHelmStore.getState().localPod).toMatchObject({ running: false });
    expect(await useHelmStore.getState().refreshLocalPodStatus()).toMatchObject({ running: false, bundled: true });
  });

  test("a failed start reports the error without connecting", async () => {
    const fake = fakeRuntime({ failStart: "helmd exited (exit status: 1).\nEADDRINUSE" });
    useHelmStore.setState({ localPodRuntime: fake.runtime });
    await useHelmStore.getState().startLocalPod();
    expect(connected).toEqual([]);
    expect(useHelmStore.getState().localPod?.error).toContain("EADDRINUSE");
    expect(useHelmStore.getState().notices.at(-1)).toBe("Could not start Helm on this computer: helmd exited (exit status: 1).");
  });
});

describe("store: unresponsive local engine", () => {
  test("ensure on a hung helmd reports it, notifies, and does not connect", async () => {
    const fake = fakeRuntime({ hung: true });
    useHelmStore.setState({ localPodRuntime: fake.runtime });
    await useHelmStore.getState().startLocalPod();
    expect(connected).toEqual([]);
    expect(useHelmStore.getState().localPod).toMatchObject({ running: false, unresponsive: true, blockingPid: 999 });
    expect(useHelmStore.getState().notices.at(-1)).toBe("Could not start Helm on this computer: An unresponsive helmd process (PID 999) is holding port 4242.");
  });

  test("forceRestartLocalPod restarts through the runtime and connects", async () => {
    const fake = fakeRuntime({ hung: true });
    useHelmStore.setState({ localPodRuntime: fake.runtime });
    const pending = useHelmStore.getState().forceRestartLocalPod();
    expect(useHelmStore.getState().startingLocalPod).toBe(true);
    expect(await pending).toMatchObject({ running: true, managed: true });
    expect(fake.calls).toEqual(["forceRestart"]);
    expect(useHelmStore.getState().localPod?.unresponsive).toBeUndefined();
    expect(useHelmStore.getState().startingLocalPod).toBe(false);
    expect(connected).toEqual([DEFAULT_DAEMON]);
  });

  test("a refused force restart surfaces the error without connecting", async () => {
    const refused: LocalPodStatus = { bundled: true, running: false, managed: false, url: LOCAL_POD_URL, unresponsive: true, blockingPid: 77, blockingCommand: "node",
      error: "Port 4242 is held by node (PID 77), which is not helmd. Helm will not stop it; quit that app or free the port." };
    const fake = fakeRuntime();
    useHelmStore.setState({ localPodRuntime: { ...fake.runtime, forceRestart: async () => refused } });
    expect(await useHelmStore.getState().forceRestartLocalPod()).toEqual(refused);
    expect(connected).toEqual([]);
    expect(useHelmStore.getState().notices.at(-1)).toBe(`Could not restart Helm on this computer: ${refused.error}`);
  });
});

describe("ConnectPodScreen", () => {
  test("bundled: one-click start first, remote pods framed as optional, no CLI snippets", () => {
    renderState({ localPod: { bundled: true, running: false, managed: false, url: LOCAL_POD_URL } });
    const html = renderToStaticMarkup(<ConnectPodScreen />);
    expect(html).toContain("Start on this computer");
    expect(html).toContain("Or connect to a remote pod (optional)");
    expect(html.indexOf("Start on this computer")).toBeLessThan(html.indexOf("Or connect to a remote pod (optional)"));
    expect(html).not.toContain("bun run dev:daemon");
    expect(html).not.toContain("Start a pod locally");
  });

  test("starting: calm status line", () => {
    renderState({ localPod: { bundled: true, running: false, managed: false, url: LOCAL_POD_URL }, startingLocalPod: true });
    expect(renderToStaticMarkup(<ConnectPodScreen />)).toContain("Starting Helm on this computer…");
  });

  test("no bundled binary: CLI snippets, no start button", () => {
    renderState({ localPod: null });
    const html = renderToStaticMarkup(<ConnectPodScreen />);
    expect(html).not.toContain("Start on this computer");
    expect(html).toContain("Start a pod locally");
    expect(html).toContain("bun run dev:daemon");
  });
});

describe("Settings: Local engine panel", () => {
  test("status labels", () => {
    expect(localEngineState(null).label).toBe("Stopped");
    expect(localEngineState({ bundled: true, running: true, managed: true, url: LOCAL_POD_URL }).label).toBe("Running · managed by Helm");
    expect(localEngineState({ bundled: true, running: true, managed: false, url: LOCAL_POD_URL }).label).toBe("Running externally");
  });

  test("unresponsive / port-in-use labels (never Stopped)", () => {
    expect(localEngineState({ bundled: true, running: false, managed: false, url: LOCAL_POD_URL, unresponsive: true })).toEqual({ label: "Unresponsive", tone: "bad" });
    expect(localEngineState({ bundled: true, running: false, managed: false, url: LOCAL_POD_URL, otherService: true })).toEqual({ label: "Port in use", tone: "warn" });
  });

  const noop = () => {};
  test("unresponsive engine: Unresponsive badge, the blocking PID, and a one-click Force restart", () => {
    const pod: LocalPodStatus = { bundled: true, running: false, managed: false, url: LOCAL_POD_URL, unresponsive: true, blockingPid: 1234, blockingCommand: "helmd",
      error: "An unresponsive helmd process (PID 1234) is holding port 4242." };
    const html = renderToStaticMarkup(<LocalEngineCard pod={pod} starting={false} stopping={false} autoStart onStart={noop} onStop={noop} onAutoStart={noop}
      onForceRestart={noop} />);
    expect(html).toContain("Unresponsive");
    expect(html).not.toContain("Stopped");
    expect(html).toContain("Force restart</button>");
    expect(html).not.toContain("Start</button>");
    expect(html).toContain("helmd, PID 1234");
    expect(html).toContain("An unresponsive helmd process (PID 1234) is holding port 4242.");
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*>(?:(?!<\/button>).)*Force restart<\/button>/);
  });

  test("port held by another app: Port in use, names the process, no Force restart", () => {
    const pod: LocalPodStatus = { bundled: true, running: false, managed: false, url: LOCAL_POD_URL, otherService: true, blockingPid: 55, blockingCommand: "node",
      error: "Another process (node, PID 55) is using port 4242." };
    const html = renderToStaticMarkup(<LocalEngineCard pod={pod} starting={false} stopping={false} autoStart onStart={noop} onStop={noop} onAutoStart={noop} onForceRestart={noop} />);
    expect(html).toContain("Port in use");
    expect(html).toContain("node, PID 55");
    expect(html).toContain("Another process (node, PID 55) is using port 4242.");
    expect(html).not.toContain("Force restart");
    expect(html).not.toContain("Stopped");
  });

  test("managed engine shows Stop and the auto-start toggle", () => {
    const html = renderToStaticMarkup(<LocalEngineCard pod={{ bundled: true, running: true, managed: true, url: LOCAL_POD_URL, pid: 7 }}
      starting={false} stopping={false} autoStart onStart={noop} onStop={noop} onAutoStart={noop} />);
    expect(html).toContain("Local engine (this computer)");
    expect(html).toContain("Running · managed by Helm");
    expect(html).toContain("Stop");
    expect(html).toContain("Start automatically when Helm opens");
    expect(html).toMatch(/name="localPodAutoStart"[^>]*checked/);
  });

  test("external engine has no Stop; stopped engine offers Start", () => {
    const external = renderToStaticMarkup(<LocalEngineCard pod={{ bundled: true, running: true, managed: false, url: LOCAL_POD_URL }}
      starting={false} stopping={false} autoStart={false} onStart={noop} onStop={noop} onAutoStart={noop} />);
    expect(external).toContain("Running externally");
    expect(external).not.toContain("Stop</button>");
    const stopped = renderToStaticMarkup(<LocalEngineCard pod={{ bundled: true, running: false, managed: false, url: LOCAL_POD_URL }}
      starting={false} stopping={false} autoStart onStart={noop} onStop={noop} onAutoStart={noop} />);
    expect(stopped).toContain("Stopped");
    expect(stopped).toContain("Start</button>");
  });

  test("Pods & Mesh tab renders the panel when the store knows the local engine", () => {
    renderState({ localPod: { bundled: true, running: true, managed: true, url: LOCAL_POD_URL } });
    const html = renderToStaticMarkup(<SettingsLayout tab="pods" onSelect={noop} />);
    expect(html).toContain("Local engine (this computer)");
    expect(html).toContain("Pods &amp; browser routing");
  });

  test("outside Helm Desktop with no local status the panel stays hidden", () => {
    renderState({ localPod: null });
    expect(renderToStaticMarkup(<SettingsLayout tab="pods" onSelect={noop} />)).not.toContain("Local engine (this computer)");
  });

  test("renders Shell command (helm) CLI status and install button in Developer Mode only", () => {
    const pod: LocalPodStatus = { bundled: true, running: true, managed: true, url: LOCAL_POD_URL };
    const cliStatus = {
      supported: true, installed: true, inSystemPath: false,
      installedPath: "/Users/me/.local/bin/helm",
      linkedPaths: ["/Users/me/.local/bin/helm"],
      detail: "Linked at /Users/me/.local/bin/helm.",
    };
    try {
      useDeveloperMode.getState().resetForTests();
      const nonDev = renderToStaticMarkup(
        <LocalEngineCard
          pod={pod} starting={false} stopping={false} autoStart
          onStart={noop} onStop={noop} onAutoStart={noop}
          cli={cliStatus}
          onInstallCli={noop}
        />,
      );
      expect(nonDev).not.toContain("Shell command (");

      useDeveloperMode.getState().setDeveloperMode(true);
      const userOnly = renderToStaticMarkup(
        <LocalEngineCard
          pod={pod} starting={false} stopping={false} autoStart
          onStart={noop} onStop={noop} onAutoStart={noop}
          cli={cliStatus}
          onInstallCli={noop}
        />,
      );
      expect(userOnly).toContain("Shell command (");
      expect(userOnly).toContain("User PATH");
      expect(userOnly).toContain("Install in /usr/local/bin");

      const systemInstalled = renderToStaticMarkup(
        <LocalEngineCard
          pod={pod} starting={false} stopping={false} autoStart
          onStart={noop} onStop={noop} onAutoStart={noop}
          cli={{
            supported: true, installed: true, inSystemPath: true,
            installedPath: "/usr/local/bin/helm",
            linkedPaths: ["/usr/local/bin/helm"],
            detail: "Linked at /usr/local/bin/helm.",
          }}
          onInstallCli={noop}
        />,
      );
      expect(systemInstalled).toContain("Installed");
      expect(systemInstalled).not.toContain("Install in /usr/local/bin");
    } finally {
      useDeveloperMode.getState().resetForTests();
    }
  });
});
