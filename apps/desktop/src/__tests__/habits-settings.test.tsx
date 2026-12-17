import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, type AgentRun, type HelmStreamEvent, type SecretRequest, type ThreadId, type UserHabit } from "@helm/protocol";
import { ActiveRunBar } from "../components/ActiveRunBar";
import { applyEvent, useHelmStore, type HelmState } from "../store/useHelmStore";
import { HabitRow, HabitsSettings, habitFormInput, habitSentence, sortHabits } from "../views/HabitsSettings";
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
const habit = (over: Partial<UserHabit>): UserHabit => ({
  id: newId("habit"), actionKey: "git.force_push", targetPattern: "feat/*", contextSummary: "", stance: "allow",
  evidenceCount: 0, evidenceRefs: [], createdAt: at, updatedAt: at, ...over,
});
const allowForce = habit({ contextSummary: "Force-push my feature branches without asking", evidenceCount: 5, lastConfirmedAt: at });
const askEmail = habit({ actionKey: "email.send", targetPattern: "*@bigcorp.com", stance: "always_ask" });
const allowSlack = habit({ actionKey: "slack.post_message", targetPattern: "#eng" });
const src = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

describe("Settings → Habits", () => {
  test("lists habits in plain English, vetoes first, with an Allow / Always ask switch and delete", () => {
    expect(sortHabits([allowSlack, allowForce, askEmail]).map((h) => h.actionKey)).toEqual(["email.send", "git.force_push", "slack.post_message"]);
    expect(sortHabits([{ ...allowSlack, archivedAt: at }])).toEqual([]);
    renderState({ habits: [allowSlack, allowForce, askEmail], call: (async () => new Promise(() => {})) as unknown as HelmState["call"] });
    const html = renderToStaticMarkup(<HabitsSettings />);
    expect(html).toContain("New habit");
    expect(html).toContain("Force-push my feature branches without asking");
    expect(html).toContain("Always ask before email send on *@bigcorp.com");
    expect(html).toContain("Go ahead and slack post message on #eng without asking");
    expect(html).toContain("5 confirmations");
    expect(html.indexOf(`data-habit="${askEmail.id}"`)).toBeLessThan(html.indexOf(`data-habit="${allowForce.id}"`));
    expect(html.match(/aria-pressed="true"[^>]*>Always ask/g)).toHaveLength(1);
    expect(html.match(/aria-pressed="true"[^>]*>Allow</g)).toHaveLength(2);
    expect(html).toContain(`aria-label="Delete habit git.force_push on feat/*"`);
    expect(html).toContain("Always ask</b> wins");
    expect(html).not.toMatch(/Decision Model|Allowances|Approve once/);
  });

  test("empty state teaches the chat phrases", () => {
    renderState({ habits: [], call: (async () => new Promise(() => {})) as unknown as HelmState["call"] });
    const html = renderToStaticMarkup(<HabitsSettings />);
    // Loading spinner first; the empty copy lives in the source.
    expect(html).toContain("New habit");
    expect(src("views/HabitsSettings.tsx")).toContain("you don't need to ask before …");
  });

  test("HabitRow renders a single habit with its stance", () => {
    const html = renderToStaticMarkup(<ul><HabitRow habit={askEmail} busy={false} onStance={() => {}} onDelete={() => {}} /></ul>);
    expect(html).toContain('data-stance="always_ask"');
    expect(html).toContain("<code>email.send</code>");
  });

  test("form input normalizes and validates; blank target means anywhere", () => {
    expect(habitFormInput({ actionKey: " Git.Force_Push ", targetPattern: "", contextSummary: "x", stance: "allow" }).input)
      .toMatchObject({ actionKey: "git.force_push", targetPattern: "*", stance: "allow" });
    expect(habitFormInput({ actionKey: "force push", targetPattern: "", contextSummary: "", stance: "allow" }).error).toMatch(/dotted action/);
    expect(habitSentence({ actionKey: "email.send", targetPattern: "*", stance: "always_ask" })).toBe("Always ask before email send anywhere");
  });

  test("habit.updated / habit.deleted keep the store live", () => {
    let state = { ...useHelmStore.getInitialState() } as HelmState;
    const apply = (event: HelmStreamEvent) => { state = { ...state, ...applyEvent(state, event) }; };
    apply({ type: "habit.updated", habit: allowForce });
    apply({ type: "habit.updated", habit: { ...allowForce, stance: "always_ask" } });
    expect(state.habits).toEqual([{ ...allowForce, stance: "always_ask" }]);
    apply({ type: "habit.deleted", habitId: allowForce.id });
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
