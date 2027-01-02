import { z } from "zod";
import { BrowserCapability, PodHarness, type PairedDevice, type PodNode } from "./mesh";
import type { HubDevice } from "./hub";

/** Replicated setting prefix for a computer's non-secret facts (version, browsers, harnesses, OS/arch). */
export const POD_FACTS_SETTING_PREFIX = "mesh.podFacts.";
/** Replicated setting prefix written by run continuity (`packages/daemon/src/continuity/computers.ts`). */
export const RUN_POD_SETTING_PREFIX = "run_pod.";

export const COMPUTER_AI_LABELS: Record<PodHarness["preset"], string> = {
  "claude-acp": "Claude Code",
  "codex-acp": "Codex",
  "antigravity-acp": "Antigravity",
  "gemini-acp": "Gemini",
  opencode: "OpenCode",
};

export const COMPUTER_BROWSER_LABELS: Record<BrowserCapability, string> = {
  chrome_extension: "Ardia",
  managed_playwright: "Built-in browser",
};

const KNOWN_HARNESS_PRESETS = new Set<PodHarness["preset"]>([
  "claude-acp",
  "codex-acp",
  "antigravity-acp",
  "gemini-acp",
  "opencode",
]);

/**
 * Facts known about one computer, whether reached directly or only through Helm Hub.
 * Every optional field stays `undefined` while not yet reported: never treat unknown as "none".
 */
export const ComputerFacts = z.object({
  podId: z.string().min(1),
  podName: z.string().optional(),
  version: z.string().optional(),
  os: z.string().optional(),
  arch: z.string().optional(),
  /** Present only when reported; `undefined` means unknown. */
  browsers: z.array(BrowserCapability).optional(),
  /** Present only when reported; `undefined` means unknown. */
  harnesses: z.array(PodHarness).optional(),
  alwaysOn: z.literal(true).optional(),
  lastSeenAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type ComputerFacts = z.infer<typeof ComputerFacts>;

/** Pre-formatted computer facts summary shared with surfaces that render server-prepared data (such as Hub dashboard). */
export const ComputerFactsSummarySchema = z.object({
  version: z.string().optional(),
  versionText: z.string().optional(),
  aiText: z.string().optional(),
  browserText: z.string().optional(),
  osArch: z.string().optional(),
  summary: z.string().optional(),
});
export type ComputerFactsSummary = z.infer<typeof ComputerFactsSummarySchema>;

const RunPodSettingSchema = z.object({
  harnesses: z.array(z.string()).optional(),
  alwaysOn: z.boolean().optional(),
});

/** Convert `run_pod.<podId>.harnesses` string keys into `PodHarness[]` (preserving `undefined` when unknown). */
export function harnessesFromRunPod(keys: readonly string[] | undefined): PodHarness[] | undefined {
  if (keys === undefined) return undefined;
  const out: PodHarness[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (KNOWN_HARNESS_PRESETS.has(key as PodHarness["preset"]) && !seen.has(key)) {
      seen.add(key);
      out.push({ preset: key as PodHarness["preset"], via: "own" });
    }
  }
  return out;
}

function newestIso(...values: (string | null | undefined)[]): string | undefined {
  let best: string | undefined;
  let bestMs = -Infinity;
  for (const value of values) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) {
      if (ms > bestMs) {
        bestMs = ms;
        best = value;
      }
    } else if (!best) {
      best = value;
    }
  }
  return best;
}

export interface HubPeerFactsInput {
  podName?: string | null;
  version?: string | null;
  os?: string | null;
  arch?: string | null;
  browsers?: readonly BrowserCapability[] | null;
  harnesses?: readonly PodHarness[] | null;
  alwaysOn?: boolean | null;
  lastSeenAt?: string | null;
}

export interface ResolveComputerFactsInput {
  podId: string;
  pod?: PodNode;
  /** Replicated `mesh.podFacts.<podId>` or pre-resolved facts from `mesh.status` / `mesh.pods.list`. */
  facts?: ComputerFacts;
  /** Raw replicated `run_pod.<podId>` setting value (covers older containers that only publish `run_pod`). */
  runPod?: unknown;
  /** Hub mesh directory entry (`hub_mesh_peers`) for this computer. */
  hubPeer?: HubPeerFactsInput;
  /** Newer version reported by `system.update_status`. */
  updateVersion?: string;
}

/**
 * Single canonical function that resolves what is known about a computer from every source
 * (`PodNode`, `mesh.podFacts.<podId>`, `run_pod.<podId>`, Hub's `hub_mesh_peers`, update status).
 * Fields not reported by any source stay `undefined` so callers never show an unknown as "none".
 */
