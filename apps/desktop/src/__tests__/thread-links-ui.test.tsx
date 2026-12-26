import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  helmAgentTemplate,
  newId,
  nowIso,
  type AgentId,
  type AgentRole,
  type HubWebhookSource,
  type HubWebhookSourceId,
  type Task,
  type TaskId,
  type Thread,
  type ThreadId,
  type ThreadLink,
  type ThreadLinkId,
} from "@helm/protocol";
import { TaskDetailDrawer, TaskTopPanel } from "../components/TaskDetailDrawer";
import { computeLinkPopoverPosition, ThreadLinksBar } from "../components/ThreadLinksBar";
import { AgentsView } from "../views/AgentsView";
import { useDeveloperMode } from "../lib/dev-mode";
import {
  linksForTask,
  linksForThread,
  parseLinkAttachInput,
  visibleThreadLinks,
} from "../lib/thread-links";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { button, click, field, installDom, type, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();

afterEach(() => {
  useDeveloperMode.getState().resetForTests();
});

const role: AgentRole = {
  ...helmAgentTemplate(),
  id: newId("agent") as AgentId,
  createdAt: nowIso(),
  updatedAt: nowIso(),
};

const threadA = newId("thread") as ThreadId;
const threadB = newId("thread") as ThreadId;
const taskId = newId("task") as TaskId;

function makeLink(overrides: Partial<ThreadLink> = {}): ThreadLink {
  return {
    id: newId("threadLink") as ThreadLinkId,
    threadId: threadA,
    kind: "url",
    externalId: "https://example.com/spec",
    url: "https://example.com/spec",
    title: "Design spec",
    meta: {},
    watchEnabled: false,
    createdBy: "owner",
    createdAt: "2026-12-26T08:00:00.000Z",
    updatedAt: "2026-12-26T08:00:00.000Z",
    ...overrides,
  };
}

const prLink = makeLink({
  kind: "github_pr",
  externalId: "acme/helm#5307",
  url: "https://github.com/acme/helm/pull/5307",
  title: "Add durable webhooks",
  status: "open",
  meta: { repo: "acme/helm", number: 5307, ciStatus: "passed" },
  watchEnabled: true,
  updatedAt: "2026-12-26T10:00:00.000Z",
});

const t3Link = makeLink({
  kind: "t3_thread",
  externalId: "t3code:thr_99",
  url: "https://t3.example.com/t/99",
  title: "Fix flaky migration",
  status: "running",
  watchEnabled: true,
  updatedAt: "2026-12-26T09:30:00.000Z",
});

const slackLink = makeLink({
  kind: "slack_thread",
  externalId: "C0123:1700000001.000100",
  url: "https://acme.slack.com/archives/C0123/p1700000001000100",
  title: "#eng-support escalation",
  status: "open",
  watchEnabled: true,
  updatedAt: "2026-12-26T09:00:00.000Z",
});

const webhookLink = makeLink({
  kind: "webhook",
  externalId: "stripe-billing",
  url: "https://hub.example.com/webhooks/stripe-billing",
  title: "Stripe billing alerts",
  watchEnabled: true,
  updatedAt: "2026-12-26T08:45:00.000Z",
});

const customLinearLink = makeLink({
  kind: "linear_issue",
  externalId: "ENG-404",
  url: "https://linear.app/acme/issue/ENG-404",
  title: "Fix retry loop",
  status: "in_progress",
  watchEnabled: true,
  updatedAt: "2026-12-26T08:30:00.000Z",
});

const hubSource: HubWebhookSource = {
  id: newId("hubWebhookSource") as HubWebhookSourceId,
  slug: "linear-events",
  name: "Linear Issues",
  kind: "generic",
  scope: "shared",
  hasSecret: true,
  defaultTopic: "linear.issue",
  linkKind: "linear_issue",
  externalIdPath: "data.identifier",
  enabled: true,
  webhookUrl: "https://hub.example.com/webhooks/linear-events",
  createdAt: "2026-12-26T07:00:00.000Z",
  updatedAt: "2026-12-26T07:00:00.000Z",
};

describe("lib/thread-links pure helpers", () => {
  test("linksForThread filters by thread, excludes soft-deleted, and sorts newest first", () => {
    const removed = makeLink({ id: newId("threadLink"), removedAt: "2026-12-26T11:00:00.000Z", updatedAt: "2026-12-26T11:00:00.000Z" });
    const other = makeLink({ id: newId("threadLink"), threadId: threadB });
    const result = linksForThread([slackLink, prLink, removed, other], threadA);
    expect(result.map((l) => l.id)).toEqual([prLink.id, slackLink.id]);
    expect(linksForThread([prLink], undefined)).toEqual([]);
  });

  test("linksForTask unions links across all threads of a task and deduplicates shared objects", () => {
    const threads = [
      { id: threadA, taskId },
      { id: threadB, taskId },
    ];
    const duplicatePrOnB = makeLink({
      ...prLink,
      id: newId("threadLink") as ThreadLinkId,
      threadId: threadB,
      externalId: "ACME/HELM#5307",
      watchEnabled: false,
      updatedAt: "2026-12-26T10:30:00.000Z",
    });
    const sideLinkOnB = makeLink({
      ...customLinearLink,
      threadId: threadB,
    });

    const result = linksForTask([duplicatePrOnB, prLink, sideLinkOnB], threads, taskId);
    expect(result).toHaveLength(2);
    // Watched PR link wins over unwatched duplicate
    expect(result.find((l) => l.kind === "github_pr")?.id).toBe(prLink.id);
    expect(result.find((l) => l.kind === "linear_issue")?.id).toBe(sideLinkOnB.id);
  });

  test("visibleThreadLinks hides github_pr & t3_thread when !developerMode while keeping all other kinds visible", () => {
    const all = [prLink, t3Link, slackLink, webhookLink, customLinearLink, makeLink()];
    const off = visibleThreadLinks(all, false);
    expect(off.map((l) => l.kind)).toEqual(["slack_thread", "webhook", "linear_issue", "url"]);

    const on = visibleThreadLinks(all, true);
    expect(on.map((l) => l.kind)).toEqual(["github_pr", "t3_thread", "slack_thread", "webhook", "linear_issue", "url"]);
  });

  test("parseLinkAttachInput auto-detects GitHub PR (dev mode only), URL, and custom kind:externalId", () => {
    expect(parseLinkAttachInput("https://github.com/acme/helm/pull/5307/files", true)).toMatchObject({
      kind: "github_pr",
      externalId: "acme/helm#5307",
      url: "https://github.com/acme/helm/pull/5307",
      watchEnabled: true,
    });
    expect(parseLinkAttachInput("acme/helm#42", true)).toMatchObject({
      kind: "github_pr",
      externalId: "acme/helm#42",
      url: "https://github.com/acme/helm/pull/42",
      watchEnabled: true,
    });

    // When Developer Mode is OFF, GitHub PR URL becomes plain URL and shorthand is ignored.
    expect(parseLinkAttachInput("https://github.com/acme/helm/pull/5307", false)).toMatchObject({
      kind: "url",
      externalId: "https://github.com/acme/helm/pull/5307",
      watchEnabled: false,
    });
    expect(parseLinkAttachInput("acme/helm#42", false)).toBeUndefined();
    expect(parseLinkAttachInput("github_pr:acme/helm#42", false)).toBeUndefined();
    expect(parseLinkAttachInput("t3_thread:srv:t1", false)).toBeUndefined();

    // Generic URL and custom kind:externalId work in both modes.
    expect(parseLinkAttachInput("https://docs.example.com/api", false)).toMatchObject({
      kind: "url",
      externalId: "https://docs.example.com/api",
      url: "https://docs.example.com/api",
      watchEnabled: false,
    });
    expect(parseLinkAttachInput("linear_issue:ENG-123", false)).toEqual({
      kind: "linear_issue",
      externalId: "ENG-123",
      watchEnabled: true,
    });
    expect(parseLinkAttachInput("slack_thread:C123:1700.1", false)).toEqual({
      kind: "slack_thread",
      externalId: "C123:1700.1",
      watchEnabled: true,
    });

    // Unsafe schemes & junk are rejected.
    expect(parseLinkAttachInput("javascript:alert(1)", true)).toBeUndefined();
    expect(parseLinkAttachInput("data:text/html,hi", true)).toBeUndefined();
    expect(parseLinkAttachInput("just plain text", true)).toBeUndefined();
    expect(parseLinkAttachInput("", true)).toBeUndefined();
  });
});

describe("ThreadLinksBar SSR & Developer Mode gating", () => {
  test("hides github_pr & t3_thread when Developer Mode is off and keeps Slack/Webhook/URL/custom visible", () => {
    const all = [prLink, t3Link, slackLink, webhookLink, customLinearLink];
    const offHtml = renderToStaticMarkup(<ThreadLinksBar threadId={threadA} links={all} />);
    expect(offHtml).not.toContain("acme/helm#5307");
    expect(offHtml).not.toContain("Fix flaky migration");
    expect(offHtml).toContain("#eng-support escalation");
    expect(offHtml).toContain("Stripe billing alerts");
    expect(offHtml).toContain("Fix retry loop");
    expect(offHtml).toContain("Linear issue");
    expect(offHtml).toContain("data-thread-links-add");

    useDeveloperMode.getState().setDeveloperMode(true);
    const onHtml = renderToStaticMarkup(<ThreadLinksBar threadId={threadA} links={all} />);
    expect(onHtml).toContain("acme/helm#5307");
    expect(onHtml).toContain("Open");
    expect(onHtml).toContain("Fix flaky migration");
    expect(onHtml).toContain("Running");
    expect(onHtml).toContain("#eng-support escalation");
    expect(onHtml).toContain("Fix retry loop");
  });

  test("reads threadLinks reactively from useHelmStore when available", () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    renderState({ threadLinks: [prLink, customLinearLink] });
    const html = renderToStaticMarkup(<ThreadLinksBar threadId={threadA} />);
    expect(html).toContain("acme/helm#5307");
    expect(html).toContain("Fix retry loop");
  });

  test("mounted in AgentsView: stays unobtrusive in header with 0 visible links, expands slim bar when visible links exist, and gates Dev Mode links", () => {
    const chatThread: Thread = {
      id: threadA,
      roleId: role.id,
      kind: "side_chat",
      title: "Release coordination",
      status: "active",
      autoArchiveOnTaskLand: false,
      unreadCount: 0,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    } as Thread;

    // 0 links -> compact + Link trigger inside header, no extra sub-bar pushing content down.
    renderState({
      mode: "live",
      roles: [role],
      defaultRoleId: role.id,
      threads: [chatThread],
      threadId: threadA,
      threadLinks: [],
      messages: { [threadA]: [] },
      messageCursors: {},
    });
    const emptyHtml = renderToStaticMarkup(<AgentsView />);
    expect(emptyHtml).toContain(`data-thread-links-bar="${threadA}"`);
    expect(emptyHtml).toContain("data-thread-links-add");
    expect(emptyHtml).not.toContain("data-chat-links-bar");

    // Only a github_pr link with Dev Mode OFF -> still 0 visible links, so no sub-bar and PR hidden.
    renderState({
      mode: "live",
      roles: [role],
      defaultRoleId: role.id,
      threads: [chatThread],
      threadId: threadA,
      threadLinks: [prLink],
      messages: { [threadA]: [] },
      messageCursors: {},
    });
    const prHiddenHtml = renderToStaticMarkup(<AgentsView />);
    expect(prHiddenHtml).not.toContain("data-chat-links-bar");
    expect(prHiddenHtml).not.toContain("acme/helm#5307");

    // With Dev Mode ON -> slim sub-bar appears with the GitHub PR chip.
    useDeveloperMode.getState().setDeveloperMode(true);
    const prVisibleHtml = renderToStaticMarkup(<AgentsView />);
    expect(prVisibleHtml).toContain("data-chat-links-bar");
    expect(prVisibleHtml).toContain("acme/helm#5307");

    // With Dev Mode OFF + generic links (Slack, Webhook, custom) -> slim sub-bar always appears!
    useDeveloperMode.getState().setDeveloperMode(false);
    renderState({
      mode: "live",
      roles: [role],
      defaultRoleId: role.id,
      threads: [chatThread],
      threadId: threadA,
      threadLinks: [prLink, slackLink, webhookLink, customLinearLink],
      messages: { [threadA]: [] },
      messageCursors: {},
    });
    const genericHtml = renderToStaticMarkup(<AgentsView />);
    expect(genericHtml).toContain("data-chat-links-bar");
    expect(genericHtml).not.toContain("acme/helm#5307");
    expect(genericHtml).toContain("#eng-support escalation");
    expect(genericHtml).toContain("Stripe billing alerts");
    expect(genericHtml).toContain("Fix retry loop");
  });
});

