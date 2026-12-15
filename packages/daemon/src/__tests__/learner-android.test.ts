import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AndroidCommand, newId } from "@helm/protocol";
import { SUPPORT_ROLE } from "@helm/protocol/role-fixtures";
import { podRoutes } from "../../../../apps/mobile/src/lib/pod-address";
import { cleanupDirs, OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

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

  test("sending an SMS from the phone is high-impact: without a go-ahead the agent must ask in chat", async () => {
    t.daemon.core.upsertRole({ role: { ...SUPPORT_ROLE } });
    const inv = await t.rpc("tools.call", { name: "android_command", arguments: { command: { type: "sms_send", to: "+15559990000", body: "hi" } }, asRole: "support" });
    expect(inv.status).toBe("needs_confirmation");
    expect(inv.confirmation).toMatchObject({ status: "needs_chat_confirmation", action: "android.sms_send", target: "+15559990000" });
    expect(t.daemon.core.listDecisions({}).items).toEqual([]);
  });
});
