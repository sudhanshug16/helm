import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import { DEFAULT_MAIN_AGENT_ID, type AgentId } from "@helm/protocol";
import { z } from "zod";
import type { CompleteInput } from "../agents/runtime";
import { ToolRegistry } from "../agents/tool-registry";
import { AuthorizationJudge, AUTHZ_JUDGE_SYSTEM, type AuthzJudgeReply } from "../policy/authz-judge";
import { HabitLearner, HABIT_LEARNER_SYSTEM, REFUSAL_RE, STANDING_ALLOW_RE, STANDING_ASK_RE, type HabitLearnerReply } from "../policy/habit-learner";
import { harnessImpact, shellCommandImpact } from "../policy/impact";
import { silentLogger } from "../util/log";

/** A fake `AgentRuntime.complete` that records every request and answers per purpose. */
function fakeComplete(answers: { judge?: AuthzJudgeReply | (() => AuthzJudgeReply); learner?: HabitLearnerReply | (() => HabitLearnerReply); fail?: boolean }) {
  const calls: CompleteInput<unknown>[] = [];
  const complete = (async (input: CompleteInput<unknown>) => {
    calls.push(input);
    if (answers.fail) throw new Error("no internal backend");
    const pick = input.purpose === "authz_judge" ? answers.judge : answers.learner;
    const json = typeof pick === "function" ? pick() : pick;
    if (!json) throw new Error(`no answer for ${input.purpose}`);
    return { text: JSON.stringify(json), json, runId: "run_x", threadId: "thr_x", backend: "cloud", harness: "test", model: "fast" };
  }) as never;
  return { calls, complete };
}

function setup(answers: Parameters<typeof fakeComplete>[0] = {}) {
  const core = new HelmCore({ seedDefaults: true });
  const fake = fakeComplete(answers);
  const learner = new HabitLearner({ core, complete: fake.complete, logger: silentLogger });
  const judge = new AuthorizationJudge({ core, complete: fake.complete, logger: silentLogger, learner });
  const tools = new ToolRegistry(core, judge);
  const ran: string[] = [];
  tools.register({
    name: "email_send", title: "Send email", description: "Send an email.", input: z.object({ to: z.string(), body: z.string() }),
    policyName: "email.send", riskClass: "external_comms", target: (i) => i.to,
    run: async (i) => (ran.push(`email:${i.to}`), { sent: true }),
  });
  tools.register({
    name: "helm_task_create", title: "Create task", description: "Create a task.", input: z.object({ title: z.string() }),
    policyName: "helm.task.create", riskClass: "low_write",
    run: async (i) => (ran.push(`task:${i.title}`), { ok: true }),
  });
  tools.register({
    name: "pay_vendor", title: "Pay vendor", description: "Pay a vendor.", input: z.object({ vendor: z.string() }),
    policyName: "stripe.payment", riskClass: "payments_auth_secrets", target: (i) => i.vendor,
    run: async (i) => (ran.push(`pay:${i.vendor}`), { paid: true }),
  });
  tools.register({
    name: "owner_thing", title: "Owner thing", description: "Owner only.", input: z.object({}),
    policyName: "helm.owner.thing", ownerOnly: true, run: async () => ({}),
  });
  const thread = core.ensureRoleMainThread(DEFAULT_MAIN_AGENT_ID);
  const say = (content: string, authorType: "owner" | "team_member" | "agent" = "owner") =>
    core.sendToThread(thread.id, { authorType, authorId: authorType, authorName: authorType === "owner" ? "Owner" : "Someone", content, wake: false });
  const ctx = { roleId: DEFAULT_MAIN_AGENT_ID as AgentId, threadId: thread.id, requester: { type: "owner" as const, id: "owner", name: "Owner" } };
  return { core, tools, judge, learner, ran, calls: fake.calls, thread, say, ctx };
}

