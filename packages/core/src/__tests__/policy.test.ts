import { describe, expect, test } from "bun:test";
import { DEFAULT_RISK_VERDICTS, helmAgentTemplate, type AgentRole, type TaskPRInfo } from "@helm/protocol";
import { HelmCore, type HelmCoreOptions } from "../core";
import { classifyPRRisk } from "../policy/policy-engine";
import { testClock } from "./helpers";

const READY_PR: TaskPRInfo = {
  repo: "acme/api",
  number: 42,
  url: "https://github.com/acme/api/pull/42",
  headSha: "abc1234def",
  ciStatus: "passed",
  codexReviewSha: "abc1234def",
  codexClean: true,
  hasUxChanges: false,
  screenshotsAttached: false,
  deployStatus: "none",
};

/** Helm configured with an engineering policy (protected-branch pushes denied, merges need the owner, no secrets). */
function helmCore(opts: HelmCoreOptions = {}): HelmCore {
  const core = new HelmCore(opts);
  core.upsertRole({
    role: {
      ...helmAgentTemplate(),
      allowedTools: ["helm.*", "memory.*", "github.*", "shell.*", "fs.*", "browser.*", "slack.*", "web.search", "web.fetch"],
      policyProfile: {
        name: "engineering",
        defaults: { ...DEFAULT_RISK_VERDICTS },
        rules: [
          { id: "build-protected-push", description: "", toolPattern: "github.push*", targetPattern: "**:{main,master,release/**}", verdict: "deny" },
          { id: "build-branches", description: "", toolPattern: "github.{push,create_pr,update_pr,comment}*", verdict: "allow" },
          { id: "build-merge", description: "", toolPattern: "github.merge*", verdict: "needs_approval" },
          { id: "build-secrets", description: "", toolPattern: "**", riskClass: "payments_auth_secrets", verdict: "deny" },
        ],
      },
    },
  });
  return core;
}

function role(core: HelmCore, slug: string): AgentRole {
  const r = core.getRole(slug);
  if (!r) throw new Error(`missing role ${slug}`);
  return r;
}

describe("classifyPRRisk", () => {
  test.each([
    [["src/auth/session.ts"], "payments_auth_secrets"],
    [["apps/api/billing/invoice.ts"], "payments_auth_secrets"],
    [["lib/stripe-webhook.ts"], "payments_auth_secrets"],
    [[".env.production"], "payments_auth_secrets"],
    [["db/migrations/0042_add_users.sql"], "payments_auth_secrets"],
    [["config/secrets.yaml"], "payments_auth_secrets"],
    [["src/components/Button.tsx"], "ux_change"],
    [["app/screens/Home.jsx"], "ux_change"],
    [["styles/theme.css"], "ux_change"],
    [["emails/welcome.mjml.hbs"], "ux_change"],
    [["src/sms/templates.ts"], "ux_change"],
    [["src/server/queue.ts", "README.md"], "code_merge"],
    [["src/components/PricingTable.tsx", "src/payments/charge.ts"], "payments_auth_secrets"],
  ] as const)("%p → %s", (files, expected) => {
    expect(classifyPRRisk(files).riskClass).toBe(expected);
  });

  test("hasUxChanges forces at least ux_change", () => {
    expect(classifyPRRisk(["src/server/api.ts"], { hasUxChanges: true }).riskClass).toBe("ux_change");
  });
});

