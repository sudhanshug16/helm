import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { NOBODY, nowIso, type AgentRun, type MessageId, type PodId, type PodNode, type RunId, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { FailedRunBanner, ThreadMessages } from "../components/ThreadMessages";
import { podMachineLabel } from "../lib/pod-config";
import { storeHarness } from "./helpers/store";

const threadId = "thr_01MACHINELABEL000000000000" as ThreadId;
const podMac = "pod_01MAC00000000000000000001" as PodId;
const podCloud = "pod_01CLOUD000000000000000002" as PodId;
const podHistorical = "pod_01HIST0000000000000000003" as PodId;
const { renderState } = storeHarness();

const podNode = (id: PodId, name: string, baseUrl: string): PodNode => ({
  id,
  name,
  baseUrl,
  capabilities: { browsers: [], hasAndroidControl: false, hasT3: false, harnesses: [], os: "macos", arch: "arm64", labels: [] },
  status: "online",
  isAnchor: false,
  lastHeartbeatAt: nowIso(),
  version: "0.1.140",
});

function msg(index: number, overrides: Partial<ThreadMessage> = {}): ThreadMessage {
  return {
    id: `msg_01MACHINE000000000000000${String(index).padStart(2, "0")}` as MessageId,
    threadId,
    authorType: "agent",
    authorId: "agt_00000000000000000000000001",
    authorName: "Helm",
    content: `Message ${index}`,
    attachments: [],
    toolCalls: [],
    createdAt: new Date(Date.UTC(2026, 11, 28, 3, 0, index)).toISOString(),
    ...overrides,
  };
}

function run(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: "run_01MACHINE0000000000000001" as RunId,
    agentId: "agt_00000000000000000000000001" as AgentRun["agentId"],
    threadId,
    podId: podCloud,
    epoch: 1,
    status: "completed",
    model: "gemini-4-neon",
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    estimatedCostUsd: 0,
    ...overrides,
  };
}

describe("podMachineLabel", () => {
  test("labels the local computer as 'this machine' and remote/historical pods by name", () => {
    const state = {
      origin: "http://127.0.0.1:4242",
      connectedPodId: podMac,
      pods: [podNode(podMac, "sudhanshu-mba.local", "http://127.0.0.1:4242"), podNode(podCloud, "cloud-pod", "https://helm.noscrubs.dev/pods/me")],
      podNames: { [podHistorical]: "debian-vm" },
      podConfig: { pods: [{ baseUrl: "http://127.0.0.1:4242", podId: podMac, name: "sudhanshu-mba.local", isLocal: true }] },
    };

    expect(podMachineLabel(podMac, state)).toEqual({
      label: "this machine",
      title: "This machine (sudhanshu-mba.local)",
      isLocal: true,
    });
    expect(podMachineLabel(podCloud, state)).toEqual({
      label: "cloud-pod",
      title: `cloud-pod (${podCloud})`,
      isLocal: false,
    });
    expect(podMachineLabel(podHistorical, state)).toEqual({
      label: "debian-vm",
      title: `debian-vm (${podHistorical})`,
      isLocal: false,
    });

    // When connected to a remote pod from this Mac, the Mac is still 'this machine' and the remote pod keeps its name.
    const remoteConnected = { ...state, origin: "https://helm.noscrubs.dev/pods/me", connectedPodId: podCloud };
    expect(podMachineLabel(podMac, remoteConnected)?.label).toBe("this machine");
    expect(podMachineLabel(podCloud, remoteConnected)?.label).toBe("cloud-pod");

    // Thin client with no local pod never mislabels a remote pod as 'this machine'.
    const thinClient = { ...remoteConnected, podConfig: { pods: [] } };
    expect(podMachineLabel(podCloud, thinClient)?.label).toBe("cloud-pod");

    // NOBODY is never a computer.
    expect(podMachineLabel(NOBODY, state)).toBeUndefined();
  });
});

describe("Machine labels across chat UI", () => {
  test("renders machine labels in the timestamp/copy line for both owner and agent messages", () => {
    const remoteRun = run({ id: "run_01REMOTE00000000000000001" as RunId, podId: podCloud });
    const ownerLocal = msg(1, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Check this", podId: podMac });
    const agentRemote = msg(2, { content: "Investigating from cloud.", podId: podCloud, runId: remoteRun.id });
    // Legacy agent message without message.podId still falls back to run.podId.
    const agentLegacy = msg(3, { content: "Legacy reply.", runId: remoteRun.id });
    const ownerHistorical = msg(4, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Sent from devbox", podId: podHistorical });

    renderState({
      origin: "http://127.0.0.1:4242",
      connectedPodId: podMac,
      pods: [podNode(podMac, "sudhanshu-mba.local", "http://127.0.0.1:4242"), podNode(podCloud, "cloud-pod", "https://helm.noscrubs.dev/pods/me")],
      podNames: { [podHistorical]: "debian-vm" },
      threads: [{ id: threadId, kind: "side_chat", roleId: "agt_00000000000000000000000001", title: "Chat", status: "active", unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso() } as never],
      messages: { [threadId]: [ownerLocal, agentRemote, agentLegacy, ownerHistorical] },
      streaming: {},
      runs: [remoteRun],
      messageCursors: {},
    });

    const html = renderToStaticMarkup(<ThreadMessages threadId={threadId} />);
    // Every message renders its label inside the MessageActions timestamp/copy line.
    expect(html.match(/data-message-machine="/g)).toHaveLength(4);
    expect(html).toContain('data-message-machine="local"');
    expect(html).toContain(">this machine<");
    expect(html).toContain('title="This machine (sudhanshu-mba.local)"');
    expect(html).toContain(">cloud-pod<");
    expect(html).toContain(">debian-vm<");
  });

  test("renders machine labels on FailedRunBanner and ActiveRunBar", () => {
    const failed = run({
      id: "run_01FAIL0000000000000000001" as RunId,
      podId: podMac,
      status: "failed",
      error: "Antigravity needs login",
      finishedAt: "2026-12-28T03:00:05.000Z",
    });
    const active = run({
      id: "run_01LIVE0000000000000000001" as RunId,
      podId: podCloud,
      status: "running",
      summary: "Thinking…",
      startedAt: "2026-12-28T03:01:00.000Z",
    });
    renderState({
      origin: "http://127.0.0.1:4242",
      connectedPodId: podMac,
      pods: [podNode(podMac, "sudhanshu-mba.local", "http://127.0.0.1:4242"), podNode(podCloud, "cloud-pod", "https://helm.noscrubs.dev/pods/me")],
      runs: [failed, active],
    });

    const bannerHtml = renderToStaticMarkup(<FailedRunBanner run={failed} />);
    expect(bannerHtml).toContain('data-run-machine="local"');
    expect(bannerHtml).toContain(">this machine<");

    const dockedBar = renderToStaticMarkup(<ActiveRunBar threadId={threadId} docked />);
    expect(dockedBar).toContain('data-run-machine="remote"');
    expect(dockedBar).toContain(">cloud-pod<");

    const floatingBar = renderToStaticMarkup(<ActiveRunBar threadId={threadId} />);
    expect(floatingBar).toContain('data-run-machine="remote"');
    expect(floatingBar).toContain(">cloud-pod<");
  });
});
