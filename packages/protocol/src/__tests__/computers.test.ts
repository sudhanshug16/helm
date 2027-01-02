import { describe, expect, test } from "bun:test";
import {
  cleanDeviceName,
  computePhoneProof,
  formatComputerFacts,
  hashPhoneProof,
  mergePhoneDevices,
  resolveComputerFacts,
  sanitizeDeviceName,
  type HubDevice,
  type PairedDevice,
  type PodId,
  type PodNode,
} from "../index";

const POD_AIR = "pod_01AIR00000000000000000000" as PodId;
const POD_STUDIO = "pod_01STUDIO0000000000000000" as PodId;
const POD_CLOUD = "pod_01CLOUD00000000000000000" as PodId;

describe("resolveComputerFacts and formatComputerFacts", () => {
  test("never turns unknown AI or browser into 'none' for a Hub-only computer", () => {
    const facts = resolveComputerFacts({ podId: POD_CLOUD });
    expect(facts.harnesses).toBeUndefined();
    expect(facts.browsers).toBeUndefined();
    expect(facts.version).toBeUndefined();

    const formatted = formatComputerFacts(facts);
    expect(formatted.aiText).toBeUndefined();
    expect(formatted.browserText).toBeUndefined();
    expect(formatted.versionText).toBeUndefined();
    expect(formatted.summary).toBeUndefined();
  });

  test("resolves a v0.2.26 Hub-only container from run_pod.<podId> + hub_mesh_peers without inventing a browser", () => {
    const facts = resolveComputerFacts({
      podId: POD_CLOUD,
      runPod: { harnesses: ["claude-acp", "codex-acp", "api:anthropic"], alwaysOn: true },
      hubPeer: { podName: "Cloud Container", version: "0.2.26", os: "linux", arch: "x64", lastSeenAt: "2027-01-02T10:00:00.000Z" },
    });
    expect(facts.alwaysOn).toBe(true);
    expect(facts.version).toBe("0.2.26");
    expect(facts.harnesses).toEqual([
      { preset: "claude-acp", via: "own" },
      { preset: "codex-acp", via: "own" },
    ]);
    expect(facts.browsers).toBeUndefined();

    const formatted = formatComputerFacts(facts);
    expect(formatted.versionText).toBe("v0.2.26");
    expect(formatted.aiText).toBe("Claude Code, Codex");
    expect(formatted.browserText).toBeUndefined();
    expect(formatted.osArch).toBe("linux/x64");
    expect(formatted.summary).toBe("v0.2.26 · Claude Code, Codex");
  });

  test("shows version, AI, and Built-in browser when replicated facts or Hub peer reports them", () => {
    const facts = resolveComputerFacts({
      podId: POD_CLOUD,
      facts: {
        podId: POD_CLOUD,
        podName: "Cloud Container",
        version: "0.2.26",
        os: "linux",
        arch: "x64",
        browsers: ["managed_playwright"],
        harnesses: [{ preset: "claude-acp", via: "hub" }, { preset: "codex-acp", via: "hub" }],
        alwaysOn: true,
      },
    });
    const formatted = formatComputerFacts(facts);
    expect(formatted.versionText).toBe("v0.2.26");
    expect(formatted.aiText).toBe("Claude Code (company), Codex (company)");
    expect(formatted.browserText).toBe("Built-in browser");
    expect(formatted.summary).toBe("v0.2.26 · Claude Code (company), Codex (company) · Built-in browser");
  });

  test("explicit empty capabilities on a live PodNode still report 'No AI signed in' and 'No browser'", () => {
    const pod: PodNode = {
      id: POD_STUDIO,
      name: "Linux Box",
      baseUrl: "http://100.64.0.2:4242",
      capabilities: { browsers: [], harnesses: [], hasAndroidControl: false, hasT3: false, os: "linux", arch: "x64", labels: [] },
      status: "online",
      lastHeartbeatAt: "2027-01-02T10:00:00.000Z",
      version: "0.2.26",
    };
    const formatted = formatComputerFacts(resolveComputerFacts({ podId: POD_STUDIO, pod }));
    expect(formatted.aiText).toBe("No AI signed in");
    expect(formatted.browserText).toBe("No browser");
  });
});