const allow: AuthzJudgeReply = { verdict: "allow", basis: "chat_explicit", reason: "owner said send it" };
const ask: AuthzJudgeReply = { verdict: "needs_confirmation", basis: "none", reason: "no go-ahead" };

describe("ToolRegistry.invoke + AuthorizationJudge", () => {
  test("normal-impact calls run immediately: no judge, no audit row", async () => {
    const h = setup({ judge: ask });
    const r = await h.tools.invoke("helm_task_create", { title: "x" }, h.ctx);
    expect(r).toMatchObject({ status: "ok" });
    expect(h.calls).toHaveLength(0);
    expect(h.core.authzAudit.list()).toEqual([]);
    expect(h.ran).toEqual(["task:x"]);
  });

  test("owner calls (no role) are never gated", async () => {
    const h = setup({ judge: ask });
    expect((await h.tools.invoke("email_send", { to: "bob@acme.com", body: "hi" }, { requester: h.ctx.requester })).status).toBe("ok");
    expect(h.calls).toHaveLength(0);
  });

  test("high-impact without a go-ahead → needs_chat_confirmation (no decision row, no waiting_decision, not run)", async () => {
    const h = setup({ judge: ask });
    h.say("Draft an email to Bob about the launch.");
    const run = h.core.startRun({ agentId: DEFAULT_MAIN_AGENT_ID, threadId: h.thread.id });
    const r = await h.tools.invoke("email_send", { to: "bob@acme.com", body: "Launch is Friday" }, { ...h.ctx, runId: run.id });
    expect(r.status).toBe("needs_confirmation");
    if (r.status !== "needs_confirmation") throw new Error("unreachable");
    expect(r.confirmation).toMatchObject({ status: "needs_chat_confirmation", tool: "email_send", action: "email.send", target: "bob@acme.com" });
    expect(r.confirmation.instruction).toMatch(/Ask the user plainly in chat/);
    expect(h.ran).toEqual([]);
    expect(h.core.listDecisions({}).items).toEqual([]);
    expect(h.core.runs.get(run.id)?.status).not.toBe("waiting_decision");
    // The judge ran through AgentRuntime.complete as `authz_judge`, tool-less, fast, with the thread and habits.
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ purpose: "authz_judge", tools: [], model: "fast", system: AUTHZ_JUDGE_SYSTEM });
    expect(h.calls[0]!.user).toContain("[Owner] Draft an email to Bob about the launch.");
    expect(h.calls[0]!.user).toContain("Action: email.send");
    expect(h.calls[0]!.user).toContain("Target: bob@acme.com");
    expect(h.core.authzAudit.list({ runId: run.id })[0]).toMatchObject({ verdict: "needs_confirmation", source: "judge_block", impactTier: "high_external" });
  });

  test("an explicit go-ahead in chat authorizes it, audits chat_explicit and feeds the Habit Learner", async () => {
    const h = setup({ judge: allow, learner: { action: "record_approval", actionKey: "email.send", targetPattern: "*@acme.com", contextSummary: "Email Acme people" } });
    h.say("Yes, send it.");
    const r = await h.tools.invoke("email_send", { to: "bob@acme.com", body: "Launch is Friday" }, h.ctx);
    expect(r).toMatchObject({ status: "ok", authz: { verdict: "allow", source: "chat_explicit" } });
    expect(h.ran).toEqual(["email:bob@acme.com"]);
    await h.learner.idle();
    const learnerCall = h.calls.find((c) => c.purpose === "habit_learner");
    expect(learnerCall).toMatchObject({ purpose: "habit_learner", tools: [], model: "fast", system: HABIT_LEARNER_SYSTEM });
    // One approval is evidence, not yet a habit.
    expect(h.core.habits.list()).toEqual([]);
  });

  test("the judge's allow only counts with an [Owner] message: a teammate's 'send it' still needs the owner", async () => {
    const h = setup({ judge: allow });
    h.say("Yes, send it.", "team_member");
    const r = await h.tools.invoke("email_send", { to: "bob@acme.com", body: "hi" }, h.ctx);
    expect(r.status).toBe("needs_confirmation");
    expect(h.ran).toEqual([]);
  });

  test("a matching allow habit is a deterministic fast path; an always-ask veto sends it back to the judge", async () => {
    const h = setup({ judge: ask });
    const habit = h.core.habits.upsert({ actionKey: "email.send", targetPattern: "*@acme.com", contextSummary: "Email Acme", stance: "allow" });
    expect(await h.tools.invoke("email_send", { to: "bob@acme.com", body: "hi" }, h.ctx)).toMatchObject({ status: "ok", authz: { source: "habit", habitId: habit.id } });
    expect(h.calls).toHaveLength(0);
    // Narrow scope: another domain is not covered.
    expect((await h.tools.invoke("email_send", { to: "eve@evil.com", body: "hi" }, h.ctx)).status).toBe("needs_confirmation");
    h.core.habits.veto({ actionKey: "email.send", targetPattern: "ceo@acme.com", contextSummary: "Always ask before emailing the CEO" });
    const r = await h.tools.invoke("email_send", { to: "ceo@acme.com", body: "hi" }, h.ctx);
    expect(r.status).toBe("needs_confirmation");
    expect(h.calls.at(-1)!.user).toContain("ALWAYS ASK: email.send on ceo@acme.com");
    expect(h.core.authzAudit.list()[0]).toMatchObject({ source: "owner_veto", verdict: "needs_confirmation" });
  });

  test("a refusal in chat denies and vetoes immediately (always_ask), before any learner model call", async () => {
    const h = setup({ judge: { verdict: "deny", basis: "user_refused", reason: "owner said no" }, learner: () => new Promise(() => {}) as never });
    h.say("No, don't email Bob.");
    const r = await h.tools.invoke("email_send", { to: "bob@acme.com", body: "hi" }, h.ctx);
    expect(r).toMatchObject({ status: "denied", reason: "owner said no" });
    expect(h.core.habits.match("email.send", "bob@acme.com").veto).toMatchObject({ stance: "always_ask", targetPattern: "bob@acme.com" });
  });

  test("an unavailable judge fails closed (ask in chat)", async () => {
    const h = setup({ fail: true });
    h.say("Yes, send it.");
    const r = await h.tools.invoke("email_send", { to: "bob@acme.com", body: "hi" }, h.ctx);
    expect(r.status).toBe("needs_confirmation");
    expect(h.ran).toEqual([]);
  });

  test("forRole keeps only enabled, non-owner-only tools (no allowedTools filtering)", () => {
    const h = setup();
    const role = h.core.getRole(DEFAULT_MAIN_AGENT_ID)!;
    const names = h.tools.forRole({ ...role, allowedTools: [] }).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["email_send", "helm_task_create", "pay_vendor"]));
    expect(names).not.toContain("owner_thing");
  });
});

