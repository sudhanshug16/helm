import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { computePhoneProof, hashPhoneProof, type ComputerFacts, type HubDevice, type PairedDevice, type PodId, type PodNode } from "@helm/protocol";
import { useHelmStore } from "../store/useHelmStore";
import { SettingsLayout } from "../views/SettingsView";
import { button, click, installDom, type TestDom } from "./helpers/dom";

let dom: TestDom;
const initial = useHelmStore.getInitialState();
beforeAll(async () => { dom = await installDom(); });
afterAll(async () => { await dom.cleanup(); await dom.restore(); });
afterEach(async () => {
  await dom.cleanup();
  useHelmStore.setState(initial, true);
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

const POD_AIR = "pod_01A1R000000000000000000001" as PodId;
const POD_STUDIO = "pod_01ST0D10000000000000000002" as PodId;
const POD_CLOUD = "pod_01C10D00000000000000000003" as PodId;
const POD_UNKNOWN = "pod_010NKN0WN00000000000000004" as PodId;

describe("Settings › Computers: Hub phones, cross-computer phones, container facts, and Other sign-ins", () => {
  test("owner's exact setup: shows Hub-joined phone, container facts from run_pod/Hub, and omits unknown facts instead of saying none", async () => {
    const pods: PodNode[] = [
      {
        id: POD_AIR,
        name: "MacBook Air",
        baseUrl: "http://127.0.0.1:4242",
        capabilities: {
          browsers: ["chrome_extension", "managed_playwright"],
          hasAndroidControl: false,
          hasT3: false,
          harnesses: [{ preset: "claude-acp", via: "own" }],
          os: "macos",
          arch: "arm64",
          labels: [],
        },
        status: "online",
        lastHeartbeatAt: new Date().toISOString(),
        version: "0.2.26",
      },
      {
        id: POD_STUDIO,
        name: "Mac Studio",
        baseUrl: "http://100.64.0.12:4242",
        capabilities: {
          browsers: ["chrome_extension"],
          hasAndroidControl: false,
          hasT3: false,
          harnesses: [{ preset: "codex-acp", via: "own" }],
          os: "macos",
          arch: "arm64",
          labels: [],
        },
        status: "online",
        lastHeartbeatAt: new Date().toISOString(),
        version: "0.2.26",
      },
    ];

    const computerFacts: Record<string, ComputerFacts> = {
      [POD_CLOUD]: {
        podId: POD_CLOUD,
        podName: "Cloud Container",
        version: "0.2.26",
        os: "linux",
        arch: "x64",
        browsers: ["managed_playwright"],
        harnesses: [{ preset: "claude-acp", via: "hub" }, { preset: "codex-acp", via: "hub" }],
        alwaysOn: true,
        lastSeenAt: new Date().toISOString(),
      },
      // A Hub-only computer whose browser and AI haven't been reported yet.
      [POD_UNKNOWN]: {
        podId: POD_UNKNOWN,
        podName: "Office Mini",
        version: "0.2.26",
      },
    };

    const hubDevices: HubDevice[] = [
      { id: "key_air", label: "MacBook Air", kind: "device", deviceKind: "computer", podId: POD_AIR, prefix: "hk_air", createdAt: "2027-01-01T00:00:00.000Z", lastUsedAt: new Date().toISOString(), current: true },
      { id: "key_studio", label: "Mac Studio", kind: "device", deviceKind: "computer", podId: POD_STUDIO, prefix: "hk_stu", createdAt: "2027-01-01T00:00:00.000Z", lastUsedAt: new Date().toISOString() },
      { id: "key_cloud", label: "cloud-pod-us-east-1", kind: "cloud", prefix: "hk_cld", createdAt: "2027-01-01T00:00:00.000Z", lastUsedAt: new Date().toISOString() },
      { id: "key_phone", label: "OnePlus 13", kind: "device", deviceKind: "phone", clientId: "mob_1", prefix: "hk_phn", createdAt: "2027-01-01T00:00:00.000Z", lastUsedAt: new Date(Date.now() - 4 * 60_000).toISOString() },
      { id: "key_legacy", label: "CPH2581", kind: "device", deviceKind: null, podId: null, prefix: "hk_old", createdAt: "2026-12-15T00:00:00.000Z", lastUsedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() },
    ];

    useHelmStore.setState({
      pods,
      connectedPodId: POD_AIR,
      podNames: { [POD_CLOUD]: "Cloud Container", [POD_UNKNOWN]: "Office Mini" },
      computers: [
        { podId: POD_AIR, online: true },
        { podId: POD_STUDIO, online: true },
        { podId: POD_CLOUD, online: true, alwaysOn: true },
        { podId: POD_UNKNOWN, online: false },
      ],
      computerFacts,
      notLoaded: [],
      callSystem: (async (method: string) => {
        if (method === "mesh.status") {
          return {
            podId: POD_AIR,
            podName: "MacBook Air",
            mode: "mesh",
            advertiseUrl: "http://100.64.0.10:4242",
            pods,
            peers: [{ baseUrl: "http://100.64.0.12:4242", podId: POD_STUDIO, podName: "Mac Studio", source: "hub", failures: 0, lastOkAt: new Date().toISOString() }],
            computerFacts,
          };
        }
        if (method === "browser.status") {
          return { ardia: { connected: true, delegatedTabs: 2 }, managed: { available: true, running: false }, peers: [], tabs: [] };
        }
        if (method === "mesh.devices.list") return { devices: [] };
        if (method === "hub.devices.list") return { connected: true, hubHost: "hub.acme.test", devices: hubDevices };
        if (method === "hub.status") return { connected: true };
        return {};
      }) as never,
    });

    const { container } = await dom.mount(<SettingsLayout tab="pods" onSelect={() => {}} />);
    await settle();

    // B: Cloud Container row has true version, AI, and browser (NO "No AI signed in", NO "No browser").
    const cloudRow = container.querySelector(`[data-computer="${POD_CLOUD}"]`)!;
    expect(cloudRow).not.toBeNull();
    expect(cloudRow.textContent).toContain("Cloud Container");
    expect(cloudRow.textContent).toContain("Always on");
    expect(cloudRow.textContent).toContain("v0.2.26");
    expect(cloudRow.textContent).toContain("Claude Code (company), Codex (company)");
    expect(cloudRow.textContent).toContain("Built-in browser");
    expect(cloudRow.textContent).not.toContain("No AI signed in");
    expect(cloudRow.textContent).not.toContain("No browser");

    // Unknown facts on Office Mini are omitted completely rather than displayed as "none".
    const unknownRow = container.querySelector(`[data-computer="${POD_UNKNOWN}"]`)!;
    expect(unknownRow.textContent).toContain("Office Mini");
    expect(unknownRow.textContent).toContain("v0.2.26");
    expect(unknownRow.textContent).not.toContain("AI:");
    expect(unknownRow.textContent).not.toContain("Browser:");
    expect(unknownRow.textContent).not.toContain("No AI signed in");
    expect(unknownRow.textContent).not.toContain("No browser");

    // A: Hub-joined phone appears in the unified Phones list.
    const phonesSection = container.querySelector("[data-phones-list]")!;
    expect(phonesSection).not.toBeNull();
    expect(phonesSection.textContent).toContain("OnePlus 13");
    expect(phonesSection.textContent).toContain("through hub.acme.test");
    expect(phonesSection.querySelector('[aria-label="Sign out OnePlus 13"]')).not.toBeNull();

    // Legacy unclassified key stays under Other sign-ins (never guessed to be a phone).
    const otherSection = container.querySelector("[data-other-signins-list]")!;
    expect(otherSection).not.toBeNull();
    expect(otherSection.textContent).toContain("CPH2581");
    expect(otherSection.textContent).toContain("through hub.acme.test");
    expect(phonesSection.textContent).not.toContain("CPH2581");
  });

  test("deduplicates same phone in two ways, signs out both, explains offline computer plainly, and marks old full-key pairings", async () => {
    const notifications: string[] = [];
    const calls: { method: string; params: Record<string, unknown> }[] = [];

    const oneplusProofHash = hashPhoneProof(computePhoneProof("mob_1", "secret_oneplus_13"));
    let directDevices: PairedDevice[] = [
      {
        id: "dev_air_oneplus",
        name: "OnePlus 13",
        kind: "phone",
        podId: POD_AIR,
        podName: "MacBook Air",
        clientId: "mob_1",
        clientProofHash: oneplusProofHash,
        createdAt: "2027-01-01T10:00:00.000Z",
        lastUsedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      },
      {
        id: "dev_studio_iphone",
        name: "iPhone 16 Pro",
        kind: "phone",
        podId: POD_STUDIO,
        podName: "Mac Studio",
        clientId: "mob_2",
        createdAt: "2027-01-01T08:00:00.000Z",
        lastUsedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      },
      {
        id: "legacy_phone_air",
        name: "Phone (old pairing)",
        kind: "phone",
        podId: POD_AIR,
        podName: "MacBook Air",
        createdAt: "2026-12-01T08:00:00.000Z",
        lastUsedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
        legacyFullAccess: true,
      },
    ];
    let hubDevices: HubDevice[] = [
      {
        id: "key_hub_oneplus",
        label: "OnePlus 13",
        kind: "device",
        deviceKind: "phone",
        clientId: "mob_1",
        clientProofHash: oneplusProofHash,
        createdByLabel: "MacBook Air",
        prefix: "hk_phn",
        createdAt: "2027-01-01T09:00:00.000Z",
        lastUsedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
      },
    ];

    useHelmStore.setState({
      connectedPodId: POD_AIR,
      podNames: { [POD_AIR]: "MacBook Air", [POD_STUDIO]: "Mac Studio" },
      computers: [{ podId: POD_AIR, online: true }, { podId: POD_STUDIO, online: false }],
      notLoaded: [],
      notify: (msg: string) => { notifications.push(msg); },
      callSystem: (async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        if (method === "mesh.status") {
          return { podId: POD_AIR, podName: "MacBook Air", mode: "mesh", advertiseUrl: "http://100.64.0.10:4242", pods: [], peers: [], computerFacts: {} };
        }
        if (method === "browser.status") {
          return { ardia: { connected: false, delegatedTabs: 0 }, managed: { available: true, running: false }, peers: [], tabs: [] };
        }
        if (method === "mesh.devices.list") return { devices: directDevices };
        if (method === "hub.devices.list") return { connected: true, hubHost: "hub.acme.test", devices: hubDevices };
        if (method === "hub.status") return { connected: true };
        if (method === "hub.devices.signOut") {
          hubDevices = hubDevices.filter((d) => d.id !== params.id);
          return { ok: true };
        }
        if (method === "mesh.devices.remove") {
          if (params.id === "dev_studio_iphone") {
            directDevices = directDevices.map((d) => (d.id === params.id ? { ...d, pendingRemoval: true as const } : d));
            return { ok: true, removed: true, pending: true, pendingPodId: POD_STUDIO, devices: directDevices };
          }
          directDevices = directDevices.filter((d) => d.id !== params.id);
          return { ok: true, removed: true, devices: directDevices };
        }
        return {};
      }) as never,
    });

    const { container } = await dom.mount(<SettingsLayout tab="pods" onSelect={() => {}} />);
    await settle();

    // OnePlus 13 paired via Hub AND MacBook Air appears as ONE row with both ways!
    const phoneRows = [...container.querySelectorAll("[data-phone-row]")];
    expect(phoneRows).toHaveLength(3);
    expect(phoneRows[0]!.textContent).toContain("OnePlus 13");
    expect(phoneRows[0]!.textContent).toContain("through hub.acme.test · through MacBook Air");
    expect(phoneRows[0]!.textContent).toContain("made by MacBook Air");

    // Old pairing shows the exact warning, Pair again, and Sign out with plain confirmation.
    const legacyRow = phoneRows.find((el) => el.textContent?.includes("Phone (old pairing)"))!;
    expect(legacyRow.textContent).toContain("Old pairing: full access. Pair again.");
    expect(legacyRow.textContent).toContain("Pair again");
    expect(legacyRow.textContent).toContain("Sign out");

    // Clicking Sign out on the old pairing asks the plain confirmation question; Cancel leaves it alone.
    await click(legacyRow.querySelector<HTMLElement>('[aria-label="Sign out Phone (old pairing)"]')!);
    const confirmBox = container.querySelector<HTMLElement>('[data-legacy-confirm]')!;
    expect(confirmBox).not.toBeNull();
    expect(confirmBox.textContent).toContain(
      "Signs out every phone that was paired the old way with MacBook Air. Phones paired with a code stay signed in.",
    );
    expect(confirmBox.textContent).toContain("Unsent messages on those phones are deleted too.");
    await click(button(confirmBox, "Cancel"));
    expect(container.querySelector('[data-legacy-confirm]')).toBeNull();
    expect(calls.filter((c) => c.method === "mesh.devices.remove" && c.params.id === "legacy_phone_air")).toEqual([]);

    // Confirming Sign out on the old pairing calls mesh.devices.remove and removes the row once rotated.
    await click(legacyRow.querySelector<HTMLElement>('[aria-label="Sign out Phone (old pairing)"]')!);
    await click(button(container.querySelector<HTMLElement>('[data-legacy-confirm]')!, "Sign out"));
    await settle();
    expect(calls.filter((c) => c.method === "mesh.devices.remove" && c.params.id === "legacy_phone_air")).toEqual([
      { method: "mesh.devices.remove", params: { id: "legacy_phone_air" } },
    ]);
    expect(container.textContent).not.toContain("Phone (old pairing)");

    // Sign out OnePlus 13 -> warns about unsent messages, then ends BOTH Hub key AND direct pairing!
    await click(container.querySelector<HTMLElement>('[aria-label="Sign out OnePlus 13"]')!);
    expect(container.textContent).toContain("Unsent messages on this phone are deleted too.");
    await click(button(container, "Sign out?"));
    await settle();
    expect(calls.filter((c) => c.method === "hub.devices.signOut")).toEqual([{ method: "hub.devices.signOut", params: { id: "key_hub_oneplus" } }]);
    expect(calls.filter((c) => c.method === "mesh.devices.remove" && c.params.id === "dev_air_oneplus")).toEqual([
      { method: "mesh.devices.remove", params: { id: "dev_air_oneplus" } },
    ]);
    expect(notifications.at(-1)).toBe("Signed out OnePlus 13");

    // Sign out iPhone 16 Pro (on offline Mac Studio) -> explains plainly and shows pending note!
    await click(container.querySelector<HTMLElement>('[aria-label="Sign out iPhone 16 Pro"]')!);
    await click(button(container, "Sign out?"));
    await settle();
    expect(notifications.at(-1)).toContain("Mac Studio is offline");
    expect(notifications.at(-1)).toContain("will be signed out when it is back");
    expect(container.textContent).toContain("Will sign out when Mac Studio is back.");
  });

  test("keeps two phones with the same name separate without clientId so signing one out leaves the other in", async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    let directDevices: PairedDevice[] = [
      {
        id: "dev_direct_op13",
        name: "OnePlus 13",
        kind: "phone",
        podId: POD_AIR,
        podName: "MacBook Air",
        createdAt: "2027-01-01T10:00:00.000Z",
        lastUsedAt: new Date(Date.now() - 15 * 60_000).toISOString(),
      },
    ];
    let hubDevices: HubDevice[] = [
      {
        id: "key_hub_op13",
        label: "OnePlus 13",
        kind: "device",
        deviceKind: "phone",
        prefix: "hk_op13",
        createdAt: "2027-01-01T09:00:00.000Z",
        lastUsedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
      },
    ];

    useHelmStore.setState({
      connectedPodId: POD_AIR,
      podNames: { [POD_AIR]: "MacBook Air" },
      computers: [{ podId: POD_AIR, online: true }],
      notLoaded: [],
      notify: () => {},
      callSystem: (async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        if (method === "mesh.status") {
          return { podId: POD_AIR, podName: "MacBook Air", mode: "solo", advertiseUrl: "http://127.0.0.1:4242", pods: [], peers: [], computerFacts: {} };
        }
        if (method === "browser.status") {
          return { ardia: { connected: false, delegatedTabs: 0 }, managed: { available: true, running: false }, peers: [], tabs: [] };
        }
        if (method === "mesh.devices.list") return { devices: directDevices };
        if (method === "hub.devices.list") return { connected: true, hubHost: "hub.acme.test", devices: hubDevices };
        if (method === "hub.status") return { connected: true };
        if (method === "hub.devices.signOut") {
          hubDevices = hubDevices.filter((d) => d.id !== params.id);
          return { ok: true };
        }
        if (method === "mesh.devices.remove") {
          directDevices = directDevices.filter((d) => d.id !== params.id);
          return { ok: true, removed: true, devices: directDevices };
        }
        return {};
      }) as never,
    });

    const { container } = await dom.mount(<SettingsLayout tab="pods" onSelect={() => {}} />);
    await settle();

    const phoneRows = [...container.querySelectorAll("[data-phone-row]")];
    expect(phoneRows).toHaveLength(2);
    expect(phoneRows[0]!.textContent).toContain("OnePlus 13");
    expect(phoneRows[0]!.textContent).toContain("through hub.acme.test");
    expect(phoneRows[1]!.textContent).toContain("OnePlus 13");
    expect(phoneRows[1]!.textContent).toContain("through MacBook Air");

    // Sign out only the Hub phone -> leaves the direct OnePlus 13 signed in!
    await click(phoneRows[0]!.querySelector<HTMLElement>('[aria-label="Sign out OnePlus 13"]')!);
    await click(button(phoneRows[0]!, "Sign out?"));
    await settle();

    expect(calls.filter((c) => c.method === "hub.devices.signOut")).toEqual([{ method: "hub.devices.signOut", params: { id: "key_hub_op13" } }]);
    expect(calls.filter((c) => c.method === "mesh.devices.remove")).toEqual([]);

    const remaining = [...container.querySelectorAll("[data-phone-row]")];
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.textContent).toContain("OnePlus 13");
    expect(remaining[0]!.textContent).toContain("through MacBook Air");
  });
});
