import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AndroidCommand, newId, helmAgentTemplate } from "@helm/protocol";
import { podRoutes } from "../../../../apps/mobile/src/lib/pod-address";
import { cleanupDirs, OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

let t: TestDaemon;

beforeAll(async () => {
  t = await startDaemon({ script: [{ text: "noted" }] });
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

describe("Android ingress + command pickup (apps/mobile contract)", () => {
  const device = (path: string, init: RequestInit = {}) =>
    fetch(`${t.url}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, "X-Helm-Scope": "owner", ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers as Record<string, string>) },
    });

  const enqueue = async (command: Record<string, unknown>) => {
    const { status, output } = await t.rpc("tools.call", { name: "android_command", arguments: { command } });
    expect(status).toBe("ok");
    return output as Pick<AndroidCommand, "commandId">;
  };

  test("a notification and an SMS start the triggers that wait for them, once by Idempotency-Key, and nothing else", async () => {
    const { item: trigger } = await t.rpc("triggers.save", { name: "Dana writes", say: "Tell me", when: { kind: "event", topic: "android.notification", about: ["com.Slack"] } });
    const notif = { type: "notification_received", notificationKey: "0|com.slack|1", packageName: "com.Slack", appName: "Slack", title: "Dana", text: "Can you review?", canInlineReply: true, postedAt: new Date().toISOString() };
    expect((await fetch(`${t.url}${podRoutes.androidEvents}`, { method: "POST", body: JSON.stringify(notif) })).status).toBe(401);
    const r1 = await device(podRoutes.androidEvents, { method: "POST", body: JSON.stringify(notif), headers: { "Idempotency-Key": "evt-1" } });
    expect(r1.status).toBe(202);
    const { runIds } = (await r1.json()) as any;
    expect(runIds).toHaveLength(1);
    const r2 = await device("/api/events/android", { method: "POST", body: JSON.stringify(notif), headers: { "Idempotency-Key": "evt-1" } });
    expect(await r2.json()).toEqual({ ok: true, runIds: [] });
    const sms = { type: "sms_received", from: "+15550001111", body: "Your code is 1234", receivedAt: new Date().toISOString() };
    // No trigger waits for it: nothing is stored.
    const r3 = await device("/api/events/android", { method: "POST", body: JSON.stringify(sms), headers: { "Idempotency-Key": "evt-2" } });
    expect([r3.status, await r3.json()]).toEqual([202, { ok: true, runIds: [] }]);
    const said = t.daemon.core.threads.transcript(trigger.threadId).filter((m) => m.authorType !== "agent");
    expect(said.map((m) => [m.authorType, m.authorName, m.content])).toEqual([["team_member", "Slack", "[android notification com.Slack] Dana — Can you review?"]]);
    expect((await device("/api/events/android", { method: "POST", body: JSON.stringify({ type: "bogus" }) })).status).toBe(400);
  });

  test("command queue: 204 when empty, one AndroidCommand per pickup, results acknowledged", async () => {
    expect((await device("/api/events/android/commands")).status).toBe(204);
    const { commandId } = await enqueue({ type: "sms_send", to: "+15551234567", body: "On my way" });
    const r = await device(podRoutes.androidCommands);
    expect(r.status).toBe(200);
    const cmd = AndroidCommand.parse(await r.json());
    expect(cmd).toMatchObject({ type: "sms_send", commandId, to: "+15551234567" });
    expect((await device("/api/events/android/commands")).status).toBe(204);

    const result = { type: "command_result", commandId: cmd.commandId, ok: true };
    const ack = await device("/api/events/android", { method: "POST", body: JSON.stringify(result), headers: { "Idempotency-Key": `${cmd.commandId}:command_result` } });
    expect(ack.status).toBe(200);
    expect(((await ack.json()) as any).record).toMatchObject({ command: { commandId }, status: "succeeded" });

    // Accessibility snapshot reports attach to the command.
    const snap = await enqueue({ type: "accessibility_snapshot" });
    const picked = AndroidCommand.parse(await (await device("/api/events/android/commands")).json());
    expect(picked.commandId).toBe(snap.commandId);
    await device("/api/events/android", { method: "POST", body: JSON.stringify({ type: "accessibility_snapshot", commandId: picked.commandId, packageName: "com.example", tree: "{}" }) });
    const done = await device("/api/events/android", { method: "POST", body: JSON.stringify({ type: "command_result", commandId: picked.commandId, ok: true }) });
    expect(((await done.json()) as any).record.snapshot).toEqual({ packageName: "com.example", tree: "{}" });

    // Unknown command results are accepted as 409 (the device treats them as delivered).
    const unknown = await device("/api/events/android", { method: "POST", body: JSON.stringify({ type: "command_result", commandId: newId("command"), ok: false }) });
    expect(unknown.status).toBe(409);
  });

  test("an agent's SMS command is queued without a Helm approval pause (the device still confirms with the owner)", async () => {
    t.daemon.core.upsertRole({ role: { ...HELM_ROLE } });
    const inv = await t.rpc("tools.call", { name: "android_command", arguments: { command: { type: "sms_send", to: "+15559990000", body: "hi" } }, asRole: "helm" });
    expect(inv.status).toBe("ok");
    expect(inv.output).toMatchObject({ status: "pending" });
  });
});