describe("ThreadLinksBar interactive DOM flows", () => {
  let dom: TestDom;
  beforeAll(async () => {
    dom = await installDom();
  });
  afterEach(async () => {
    await dom.cleanup();
    useDeveloperMode.getState().resetForTests();
  });
  afterAll(() => dom.restore());

  test("fetches links via threads.links.list when store has no threadLinks, toggles watch, detaches, and attaches new links", async () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const calls: { method: string; params: unknown }[] = [];
    const attachedPr: ThreadLink = {
      ...prLink,
      id: newId("threadLink") as ThreadLinkId,
      externalId: "helm/app#99",
      url: "https://github.com/helm/app/pull/99",
      title: "helm/app#99",
      status: "open",
    };

    renderState({
      mode: "live",
      call: (async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (method === "threads.links.list") return { items: [customLinearLink] };
        if (method === "threads.links.update") {
          const { id, watchEnabled } = params as { id: string; watchEnabled: boolean };
          return { link: { ...customLinearLink, id, watchEnabled } };
        }
        if (method === "threads.links.remove") {
          return { ok: true, link: { ...customLinearLink, removedAt: nowIso() } };
        }
        if (method === "threads.links.attach") {
          return { link: attachedPr, created: true };
        }
        throw new Error(`unexpected ${method}`);
      }) as unknown as HelmState["call"],
      callSystem: (async (method: string) => {
        if (method === "hub.webhooks.list") return { sources: [hubSource] };
        throw new Error(`unexpected ${method}`);
      }) as unknown as HelmState["callSystem"],
    });

    const view = await dom.mount(<ThreadLinksBar threadId={threadA} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(calls[0]).toEqual({ method: "threads.links.list", params: { threadId: threadA } });
    expect(view.container.querySelector(`[data-thread-link="${customLinearLink.id}"]`)).not.toBeNull();

    // Toggle watch bell -> calls threads.links.update
    const watchBtn = view.container.querySelector<HTMLButtonElement>(`[data-thread-link-watch="${customLinearLink.id}"]`)!;
    expect(watchBtn.getAttribute("aria-pressed")).toBe("true");
    await click(watchBtn);
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.some((c) => c.method === "threads.links.update")).toBe(true);
    expect(watchBtn.getAttribute("aria-pressed")).toBe("false");

    // Open + Link popover (portaled to document.body) and attach a GitHub PR via quick input
    await click(view.container.querySelector<HTMLButtonElement>("[data-thread-links-add]")!);
    const popover = document.body.querySelector("[data-thread-links-popover]");
    expect(popover).not.toBeNull();
    expect(view.container.querySelector("[data-thread-links-popover]")).toBeNull();
    await type(field(document.body, "Link reference"), "helm/app#99");
    expect(document.body.querySelector('[data-thread-links-detected="github_pr"]')).not.toBeNull();
    await click(button(document.body, "Attach"));
    await act(async () => {
      await Promise.resolve();
    });

    const attachCall = calls.find((c) => c.method === "threads.links.attach");
    expect(attachCall?.params).toMatchObject({
      threadId: threadA,
      kind: "github_pr",
      externalId: "helm/app#99",
      url: "https://github.com/helm/app/pull/99",
      watchEnabled: true,
    });
    expect(view.container.querySelector(`[data-thread-link="${attachedPr.id}"]`)).not.toBeNull();

    // Detach original link -> calls threads.links.remove and disappears
    await click(view.container.querySelector<HTMLButtonElement>(`[data-thread-link-remove="${customLinearLink.id}"]`)!);
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls.some((c) => c.method === "threads.links.remove")).toBe(true);
    expect(view.container.querySelector(`[data-thread-link="${customLinearLink.id}"]`)).toBeNull();
    expect(useHelmStore.getState().threadLinks.map((l) => l.id)).toEqual([attachedPr.id]);
  });

  test("Webhook tab lists Hub webhook sources and attaches a Hub webhook link", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const createdLink = makeLink({
      id: newId("threadLink") as ThreadLinkId,
      kind: "linear_issue",
      externalId: "ENG-900",
      title: "Linear Issues · ENG-900",
      url: hubSource.webhookUrl,
      watchEnabled: true,
    });

    renderState({
      mode: "live",
      call: (async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (method === "threads.links.attach") return { link: createdLink, created: true };
        return { items: [] };
      }) as unknown as HelmState["call"],
      callSystem: (async (method: string) => {
        if (method === "hub.webhooks.list") return { sources: [hubSource] };
        throw new Error(`unexpected ${method}`);
      }) as unknown as HelmState["callSystem"],
    });

    const view = await dom.mount(<ThreadLinksBar threadId={threadA} links={[]} />);
    await click(view.container.querySelector<HTMLButtonElement>("[data-thread-links-add]")!);
    await click(button(document.body, "Webhook"));
    await act(async () => {
      await Promise.resolve();
    });

    const select = document.body.querySelector<HTMLSelectElement>('select[aria-label="Helm Hub webhook source"]')!;
    expect(select).toBeTruthy();
    expect(select.textContent).toContain("Linear Issues");

    await act(async () => {
      select.value = hubSource.id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await type(field(document.body, "Webhook slug or external ID"), "ENG-900");
    await click(button(document.body, "Attach webhook"));
    await act(async () => {
      await Promise.resolve();
    });

    const attachCall = calls.find((c) => c.method === "threads.links.attach");
    expect(attachCall?.params).toMatchObject({
      threadId: threadA,
      kind: "linear_issue",
      externalId: "ENG-900",
      url: hubSource.webhookUrl,
      watchEnabled: true,
      meta: { hubWebhookSlug: "linear-events", hubWebhookSourceId: hubSource.id },
    });
  });

  test("mounted inside TaskDetailDrawer & TaskTopPanel; Escape closes link popover without closing drawer", async () => {
    const taskThread: Thread = {
      id: threadA,
      roleId: role.id,
      kind: "task_thread",
      taskId,
      title: "T-77: Thread links",
      status: "active",
      autoArchiveOnTaskLand: false,
      unreadCount: 0,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    } as Thread;
    const task: Task = {
      id: taskId,
      key: "T-77",
      title: "Mount thread links",
      description: "",
      status: "working",
      priority: "normal",
      labels: [],
      ownerRoleId: role.id,
      threadId: threadA,
      createdBy: "owner",
      createdAt: nowIso(),
      updatedAt: nowIso(),
    } as unknown as Task;
    let closed = 0;

    renderState({
      mode: "live",
      roles: [role],
      defaultRoleId: role.id,
      threads: [taskThread],
      tasks: [task],
      messages: { [threadA]: [] },
      messageCursors: {},
      breadcrumbs: { [taskId]: [] },
      call: (async (method: string) => {
        if (method === "tasks.get") return { task, breadcrumbs: [] };
        if (method === "threads.links.list") return { items: [slackLink] };
        return {};
      }) as unknown as HelmState["call"],
    });

    const drawer = await dom.mount(
      <TaskDetailDrawer id={taskId} initial={task} onClose={() => { closed++; }} onNavigate={() => {}} canPrev={false} canNext={false} />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(drawer.container.querySelector("[data-task-links-section]")).not.toBeNull();
    expect(drawer.container.textContent).toContain("#eng-support escalation");

    // Open + Link popover (portaled to document.body so TaskDetailDrawer's 296px rail never clips it) and press Escape -> popover closes, drawer stays open.
    await click(drawer.container.querySelector<HTMLButtonElement>("[data-thread-links-add]")!);
    const drawerPopover = document.body.querySelector("[data-thread-links-popover]");
    expect(drawerPopover).not.toBeNull();
    expect(drawerPopover?.className).toContain("fixed");
    expect(drawer.container.querySelector("[data-thread-links-popover]")).toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector("[data-thread-links-popover]")).toBeNull();
    expect(closed).toBe(0);
    await drawer.unmount();

    // TaskTopPanel also mounts ThreadLinksBar.
    const topHtml = renderToStaticMarkup(<TaskTopPanel id={taskId} initial={task} onCollapse={() => {}} />);
    expect(topHtml).toContain("data-task-links-section");
    expect(topHtml).toContain("data-thread-links-add");
  });

  test("computeLinkPopoverPosition clamps inside viewport edges and auto-flips above trigger near bottom", () => {
    // TaskDetailDrawer right rail (1440x900), trigger near bottom-right: clamps inside viewport and flips above.
    const flipped = computeLinkPopoverPosition(
      { top: 720, bottom: 748, left: 1160, right: 1220 },
      { width: 340, height: 280 },
      { width: 1440, height: 900 },
      "right",
    );
    expect(flipped.flipped).toBe(true);
    expect(flipped.top).toBe(434);
    expect(flipped.left).toBe(880);
    expect(flipped.left + 340).toBeLessThanOrEqual(1440 - 12);

    // Narrow right edge: left-aligned trigger at x=1300 clamps left inside right margin.
    const clampedRight = computeLinkPopoverPosition(
      { top: 80, bottom: 108, left: 1300, right: 1360 },
      { width: 340, height: 240 },
      { width: 1440, height: 900 },
      "left",
    );
    expect(clampedRight.flipped).toBe(false);
    expect(clampedRight.top).toBe(114);
    expect(clampedRight.left).toBe(1088);
  });
});
