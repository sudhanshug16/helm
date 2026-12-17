import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, type AgentRun, type HelmStreamEvent, type SecretRequest, type ThreadId, type UserHabit } from "@helm/protocol";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { applyEvent, useHelmStore, type HelmState } from "../store/useHelmStore";
import { HABIT_PLACEHOLDER, HabitRow, HabitsSettings, habitFormInput, sortHabits } from "../views/HabitsSettings";
import { SecretRequestsStrip } from "../components/SecretRequestCard";
import { SettingsLayout } from "../views/SettingsView";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

const at = "2026-12-01T00:00:00.000Z";
const later = "2026-12-02T00:00:00.000Z";
const habit = (over: Partial<UserHabit>): UserHabit => ({
  id: newId("habit"), actionKey: "context", targetPattern: "*", contextSummary: "", stance: "allow",
  evidenceCount: 0, evidenceRefs: [], createdAt: at, updatedAt: at, ...over,
});
const prs = habit({ contextSummary: "Always open PRs without merging and include test output" });
const slack = habit({ contextSummary: "Ask me in chat before posting to #general on Slack", createdAt: later });
const legacy = habit({ actionKey: "git.force_push", targetPattern: "feat/*", stance: "allow", evidenceCount: 5, lastConfirmedAt: at, createdAt: "2026-11-01T00:00:00.000Z" });
const src = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");
const pending = (async () => new Promise(() => {})) as unknown as HelmState["call"];

describe("Settings → Habits", () => {
  test("lists plain-English habits (oldest first) with Edit and Delete, and no tool-permission UI", () => {
    expect(sortHabits([slack, prs, legacy]).map((h) => h.id)).toEqual([legacy.id, prs.id, slack.id]);
    expect(sortHabits([{ ...slack, archivedAt: at }])).toEqual([]);
    renderState({ habits: [slack, prs, legacy], call: pending });
    const html = renderToStaticMarkup(<HabitsSettings />);
    expect(html).toContain("New habit");
    expect(html).toContain("Always open PRs without merging and include test output");
    expect(html).toContain("Ask me in chat before posting to #general on Slack");
    // Legacy structured habits still read as a sentence.
    expect(html).toContain("You don&#x27;t need to ask before git force push on feat/*.");
    expect(html.indexOf(`data-habit="${prs.id}"`)).toBeLessThan(html.indexOf(`data-habit="${slack.id}"`));
    expect(html).toContain(`aria-label="Edit habit: Always open PRs without merging and include test output"`);
    expect(html).toContain(`aria-label="Delete habit: Always open PRs without merging and include test output"`);
    expect(html).toContain("added directly to every Helm agent&#x27;s context");
    // No tool-call permission UI.
    expect(html).not.toMatch(/Always ask|Allow without asking|Only for|git\.force_push|confirmations|aria-pressed/);
    expect(html).not.toMatch(/Decision Model|Allowances|Approve once/);
    expect(src("views/HabitsSettings.tsx")).not.toMatch(/habits\.setStance|Segmented|font-mono/);
  });

  test("empty state points to adding here or telling Helm in chat", () => {
    renderState({ habits: [], call: pending });
    const html = renderToStaticMarkup(<HabitsSettings />);
    // Loading spinner first; the empty copy lives in the source.
    expect(html).toContain("New habit");
    expect(src("views/HabitsSettings.tsx")).toContain("just tell Helm in chat");
  });

  test("HabitRow switches to an inline textarea editor", () => {
    const view = renderToStaticMarkup(<ul><HabitRow habit={prs} busy={false} onEdit={() => {}} onDoneEditing={() => {}} onDelete={() => {}} /></ul>);
    expect(view).not.toContain("<textarea");
    const edit = renderToStaticMarkup(<ul><HabitRow habit={prs} busy={false} editing onEdit={() => {}} onDoneEditing={() => {}} onDelete={() => {}} /></ul>);
    expect(edit).toContain('aria-label="Edit habit"');
    expect(edit).toMatch(/<textarea[^>]*>Always open PRs without merging and include test output<\/textarea>/);
    expect(edit).toContain(">Save</button>");
    expect(edit).toContain(">Cancel</button>");
    expect(HABIT_PLACEHOLDER).toContain("Always open PRs without merging");
    expect(src("views/HabitsSettings.tsx")).toMatch(/e\.metaKey \|\| e\.ctrlKey/);
  });

  test("form input: trimmed plain-English text, id when editing; blank is rejected", () => {
    expect(habitFormInput("  Keep Slack replies short  ")).toEqual({ input: { contextSummary: "Keep Slack replies short" } });
    expect(habitFormInput("Keep it short", prs.id)).toEqual({ input: { id: prs.id, contextSummary: "Keep it short" } });
    expect(habitFormInput("   ").error).toMatch(/Write the habit/);
    expect(habitFormInput("x".repeat(1001)).error).toMatch(/1000/);
  });

  test("habit.updated / habit.deleted keep the store live", () => {
    let state = { ...useHelmStore.getInitialState() } as HelmState;
    const apply = (event: HelmStreamEvent) => { state = { ...state, ...applyEvent(state, event) }; };
    apply({ type: "habit.updated", habit: prs });
    apply({ type: "habit.updated", habit: { ...prs, contextSummary: "Edited" } });
    expect(state.habits).toEqual([{ ...prs, contextSummary: "Edited" }]);
    apply({ type: "habit.deleted", habitId: prs.id });
    expect(state.habits).toEqual([]);
    // Retired approval events from older pods change nothing.
    const before = state;
    apply({ type: "decision.requested", decision: { id: newId("decision") } as never });
    expect(state).toEqual(before);
  });
});

