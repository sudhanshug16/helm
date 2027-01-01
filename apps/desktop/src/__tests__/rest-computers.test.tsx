import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CompanySetupStatus, HubStatus, MeshUpdateStatus, PodId, PodNode } from "@helm/protocol";
import { AddPhoneModal, AddPodModal } from "../components/AddPodModal";
import { HubAccountPanel } from "../components/HubAccountPanel";
import { HubWebhookList } from "../components/HubWebhooksPanel";
import { resetHubWebhooksForTests } from "../lib/hub-webhooks";
import { useHelmStore } from "../store/useHelmStore";
import { CompanySettings } from "../views/CompanySettings";
import { HubSettings } from "../views/HubSettings";
import { SETTINGS_TABS, SettingsLayout } from "../views/SettingsView";
import { SystemUpdates } from "../views/SystemUpdates";
import { button, click, installDom, type TestDom } from "./helpers/dom";

let dom: TestDom;
const initial = useHelmStore.getInitialState();
beforeAll(async () => { dom = await installDom(); });
afterAll(async () => { await dom.cleanup(); await dom.restore(); });
afterEach(async () => {
  await dom.cleanup();
  resetHubWebhooksForTests();
  useHelmStore.setState(initial, true);
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 15)); });

const POD_LOCAL = "pod_01LOCAL0000000000000000001" as PodId;
const POD_STUDIO = "pod_01STUDIO000000000000000002" as PodId;
const POD_LINUX = "pod_01LINUX0000000000000000003" as PodId;

const makePods = (): PodNode[] => [
  {
    id: POD_LOCAL,
    name: "MacBook Pro",
    baseUrl: "http://127.0.0.1:4242",
    capabilities: {
      browsers: ["chrome_extension", "managed_playwright"],
      hasAndroidControl: false,
      hasT3: false,
      harnesses: [{ preset: "claude-acp", via: "own" }, { preset: "codex-acp", via: "hub" }],
      os: "macos",
      arch: "arm64",
      labels: [],
    },
    status: "online",
    lastHeartbeatAt: new Date().toISOString(),
    version: "0.1.0",
  },
  {
    id: POD_STUDIO,
    name: "Studio Mac",
    baseUrl: "http://100.64.0.12:4242",
    capabilities: {
      browsers: ["chrome_extension"],
      hasAndroidControl: false,
      hasT3: false,
      harnesses: [{ preset: "antigravity-acp", via: "own" }],
      os: "macos",
      arch: "arm64",
      labels: [],
    },
    status: "online",
    lastHeartbeatAt: new Date().toISOString(),
    version: "0.1.0",
  },
  {
    id: POD_LINUX,
    name: "Linux Server",
    baseUrl: "http://100.64.0.44:4242",
    capabilities: {
      browsers: [],
      hasAndroidControl: false,
      hasT3: false,
      harnesses: [],
      os: "linux",
      arch: "x64",
      labels: [],
    },
    status: "offline",
    lastHeartbeatAt: new Date(Date.now() - 2 * 3_600_000 - 60_000).toISOString(),
    version: "0.1.0",
  },
];

