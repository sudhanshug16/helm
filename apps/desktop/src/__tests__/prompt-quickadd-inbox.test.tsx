import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { newId, nowIso, type ProjectId, type RpcInput, type RpcMethod, type Task } from "@helm/protocol";
import { draftTaskFromPrompt } from "../lib/presentation";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { BoardView } from "../views/BoardView";
import { dockBadgeCount, tasksNeedingYou } from "../lib/attention";
import { SettingsLayout } from "../views/SettingsView";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

/** SSR renders read zustand's server snapshot (the initial state object), so patch that for render tests. */
function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

function fakeTransport(handlers: Partial<Record<string, (params: never) => unknown>>) {
  const calls: { method: string; params: unknown }[] = [];
  const handle = async (method: string, params: unknown) => {
    calls.push({ method, params });
    const handler = handlers[method];
    if (!handler) throw new Error(`no fake for ${method}`);
    return handler(params as never);
  };
  useHelmStore.setState({
    call: ((method: RpcMethod, params: RpcInput<RpcMethod>) => handle(method, params)) as HelmState["call"],
    callSystem: ((method: string, params: unknown) => handle(method, params)) as HelmState["callSystem"],
  });
  return calls;
}

let seq = 0;
const task = (overrides: Partial<Task> = {}): Task => ({
  id: newId("task"), key: `T-${++seq}`, title: "Task", description: "", status: "working", domain: "hybrid", priority: "normal",
  assigneeRoleIds: [], labels: [], createdBy: "owner", createdAt: nowIso(), updatedAt: nowIso(), ...overrides,
});
const pr = (hasUxChanges: boolean) => ({
  repo: "acme/web", number: 42, url: "https://github.com/acme/web/pull/42", headSha: "abcdef1234", ciStatus: "passed" as const,
  codexClean: true, hasUxChanges, screenshotsAttached: false, deployStatus: "none" as const,
});

describe("draftTaskFromPrompt", () => {
  test("a short single-line prompt is the title, no description", () => {
    expect(draftTaskFromPrompt("  Fix the login form  ")).toEqual({ title: "Fix the login form", description: "", prompt: "Fix the login form" });
  });

  test("a 500+ char prompt stops at the first sentence boundary and keeps everything in the description", () => {
    const first = "Rework the onboarding flow so new users reach their first task faster.";
    const rest = " The current flow asks for a workspace name, a project, three integrations and a role before showing anything useful."
      .repeat(5);
    const prompt = first + rest;
    expect(prompt.length).toBeGreaterThan(500);
    const draft = draftTaskFromPrompt(prompt);
    expect(draft.title).toBe(first);
    expect(draft.description).toBe(prompt);
    expect(draft.prompt).toBe(prompt);
  });

  test("a sentence boundary that is too short is ignored", () => {
    expect(draftTaskFromPrompt("Hi. Please fix the login form").title).toBe("Hi. Please fix the login form");
  });

  test("a long run-on line truncates at a word boundary with an ellipsis, never over 96 chars", () => {
    const prompt = "make the billing page show prorated amounts for mid cycle upgrades and downgrades including annual plans and seat changes and coupons";
    const { title, description } = draftTaskFromPrompt(prompt);
    expect(title.length).toBeLessThanOrEqual(96);
    expect(title.endsWith("…")).toBe(true);
    expect(prompt.startsWith(title.slice(0, -1))).toBe(true);
    expect(title.at(-2)).not.toBe(" ");
    expect(description).toBe(prompt);
    const word = "x".repeat(300);
    expect(draftTaskFromPrompt(word).title.length).toBeLessThanOrEqual(96);
  });

  test("multi-paragraph Markdown prompts take the first real line, stripping heading and bullet markers", () => {
    const prompt = "\n\n## Ship dark mode for the settings screen\n\n- respect the OS preference\n* persist the override\n\nThanks!";
    const draft = draftTaskFromPrompt(prompt);
    expect(draft.title).toBe("Ship dark mode for the settings screen");
    expect(draft.description).toBe(prompt.trim());
    expect(draftTaskFromPrompt("- Add CSV export to reports").title).toBe("Add CSV export to reports");
    expect(draftTaskFromPrompt("* **Bold** bullet item").title).toBe("**Bold** bullet item");
  });

  test("unlimited prompts are preserved verbatim", () => {
    const prompt = `Build the thing.\n${"Very detailed requirement line. ".repeat(2000)}`.trim();
    const draft = draftTaskFromPrompt(prompt);
    expect(draft.prompt).toBe(prompt);
    expect(draft.description).toBe(prompt);
    expect(draft.prompt.length).toBeGreaterThan(60_000);
    expect(draft.title).toBe("Build the thing.");
  });

  test("empty input stays empty", () => {
    expect(draftTaskFromPrompt("   ")).toEqual({ title: "", description: "", prompt: "" });
  });
});