export function resolveComputerFacts(input: ResolveComputerFactsInput): ComputerFacts {
  const { podId, pod, facts, hubPeer, updateVersion } = input;
  const runPod = input.runPod ? RunPodSettingSchema.safeParse(input.runPod).data : undefined;
  const runPodHarnesses = harnessesFromRunPod(runPod?.harnesses);

  const podName = pod?.name || facts?.podName || hubPeer?.podName || undefined;
  const version = updateVersion || pod?.version || facts?.version || hubPeer?.version || undefined;
  const os = pod?.capabilities.os || facts?.os || hubPeer?.os || undefined;
  const arch = pod?.capabilities.arch || facts?.arch || hubPeer?.arch || undefined;

  // Prefer live PodNode capabilities when present; otherwise use replicated/Hub facts and run_pod.<podId>.
  // Keep `undefined` whenever nothing has reported the field yet.
  const harnesses: PodHarness[] | undefined =
    pod !== undefined
      ? pod.capabilities.harnesses
      : facts?.harnesses !== undefined
        ? facts.harnesses
        : hubPeer?.harnesses != null
          ? [...hubPeer.harnesses]
          : runPodHarnesses;

  const browsers: BrowserCapability[] | undefined =
    pod !== undefined
      ? pod.capabilities.browsers
      : facts?.browsers !== undefined
        ? facts.browsers
        : hubPeer?.browsers != null
          ? [...hubPeer.browsers]
          : undefined;

  const alwaysOn = (facts?.alwaysOn || runPod?.alwaysOn || hubPeer?.alwaysOn) ? true as const : undefined;
  const lastSeenAt = newestIso(pod?.lastHeartbeatAt, facts?.lastSeenAt, hubPeer?.lastSeenAt);

  return {
    podId,
    ...(podName ? { podName } : {}),
    ...(version ? { version } : {}),
    ...(os ? { os } : {}),
    ...(arch ? { arch } : {}),
    ...(browsers !== undefined ? { browsers } : {}),
    ...(harnesses !== undefined ? { harnesses } : {}),
    ...(alwaysOn ? { alwaysOn } : {}),
    ...(lastSeenAt ? { lastSeenAt } : {}),
    ...(facts?.updatedAt ? { updatedAt: facts.updatedAt } : {}),
  };
}

/**
 * Format signed-in AIs for display. Returns `undefined` when unknown so callers omit it
 * rather than falsely saying "No AI signed in".
 */
export function formatComputerAi(harnesses: readonly PodHarness[] | undefined): string | undefined {
  if (harnesses === undefined) return undefined;
  if (harnesses.length === 0) return "No AI signed in";
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const h of harnesses) {
    const base = COMPUTER_AI_LABELS[h.preset] ?? h.preset;
    const text = h.via === "hub" ? `${base} (company)` : base;
    if (!seen.has(text)) {
      seen.add(text);
      labels.push(text);
    }
  }
  return labels.join(", ");
}

export interface SelfBrowserFacts {
  loaded: boolean;
  available: boolean;
  ardiaConnected?: boolean;
  ardiaDelegatedTabs?: number;
  managedRunning?: boolean;
  managedAvailable?: boolean;
}

/**
 * Format browser capabilities for display. Returns `undefined` when unknown so callers omit it
 * rather than falsely saying "No browser".
 */
export function formatComputerBrowser(
  browsers: readonly BrowserCapability[] | undefined,
  selfBrowser?: SelfBrowserFacts,
): string | undefined {
  if (selfBrowser) {
    if (!selfBrowser.loaded) return "Checking…";
    if (!selfBrowser.available) return "Unavailable";
    const parts: string[] = [];
    if (selfBrowser.ardiaConnected) {
      const tabs = selfBrowser.ardiaDelegatedTabs ?? 0;
      parts.push(tabs > 0 ? `Ardia (${tabs} ${tabs === 1 ? "tab" : "tabs"})` : "Ardia");
    }
    if (selfBrowser.managedRunning || selfBrowser.managedAvailable) {
      parts.push("Built-in browser");
    }
    return parts.length ? parts.join(" · ") : "No browser connected";
  }
  if (browsers === undefined) return undefined;
  if (browsers.length === 0) return "No browser";
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const b of browsers) {
    const label = COMPUTER_BROWSER_LABELS[b] ?? b;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels.join(" · ");
}

/**
 * Format every known fact about a computer for any surface (Desktop Settings › Computers,
 * Run on pickers, Mobile Device/Computers tabs, Hub dashboard). Unknown fields are omitted.
 */