describe("approval-card chrome is gone; secure input stays", () => {
  const request = (over: Partial<SecretRequest> = {}): SecretRequest => ({
    id: "sreq_1", roleId: newId("agent"), title: "Connect Linear", reason: "Need a key.", delivery: "secretRef", status: "pending", createdAt: at,
    fields: [{ name: "api_key", label: "API key", secret: true, required: true }], ...over,
  } as unknown as SecretRequest);

  test("Settings → Secrets & Data lists pending secure-input requests and no decision queue, Allowances tab or approval-mode pill", () => {
    renderState({ mode: "live", secretRequests: [request()] });
    const html = renderToStaticMarkup(<SettingsLayout tab="secrets" onSelect={() => {}} />);
    expect(html).toContain("Secret requests");
    expect(html).toContain("Connect Linear");
    expect(html).not.toMatch(/Allowances|Tool approvals|Decision Model|Open · Auto|Resolved/);
  });

  test("the secret-requests strip stays hidden when nothing is pending", () => {
    renderState({ mode: "live", secretRequests: [request({ status: "fulfilled" } as unknown as Partial<SecretRequest>)] });
    expect(renderToStaticMarkup(<SecretRequestsStrip />)).toBe("");
  });

  test("ActiveRunBar renders secret requests and the live run, never an approval card", () => {
    const threadId = newId("thread") as ThreadId;
    const run = { id: "run_1", threadId, status: "running", summary: "⚙ slack_post_message", startedAt: at, model: "x" } as unknown as AgentRun;
    renderState({ runs: [run], secretRequests: [request({ threadId })] });
    const html = renderToStaticMarkup(<ActiveRunBar threadId={threadId} />);
    expect(html).toContain('data-run-bar="running"');
    expect(html).toContain("Connect Linear");
    expect(html).not.toMatch(/Approve|Deny|Create allowance|pending decision/i);
  });

  test("the DecisionCard / AllowancesPanel / ApprovalSettings components are deleted; SecretRequestCard remains", () => {
    for (const path of ["components/DecisionCard.tsx", "components/AllowancesPanel.tsx", "views/ApprovalSettings.tsx"]) {
      expect(existsSync(join(import.meta.dir, "..", path))).toBe(false);
    }
    expect(existsSync(join(import.meta.dir, "..", "components/SecretRequestCard.tsx"))).toBe(true);
    expect(src("components/ActiveRunBar.tsx")).toContain("SecretRequestCard");
  });
});
