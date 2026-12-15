import { describe, expect, test } from "bun:test";
import type { HelmStreamEvent } from "@helm/protocol";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { replicatedSnapshot, syncPair } from "./helpers";

/** Record one chat-explicit approval of `actionKey` on `target` in the pod-local audit log. */
const approve = (core: HelmCore, actionKey: string, target: string) =>
  core.authzAudit.record({ toolName: "x", actionKey, target, impactTier: "high_external", verdict: "allow", source: "chat_explicit", reason: "user said go ahead" });

describe("habit matching", () => {
  test("narrow globs: feat/* never matches main", () => {
    const core = new HelmCore();
    const h = core.habits.upsert({ actionKey: "git.force_push", targetPattern: "feat/*", contextSummary: "Force-push feature branches", stance: "allow" });
    expect(core.habits.match("git.force_push", "feat/login").allow?.id).toBe(h.id);
    expect(core.habits.match("git.force_push", "main").allow).toBeUndefined();
    expect(core.habits.match("git.force_push", "origin/main").allow).toBeUndefined();
    expect(core.habits.match("git.force_push", "release/feat/x").allow).toBeUndefined();
    expect(core.habits.match("git.push", "feat/login").allow).toBeUndefined();
    expect(core.habits.match("slack.post", "#eng").matching).toEqual([]);
  });

  test("a veto (always_ask) wins over any matching allow habit", () => {
    const core = new HelmCore();
    core.habits.upsert({ actionKey: "slack.post", targetPattern: "#eng", contextSummary: "Post in #eng", stance: "allow" });
    expect(core.habits.match("slack.post", "#eng").veto).toBeUndefined();
    const veto = core.habits.veto({ actionKey: "slack.*", targetPattern: "*", contextSummary: "Always ask before Slack posts" });
    const m = core.habits.match("slack.post", "#eng");
    expect(m.veto?.id).toBe(veto.id);
    expect(m.allow).toBeDefined();
    expect(m.matching).toHaveLength(2);
  });

  test("relevant() surfaces vetoes first within the action namespace", () => {
    const core = new HelmCore();
    core.habits.upsert({ actionKey: "email.send", targetPattern: "*@acme.com", contextSummary: "Email Acme", stance: "allow" });
    core.habits.veto({ actionKey: "email.send", targetPattern: "*@bigcorp.com", contextSummary: "Ask before emailing BigCorp" });
    core.habits.upsert({ actionKey: "slack.post", targetPattern: "#eng", contextSummary: "Post in #eng", stance: "allow" });
    const rel = core.habits.relevant("email.send");
    expect(rel.map((h) => h.stance)).toEqual(["always_ask", "allow"]);
  });
});

