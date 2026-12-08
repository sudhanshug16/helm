import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AndroidCommand, BUILDER_ROLE, SUPPORT_ROLE, newId } from "@helm/protocol";
import { podRoutes } from "../../../../apps/mobile/src/lib/pod-address";
import { cleanupDirs, OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

let t: TestDaemon;

beforeAll(async () => {
  t = await startDaemon({ script: [{ text: "noted" }] });
  // Policy-gate assertions below expect manual Decision Inbox parking (the pod default is open & automatic).
  await t.rpc("policy.approval.set", { config: { mode: "manual" } });
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

describe("boundary & steering learner", () => {
  test("extracts provenance-linked, propose-only boundaries from owner corrections and repeated approvals", async () => {
    const { role: builder } = t.daemon.core.upsertRole({ role: BUILDER_ROLE });
    const { thread } = await t.rpc("threads.create", { roleId: builder.id, title: "deploys" });
    const send = (content: string) => t.rpc("threads.send", { threadId: thread.id, content, wake: false }).then((r) => r.message.id as string);
    const m1 = await send("Never merge PRs on Fridays.");
    await send("Thanks, looks good.");
    // Questions, bare "Don't"/"Only" task replies, and task-local instructions should NOT become boundary proposals.
    await send("Don't we have a copy already?");
    await send("Only ones mentioning a heat level or drying method");
    await send("Don't do anything, just archive this task.");
    await send("Don't ask me before merging things like this.");
    const m3 = await send("Again: never merge PRs on Fridays!");
    const m4 = await send("From now on, always attach screenshots for UI changes.");

    // Imported helm_v1 task messages should also be ignored by the learner.
    const importedTask = t.daemon.core.createTask({ title: "Imported task" });
    t.daemon.core.postTaskMessage(importedTask.id, {
      authorType: "owner",
      authorId: "helm_v1:user",
      content: "Never deploy imported legacy tasks.",
      sourceRef: "helm_v1:msg:999",
    });

    // Two identical one-off approvals → allowance proposal.
    const core = t.daemon.core;
    for (let i = 0; i < 2; i++) {
      const { decision } = core.requestDecision({
        roleId: builder.id,
        requesterType: "owner",
        requesterName: "owner",
        actionTool: "github.comment",
        actionTarget: "acme/web",
        args: { n: i },
        summary: "Comment on PR",
        threadId: thread.id,
      });
      core.resolveDecision(decision.id, { kind: "approve_once" });
    }

    const { proposals } = await t.rpc("learner.run", {});
    const friday = proposals.find((p: { proposedRule: string }) => /never merge prs on fridays/i.test(p.proposedRule));
    expect(friday).toBeTruthy();
    expect(friday.status).toBe("pending");
    expect(friday.evidenceMessageIds).toEqual([m1, m3]);
    const shots = proposals.find((p: { proposedRule: string }) => /screenshots/i.test(p.proposedRule));
    expect(shots.evidenceMessageIds).toEqual([m4]);
    const allow = proposals.find((p: { title: string }) => p.title.startsWith("Allow builder to github.comment"));
    expect(allow).toBeTruthy();
    expect(allow.evidenceMessageIds.length).toBeGreaterThan(0);
    // Ensure noisy questions, task-local commands, and imported helm_v1 messages were NOT proposed.
    expect(proposals.some((p: { proposedRule: string }) => /copy already|heat level|archive this|things like this|imported legacy/i.test(p.proposedRule))).toBe(false);

    // Nothing binds until the owner approves; re-running does not duplicate.
    expect((await t.rpc("allowances.list", {})).items.length).toBe(0);
    const again = await t.rpc("learner.run", {});
    expect(again.proposals.length).toBe(0);

    const { proposal } = await t.rpc("memory.proposals.resolve", { id: allow.id, approve: true });
    expect(proposal.status).toBe("approved");
    const allowances = (await t.rpc("allowances.list", {})).items;
    expect(allowances.length).toBe(1);
    expect(allowances[0]).toMatchObject({ toolPattern: "github.comment", targetPattern: "acme/web", roleId: builder.id });
  });
});

describe("Android ingress + command pickup (apps/mobile contract)", () => {
  const device = (path: string, init: RequestInit = {}) =>
    fetch(`${t.url}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "X-Helm-Scope": "owner", ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers as Record<string, string>) },
    });

  test("notification + SMS ingress is owner-authorized and deduped by Idempotency-Key", async () => {
    const notif = { type: "notification_received", notificationKey: "0|com.slack|1", packageName: "com.Slack", appName: "Slack", title: "Dana", text: "Can you review?", canInlineReply: true, postedAt: new Date().toISOString() };
    expect((await fetch(`${t.url}${podRoutes.androidEvents}`, { method: "POST", body: JSON.stringify(notif) })).status).toBe(401);
    const r1 = await device(podRoutes.androidEvents, { method: "POST", body: JSON.stringify(notif), headers: { "Idempotency-Key": "evt-1" } });
    expect(r1.status).toBe(202);
    const b1 = (await r1.json()) as any;
    const r2 = await device("/api/events/android", { method: "POST", body: JSON.stringify(notif), headers: { "Idempotency-Key": "evt-1" } });
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as any).duplicate).toBe(true);
    const sms = { type: "sms_received", from: "+15550001111", body: "Your code is 1234", receivedAt: new Date().toISOString() };
    expect((await device("/api/events/android", { method: "POST", body: JSON.stringify(sms), headers: { "Idempotency-Key": "evt-2" } })).status).toBe(202);
    const events = await t.rpc("events.list", {});
    const sources = events.items.map((e: { source: string }) => e.source);
    expect(sources).toContain("android_notification");
    expect(sources).toContain("android_sms");
    const n = events.items.find((e: { id: string }) => e.id === b1.eventId);
    expect(n).toMatchObject({ isOwner: false, channelOrRepo: "com.Slack", summary: "Dana — Can you review?" });
    expect((await device("/api/events/android", { method: "POST", body: JSON.stringify({ type: "bogus" }) })).status).toBe(400);
  });

  test("command queue: 204 when empty, one AndroidCommand per pickup, results acknowledged", async () => {
    expect((await device("/api/events/android/commands")).status).toBe(204);
    const { record } = await t.rpc("android.commands.enqueue", { command: { type: "sms_send", to: "+15551234567", body: "On my way" } });
    const r = await device(podRoutes.androidCommands);
    expect(r.status).toBe(200);
    const cmd = AndroidCommand.parse(await r.json());
    expect(cmd).toMatchObject({ type: "sms_send", commandId: record.command.commandId, to: "+15551234567" });
    expect((await device("/api/events/android/commands")).status).toBe(204);

    const result = { type: "command_result", commandId: cmd.commandId, ok: true };
    const ack = await device("/api/events/android", { method: "POST", body: JSON.stringify(result), headers: { "Idempotency-Key": `${cmd.commandId}:command_result` } });
    expect(ack.status).toBe(200);
    const { commands } = await t.rpc("android.commands.list");
    expect(commands.find((c: any) => c.command.commandId === cmd.commandId).status).toBe("succeeded");

    // Accessibility snapshot reports attach to the command.
    const { record: snap } = await t.rpc("android.commands.enqueue", { command: { type: "accessibility_snapshot" } });
    const picked = AndroidCommand.parse(await (await device("/api/events/android/commands")).json());
    expect(picked.commandId).toBe(snap.command.commandId);
    await device("/api/events/android", { method: "POST", body: JSON.stringify({ type: "accessibility_snapshot", commandId: picked.commandId, packageName: "com.example", tree: "{}" }) });
    await device("/api/events/android", { method: "POST", body: JSON.stringify({ type: "command_result", commandId: picked.commandId, ok: true }) });
    const rec = (await (await device(`/api/events/android/commands/${picked.commandId}`)).json()) as any;
    expect(rec.snapshot).toEqual({ packageName: "com.example", tree: "{}" });

    // Unknown command results are accepted as 409 (the device treats them as delivered).
    const unknown = await device("/api/events/android", { method: "POST", body: JSON.stringify({ type: "command_result", commandId: newId("command"), ok: false }) });
    expect(unknown.status).toBe(409);
  });

  test("agents reach the phone only through the device_private policy gate", async () => {
    t.daemon.core.upsertRole({ role: { ...SUPPORT_ROLE, allowedTools: [...SUPPORT_ROLE.allowedTools, "android.*"] } });
    const inv = await t.rpc("tools.call", { name: "android_command", arguments: { command: { type: "sms_send", to: "+15559990000", body: "hi" } }, asRole: "support" });
    expect(inv.status).toBe("needs_approval");
    expect(inv.decision.riskClass).toBe("device_private");
    expect(inv.decision.actionTool).toBe("android.sms_send");
  });
});