describe("HabitLearner", () => {
  test("repeated greenlights promote after the high_external threshold, scoped narrowly by code", async () => {
    // The model proposes `*` (too broad): code keeps the exact approved target instead.
    const h = setup({ judge: allow, learner: { action: "record_approval", actionKey: "email.send", targetPattern: "*", contextSummary: "Email anyone" } });
    for (let i = 0; i < 3; i++) {
      h.say("Yes, send it.");
      expect((await h.tools.invoke("email_send", { to: "bob@acme.com", body: `update ${i}` }, h.ctx)).status).toBe("ok");
      await h.learner.idle();
    }
    const [habit] = h.core.habits.list();
    expect(habit).toMatchObject({ actionKey: "email.send", targetPattern: "bob@acme.com", stance: "allow", evidenceCount: 3 });
    expect(h.calls.filter((c) => c.purpose === "habit_learner")).toHaveLength(3);
    // Now the fast path covers bob@acme.com without the judge, and nothing else.
    const judged = h.calls.length;
    expect((await h.tools.invoke("email_send", { to: "bob@acme.com", body: "again" }, h.ctx)).status).toBe("ok");
    expect(h.calls.length).toBe(judged);
  });

  test("financial actions never promote by repetition", async () => {
    const h = setup({ judge: allow, learner: { action: "record_approval", actionKey: "stripe.payment", targetPattern: "acme", contextSummary: "Pay Acme" } });
    for (let i = 0; i < 6; i++) {
      h.say("Yes, pay them.");
      expect((await h.tools.invoke("pay_vendor", { vendor: "acme" }, h.ctx)).status).toBe("ok");
      await h.learner.idle();
    }
    expect(h.core.habits.list()).toEqual([]);
  });

  test("an owner's standing rule creates a narrow allow habit; 'always ask' creates a veto", async () => {
    let reply: HabitLearnerReply = { action: "allow_rule", actionKey: "git.force_push", targetPattern: "feat/*", contextSummary: "Force-push feature branches without asking", impactTier: "high_destructive" };
    const h = setup({ learner: () => reply });
    const msg = h.say("You don't need to ask before force-pushing feature branches.").message;
    h.learner.observeOwnerMessage(msg);
    await h.learner.idle();
    expect(h.core.habits.match("git.force_push", "feat/login").allow).toMatchObject({ stance: "allow", targetPattern: "feat/*" });
    expect(h.core.habits.match("git.force_push", "main").allow).toBeUndefined();

    reply = { action: "allow_rule", actionKey: "slack.post_message", targetPattern: "#announcements", contextSummary: "Post announcements" };
    const ask2 = h.say("Always ask before posting in #announcements.").message;
    h.learner.observeOwnerMessage(ask2);
    await h.learner.idle();
    // The message says "always ask": code makes it a veto even though the model proposed an allow.
    expect(h.core.habits.match("slack.post_message", "#announcements").veto).toMatchObject({ stance: "always_ask" });
  });

  test("a model cannot turn a standing rule into a destructive habit over a protected target", async () => {
    const h = setup({ learner: { action: "allow_rule", actionKey: "git.force_push", targetPattern: "*", contextSummary: "Force-push anything" } });
    h.learner.observeOwnerMessage(h.say("You don't need to ask before force-pushing.").message);
    await h.learner.idle();
    expect(h.core.habits.list()).toEqual([]);
  });

  test("a plain 'no' after a pending confirmation vetoes that action on its target", async () => {
    const h = setup({ judge: ask, learner: { action: "none", actionKey: "", targetPattern: "", contextSummary: "" } });
    h.say("Email Bob the numbers.");
    expect((await h.tools.invoke("email_send", { to: "bob@acme.com", body: "numbers" }, h.ctx)).status).toBe("needs_confirmation");
    h.learner.observeOwnerMessage(h.say("No, not yet.").message);
    expect(h.core.habits.match("email.send", "bob@acme.com").veto).toMatchObject({ stance: "always_ask" });
    expect(h.core.authzAudit.list()[0]).toMatchObject({ verdict: "deny", source: "owner_veto" });
    await h.learner.idle();
  });

  test("ordinary messages never call the learner", async () => {
    const h = setup({ learner: { action: "none", actionKey: "", targetPattern: "", contextSummary: "" } });
    h.learner.observeOwnerMessage(h.say("What's on my calendar today?").message);
    h.learner.observeOwnerMessage(h.say("No worries, thanks!").message); // a "no" with nothing pending
    await h.learner.idle();
    expect(h.calls).toHaveLength(0);
  });

  test("trigger phrases", () => {
    expect(STANDING_ALLOW_RE.test("you don't need to ask before force-pushing feature branches")).toBe(true);
    expect(STANDING_ALLOW_RE.test("no need to confirm Slack posts in #eng")).toBe(true);
    expect(STANDING_ASK_RE.test("always ask before emailing customers")).toBe(true);
    expect(STANDING_ASK_RE.test("ask me first before paying anyone")).toBe(true);
    // "never … without asking me first" is a veto, not a permission.
    expect(STANDING_ALLOW_RE.test("never force-push main without asking me first")).toBe(false);
    expect(STANDING_ASK_RE.test("never force-push main without asking me first")).toBe(true);
    expect(REFUSAL_RE.test("No, don't send it")).toBe(true);
    expect(REFUSAL_RE.test("Nothing else today")).toBe(false);
  });
});

