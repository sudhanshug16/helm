import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  chatPreview, cleanPreviewText, helmAgentTemplate, newId, nowIso, searchSnippet,
  type AgentRole, type AgentRun, type PodId, type PodNode, type Project, type ProjectId, type RunId, type Task, type TaskId, type Thread, type ThreadId,
} from "@helm/protocol";
import { AgentsView } from "../views/AgentsView";
import { BoardView } from "../views/BoardView";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { button, click, installDom, type TestDom } from "./helpers/dom";
import { fakeTransport, storeHarness } from "./helpers/store";

const { renderState } = storeHarness();
let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => { await dom.cleanup(); });
afterAll(async () => { await dom.restore(); });

const role = { ...helmAgentTemplate(), id: "agt_00000000000000000000000001", createdAt: nowIso(), updatedAt: nowIso() } as AgentRole;
const mac = "pod_01DA1LY000000000000000000A" as PodId;
const server = "pod_01DA1LY000000000000000000B" as PodId;

const pod = (id: PodId, name: string, status: PodNode["status"] = "online"): PodNode => ({
  id, name, baseUrl: `http://${name}.test:4242`, status, lastHeartbeatAt: nowIso(), version: "0.2.16",
  capabilities: { browsers: [], hasAndroidControl: false, hasT3: false, harnesses: [], os: "macos", arch: "arm64", labels: [] },
});

const makeProject = (name: string): Project => ({
  id: newId("project") as ProjectId,
  name,
  slug: name.toLowerCase().replace(/\s+/g, "-"),
  color: "#38bdf8",
  description: "",
  createdAt: nowIso(),
  updatedAt: nowIso(),
});

const makeThread = (over: Partial<Thread> = {}): Thread => ({
  id: newId("thread") as ThreadId,
  roleId: role.id,
  kind: "side_chat",
  title: "Untitled",
  status: "active",
  autoArchiveOnTaskLand: false,
  unreadCount: 0,
  createdAt: nowIso(),
  updatedAt: nowIso(),
  ...over,
});

const makeRun = (threadId: ThreadId, over: Partial<AgentRun> = {}): AgentRun => ({
  id: newId("run") as RunId,
  agentId: role.id,
  threadId,
  podId: mac,
  epoch: 1,
  status: "completed",
  model: "mock",
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  estimatedCostUsd: 0,
  startedAt: nowIso(),
  finishedAt: nowIso(),
  ...over,
});