export function formatComputerFacts(
  facts: ComputerFacts | undefined,
  opts: { selfBrowser?: SelfBrowserFacts } = {},
): ComputerFactsSummary {
  const version = facts?.version?.trim() || undefined;
  const versionText = version ? `v${version}` : undefined;
  const aiText = formatComputerAi(facts?.harnesses);
  const browserText = formatComputerBrowser(facts?.browsers, opts.selfBrowser);
  const osArch = facts?.os && facts?.arch ? `${facts.os}/${facts.arch}` : facts?.os || undefined;

  const summaryParts: string[] = [];
  if (versionText) summaryParts.push(versionText);
  if (aiText) summaryParts.push(aiText);
  if (browserText && browserText !== "Checking…" && browserText !== "Unavailable") summaryParts.push(browserText);

  return {
    ...(version ? { version, versionText } : {}),
    ...(aiText !== undefined ? { aiText } : {}),
    ...(browserText !== undefined ? { browserText } : {}),
    ...(osArch ? { osArch } : {}),
    ...(summaryParts.length ? { summary: summaryParts.join(" · ") } : {}),
  };
}

/* ------------------------------------------------------------------------ */
/* Unified Phones & Other sign-ins list                                     */
/* ------------------------------------------------------------------------ */

export interface PhoneWay {
  kind: "hub" | "direct";
  /** Hub API key id (`key_...`) or direct paired device id (`dev_...` / `legacy_...`). */
  id: string;
  /** Hub host (e.g. "hub.example.com") or computer name (e.g. "MacBook Air"). */
  through: string;
  /** Pod id of the computer for direct pairings. */
  podId?: string;
  /** Name of the device that made this Hub key (or its invite), when made by another device. */
  createdByLabel?: string;
  lastUsedAt?: string;
  legacyFullAccess?: true;
  pendingRemoval?: true;
}

export interface UnifiedPhone {
  key: string;
  name: string;
  clientId?: string;
  ways: PhoneWay[];
  lastUsedAt?: string;
  legacyFullAccess: boolean;
  /** Direct computers that were offline when Sign out was requested. */
  pendingComputers: string[];
}

export interface OtherSignIn {
  id: string;
  label: string;
  through: string;
  createdByLabel?: string;
  lastUsedAt?: string;
}

const GENERIC_PHONE_NAME = /^(phone|device|iphone|ipad|android|mobile|smartphone|unnamed|phone \(old pairing\))$/i;

function isGenericPhoneLabel(name: string): boolean {
  return GENERIC_PHONE_NAME.test(name.trim());
}

export interface MergePhoneDevicesInput {
  /** Direct pairings from `mesh.devices.list` (this computer + replicated from other own computers + detected old full-key pairings). */
  directDevices: readonly PairedDevice[];
  /** Hub keys from `hub.devices.list` (`GET /api/me/keys`). */
  hubDevices?: readonly HubDevice[];
  /** Hostname of the connected Hub (e.g. "hub.example.com"). */
  hubHost?: string;
  /** Map of `podId` → display name for resolving direct pairing computer names. */
  podNames?: Record<string, string>;
  /** Local computer's podId and display name (fallback when a direct device omits `podId`). */
  selfPodId?: string;
  selfPodName?: string;
  /**
   * Pod ids currently shown in the Computers list. When provided, any active Hub key that is
   * NOT represented in the Computers list (including a `deviceKind: "computer"` key with no
   * matching pod row, or an unlinked cloud key) is placed in `otherSignIns` so no active key
   * can ever vanish from the UI.
   */
  computerPodIds?: Iterable<string>;
  /** Whether an always-on cloud container row is currently shown in the Computers list (default true when `computerPodIds` is omitted). */
  hasCloudPod?: boolean;
}

/**
 * Combine every phone of this person (direct pairings on this computer, direct pairings on other
 * own computers, and phones joined through the Hub) into one deduplicated list, and place every
 * remaining active Hub key not represented in Computers under `otherSignIns`.
 */