describe("evaluateToolCall", () => {
  test("tool allowlist and role rules (first match wins)", () => {
    const core = helmCore();
    const builder = role(core, "helm");
    const orchestrator = role(core, "helm");
    const base = { requesterType: "owner" as const, requesterId: "owner" };

    expect(core.evaluateToolCall({ ...base, roleId: builder.id, tool: "calendar.create_event" }).verdict).toBe("deny");
    expect(core.evaluateToolCall({ ...base, roleId: builder.id, tool: "github.read_file", riskClass: "read" }).verdict).toBe("allow");
    const pushMain = core.evaluateToolCall({ ...base, roleId: builder.id, tool: "github.push", target: "acme/api:main", riskClass: "low_write" });
    expect(pushMain).toMatchObject({ verdict: "deny", matchedRuleId: "build-protected-push" });
    const pushBranch = core.evaluateToolCall({ ...base, roleId: builder.id, tool: "github.push", target: "acme/api:feat/x", riskClass: "low_write" });
    expect(pushBranch).toMatchObject({ verdict: "allow", matchedRuleId: "build-branches" });
    expect(core.evaluateToolCall({ ...base, roleId: orchestrator.id, tool: "helm.tasks.create" }).verdict).toBe("allow");
    expect(core.evaluateToolCall({ ...base, roleId: "agt_nope", tool: "helm.x" }).verdict).toBe("deny");
    core.close();
  });

  test("merges require isPRReadyToShip, then owner approval; PR file risk drives the class", () => {
    const core = helmCore();
    const builder = role(core, "helm");
    const merge = { roleId: builder.id, requesterType: "agent" as const, requesterId: "builder", tool: "github.merge_pr", target: "acme/api#42" };

    expect(core.evaluateToolCall({ ...merge }).reason).toContain("requires PR info");
    const red = core.evaluateToolCall({ ...merge, pr: { ...READY_PR, ciStatus: "failed" } });
    expect(red.verdict).toBe("deny");
    expect(red.reason).toContain("CI is failed");
    const staleReview = core.evaluateToolCall({ ...merge, pr: { ...READY_PR, headSha: "fffffff0000" } });
    expect(staleReview.reason).toContain("head SHA");
    const uxNoShots = core.evaluateToolCall({ ...merge, pr: { ...READY_PR, hasUxChanges: true } });
    expect(uxNoShots.reason).toContain("screenshots");

    const ready = core.evaluateToolCall({ ...merge, pr: READY_PR, files: ["src/server/queue.ts"] });
    expect(ready).toMatchObject({ verdict: "needs_approval", riskClass: "code_merge", matchedRuleId: "build-merge" });

    const secrets = core.evaluateToolCall({ ...merge, tool: "github.update_pr", pr: READY_PR, files: ["src/auth/login.ts"] });
    expect(secrets).toMatchObject({ verdict: "deny", riskClass: "payments_auth_secrets" });
    core.close();
  });

  test("sensitive calls require a risk-specific grant even when the tool has a general approval rule", () => {
    const core = helmCore();
    const builder = role(core, "helm");
    const action = {
      roleId: builder.id, requesterType: "owner" as const, requesterId: "owner",
      tool: "github.merge_pr", pr: READY_PR, files: ["src/auth/session.ts"], riskClass: "code_merge" as const,
    };
    expect(core.evaluateToolCall(action)).toMatchObject({
      verdict: "deny", riskClass: "payments_auth_secrets", matchedRuleId: "build-secrets",
    });
    expect(core.evaluateToolCall({ ...action, tool: "github.read_credentials", files: undefined })).toMatchObject({
      verdict: "deny", riskClass: "payments_auth_secrets",
    });
    core.close();
  });

  test("one-time approvals bind to the exact action digest and are consumed once", () => {
    const core = helmCore();
    const builder = role(core, "helm");
    const action = { roleId: builder.id, requesterType: "agent" as const, requesterId: "builder", tool: "github.merge_pr", target: "acme/api#42", pr: READY_PR };
    expect(core.evaluateToolCall(action).verdict).toBe("needs_approval");

    const { decision } = core.requestDecision({
      roleId: builder.id,
      requesterType: "agent",
      requesterName: "Builder",
      actionTool: action.tool,
      actionTarget: action.target,
      riskClass: "code_merge",
      summary: "Merge acme/api#42",
    });
    core.resolveDecision(decision.id, { kind: "approve_once" });

    const other = core.evaluateToolCall({ ...action, target: "acme/api#43" });
    expect(other.verdict).toBe("needs_approval");
    const granted = core.evaluateToolCall(action);
    expect(granted).toMatchObject({ verdict: "allow", decisionId: decision.id });
    expect(core.evaluateToolCall(action).verdict).toBe("needs_approval");
    core.close();
  });

  test("allowances: daily budget enforced atomically, resets at UTC midnight, revocable, never override deny", () => {
    const t = testClock("2026-12-07T10:00:00.000Z");
    const core = helmCore({ clock: t.clock });
    const support = role(core, "helm");
    const reply = {
      roleId: support.id,
      requesterType: "team_member" as const,
      requesterId: "U123",
      tool: "slack.post_message",
      target: "#help",
      riskClass: "external_comms" as const,
    };
    expect(core.evaluateToolCall(reply).verdict).toBe("needs_approval");

    const { decision } = core.requestDecision({
      roleId: support.id,
      requesterType: "team_member",
      requesterName: "U123",
      actionTool: reply.tool,
      actionTarget: reply.target,
      riskClass: "external_comms",
      summary: "Reply in #help",
    });
    const { allowance } = core.resolveDecision(decision.id, {
      kind: "approve_allowance",
      allowance: { maxUsesPerDay: 2, requesterMatch: { requesterType: "team_member", requesterPattern: "U*" } },
    });
    expect(allowance).toBeDefined();
    expect(core.decisions.getDecision(decision.id)?.status).toBe("approved_allowance");

    // Dry-run evaluation doesn't consume budget.
    expect(core.evaluateToolCall({ ...reply, consume: false }).allowanceId).toBe(allowance?.id);
    expect(core.evaluateToolCall(reply)).toMatchObject({ verdict: "allow", allowanceId: allowance?.id });
    expect(core.evaluateToolCall(reply).verdict).toBe("allow");
    expect(core.evaluateToolCall(reply).verdict).toBe("needs_approval"); // budget exhausted
    expect(core.policy.getAllowance(allowance?.id as string)?.usesToday).toBe(2);

    // Other channels / requesters aren't covered.
    expect(core.evaluateToolCall({ ...reply, target: "#general" }).verdict).toBe("needs_approval");

    t.set("2026-12-08T00:00:01.000Z");
    expect(core.policy.getAllowance(allowance?.id as string)?.usesToday).toBe(0);
    expect(core.evaluateToolCall(reply).verdict).toBe("allow");

    core.revokeAllowance(allowance?.id as string);
    expect(core.evaluateToolCall(reply).verdict).toBe("needs_approval");
    expect(core.listAllowances().items).toHaveLength(0);
    expect(core.listAllowances({ includeRevoked: true }).items).toHaveLength(1);

    // An allowance can't unlock a denied risk class.
    core.createAllowance({ grantedBy: "owner", roleId: support.id, toolPattern: "**" });
    expect(core.evaluateToolCall({ ...reply, tool: "slack.refund", riskClass: "payments_auth_secrets" }).verdict).toBe("deny");
    core.close();
  });

  test("quiet time defers owner notifications; urgent bypasses unless muted", () => {
    const t = testClock("2026-12-07T23:30:00.000Z");
    const core = helmCore({ clock: t.clock });
    const orchestrator = role(core, "helm");
    core.setQuietTime({ enabled: true, timezone: "UTC", startHour: 22, endHour: 8, mutedEventKinds: ["run.finished"] });

    const ping = {
      roleId: orchestrator.id,
      requesterType: "agent" as const,
      requesterId: "orchestrator",
      tool: "helm.notify_owner",
      riskClass: "low_write" as const,
    };
    const held = core.evaluateToolCall({ ...ping, notification: { kind: "task.updated" } });
    expect(held).toMatchObject({ verdict: "deny", deferred: true });
    expect(core.evaluateToolCall({ ...ping, notification: { kind: "task.updated", urgent: true } }).verdict).toBe("allow");
    expect(core.shouldNotify({ kind: "run.finished", urgent: true }).notify).toBe(false);

    t.set("2026-12-08T09:00:00.000Z");
    expect(core.evaluateToolCall({ ...ping, notification: { kind: "task.updated" } }).verdict).toBe("allow");
    core.close();
  });

  test("deferred notifications preserve both daily budget and one-time approvals", () => {
    const t = testClock("2026-12-07T23:30:00.000Z");
    const core = helmCore({ clock: t.clock });
    const support = role(core, "helm");
    const action = {
      roleId: support.id, requesterType: "owner" as const, requesterId: "owner",
      tool: "slack.post_message", target: "#support", notification: { kind: "task.updated" },
    };
    core.setQuietTime({ enabled: true });
    expect(() => core.setQuietTime({ enabled: true, timezone: "invalid/timezone" })).toThrow("valid timezone");
    const allowance = core.createAllowance({ ...action, grantedBy: "owner", toolPattern: action.tool, maxUsesPerDay: 1 });
    expect(core.evaluateToolCall(action)).toMatchObject({ deferred: true, allowanceId: allowance.id });
    expect(core.policy.getAllowance(allowance.id)?.usesToday).toBe(0);

    const { decision } = core.requestDecision({
      ...action, requesterName: "Owner", actionTool: action.tool, actionTarget: action.target,
      riskClass: "external_comms", summary: "Post a support update",
    });
    core.resolveDecision(decision.id, { kind: "approve_once" });
    expect(core.evaluateToolCall(action)).toMatchObject({ deferred: true, decisionId: decision.id });
    t.set("2026-12-08T09:00:00.000Z");
    expect(core.evaluateToolCall(action)).toMatchObject({ verdict: "allow", decisionId: decision.id });
    expect(core.evaluateToolCall(action)).toMatchObject({ verdict: "allow", allowanceId: allowance.id });
    expect(core.evaluateToolCall(action).verdict).toBe("needs_approval");
    core.close();
  });

  test("a capped allowance can be spent on another pod and concurrent spends converge", () => {
    const clock = testClock();
    const issuer = helmCore({ clock: clock.clock });
    const replica = new HelmCore({ clock: clock.clock });
    try {
      const support = role(issuer, "helm");
      const action = {
        roleId: support.id, requesterType: "owner" as const, requesterId: "owner",
        tool: "slack.post_message", target: "#support",
      };
      const grant = issuer.createAllowance({ roleId: support.id, grantedBy: "owner", toolPattern: action.tool, maxUsesPerDay: 2 });
      expect(replica.pullFrom(issuer).rejected).toEqual([]);
      expect(replica.evaluateToolCall({ ...action, consume: false }).allowanceId).toBe(grant.id);
      expect(replica.policy.getAllowance(grant.id)?.usesToday).toBe(0);
      expect(replica.evaluateToolCall(action)).toMatchObject({ verdict: "allow", allowanceId: grant.id });
      expect(issuer.evaluateToolCall(action)).toMatchObject({ verdict: "allow", allowanceId: grant.id });
      expect(replica.pullFrom(issuer).rejected).toEqual([]);
      expect(issuer.pullFrom(replica).rejected).toEqual([]);
      for (const pod of [replica, issuer]) {
        expect(pod.policy.getAllowance(grant.id)?.usesToday).toBe(2);
        expect(pod.evaluateToolCall(action).verdict).toBe("needs_approval");
      }
      expect(replica.applyRemoteOps(issuer.exportOpsSince()).applied).toBe(0);
      expect(replica.policy.getAllowance(grant.id)?.usesToday).toBe(2);
      clock.advance(24 * 60 * 60 * 1000);
      expect(replica.evaluateToolCall(action)).toMatchObject({ verdict: "allow", allowanceId: grant.id });
      expect(replica.policy.getAllowance(grant.id)?.usesToday).toBe(1);
    } finally {
      replica.close();
      issuer.close();
    }
  });
});