describe("Settings › Computers (Finding 17 & 6)", () => {
  test("tab is named Computers and renders each computer once with status, AIs, browser, version, update, and Details", async () => {
    expect(SETTINGS_TABS.find((t) => t.id === "pods")?.label).toBe("Computers");
    const pods = makePods();
    const updateStatus: MeshUpdateStatus = {
      repo: "owner/helm",
      latestVersion: "0.2.25",
      releaseTag: "0.2.25",
      releaseUrl: "https://github.com/owner/helm/releases/tag/v0.2.25",
      checkedAt: new Date().toISOString(),
      autoUpdate: false,
      pods: [{
        podId: POD_LOCAL,
        podName: "MacBook Pro",
        baseUrl: "http://127.0.0.1:4242",
        daemonVersion: "0.1.0",
        desktopInstalled: true,
        desktopVersion: "0.2.25",
        latestVersion: "0.2.25",
        updateAvailable: true,
        phase: "available",
        availableComponents: ["daemon"],
      }],
      clients: [],
    };
    useHelmStore.setState({
      pods,
      connectedPodId: POD_LOCAL,
      computers: [
        { podId: POD_LOCAL, online: true },
        { podId: POD_STUDIO, online: true },
        { podId: POD_LINUX, online: false },
      ],
      updateStatus,
      notLoaded: [],
      callSystem: (async (method: string) => {
        if (method === "mesh.status") {
          return {
            podId: POD_LOCAL,
            podName: "MacBook Pro",
            mode: "mesh",
            advertiseUrl: "http://127.0.0.1:4242",
            pods,
            peers: [
              { baseUrl: "http://100.64.0.12:4242", podId: POD_STUDIO, podName: "Studio Mac", source: "manual", failures: 0, lastOkAt: new Date().toISOString() },
              { baseUrl: "http://100.64.0.44:4242", podId: POD_LINUX, podName: "Linux Server", source: "manual", failures: 2, lastOkAt: new Date(Date.now() - 2 * 3_600_000 - 60_000).toISOString() },
            ],
          };
        }
        if (method === "browser.status") {
          return {
            ardia: { connected: false, delegatedTabs: 0 },
            managed: { available: true, running: false },
            peers: [{ podId: POD_STUDIO, podName: "Studio Mac" }],
            tabs: [],
          };
        }
        if (method === "hub.status") return { connected: false };
        return {};
      }) as never,
    });

    const { container } = await dom.mount(<SettingsLayout tab="pods" onSelect={() => {}} />);
    await settle();

    // Each computer appears ONCE (no second "Which computer works" / "This machine" list).
    const rows = container.querySelectorAll("[data-computers-list] [data-computer]");
    expect(rows.length).toBe(3);
    const text = container.textContent ?? "";
    expect(text).toContain("MacBook Pro");
    expect(text).toContain("This computer");
    expect(text).toContain("Studio Mac");
    expect(text).toContain("Linux Server");
    expect(text).toContain("Last seen 2 h ago");
    expect(text).toContain("Check now");
    expect(text).toContain("Claude Code");
    expect(text).toContain("Codex (company)");
    expect(text).toContain("Antigravity");
    expect(text).toContain("Built-in browser");
    expect(text).toContain("1 computer");
    expect(text).toContain("Add phone");
    expect(text).toContain("Add a computer");

    // Zero old jargon in normal view.
    expect(text).not.toContain("Pods & Mesh");
    expect(text).not.toContain("This pod");
    expect(text).not.toContain("Managed Playwright");
    expect(text).not.toContain("1 pods");
    expect(text).not.toContain("This machine");

    // Addresses live inside Details (collapsed by default).
    const details = container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("127.0.0.1:4242");
  });

  test("AddPhoneModal shows a scannable QR code and pairing link with zero terminal commands", async () => {
    useHelmStore.setState({
      callSystem: (async (method: string) => {
        if (method === "mesh.join_info") {
          return {
            podId: POD_LOCAL,
            podName: "MacBook Pro",
            advertiseUrl: "http://100.64.0.10:4242",
            reachable: true,
            meshToken: "tok_secret_12345678",
            joinCode: "helm-mesh:abc",
            peers: [],
          };
        }
        return {};
      }) as never,
    });
    const { container } = await dom.mount(<AddPhoneModal close={() => {}} />);
    await settle();

    expect(container.querySelector('svg[aria-label="QR code"]')).not.toBeNull();
    expect(container.textContent).toContain("helm://pair?code=");
    expect(container.textContent).not.toContain("--print-token");
    expect(container.textContent).not.toContain("helmd");
  });

  test("AddPodModal offers company invite link when connected to a company, and plain code steps when solo", async () => {
    useHelmStore.setState({
      callSystem: (async (method: string) => {
        if (method === "hub.devices.invite") {
          return { url: "https://hub.example.com/join#one-time-token", expiresAt: "2027-01-03T00:00:00.000Z" };
        }
        return {};
      }) as never,
    });
    const { container } = await dom.mount(<AddPodModal companyConnected close={() => {}} onPaired={() => {}} />);
    await settle();

    expect(container.textContent).toContain("https://hub.example.com/join#one-time-token");
    expect(container.textContent).toContain("Copy link");
    expect(container.textContent).not.toContain("helmd join");
    expect(container.textContent).not.toContain("credentials.json");
  });
});

