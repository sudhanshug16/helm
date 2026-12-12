import { describe, expect, test } from "bun:test";
import { AppDocSchema } from "@helm/protocol";
import { PageRunner } from "../views/studio/runner";
import { rebindStudioConnection } from "../views/studio/starters";
import template from "../views/studio/templates/orientations.app.json";
import { fakeStudio } from "./helpers/studio-fake";

const roster = "cmp_roster";
const rollCall = "pg_rollcall";
const sessionId = 4101;

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

async function liveRoster() {
  const fake = fakeStudio();
  const doc = { ...rebindStudioConnection(AppDocSchema.parse(template), "ops-db"), revision: 7 };
  const newer = { ...rebindStudioConnection(doc, "other-db"), revision: 8 };
  fake.seed(doc, { publish: true });
  const view = { published: doc };
  const runner = new PageRunner({
    api: fake.api, mode: "live", docFor: (id) => id === doc.id ? view.published : undefined,
  }, { appId: doc.id, pageId: rollCall, params: { sessionId } });
  await runner.load();
  const select = () => {
    runner.toggleRow(roster, 51002);
    runner.toggleRow(roster, 51001);
    runner.requestAction(roster);
    expect(runner.getSnapshot().confirm).toMatchObject({ revision: 7, ids: [51002, 51001] });
  };
  const actions = () => fake.calls.filter((c) => c.method === "studio.live.action");
  return { doc, fake, newer, view, runner, select, actions };
}

describe("Studio Live publication and confirmation", () => {
  test("clicking Starts reverses the visible default sort on every click and resets paging", async () => {
    const { doc, fake, runner } = await liveRoster();
    await runner.follow({ kind: "page", pageId: doc.homePageId });
    runner.setPage("qry_sessions", 2);
    for (const dir of ["desc", "asc", "desc", "asc"] as const) {
      runner.toggleSort("qry_sessions", "starts_at");
      const state = runner.current.state;
      const override = state.sorts?.qry_sessions;
      if (dir === "asc") expect(override).toBeUndefined();
      else expect(override).toEqual({ field: "starts_at", dir });
      expect(state.pages?.qry_sessions).toBe(1);
      expect(fake.calls.at(-1)).toMatchObject({ method: "studio.live.page", input: { state } });
    }
  });

  test("a republish in another window cannot pair the new server's rows with the old layout", async () => {
    const { fake, newer, runner, select, actions } = await liveRoster();
    select();
    fake.seed(newer, { publish: true });
    await runner.load();
    expect(runner.getSnapshot().error).toContain("Reopen");
    expect(runner.getSnapshot().confirm).toBeUndefined();
    expect(runner.current.run).toBeUndefined();
    expect(runner.current.selection).toEqual({});
    runner.toggleAll(roster);
    runner.requestAction(roster);
    await runner.confirmAction();
    expect(actions()).toHaveLength(0);
  });

  test("a document replaced after confirmation opens cannot inherit that confirmation", async () => {
    const { view, newer, runner, select, actions } = await liveRoster();
    select();
    view.published = newer;
    await runner.confirmAction();
    expect(actions()).toHaveLength(0);
    expect(runner.getSnapshot().error).toContain("Reopen");
    expect(runner.current.selection).toEqual({});
  });

  test("if the server republishes after the last read, the original revision is sent once and rejected", async () => {
    const { fake, newer, runner, select, actions } = await liveRoster();
    select();
    fake.seed(newer, { publish: true });
    await runner.confirmAction();
    await runner.confirmAction();
    expect(actions()).toHaveLength(1);
    expect(actions()[0]?.input).toMatchObject({ revision: 7, params: { sessionId }, selectedIds: [51002, 51001] });
    expect(fake.toolCalls).toHaveLength(0);
    expect(runner.getSnapshot().error).toContain("Reopen");
    expect(runner.current.run).toBeUndefined();
    expect(runner.current.selection).toEqual({});
  });

  test("a selection change or a pending reload cancels confirmation", async () => {
    const { runner, select, actions } = await liveRoster();
    select();
    runner.toggleRow(roster, 51001);
    await runner.confirmAction();
    runner.requestAction(roster);
    expect(runner.getSnapshot().confirm?.ids).toEqual([51002]);
    const pending = runner.load();
    runner.requestAction(roster);
    await runner.confirmAction();
    await pending;
    await runner.confirmAction();
    expect(actions()).toHaveLength(0);
    expect(runner.current.selection[roster]).toEqual([51002]);
  });

  test("a late response for another session on the same page cannot replace the current roster", async () => {
    const { doc, fake, runner, select } = await liveRoster();
    select();
    const hold = gate();
    const page = fake.api.livePage;
    fake.api.livePage = async (input) => {
      if (input.params?.sessionId === sessionId) await hold.wait;
      return page(input);
    };
    const slow = runner.load();
    await runner.follow({ kind: "page", pageId: rollCall, params: { sessionId: { const: 4102 } } }, {});
    hold.release();
    await slow;
    expect(runner.current).toMatchObject({ appId: doc.id, pageId: rollCall, run: { params: { sessionId: 4102 } }, selection: {} });
    expect(runner.getSnapshot().confirm).toBeUndefined();
    expect(runner.getSnapshot().loading).toBe(false);
  });

  test("double clicks submit only the exact confirmed scrubber IDs, even with a slow write", async () => {
    const { fake, runner, select, actions } = await liveRoster();
    const hold = gate();
    const action = fake.api.liveAction;
    fake.api.liveAction = async (input) => { await hold.wait; return action(input); };
    select();
    const first = runner.confirmAction();
    runner.toggleAll(roster);
    runner.requestAction(roster);
    await runner.confirmAction();
    hold.release();
    await first;
    await runner.confirmAction();
    expect(actions()).toHaveLength(1);
    expect(fake.toolCalls).toEqual([{
      connection: "ops-db", tool: "scrubber_orientation_sessions_mark_applicant_attended",
      args: { id: sessionId, scrubber_ids: [51002, 51001] },
    }]);
    expect(runner.current.selection[roster]).toEqual([]);
  });

  test("a late write cannot report success on a different session or reload it", async () => {
    const { fake, runner, select } = await liveRoster();
    select();
    const hold = gate();
    const action = fake.api.liveAction;
    fake.api.liveAction = async (input) => { await hold.wait; return action(input); };
    const pending = runner.confirmAction();
    await runner.follow({ kind: "page", pageId: rollCall, params: { sessionId: { const: 4102 } } }, {});
    hold.release();
    await pending;
    expect(runner.current.run?.params.sessionId).toBe(4102);
    expect(runner.getSnapshot().acting).toBe(false);
    expect(runner.getSnapshot().notice).toBeUndefined();
    expect(fake.methods().filter((m) => m === "studio.live.page")).toHaveLength(2);
  });
});