describe("decision inbox", () => {
  test("one at a time: urgent first, then FIFO; dedupes identical pending requests; quiet time holds non-urgent", () => {
    const t = testClock("2026-12-07T12:00:00.000Z");
    const core = helmCore({ clock: t.clock });
    const builder = role(core, "helm");
    const task = core.createTask({ title: "Ship it" });
    const ask = (summary: string, urgentBypass = false) => {
      t.advance(1_000);
      return core.requestDecision({
        roleId: builder.id,
        requesterType: "agent",
        requesterName: "Builder",
        actionTool: "github.merge_pr",
        actionTarget: summary,
        summary,
        urgentBypass,
        taskId: task.id,
      }).decision;
    };
    const first = ask("first");
    const second = ask("second");
    const urgent = ask("urgent", true);
    expect(core.requestDecision({ roleId: builder.id, requesterType: "agent", requesterName: "Builder", actionTool: "github.merge_pr", actionTarget: "first", summary: "dup" }).created).toBe(false);

    expect(core.getNextOwnerDecision()).toMatchObject({ decision: { id: urgent.id }, pendingCount: 3 });
    core.resolveDecision(urgent.id, { kind: "deny", note: "not now" });
    expect(core.getNextOwnerDecision().decision?.id).toBe(first.id);
    core.resolveDecision(first.id, { kind: "approve_once" });
    expect(core.getNextOwnerDecision().decision?.id).toBe(second.id);
    expect(() => core.resolveDecision(first.id, { kind: "deny" })).toThrow();

    // Breadcrumbs + attention flag on the linked task.
    const kinds = core.getTask(task.id).breadcrumbs.map((b) => b.kind);
    expect(kinds.filter((k) => k === "decision_requested")).toHaveLength(3);
    expect(kinds.filter((k) => k === "decision_resolved")).toHaveLength(2);
    expect(core.getTaskMeta(task.id).needsAttention).toBe(true);

    // Quiet time: only urgent surfaces.
    core.setQuietTime({ enabled: true, timezone: "UTC", startHour: 0, endHour: 23 });
    expect(core.getNextOwnerDecision()).toMatchObject({ pendingCount: 1, heldByQuietTime: true });
    expect(core.getNextOwnerDecision().decision).toBeUndefined();
    const fire = ask("prod down", true);
    expect(core.getNextOwnerDecision().decision?.id).toBe(fire.id);
    expect(core.getNextOwnerDecision({ respectQuietTime: false }).decision?.id).toBe(fire.id);

    expect(core.listDecisions({ status: ["pending"] }).items.map((d) => d.id)).toEqual([fire.id, second.id]);
    core.close();
  });

  test("expired decisions leave the queue", () => {
    const t = testClock("2026-12-07T12:00:00.000Z");
    const core = helmCore({ clock: t.clock });
    const builder = role(core, "helm");
    const { decision } = core.requestDecision({
      roleId: builder.id,
      requesterType: "agent",
      requesterName: "Builder",
      actionTool: "github.merge_pr",
      summary: "Expiring",
      expiresAt: "2026-12-07T13:00:00.000Z",
    });
    t.set("2026-12-07T14:00:00.000Z");
    expect(core.getNextOwnerDecision()).toMatchObject({ pendingCount: 0 });
    expect(core.decisions.getDecision(decision.id)?.status).toBe("expired");
    core.close();
  });
});
