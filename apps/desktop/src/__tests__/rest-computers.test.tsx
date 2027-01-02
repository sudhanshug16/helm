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
        if (method === "mesh.devices.list") {
          return {
            devices: [
              { id: "dev_pixel9", name: "Pixel 9", kind: "phone", createdAt: new Date().toISOString(), lastUsedAt: new Date().toISOString() },
            ],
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
    // Paired phone appears in the Phones list with Sign out action.
    expect(text).toContain("Pixel 9");
    expect(container.querySelector('[aria-label="Sign out Pixel 9"]')).not.toBeNull();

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

  test("AddPhoneModal creates a one-time ticket (10 min), cancels on close, and shows '<Device> is connected' when used", async () => {
    const cancelled: string[] = [];
    let statusResponse: Record<string, unknown> = {
      ticketId: "tkt_phone_1",
      kind: "phone",
      status: "pending",
      expiresAt: "2027-01-02T12:10:00.000Z",
    };
    useHelmStore.setState({
      callSystem: (async (method: string, params: Record<string, unknown>) => {
        if (method === "mesh.ticket.create") {
          return {
            ticketId: "tkt_phone_1",
            kind: "phone",
            podId: POD_LOCAL,
            podName: "MacBook Pro",
            advertiseUrl: "http://100.64.0.10:4242",
            reachable: true,
            code: "helm-pair:eyJ1cmwiOiJodHRwOi8vMTAwLjY0LjAuMTA6NDI0MiIsInRpY2tldCI6InB0X29uZXRpbWVfdGlja2V0XzEyMzQ1NiIsInBvZE5hbWUiOiJNYWNCb29rIFBybyJ9",
            uri: "helm://pair?code=helm-pair%3AeyJ1cmwiOiJodHRwOi8vMTAwLjY0LjAuMTA6NDI0MiIsInRpY2tldCI6InB0X29uZXRpbWVfdGlja2V0XzEyMzQ1NiIsInBvZE5hbWUiOiJNYWNCb29rIFBybyJ9",
            expiresAt: "2027-01-02T12:10:00.000Z",
          };
        }
        if (method === "mesh.ticket.status") return statusResponse;
        if (method === "mesh.ticket.cancel") {
          cancelled.push(String(params.ticketId));
          return { ok: true, cancelled: true };
        }
        return {};
      }) as never,
    });
    let closed = false;
    const { container } = await dom.mount(<AddPhoneModal close={() => { closed = true; }} />);
    await settle();

    expect(container.querySelector('svg[aria-label="QR code"]')).not.toBeNull();
    expect(container.textContent).toContain("helm://pair?code=helm-pair");
    expect(container.textContent).toContain("Works once, for 10 minutes");
    expect(container.textContent).not.toContain("helm-mesh:");
    expect(container.textContent).not.toContain("--print-token");
    expect(container.textContent).not.toContain("helmd");

    // Closing an unused dialog cancels the ticket.
    await click(button(container, "Done"));
    await settle();
    expect(closed).toBe(true);
    expect(cancelled).toEqual(["tkt_phone_1"]);

    // When a phone redeems the ticket, the dialog announces "<Device> is connected".
    await dom.cleanup();
    statusResponse = {
      ticketId: "tkt_phone_1",
      kind: "phone",
      status: "used",
      deviceId: "dev_pixel9",
      deviceName: "Pixel 9",
      usedAt: "2027-01-02T12:01:00.000Z",
      expiresAt: "2027-01-02T12:10:00.000Z",
    };
    const connectedView = await dom.mount(<AddPhoneModal close={() => {}} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 1150)); });
    expect(connectedView.container.textContent).toContain("Pixel 9 is connected");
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
  test("CompanySettings on 503 stays joined (no Join panel), shows saved name/role/items with greyed actions, and says 'not answering' once", () => {
    const localTs = new Date(2027, 0, 2, 12, 4, 0).toISOString();
    const downStatus: CompanySetupStatus = {
      connected: true,
      reachable: false,
      lastContactAt: localTs,
      companyName: "Acme Corp",
      error: 'hub GET /api/me failed (503): {"error":"Service temporarily unavailable"}',
      role: "admin",
      release: 3,
      latestRelease: 3,
      syncedAt: localTs,
      items: [
        { id: "setup_1", kind: "app", itemId: "daily", label: "Daily Standup", state: "on", release: 2, must: false, canGoBack: true, conflicts: [] },
      ],
      firstSteps: [],
      news: [],
    };
    const downHub: HubStatus = {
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
    const html = renderToStaticMarkup(
      <CompanySettings initial={{ status: downStatus, hubStatus: downHub }} />,
    );
    expect(html).toContain("Acme Corp");
    expect(html).toContain("Admin");
    expect(html).toContain("Daily Standup");
    expect(html).toContain("Your company&#x27;s server isn&#x27;t answering. Your own work goes on. Last contact 12:04.");
    expect(html).not.toContain("Join your company");
    expect(html).not.toContain(">Connected<");
    expect(html).toContain("<details");
    // Visible page (outside collapsed Advanced details) says "not answering" / "isn't answering" exactly once.
    const visibleHtml = html.split("data-company-advanced")[0]!;
    const answeringMatches = visibleHtml.match(/(?:not|isn&#x27;t|isn't) answering/gi) ?? [];
    expect(answeringMatches).toHaveLength(1);
    // Server-dependent actions are disabled while down.
    expect(html).toMatch(/disabled[^>]*>[^<]*Go back|Go back[^<]*<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="Needs your company&#x27;s server"[^>]*>[^<]*<svg[^>]*>[\s\S]*?<\/svg> Add a device<\/button>/);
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
    // Only 1 updatable computer here -> "Update all" is hidden until 2+ have updates.
    expect(html).not.toContain("Update all");

    // Zero banned jargon outside Details.
    const beforeDetails = html.split("<details")[0]!;
    expect(beforeDetails).not.toContain("Update connected daemon");
    expect(beforeDetails).not.toContain("Update entire network");
    expect(beforeDetails).not.toContain("Connected clients");
    expect(beforeDetails).not.toContain(">Pod<");
    expect(beforeDetails).not.toContain(">Daemon<");
    expect(beforeDetails).not.toContain("Background service");
    expect(beforeDetails).not.toContain("Unchecked");

    // Background service appears ONLY under Details.
    const detailsPart = html.split("<details")[1] ?? "";
    expect(detailsPart).toContain("Background service");
  });

  test("shows 'Not checked yet' (never 'Unchecked'), auto-checks on open, and shows 'Update all' only when 2+ devices have updates", async () => {
    let checked = 0;
    const idleStatus: MeshUpdateStatus = {
      repo: "owner/helm",
      autoUpdate: false,
      pods: [{
        podId: POD_LOCAL,
        podName: "MacBook Pro",
        baseUrl: "http://127.0.0.1:4242",
        daemonVersion: "0.1.0",
        desktopInstalled: false,
        updateAvailable: false,
        phase: "idle",
      }],
      clients: [],
    };
    const twoUpdatable: MeshUpdateStatus = {
      repo: "owner/helm",
      latestVersion: "0.2.25",
      releaseTag: "0.2.25",
      releaseUrl: "https://github.com/owner/helm/releases/tag/v0.2.25",
      checkedAt: new Date().toISOString(),
      autoUpdate: false,
      pods: [
        {
          podId: POD_LOCAL, podName: "MacBook Pro", baseUrl: "http://127.0.0.1:4242",
          daemonVersion: "0.1.0", desktopInstalled: false, latestVersion: "0.2.25", updateAvailable: true, phase: "available",
        },
        {
          podId: POD_STUDIO, podName: "Studio Mac", baseUrl: "http://100.64.0.12:4242",
          daemonVersion: "0.1.0", desktopInstalled: false, latestVersion: "0.2.25", updateAvailable: true, phase: "available",
        },
      ],
      clients: [],
    };
    // Mounting while idle shows "Not checked yet" (never "Unchecked"), triggers automatic check,
    // and shows "Update all" once 2+ computers have updates.
    let resolveCheck!: (v: MeshUpdateStatus) => void;
    useHelmStore.setState({
      pods: [],
      updateStatus: idleStatus,
      streamOnline: true,
      callSystem: (async (method: string) => {
        if (method === "system.update_check") {
          checked += 1;
          return new Promise<MeshUpdateStatus>((resolve) => { resolveCheck = resolve; });
        }
        return {};
      }) as never,
    });
    const { container } = await dom.mount(<SystemUpdates />);
    expect(container.textContent).toContain("Not checked yet");
    expect(container.textContent).not.toContain("Unchecked");
    expect(checked).toBe(1);
    expect(container.textContent).not.toContain("Update all");

    await act(async () => {
      resolveCheck(twoUpdatable);
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(container.textContent).toContain("Update all");
  });
});