export function mergePhoneDevices(input: MergePhoneDevicesInput): {
  phones: UnifiedPhone[];
  otherSignIns: OtherSignIn[];
} {
  const { directDevices, hubDevices = [], hubHost, podNames = {}, selfPodId, selfPodName, computerPodIds, hasCloudPod } = input;
  const hubThrough = hubHost?.trim() || "Helm Hub";
  const shownPods = computerPodIds ? new Set(computerPodIds) : undefined;
  const cloudInComputers = hasCloudPod ?? (shownPods === undefined);

  interface Candidate {
    name: string;
    clientId?: string;
    clientProofHash?: string;
    way: PhoneWay;
  }

  const candidates: Candidate[] = [];
  const otherSignIns: OtherSignIn[] = [];

  for (const device of hubDevices) {
    const representedInComputers =
      Boolean(device.current) ||
      Boolean(device.podId && (!shownPods || shownPods.has(device.podId))) ||
      (device.kind === "cloud" && cloudInComputers);
    if (representedInComputers) continue;

    if (device.kind === "device" && device.deviceKind === "phone") {
      candidates.push({
        name: device.label.trim() || "Phone",
        ...(device.clientId ? { clientId: device.clientId } : {}),
        ...(device.clientProofHash ? { clientProofHash: device.clientProofHash } : {}),
        way: {
          kind: "hub",
          id: device.id,
          through: hubThrough,
          ...(device.createdByLabel ? { createdByLabel: device.createdByLabel } : {}),
          ...(device.lastUsedAt ? { lastUsedAt: device.lastUsedAt } : {}),
        },
      });
    } else {
      otherSignIns.push({
        id: device.id,
        label: device.label.trim() || "Unnamed",
        through: hubThrough,
        ...(device.createdByLabel ? { createdByLabel: device.createdByLabel } : {}),
        ...(device.lastUsedAt ? { lastUsedAt: device.lastUsedAt } : {}),
      });
    }
  }

  for (const device of directDevices) {
    if (device.kind !== "phone") continue;
    const podId = device.podId ?? selfPodId;
    const through =
      device.podName?.trim() ||
      (podId ? podNames[podId]?.trim() : undefined) ||
      (podId && podId === selfPodId ? selfPodName?.trim() : undefined) ||
      selfPodName?.trim() ||
      "this computer";
    candidates.push({
      name: device.name.trim() || "Phone",
      ...(device.clientId ? { clientId: device.clientId } : {}),
      ...(device.clientProofHash ? { clientProofHash: device.clientProofHash } : {}),
      way: {
        kind: "direct",
        id: device.id,
        through,
        ...(podId ? { podId } : {}),
        ...(device.lastUsedAt ? { lastUsedAt: device.lastUsedAt } : {}),
        ...(device.legacyFullAccess ? { legacyFullAccess: true as const } : {}),
        ...(device.pendingRemoval ? { pendingRemoval: true as const } : {}),
      },
    });
  }

  const groups: {
    name: string;
    clientId?: string;
    clientProofHash?: string;
    ways: PhoneWay[];
  }[] = [];

  for (const cand of candidates) {
    const candGeneric = isGenericPhoneLabel(cand.name);
    // Merge ONLY when both ways prove the same phone install (matching clientId AND matching
    // double-hashed clientProofHash) AND come from different stores (never collapse two Hub keys
    // or two direct pairings on the same computer into one row).
    const match =
      cand.clientId && cand.clientProofHash
        ? groups.find(
            (g) =>
              g.clientId === cand.clientId &&
              g.clientProofHash === cand.clientProofHash &&
              !g.ways.some(
                (w) =>
                  w.kind === cand.way.kind &&
                  (w.kind === "hub" || (w.podId && cand.way.podId ? w.podId === cand.way.podId : w.through === cand.way.through)),
              ),
          )
        : undefined;

    if (match) {
      match.ways.push(cand.way);
      if (isGenericPhoneLabel(match.name) && !candGeneric) match.name = cand.name;
    } else {
      groups.push({
        name: cand.name,
        ...(cand.clientId ? { clientId: cand.clientId } : {}),
        ...(cand.clientProofHash ? { clientProofHash: cand.clientProofHash } : {}),
        ways: [cand.way],
      });
    }
  }

  const phones: UnifiedPhone[] = groups.map((group) => {
    const ways = [...group.ways].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "hub" ? -1 : 1;
      return a.through.localeCompare(b.through);
    });
    const lastUsedAt = newestIso(...ways.map((w) => w.lastUsedAt));
    const legacyFullAccess = ways.some((w) => w.legacyFullAccess);
    const pendingComputers = [...new Set(ways.filter((w) => w.pendingRemoval).map((w) => w.through))];
    const key = `phone:${ways.map((w) => `${w.kind}:${w.podId ? `${w.podId}:` : ""}${w.id}`).join("+")}`;
    return {
      key,
      name: group.name,
      ...(group.clientId ? { clientId: group.clientId } : {}),
      ways,
      ...(lastUsedAt ? { lastUsedAt } : {}),
      legacyFullAccess,
      pendingComputers,
    };
  });

  phones.sort((a, b) => {
    const am = a.lastUsedAt ? Date.parse(a.lastUsedAt) : -Infinity;
    const bm = b.lastUsedAt ? Date.parse(b.lastUsedAt) : -Infinity;
    if (am !== bm) return bm - am;
    return a.name.localeCompare(b.name);
  });

  otherSignIns.sort((a, b) => {
    const am = a.lastUsedAt ? Date.parse(a.lastUsedAt) : -Infinity;
    const bm = b.lastUsedAt ? Date.parse(b.lastUsedAt) : -Infinity;
    if (am !== bm) return bm - am;
    return a.label.localeCompare(b.label);
  });

  return { phones, otherSignIns };
}