describe("quickAdd sends the full prompt", () => {
  const prompt = `## Redesign the invoices table\n\n${"- column, sort, and filter requirement that must reach the agent\n".repeat(40)}Done when QA signs off.`;

  test("dispatch: description keeps the prompt and board.dispatch body is the prompt verbatim", async () => {
    const created = task({ status: "backlog", title: "Redesign the invoices table" });
    const calls = fakeTransport({
      "tasks.create": () => ({ task: created }),
      "board.dispatch": () => ({ task: { ...created, status: "working" }, matchedRuleId: newId("rule"), action: "wake_role" }),
    });
    await useHelmStore.getState().quickAdd(`  ${prompt}\n`);
    expect(calls.map((c) => c.method)).toEqual(["tasks.create", "board.dispatch"]);
    expect(calls[0]!.params).toMatchObject({ title: "Redesign the invoices table", description: prompt, domain: "hybrid", status: "backlog" });
    expect(calls[1]!.params).toEqual({ taskId: created.id, body: prompt });
  });

  test("backlog: short prompts send no description", async () => {
    const created = task({ status: "backlog", title: "Fix the login form" });
    const calls = fakeTransport({ "tasks.create": () => ({ task: created }) });
    await useHelmStore.getState().quickAdd("Fix the login form", { dispatch: false });
    expect(calls[0]!.params).toMatchObject({ title: "Fix the login form", status: "backlog" });
    expect(calls[0]!.params).not.toHaveProperty("description");
  });

  test("older pods: the fallback task message is the full prompt", async () => {
    const created = task({ status: "backlog", title: "Redesign the invoices table" });
    const sent: string[] = [];
    fakeTransport({
      "tasks.create": () => ({ task: created }),
      "board.dispatch": () => { throw new Error("method_not_found"); },
    });
    useHelmStore.setState({ roles: [], sendTaskMessage: (async (_task: Task, text: string) => { sent.push(text); }) as unknown as HelmState["sendTaskMessage"] });
    await useHelmStore.getState().quickAdd(prompt);
    expect(sent).toEqual([prompt]);
  });
});

describe("Board Quick Add", () => {
  test("renders an unlimited textarea prompt", () => {
    const html = renderToStaticMarkup(<BoardView addFocus={0} />);
    expect(html).toMatch(/<textarea[^>]*aria-label="New task"/);
    expect(html).toContain("Describe what you want done — Helm titles it, writes the brief, and starts working…");
    const source = readFileSync(join(import.meta.dir, "..", "views/BoardView.tsx"), "utf8");
    expect(source).not.toContain("maxLength");
    expect(html).not.toContain("maxlength");
  });
});

describe("tasks that need you (OS Dock badge)", () => {
  const projectA = "prj_00000000000000000000000001" as ProjectId;
  const decision = task({ key: "T-10", title: "Which pricing tier gets SSO?", status: "needs_decision", updatedAt: "2026-12-08T10:00:00.000Z", projectId: projectA });
  const uxPr = task({ key: "T-11", title: "New settings layout", status: "ready", pr: pr(true), updatedAt: "2026-12-09T10:00:00.000Z" });
  const plainPr = task({ key: "T-12", title: "Refactor billing", status: "ready", pr: pr(false) });
  const working = task({ key: "T-13", status: "working" });
  const shipped = task({ key: "T-14", status: "shipped", pr: pr(true) });

  test("tasksNeedingYou: needs_decision + UX PRs ready for review, newest first, project-scoped", () => {
    const all = [decision, uxPr, plainPr, working, shipped];
    expect(tasksNeedingYou(all, null).map((t) => t.key)).toEqual(["T-11", "T-10"]);
    expect(tasksNeedingYou(all, projectA).map((t) => t.key)).toEqual(["T-10"]);
    expect(tasksNeedingYou([plainPr, working], null)).toEqual([]);
  });

  test("the Dock badge counts unread chats, Web App unreads, and pending secret requests — never Board needs_decision tasks", () => {
    const source = readFileSync(join(import.meta.dir, "..", "components/AppShell.tsx"), "utf8");
    expect(source).toContain("count: dockBadgeCount(state)");
    expect(source).toContain("setAppBadge?.(mode === \"live\" ? count : 0)");

    const now = "2026-12-08T10:00:00.000Z";
    const activeUnread = { id: "thr_1", kind: "side_chat", status: "active", title: "Chat", unreadCount: 2, autoArchiveOnTaskLand: false, createdAt: now, updatedAt: now } as unknown as import("@helm/protocol").Thread;
    const archivedUnread = { id: "thr_2", kind: "side_chat", status: "archived", title: "Old", unreadCount: 5, autoArchiveOnTaskLand: false, createdAt: now, updatedAt: now } as unknown as import("@helm/protocol").Thread;
    expect(dockBadgeCount({
      threads: [activeUnread, archivedUnread],
      webApps: [{ id: "app_slack" }, { id: "app_admin" }],
      appUnread: { app_slack: 2, app_admin: 0 },
      appBadges: { app_slack: { count: 4, hasDot: true } },
      secretRequests: [
        { status: "pending" } as unknown as import("@helm/protocol").SecretRequest,
        { status: "submitted" } as unknown as import("@helm/protocol").SecretRequest,
      ],
    })).toBe(1 + 4 + 1);
    expect(dockBadgeCount({
      threads: [],
      webApps: [{ id: "app_slack" }],
      appUnread: {},
      appBadges: { app_slack: { count: 0, hasDot: true } },
      secretRequests: [],
    })).toBe(0);
  });

  test("the Inbox view is gone", () => {
    expect(existsSync(join(import.meta.dir, "..", "views/InboxView.tsx"))).toBe(false);
  });
});

describe("Quiet Time lives in Settings", () => {
  test("Settings → Quiet Time renders the schedule form", () => {
    renderState({ mode: "live" });
    const html = renderToStaticMarkup(<SettingsLayout tab="quiet" onSelect={() => {}} />);
    expect(html).toContain("Enable Quiet Time");
    expect(html).toContain("Let urgent requests break through");
    expect(html).toContain("Save schedule");
  });

  test("Quiet Time keeps useShallow selector discipline", () => {
    const source = readFileSync(join(import.meta.dir, "..", "views/QuietTimeSettings.tsx"), "utf8");
    expect(source).not.toMatch(/useHelmStore\(\)/);
  });

  test("the sidebar Quiet Time button opens Settings → Quiet Time", () => {
    const source = readFileSync(join(import.meta.dir, "..", "components/AppShell.tsx"), "utf8");
    expect(source).toContain('onClick={() => openSettings("quiet")}');
    expect(source).not.toContain('navigate("inbox")');
  });
});
