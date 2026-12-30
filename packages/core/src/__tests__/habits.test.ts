import { describe, expect, test } from "bun:test";
import type { HelmStreamEvent } from "@helm/protocol";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { replicatedSnapshot, syncPair } from "./helpers";

describe("contextual habits", () => {
  test("a plain habit without id is always a new row (never overwrites another contextual habit)", () => {
    const core = new HelmCore();
    const a = core.habits.upsert({ contextSummary: "Always open PRs without merging and include test output" });
    const b = core.habits.upsert({ contextSummary: "Ask me in chat before posting to #general on Slack" });
    expect(a.id).not.toBe(b.id);
    // Older versions read a habit with these values as plain text.
    expect(core.db.all("SELECT DISTINCT action_key, target_pattern, stance FROM user_habits")).toEqual([{ action_key: "context", target_pattern: "*", stance: "allow" }]);
    expect(core.habits.list().map((h) => h.contextSummary)).toEqual([
      "Always open PRs without merging and include test output",
      "Ask me in chat before posting to #general on Slack",
    ]);
  });

  test("upsert with id edits that habit in place; delete removes it", () => {
    const core = new HelmCore();
    const h = core.habits.upsert({ contextSummary: "Use pnpm" });
    const other = core.habits.upsert({ contextSummary: "Keep Slack replies short" });
    const edited = core.habits.upsert({ id: h.id, contextSummary: "Use bun, never pnpm" });
    expect(edited.id).toBe(h.id);
    expect(core.habits.get(h.id)?.contextSummary).toBe("Use bun, never pnpm");
    expect(core.habits.get(other.id)?.contextSummary).toBe("Keep Slack replies short");
    expect(core.habits.list()).toHaveLength(2);
    core.habits.delete(h.id);
    expect(core.habits.list().map((x) => x.id)).toEqual([other.id]);
    expect(() => core.habits.upsert({ id: h.id, contextSummary: "gone" })).toThrow();
  });

  test("habit changes bump memoryRev so harness sessions re-send the volatile prompt", () => {
    const core = new HelmCore();
    const rev = core.memory.memoryRev;
    const h = core.habits.upsert({ contextSummary: "Prefer concise answers" });
    expect(core.memory.memoryRev).toBeGreaterThan(rev);
    const rev2 = core.memory.memoryRev;
    core.habits.delete(h.id);
    expect(core.memory.memoryRev).toBeGreaterThan(rev2);
  });
});

describe("habit store events, replication and RPC", () => {
  test("upsert / delete emit events and replicate across pods (bumping the remote memoryRev)", () => {
    const a = new HelmCore();
    const b = new HelmCore();
    const events: HelmStreamEvent[] = [];
    b.subscribe((e) => events.push(e));
    const h = a.habits.upsert({ contextSummary: "Email Acme from my work account" });
    const rev = b.memory.memoryRev;
    syncPair(a, b);
    expect(b.habits.get(h.id)?.contextSummary).toBe("Email Acme from my work account");
    expect(b.memory.memoryRev).toBeGreaterThan(rev);
    expect(events.some((e) => e.type === "habit.updated" && e.habit.id === h.id)).toBe(true);
    a.habits.upsert({ id: h.id, contextSummary: "Email Acme from my personal account" });
    syncPair(a, b);
    expect(b.habits.get(h.id)).toMatchObject({ contextSummary: "Email Acme from my personal account" });
    a.habits.delete(h.id);
    syncPair(a, b);
    expect(b.habits.get(h.id)).toBeUndefined();
    expect(events.some((e) => e.type === "habit.deleted" && e.habitId === h.id)).toBe(true);
    expect(replicatedSnapshot(a).user_habits).toEqual(replicatedSnapshot(b).user_habits);
  });

  test("habits.* RPCs", async () => {
    const core = new HelmCore();
    const handlers = createRpcHandlers(core);
    const call = (method: string, params: unknown) => dispatchRpc(handlers, { id: 1, method, params } as never, {});
    const up = (await call("habits.upsert", { contextSummary: "Always include test output in PRs" })) as { result: { habit: { id: string } } };
    const id = up.result.habit.id;
    await call("habits.upsert", { contextSummary: "Check with me before merging" });
    expect(((await call("habits.list", {})) as { result: { habits: unknown[] } }).result.habits).toHaveLength(2);
    const edited = (await call("habits.upsert", { id, contextSummary: "Always include test output and screenshots in PRs" })) as { result: { habit: { id: string; contextSummary: string } } };
    expect(edited.result.habit).toMatchObject({ id, contextSummary: "Always include test output and screenshots in PRs" });
    expect(((await call("habits.delete", { id })) as { result: { ok: boolean } }).result.ok).toBe(true);
    expect(core.habits.list()).toHaveLength(1);
    const bad = (await call("habits.upsert", { contextSummary: "   " })) as { error?: unknown };
    expect(bad.error).toBeDefined();
  });
});
