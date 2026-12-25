import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, nowIso, type Task } from "@helm/protocol";
import { draftTaskFromPrompt } from "../lib/presentation";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { BoardView } from "../views/BoardView";
import { dockBadgeCount } from "../lib/attention";
import { SettingsLayout } from "../views/SettingsView";
import { fakeTransport, storeHarness } from "./helpers/store";

const { renderState } = storeHarness();

let seq = 0;
const task = (overrides: Partial<Task> = {}): Task => ({
  id: newId("task"), key: `T-${++seq}`, title: "Task", description: "", status: "working", domain: "hybrid", priority: "normal",
  assigneeRoleIds: [], labels: [], createdBy: "owner", createdAt: nowIso(), updatedAt: nowIso(), ...overrides,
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
    expect(html).not.toMatch(/<textarea[^>]*maxlength/i);
  });
});

describe("tasks that need you (OS Dock badge)", () => {
  test("the Dock badge counts unread chats, Web App unreads, and pending secret requests — never Board needs_decision tasks", () => {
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
});

describe("Quiet Time lives in Settings", () => {
  test("Settings → Quiet Time renders the schedule form", () => {
    renderState({ mode: "live" });
    const html = renderToStaticMarkup(<SettingsLayout tab="quiet" onSelect={() => {}} />);
    expect(html).toContain("Enable Quiet Time");
    expect(html).toContain("Let urgent requests break through");
    expect(html).toContain("Save schedule");
  });
});