describe("Company server down & stale tab names (Findings 9 & 10)", () => {
  test("CompanySettings never shows Connected when company server is not answering and hides raw JSON behind Details", () => {
    const localTs = new Date(2027, 0, 2, 12, 4, 0).toISOString();
    const downStatus: CompanySetupStatus = {
      connected: true,
      reachable: false,
      lastContactAt: localTs,
      error: 'hub GET /api/me failed (503): {"error":"Service temporarily unavailable"}',
      role: "admin",
      release: 3,
      latestRelease: 3,
      syncedAt: localTs,
      items: [],
      firstSteps: [],
      news: [],
    };
    const html = renderToStaticMarkup(
      <CompanySettings initial={{ status: downStatus, hideServerSettings: true }} />,
    );
    expect(html).toContain("Not answering");
    expect(html).toContain("Your company&#x27;s server isn&#x27;t answering. Your own work goes on. Last contact 12:04.");
    expect(html).not.toContain(">Connected<");
    expect(html).toContain("<details");
  });

  test("HubSettings renders plain company-server-down wording on 503 with raw JSON tucked under Details", () => {
    const localTs = new Date(2027, 0, 2, 12, 4, 0).toISOString();
    const hubStatus: HubStatus = {
      configured: true,
      connected: false,
      url: "http://127.0.0.1:51750",
      identity: null,
      lastSyncAt: localTs,
      lastEventPollAt: null,
      queuedEventsProcessed: 0,
      error: 'hub GET /api/me failed (503): {"error":"Service temporarily unavailable"}',
      config: {
        url: "http://127.0.0.1:51750",
        apiKeyRef: "secret:hub_api_key",
        enabled: true,
        agentMode: "own_first",
        proxyDictation: false,
        syncIntervalSec: 30,
        eventPollIntervalSec: 10,
        maxEventsPerBatch: 10,
        maxEventsPerMinute: 30,
      },
    };
    const html = renderToStaticMarkup(<HubSettings initial={{ status: hubStatus, issues: [] }} />);
    expect(html).toContain("Not answering");
    expect(html).toContain("Your company&#x27;s server isn&#x27;t answering. Your own work goes on. Last contact 12:04.");
    expect(html).not.toContain("Connection error");
    expect(html).not.toContain("this pod");
  });

  test("HubWebhooksPanel points to Settings › Company (clickable) when disconnected and formats 503 plainly", async () => {
    const opened: string[] = [];
    useHelmStore.setState({
      origin: "http://127.0.0.1:4242",
      openSettings: ((tab: string) => { opened.push(tab); }) as never,
      callSystem: (async () => { throw new Error("Helm Hub is not connected"); }) as never,
    });
    const { container } = await dom.mount(<HubWebhookList empty={<p>empty</p>} />);
    await settle();
    expect(container.textContent).toContain("Settings › Company");
    expect(container.textContent).not.toContain("Settings › Helm Hub");
    await click(button(container, "Open Settings › Company"));
    expect(opened).toEqual(["hub"]);

    // Now test 503 error formatting
    await dom.cleanup();
    resetHubWebhooksForTests();
    useHelmStore.setState({
      origin: "http://127.0.0.1:4243",
      callSystem: (async () => { throw new Error('hub GET /api/webhooks failed (503): {"error":"Service temporarily unavailable"}'); }) as never,
    });
    const view503 = await dom.mount(<HubWebhookList empty={<p>empty</p>} />);
    await settle();
    expect(view503.container.textContent).toContain("Your company's server isn't answering. Your own work goes on.");
    const details = view503.container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);

    // HubAccountPanel ("Your devices") also formats 503 plainly and hides raw JSON behind Details
    await dom.cleanup();
    const account503 = await dom.mount(
      <HubAccountPanel
        api={{
          hubAccount: async () => { throw new Error('hub GET /api/me/keys failed (503): {"error":"Service temporarily unavailable"}'); },
        } as never}
      />,
    );
    await settle();
    expect(account503.container.textContent).toContain("Your company's server isn't answering. Your own work goes on.");
    const accDetails = account503.container.querySelector("details");
    expect(accDetails).not.toBeNull();
    expect(accDetails?.open).toBe(false);
  });
});

describe("Settings › Updates unified list (Finding 18)", () => {
  test("renders computers (including offline ones) and phone in ONE table with zero daemon/pod jargon", async () => {
    const pods = makePods();
    const updateStatus: MeshUpdateStatus = {
      repo: "owner/helm",
      latestVersion: "0.2.25",
      releaseTag: "0.2.25",
      releaseUrl: "https://github.com/owner/helm/releases/tag/v0.2.25",
      checkedAt: new Date().toISOString(),
      autoUpdate: false,
      pods: [{
        podId: POD_LOCAL,
        podName: "MacBook Pro",
        baseUrl: "http://127.0.0.1:4242",
        daemonVersion: "0.1.0",
        desktopInstalled: true,
        desktopVersion: "0.2.24",
        latestVersion: "0.2.25",
        updateAvailable: true,
        phase: "available",
        availableComponents: ["daemon", "desktop"],
      }],
      clients: [
        {
          clientId: "phone-1",
          clientKind: "mobile",
          version: "0.1.0",
          platform: "android",
          hostname: "Pixel 9",
          canSelfUpdate: false,
          connectedPodId: POD_LOCAL,
          connectedAt: new Date().toISOString(),
        },
      ],
    };
    useHelmStore.setState({ pods, updateStatus, streamOnline: true });

    const { container } = await dom.mount(<SystemUpdates />);
    await settle();
    const html = container.innerHTML;
    // Exactly ONE table (no second table / unaligned Connected clients list).
    expect(container.querySelectorAll("table").length).toBe(1);
    expect(html).toContain("MacBook Pro");
    expect(html).toContain("This computer");
    expect(html).toContain("Studio Mac");
    expect(html).toContain("Linux Server");
    expect(html).toContain("Pixel 9");
    expect(html).toContain("Get update");
    expect(html).toContain("Update all");

    // Zero banned jargon outside Details.
    const beforeDetails = html.split("<details")[0]!;
    expect(beforeDetails).not.toContain("Update connected daemon");
    expect(beforeDetails).not.toContain("Update entire network");
    expect(beforeDetails).not.toContain("Connected clients");
    expect(beforeDetails).not.toContain(">Pod<");
    expect(beforeDetails).not.toContain(">Daemon<");
    expect(beforeDetails).not.toContain("Background service");

    // Background service appears ONLY under Details.
    const detailsPart = html.split("<details")[1] ?? "";
    expect(detailsPart).toContain("Background service");
  });
});