describe("Finding 15: clean previews and All chats filters", () => {
  test("cleanPreviewText, searchSnippet, and chatPreview strip [helm ...] prefixes and raw ULIDs", () => {
    const raw = '[helm run.failed] A turn in "Weekly Stripe revenue digest" (thr_01MB9NQRTY9BG7MNQAN3VBTZQF, run_01MB9NQRTY9BG7MNQAN3VBTZQG) failed: API key expired';
    const cleaned = cleanPreviewText(raw);
    expect(cleaned).toBe('A turn in "Weekly Stripe revenue digest" failed: API key expired');
    expect(cleaned).not.toContain("[helm");
    expect(cleaned).not.toContain("thr_");
    expect(cleaned).not.toContain("run_");

    const snippet = searchSnippet(raw, ["Stripe"], 140);
    expect(snippet).toContain("Weekly Stripe revenue digest");
    expect(snippet).not.toContain("[helm");
    expect(snippet).not.toContain("thr_");
    expect(snippet).not.toContain("run_");

    const thread = makeThread({ title: "Run failure pager", firstQuestion: raw });
    const preview = chatPreview({ thread });
    expect(preview.line).toContain("Weekly Stripe revenue digest");
    expect(preview.line).not.toContain("[helm");
    expect(preview.line).not.toContain("thr_");
  });

  test("All chats has New chat, Recent count, project/computer/state filters, failed badge, and Closes with wording", async () => {
    const billing = makeProject("Billing");
    const mobile = makeProject("Mobile");
    const tBilling = makeThread({ title: "Stripe webhook fix", projectId: billing.id, pinnedPodId: mac, autoArchiveOnTaskLand: true });
    const tFailed = makeThread({ title: "Broken digest", projectId: mobile.id, pinnedPodId: server });
    const tWorking = makeThread({ title: "Live sync", pinnedPodId: mac });

    const failedRun = makeRun(tFailed.id, { podId: server, status: "failed", error: "401 Unauthorized" });
    const liveRun = makeRun(tWorking.id, { podId: mac, status: "running", finishedAt: undefined });

    renderState({
      mode: "live",
      origin: "http://127.0.0.1:4242",
      connectedPodId: mac,
      chatHistoryOpen: true,
      roles: [role],
      projects: [billing, mobile],
      pods: [pod(mac, "MacBook Pro"), pod(server, "Studio Server")],
      computers: [{ podId: mac, online: true }, { podId: server, online: true }],
      threads: [tBilling, tFailed, tWorking],
      runs: [failedRun, liveRun],
    } as Partial<HelmState>);
    fakeTransport({});

    const { container } = await dom.mount(<AgentsView />);
    expect(container.querySelector("[data-new-chat]")?.textContent).toContain("New chat");
    expect(container.textContent).not.toContain("Archives on ship");
    expect(container.textContent).toContain("Closes when done");
    expect(container.querySelector("[data-chat-row-failed]")).not.toBeNull();

    // Filter by project -> only Billing chat remains.
    const projSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Filter by project"]')!;
    const setSelect = async (el: HTMLSelectElement, val: string) => {
      const { act } = await import("react");
      await act(async () => {
        el.value = val;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };
    await setSelect(projSelect, billing.id);
    expect([...container.querySelectorAll("[data-chat-row]")].map((n) => n.getAttribute("data-chat-row"))).toEqual([tBilling.id]);

    // Clear project filter, filter by computer -> Studio Server -> only Broken digest remains.
    await setSelect(projSelect, "");
    const compSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Filter by computer"]')!;
    await setSelect(compSelect, server);
    expect([...container.querySelectorAll("[data-chat-row]")].map((n) => n.getAttribute("data-chat-row"))).toEqual([tFailed.id]);

    // Clear computer filter, filter by state -> failed -> only Broken digest remains.
    await setSelect(compSelect, "");
    const stateSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Filter by state"]')!;
    await setSelect(stateSelect, "failed");
    expect([...container.querySelectorAll("[data-chat-row]")].map((n) => n.getAttribute("data-chat-row"))).toEqual([tFailed.id]);

    // Clicking New chat opens a fresh draft.
    await click(button(container, "New chat"));
    expect(useHelmStore.getState().chatDraft).toBe(true);
  });
});

describe("Findings 16 & 25: Work board columns, single Filter menu, and narrow quick-add", () => {
  const makeTask = (n: number, over: Partial<Task> = {}): Task => ({
    id: newId("task") as TaskId,
    key: `T-${n}` as const,
    title: `Task ${n}`,
    description: "",
    status: "backlog",
    domain: "hybrid",
    priority: "normal",
    assigneeRoleIds: [],
    labels: [],
    createdBy: "owner",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ...over,
  });

  test("collapses empty columns into narrow strips with their name, keeps populated columns flexible, and filters by project, priority, and label in one Filter menu", async () => {
    const billing = makeProject("Billing");
    const mobile = makeProject("Mobile");
    const tasks = [
      makeTask(1, { status: "backlog", title: "Stripe retry", projectId: billing.id, priority: "urgent", labels: ["finance"] }),
      makeTask(2, { status: "working", title: "Push alerts", projectId: mobile.id, priority: "high", labels: ["ios"] }),
      makeTask(3, { status: "ready", title: "Release notes", projectId: billing.id, priority: "low", labels: ["launch"] }),
    ];
    renderState({
      mode: "live",
      origin: "http://127.0.0.1:4242",
      connectedPodId: mac,
      roles: [role],
      projects: [billing, mobile],
      tasks,
      counts: { active: 3, shipped: 0, archived: 0 },
    } as Partial<HelmState>);
    fakeTransport({});

    const { container } = await dom.mount(<BoardView addFocus={0} />);
    // Populated columns are expanded, empty ones (needs_decision, blocked, in_review, parked) collapse to narrow strips.
    const collapsed = [...container.querySelectorAll("[data-board-column-collapsed]")].map((el) => el.getAttribute("data-board-column"));
    expect(collapsed).toEqual(["needs_decision", "blocked", "in_review", "parked"]);
    expect(container.querySelector('[data-board-column="blocked"]')?.textContent).toContain("Blocked");

    // Clicking a collapsed strip expands it.
    await click(container.querySelector<HTMLElement>('[data-board-column="blocked"] button')!);
    expect(container.querySelector('[data-board-column="blocked"]')?.hasAttribute("data-board-column-collapsed")).toBe(false);

    // Quick-add has concise placeholder and no invisible hint stealing space when empty.
    const quickAdd = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="New task"]')!;
    expect(quickAdd.placeholder).toBe("Add a task — Helm will title and start it…");
    expect(quickAdd.closest("form")?.textContent).not.toContain("create & dispatch");

    // Open the single Filter menu and filter by Project, Priority, and Label.
    await click(container.querySelector<HTMLElement>("[data-board-filter-trigger]")!);
    const menu = container.querySelector<HTMLElement>("[data-board-filter-menu]")!;
    expect(menu.textContent).toContain("Project");
    expect(menu.textContent).toContain("Priority");
    expect(menu.textContent).toContain("Label");

    // Select Billing project -> only T-1 and T-3 remain.
    await click([...menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent?.includes("Billing"))!);
    expect([...container.querySelectorAll("[data-task]")].map((el) => el.getAttribute("data-task"))).toEqual([tasks[0]!.id, tasks[2]!.id]);

    // Also select Urgent priority -> only T-1 remains.
    await click([...menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent?.includes("Urgent"))!);
    expect([...container.querySelectorAll("[data-task]")].map((el) => el.getAttribute("data-task"))).toEqual([tasks[0]!.id]);

    // Also select ios label (mismatch) -> shows no matches with Clear filters action.
    await click([...menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((el) => el.textContent === "ios")!);
    expect(container.querySelectorAll("[data-task]")).toHaveLength(0);
    await click(button(container, "Clear filters"));
    expect(container.querySelectorAll("[data-task]")).toHaveLength(3);
  });
});