describe("habit evidence and promotion", () => {
  test("high_external promotes after 3 consistent approvals on a narrow pattern", () => {
    const core = new HelmCore();
    const ev = { actionKey: "slack.post", targetPattern: "#eng", contextSummary: "Post status updates in #eng", impactTier: "high_external" as const, explicitRule: false };
    approve(core, "slack.post", "#eng");
    expect(core.habits.recordEvidence(ev)).toMatchObject({ promoted: false, approvals: 1 });
    approve(core, "slack.post", "#eng");
    expect(core.habits.recordEvidence(ev)).toMatchObject({ promoted: false, approvals: 2 });
    expect(core.habits.list()).toEqual([]);
    approve(core, "slack.post", "#eng");
    const r = core.habits.recordEvidence(ev);
    expect(r).toMatchObject({ promoted: true, approvals: 3 });
    expect(r.habit).toMatchObject({ stance: "allow", actionKey: "slack.post", targetPattern: "#eng", evidenceCount: 3 });
    expect(r.habit?.evidenceRefs).toHaveLength(3);
    expect(r.habit?.lastConfirmedAt).toBeDefined();
  });

  test("repetition never learns an unscoped * target", () => {
    const core = new HelmCore();
    for (let i = 0; i < 6; i++) approve(core, "slack.post", `#c${i}`);
    expect(core.habits.recordEvidence({ actionKey: "slack.post", targetPattern: "*", contextSummary: "", impactTier: "high_external", explicitRule: false }).promoted).toBe(false);
  });

  test("a refusal resets the consistent-approval count", () => {
    const core = new HelmCore();
    approve(core, "email.send", "bob@acme.com");
    approve(core, "email.send", "bob@acme.com");
    core.authzAudit.record({ toolName: "x", actionKey: "email.send", target: "bob@acme.com", impactTier: "high_external", verdict: "deny", source: "owner_veto", reason: "no" });
    approve(core, "email.send", "bob@acme.com");
    expect(core.authzAudit.consistentApprovals("email.send", "bob@acme.com").count).toBe(1);
  });

  test("high_destructive needs 5 approvals and never covers protected targets", () => {
    const core = new HelmCore();
    const ev = { actionKey: "git.force_push", targetPattern: "feat/*", contextSummary: "Force-push feature branches", impactTier: "high_destructive" as const, explicitRule: false };
    for (let i = 0; i < 4; i++) approve(core, "git.force_push", `feat/b${i}`);
    expect(core.habits.recordEvidence(ev)).toMatchObject({ promoted: false, approvals: 4 });
    approve(core, "git.force_push", "feat/b4");
    expect(core.habits.recordEvidence(ev)).toMatchObject({ promoted: true, approvals: 5 });

    for (let i = 0; i < 6; i++) approve(core, "git.force_push", "main");
    const main = core.habits.recordEvidence({ ...ev, targetPattern: "main" });
    expect(main.promoted).toBe(false);
    expect(main.why).toMatch(/protected/);
    // Even an explicit standing rule cannot make a destructive habit cover main.
    expect(core.habits.recordEvidence({ ...ev, targetPattern: "*", explicitRule: true }).promoted).toBe(false);
  });

  test("financial actions never promote by repetition, only by an explicit standing rule", () => {
    const core = new HelmCore();
    for (let i = 0; i < 10; i++) approve(core, "stripe.payment", "acct_123");
    const ev = { actionKey: "stripe.payment", targetPattern: "acct_123", contextSummary: "Pay vendor", impactTier: "high_destructive" as const, explicitRule: false };
    expect(core.habits.recordEvidence(ev)).toMatchObject({ promoted: false });
    expect(core.habits.recordEvidence({ ...ev, actionKey: "vendor.invoice_pay", impactTier: "high_external", riskClass: "payments_auth_secrets" }).promoted).toBe(false);
    expect(core.habits.recordEvidence({ ...ev, explicitRule: true })).toMatchObject({ promoted: true, habit: { stance: "allow" } });
  });

  test("explicit standing rule promotes immediately on a narrow scope", () => {
    const core = new HelmCore();
    const r = core.habits.recordEvidence({ actionKey: "git.force_push", targetPattern: "feat/*", contextSummary: "No need to ask before force-pushing feature branches", impactTier: "high_destructive", explicitRule: true });
    expect(r).toMatchObject({ promoted: true, habit: { stance: "allow", targetPattern: "feat/*" } });
    expect(core.habits.match("git.force_push", "main").allow).toBeUndefined();
  });

  test("instant veto: one refusal flips an allow habit to always_ask, and approvals alone never flip it back", () => {
    const core = new HelmCore();
    const allow = core.habits.upsert({ actionKey: "slack.post", targetPattern: "#eng", contextSummary: "Post in #eng", stance: "allow" });
    const vetoed = core.habits.veto({ actionKey: "slack.post", targetPattern: "#eng", contextSummary: "Always ask before posting in #eng" });
    expect(vetoed.id).toBe(allow.id);
    expect(vetoed.stance).toBe("always_ask");
    expect(core.habits.match("slack.post", "#eng").veto?.id).toBe(allow.id);
    for (let i = 0; i < 5; i++) approve(core, "slack.post", "#eng");
    const r = core.habits.recordEvidence({ actionKey: "slack.post", targetPattern: "#eng", contextSummary: "", impactTier: "high_external", explicitRule: false });
    expect(r.promoted).toBe(false);
    expect(core.habits.get(allow.id)?.stance).toBe("always_ask");
    expect(core.habits.recordEvidence({ actionKey: "slack.post", targetPattern: "#eng", contextSummary: "", impactTier: "high_external", explicitRule: true }).habit?.stance).toBe("allow");
  });
});

describe("habit store CRUD, events, replication and RPC", () => {
  test("setStance / delete emit events and replicate across pods; the audit log stays local", () => {
    const a = new HelmCore();
    const b = new HelmCore();
    const events: HelmStreamEvent[] = [];
    b.subscribe((e) => events.push(e));
    const h = a.habits.upsert({ actionKey: "email.send", targetPattern: "*@acme.com", contextSummary: "Email Acme", stance: "allow" });
    approve(a, "email.send", "bob@acme.com");
    syncPair(a, b);
    expect(b.habits.get(h.id)?.stance).toBe("allow");
    expect(b.authzAudit.list()).toEqual([]);
    expect(events.some((e) => e.type === "habit.updated" && e.habit.id === h.id)).toBe(true);
    a.habits.setStance(h.id, "always_ask");
    syncPair(a, b);
    expect(b.habits.get(h.id)?.stance).toBe("always_ask");
    a.habits.delete(h.id);
    syncPair(a, b);
    expect(b.habits.get(h.id)).toBeUndefined();
    expect(events.some((e) => e.type === "habit.deleted" && e.habitId === h.id)).toBe(true);
    expect(replicatedSnapshot(a).user_habits).toEqual(replicatedSnapshot(b).user_habits);
  });

  test("habits.* and authz.verdicts.list RPCs", async () => {
    const core = new HelmCore();
    const handlers = createRpcHandlers(core);
    const call = (method: string, params: unknown) => dispatchRpc(handlers, { id: 1, method, params } as never, {});
    const up = (await call("habits.upsert", { actionKey: "Git.Force_Push", targetPattern: "feat/*", contextSummary: "Feature branches", stance: "allow" })) as { result: { habit: { id: string; actionKey: string } } };
    expect(up.result.habit.actionKey).toBe("git.force_push");
    const id = up.result.habit.id;
    expect(((await call("habits.list", {})) as { result: { habits: unknown[] } }).result.habits).toHaveLength(1);
    expect(((await call("habits.setStance", { id, stance: "always_ask" })) as { result: { habit: { stance: string } } }).result.habit.stance).toBe("always_ask");
    approve(core, "git.force_push", "feat/x");
    expect(((await call("authz.verdicts.list", {})) as { result: { verdicts: unknown[] } }).result.verdicts).toHaveLength(1);
    expect(((await call("habits.delete", { id })) as { result: { ok: boolean } }).result.ok).toBe(true);
    expect(core.habits.list()).toEqual([]);
    const bad = (await call("habits.upsert", { actionKey: "not a key!", stance: "allow" })) as { error?: unknown };
    expect(bad.error).toBeDefined();
  });
});