describe("mergePhoneDevices", () => {
  test("unifies Hub phones, local/remote direct pairings, deduplicates same phone in two ways, and separates Other sign-ins", () => {
    const proofHash1 = hashPhoneProof(computePhoneProof("mob_1", "secret_oneplus_13"));
    const directDevices: PairedDevice[] = [
      {
        id: "dev_direct_1",
        name: "OnePlus 13",
        kind: "phone",
        podId: POD_AIR,
        podName: "MacBook Air",
        clientId: "mob_1",
        clientProofHash: proofHash1,
        createdAt: "2027-01-01T10:00:00.000Z",
        lastUsedAt: "2027-01-02T09:00:00.000Z",
      },
      {
        id: "dev_remote_1",
        name: "iPhone 16 Pro",
        kind: "phone",
        podId: POD_STUDIO,
        createdAt: "2027-01-01T08:00:00.000Z",
        lastUsedAt: "2027-01-02T08:30:00.000Z",
      },
      {
        id: "dev_comp_1",
        name: "Mac Studio",
        kind: "computer",
        podId: POD_AIR,
        createdAt: "2027-01-01T08:00:00.000Z",
      },
      {
        id: "legacy_phone_air",
        name: "Phone (old pairing)",
        kind: "phone",
        podId: POD_AIR,
        createdAt: "2026-12-01T08:00:00.000Z",
        lastUsedAt: "2027-01-02T07:00:00.000Z",
        legacyFullAccess: true,
      },
    ];
    const hubDevices: HubDevice[] = [
      {
        id: "key_cloud",
        label: "cloud-pod-us-east-1",
        kind: "cloud",
        prefix: "hk_cloud00",
        createdAt: "2027-01-01T00:00:00.000Z",
        lastUsedAt: "2027-01-02T10:00:00.000Z",
      },
      {
        id: "key_air",
        label: "MacBook Air",
        kind: "device",
        deviceKind: "computer",
        podId: POD_AIR,
        prefix: "hk_air0000",
        createdAt: "2027-01-01T00:00:00.000Z",
        lastUsedAt: "2027-01-02T10:00:00.000Z",
        current: true,
      },
      {
        id: "key_studio",
        label: "Mac Studio",
        kind: "device",
        podId: POD_STUDIO, // legacy computer key known via hub_mesh_peers
        prefix: "hk_studio0",
        createdAt: "2027-01-01T00:00:00.000Z",
        lastUsedAt: "2027-01-02T09:50:00.000Z",
      },
      {
        id: "key_phone_hub",
        label: "OnePlus 13",
        kind: "device",
        deviceKind: "phone",
        clientId: "mob_1",
        clientProofHash: proofHash1,
        prefix: "hk_phone00",
        createdAt: "2027-01-01T09:00:00.000Z",
        lastUsedAt: "2027-01-02T10:05:00.000Z",
      },
      {
        id: "key_legacy_unknown",
        label: "CPH2745",
        kind: "device",
        deviceKind: null,
        podId: null,
        prefix: "hk_old0000",
        createdAt: "2026-12-15T00:00:00.000Z",
        lastUsedAt: "2027-01-01T12:00:00.000Z",
      },
    ];

    const { phones, otherSignIns } = mergePhoneDevices({
      directDevices,
      hubDevices,
      hubHost: "hub.example.com",
      podNames: { [POD_AIR]: "MacBook Air", [POD_STUDIO]: "Mac Studio" },
      selfPodId: POD_AIR,
      selfPodName: "MacBook Air",
    });

    // Computer keys & direct computer pairings are excluded from Phones and Other sign-ins.
    expect(phones).toHaveLength(3);
    // OnePlus 13 merged into ONE row with BOTH Hub and direct ways, taking the newest lastUsedAt.
    expect(phones[0]).toMatchObject({
      name: "OnePlus 13",
      lastUsedAt: "2027-01-02T10:05:00.000Z",
      legacyFullAccess: false,
      ways: [
        { kind: "hub", id: "key_phone_hub", through: "hub.example.com" },
        { kind: "direct", id: "dev_direct_1", through: "MacBook Air", podId: POD_AIR },
      ],
    });
    expect(phones[1]).toMatchObject({
      name: "iPhone 16 Pro",
      ways: [{ kind: "direct", id: "dev_remote_1", through: "Mac Studio", podId: POD_STUDIO }],
    });
    expect(phones[2]).toMatchObject({
      name: "Phone (old pairing)",
      legacyFullAccess: true,
      ways: [{ kind: "direct", id: "legacy_phone_air", through: "MacBook Air", legacyFullAccess: true }],
    });

    // Legacy unclassified key stays under Other sign-ins (not guessed to be a phone).
    expect(otherSignIns).toEqual([
      { id: "key_legacy_unknown", label: "CPH2745", through: "hub.example.com", lastUsedAt: "2027-01-01T12:00:00.000Z" },
    ]);
  });

  test("never merges two phones by name alone when clientId is missing", () => {
    const { phones } = mergePhoneDevices({
      directDevices: [
        {
          id: "dev_direct_op13",
          name: "OnePlus 13",
          kind: "phone",
          podId: POD_AIR,
          createdAt: "2027-01-01T10:00:00.000Z",
          lastUsedAt: "2027-01-02T09:00:00.000Z",
        },
      ],
      hubDevices: [
        {
          id: "key_hub_op13",
          label: "OnePlus 13",
          kind: "device",
          deviceKind: "phone",
          prefix: "hk_op13",
          createdAt: "2027-01-01T09:00:00.000Z",
          lastUsedAt: "2027-01-02T10:00:00.000Z",
        },
      ],
      hubHost: "hub.example.com",
      podNames: { [POD_AIR]: "MacBook Air" },
      selfPodId: POD_AIR,
      selfPodName: "MacBook Air",
    });

    expect(phones).toHaveLength(2);
    expect(phones[0]).toMatchObject({
      name: "OnePlus 13",
      ways: [{ kind: "hub", id: "key_hub_op13", through: "hub.example.com" }],
    });
    expect(phones[1]).toMatchObject({
      name: "OnePlus 13",
      ways: [{ kind: "direct", id: "dev_direct_op13", through: "MacBook Air", podId: POD_AIR }],
    });
  });

  test("never merges copied clientId without matching proof hash, and never collapses two keys on the same store", () => {
    const victimHash = hashPhoneProof(computePhoneProof("mob_victim", "secret_victim"));
    const attackerHash = hashPhoneProof(computePhoneProof("mob_victim", "secret_attacker"));

    // 1. Same clientId, different proof hashes -> two distinct rows with unique React keys
    const diffProof = mergePhoneDevices({
      directDevices: [
        {
          id: "dev_victim",
          name: "Victim Phone",
          kind: "phone",
          podId: POD_AIR,
          clientId: "mob_victim",
          clientProofHash: victimHash,
          createdAt: "2027-01-01T10:00:00.000Z",
        },
      ],
      hubDevices: [
        {
          id: "key_attacker",
          label: "Attacker Phone",
          kind: "device",
          deviceKind: "phone",
          clientId: "mob_victim",
          clientProofHash: attackerHash,
          prefix: "hk_att",
          createdAt: "2027-01-01T11:00:00.000Z",
          lastUsedAt: null,
        },
      ],
      hubHost: "hub.example.com",
      podNames: { [POD_AIR]: "MacBook Air" },
      selfPodId: POD_AIR,
      selfPodName: "MacBook Air",
    });
    expect(diffProof.phones).toHaveLength(2);
    expect(new Set(diffProof.phones.map((p) => p.key)).size).toBe(2);

    // 2. Same clientId, missing proof hash on either side -> never merges
    const missingProof = mergePhoneDevices({
      directDevices: [
        {
          id: "dev_a",
          name: "Phone A",
          kind: "phone",
          podId: POD_AIR,
          clientId: "mob_victim",
          createdAt: "2027-01-01T10:00:00.000Z",
        },
      ],
      hubDevices: [
        {
          id: "key_b",
          label: "Phone B",
          kind: "device",
          deviceKind: "phone",
          clientId: "mob_victim",
          clientProofHash: victimHash,
          prefix: "hk_b",
          createdAt: "2027-01-01T11:00:00.000Z",
          lastUsedAt: null,
        },
      ],
      hubHost: "hub.example.com",
      podNames: { [POD_AIR]: "MacBook Air" },
      selfPodId: POD_AIR,
      selfPodName: "MacBook Air",
    });
    expect(missingProof.phones).toHaveLength(2);
    expect(new Set(missingProof.phones.map((p) => p.key)).size).toBe(2);

    // 3. Two distinct keys on the same store (same podId or same Hub) never collapse even with matching proof
    const sameStore = mergePhoneDevices({
      directDevices: [
        {
          id: "dev_1",
          name: "Phone 1",
          kind: "phone",
          podId: POD_AIR,
          clientId: "mob_victim",
          clientProofHash: victimHash,
          createdAt: "2027-01-01T10:00:00.000Z",
        },
        {
          id: "dev_2",
          name: "Phone 2",
          kind: "phone",
          podId: POD_AIR,
          clientId: "mob_victim",
          clientProofHash: victimHash,
          createdAt: "2027-01-01T10:01:00.000Z",
        },
      ],
      hubDevices: [
        {
          id: "key_1",
          label: "Hub 1",
          kind: "device",
          deviceKind: "phone",
          clientId: "mob_victim",
          clientProofHash: victimHash,
          prefix: "hk_1",
          createdAt: "2027-01-01T10:00:00.000Z",
          lastUsedAt: null,
        },
        {
          id: "key_2",
          label: "Hub 2",
          kind: "device",
          deviceKind: "phone",
          clientId: "mob_victim",
          clientProofHash: victimHash,
          prefix: "hk_2",
          createdAt: "2027-01-01T10:01:00.000Z",
          lastUsedAt: null,
        },
      ],
      hubHost: "hub.example.com",
      podNames: { [POD_AIR]: "MacBook Air" },
      selfPodId: POD_AIR,
      selfPodName: "MacBook Air",
    });
    expect(sameStore.phones).toHaveLength(2);
    expect(sameStore.phones.every((p) => p.ways.length === 2)).toBe(true);
    expect(new Set(sameStore.phones.map((p) => p.key)).size).toBe(2);
  });

  test("property: every active Hub key of any kind appears in exactly one of Computers, Phones, or Other sign-ins", () => {
    // Deterministic PRNG (Mulberry32) so property checks are reproducible on every CI machine.
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

    const kinds = ["device", "cloud"] as const;
    const deviceKinds = ["phone", "computer", null, undefined] as const;
    const possiblePods = [POD_AIR, POD_STUDIO, POD_CLOUD, "pod_01MISSING000000000000000", null] as const;

    for (let trial = 0; trial < 40; trial++) {
      const computerPodIds = new Set<string>([POD_AIR, ...(rand() > 0.4 ? [POD_STUDIO] : []), ...(rand() > 0.4 ? [POD_CLOUD] : [])]);
      const hasCloudPod = computerPodIds.has(POD_CLOUD);
      const count = 4 + Math.floor(rand() * 8);
      const hubDevices: HubDevice[] = [];
      for (let i = 0; i < count; i++) {
        const kind = pick(kinds);
        const deviceKind = kind === "cloud" ? null : pick(deviceKinds);
        const podId = pick(possiblePods);
        hubDevices.push({
          id: `key_${trial}_${i}`,
          label: `Key ${i}`,
          kind,
          ...(deviceKind !== undefined ? { deviceKind } : {}),
          podId,
          current: i === 0,
          prefix: `hk_${i}`,
          createdAt: "2027-01-01T00:00:00.000Z",
          lastUsedAt: "2027-01-02T00:00:00.000Z",
        });
      }

      const { phones, otherSignIns } = mergePhoneDevices({
        directDevices: [],
        hubDevices,
        hubHost: "hub.example.com",
        computerPodIds,
        hasCloudPod,
      });

      const phoneIds = new Set(phones.flatMap((p) => p.ways.filter((w) => w.kind === "hub").map((w) => w.id)));
      const otherIds = new Set(otherSignIns.map((o) => o.id));

      for (const key of hubDevices) {
        const inComputers =
          Boolean(key.current) ||
          Boolean(key.podId && computerPodIds.has(key.podId)) ||
          (key.kind === "cloud" && hasCloudPod);
        const inPhones = phoneIds.has(key.id);
        const inOther = otherIds.has(key.id);
        const memberships = Number(inComputers) + Number(inPhones) + Number(inOther);
        expect(memberships, `trial=${trial} key=${JSON.stringify(key)}`).toBe(1);
      }
    }
  });

  test("sanitizeDeviceName strips control chars, ANSI escapes, BiDi overrides, collapses to one line, caps at 80, and falls back", () => {
    expect(sanitizeDeviceName("iPhone\r\n\x1b[31mFAKE\x1b[0m\u202egnp.exe\x00", "Phone")).toBe("iPhone FAKEgnp.exe");
    expect(sanitizeDeviceName("  \t\r\n\x1b[2J\u202e\x00  ", "Phone")).toBe("Phone");
    expect(sanitizeDeviceName("", "Computer")).toBe("Computer");
    expect(cleanDeviceName("\r\n\x00")).toBe("");
    expect(sanitizeDeviceName("A".repeat(120), "Phone")).toHaveLength(80);
  });
});