describe("impact classification of harness actions", () => {
  const cwd = "/repo";
  test("routine commands and edits are normal", () => {
    for (const cmd of ["ls -la", "git status", "git push origin feat/login", "rm -rf build", "bun test", "curl https://example.com"]) {
      expect(shellCommandImpact(cmd, cwd).impactTier).toBe("normal");
    }
    expect(harnessImpact("edit", "/repo/src/a.ts", undefined, cwd).impactTier).toBe("normal");
    expect(harnessImpact("delete", "/repo/build", undefined, cwd).impactTier).toBe("normal");
  });

  test("force-push, deletes outside the workspace, dropping databases are high_destructive", () => {
    expect(shellCommandImpact("git push --force origin feat/login", cwd)).toEqual({ impactTier: "high_destructive", actionKey: "git.force_push", target: "feat/login" });
    expect(shellCommandImpact("git push -f origin main", cwd)).toMatchObject({ actionKey: "git.force_push", target: "main" });
    expect(shellCommandImpact("cd x && rm -rf ~/Documents", cwd)).toMatchObject({ impactTier: "high_destructive", actionKey: "fs.delete_outside_workspace" });
    expect(shellCommandImpact("rm -rf /etc/nginx", cwd)).toMatchObject({ actionKey: "fs.delete_outside_workspace", target: "/etc/nginx" });
    expect(shellCommandImpact(`psql -c "DROP DATABASE prod"`, cwd)).toMatchObject({ impactTier: "high_destructive", actionKey: "db.drop", target: "prod" });
    expect(harnessImpact("delete", "/home/me/notes", undefined, cwd)).toMatchObject({ impactTier: "high_destructive" });
    expect(harnessImpact("read", "/home/me/.ssh/id_rsa", undefined, cwd)).toMatchObject({ impactTier: "high_destructive", actionKey: "secrets.credential_access" });
  });

  test("external sends are high_external", () => {
    expect(shellCommandImpact("gh pr merge 12 --squash", cwd)).toMatchObject({ impactTier: "high_external", actionKey: "github.merge_pr", target: "12" });
    expect(shellCommandImpact("curl -X POST https://api.example.com/v1/send -d x=1", cwd)).toMatchObject({ impactTier: "high_external", actionKey: "http.post", target: "api.example.com" });
    expect(shellCommandImpact("npm publish", cwd)).toMatchObject({ impactTier: "high_external", actionKey: "package.publish" });
    expect(shellCommandImpact("git push origin main", cwd)).toMatchObject({ impactTier: "high_external", actionKey: "git.push_protected" });
    expect(harnessImpact("execute", "x", { command: ["git", "push", "--force", "origin", "feat/a"] }, cwd)).toMatchObject({ actionKey: "git.force_push", target: "feat/a" });
  });
});

describe("no side-door runners", () => {
  test("the legacy AcpJudge / decision-model gate is gone and policy code never spawns processes or calls the LLM router", () => {
    const dir = join(import.meta.dir, "..", "policy");
    expect(existsSync(join(dir, "decision-model.ts"))).toBe(false);
    for (const file of readdirSync(dir)) {
      const src = readFileSync(join(dir, file), "utf8");
      expect(src).not.toMatch(/new AcpProcess|AcpJudge|llm\.complete\(|LlmRouter|child_process/);
    }
  });
});
