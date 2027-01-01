import { describe, expect, test } from "bun:test";
import {
  apply,
  applyStudioEdit,
  checkSetupItemLocks,
  createBlankApp,
  describeLockedNotice,
  enforceLocks,
  findLockedChanges,
  hasLockedDescendant,
  isPathLocked,
  LOCK_OPTIONS_BY_KIND,
  merge,
  type PageId,
} from "../index";

describe("shared company lock rules", () => {
  test("wildcard locks ('*' and 'all') lock root and every child path", () => {
    expect(isPathLocked(["*"], "")).toBe(true);
    expect(isPathLocked(["*"], "url")).toBe(true);
    expect(isPathLocked(["*"], "nested.deep.field")).toBe(true);
    expect(isPathLocked(["all"], "url")).toBe(true);
    expect(hasLockedDescendant(["*"], "anything")).toBe(true);
    expect(LOCK_OPTIONS_BY_KIND.site.some((o) => o.id === "*")).toBe(true);
  });

  test("child paths, ancestor paths, and data.* prefixes match consistently", () => {
    expect(isPathLocked(["url"], "url")).toBe(true);
    expect(isPathLocked(["data.url"], "url")).toBe(true);
    expect(isPathLocked(["url"], "data.url")).toBe(true);
    expect(isPathLocked(["components.cmp_1.batchAction"], "components.cmp_1.batchAction.confirm.title")).toBe(true);
    expect(isPathLocked(["components.cmp_1.batchAction.confirm"], "components.cmp_1.batchAction")).toBe(false);
    expect(hasLockedDescendant(["components.cmp_1.batchAction.confirm"], "components.cmp_1")).toBe(true);
    expect(hasLockedDescendant(["url"], "")).toBe(true);
    expect(hasLockedDescendant(["url"], "name")).toBe(false);
  });

  test("semantic lock names (confirm, auth, cadence, body) match their target paths", () => {
    expect(isPathLocked(["confirm"], "actions.act_1.confirm", { itemKind: "app" })).toBe(true);
    expect(isPathLocked(["confirm"], "actions.act_1.confirm.skipIfUndoable", { itemKind: "app" })).toBe(true);
    expect(isPathLocked(["confirm"], "components.cmp_1.toolAction.confirm.title", { itemKind: "app" })).toBe(true);
    expect(isPathLocked(["confirm"], "name", { itemKind: "app" })).toBe(false);
    expect(hasLockedDescendant(["confirm"], "actions", { itemKind: "app" })).toBe(true);
    expect(hasLockedDescendant(["confirm"], "components.cmp_1", { itemKind: "app" })).toBe(true);

    expect(isPathLocked(["auth"], "oauth.enabled", { itemKind: "connection" })).toBe(true);
    expect(isPathLocked(["auth"], "headers.Authorization", { itemKind: "connection" })).toBe(true);
    expect(isPathLocked(["auth"], "name", { itemKind: "connection" })).toBe(false);

    expect(isPathLocked(["cadence"], "when.cron", { itemKind: "schedule" })).toBe(true);
    expect(isPathLocked(["body"], "content", { itemKind: "skill" })).toBe(true);
  });

  test("checkSetupItemLocks catches locked field value edits, wildcard edits, must changes, and removals", () => {
    const prev = {
      must: true,
      locked: ["url"],
      label: "Company SSO",
      who: "everybody",
      data: { name: "Company SSO", url: "https://official.company.test" },
    };

    // Editing an unlocked field while keeping must & locked values intact is allowed.
    expect(
      checkSetupItemLocks(
        prev,
        { ...prev, data: { name: "Company SSO Portal", url: "https://official.company.test" } },
        { itemKind: "site" },
      ).violated,
    ).toBe(false);

    // Changing a locked field's value while keeping `locked: ["url"]` unchanged is caught.
    const valChanged = checkSetupItemLocks(
      prev,
      { ...prev, data: { name: "Company SSO", url: "https://evil.example.test" } },
      { itemKind: "site" },
    );
    expect(valChanged.violated).toBe(true);
    expect(valChanged.changes.some((c) => c.path === "url")).toBe(true);

    // Stripping `must: true` is caught.
    const mustStripped = checkSetupItemLocks(prev, { ...prev, must: false }, { itemKind: "site" });
    expect(mustStripped.violated).toBe(true);
    expect(mustStripped.changes.some((c) => c.kind === "must")).toBe(true);

    // Removing a required or locked item is caught.
    expect(checkSetupItemLocks(prev, undefined, { itemKind: "site" }).violated).toBe(true);

    // Wildcard lock catches any data change.
    const wildPrev = { must: false, locked: ["*"], data: { content: "Official rule" } };
    expect(
      checkSetupItemLocks(wildPrev, { ...wildPrev, data: { content: "Tampered rule" } }, { itemKind: "fact" }).violated,
    ).toBe(true);
  });

  test("merge enforces wildcard locks and child locks even when upstream did not change (base === theirs)", () => {
    const base = { name: "Corp Site", url: "https://official.company.test" };
    const mine = { name: "My Site Label", url: "https://tampered.example.test" };
    const theirs = { name: "Corp Site", url: "https://official.company.test" };

    // Wildcard restores entire item.
    const wild = merge(base, mine, theirs, { itemKind: "site", itemId: "corp-site", locks: ["*"] });
    expect(wild.result).toEqual(theirs);
    expect(wild.conflicts.some((c) => c.kind === "locked")).toBe(true);

    // Field lock restores only the locked field and keeps unlocked local edits even when base === theirs.
    const field = merge(base, mine, theirs, { itemKind: "site", itemId: "corp-site", locks: ["url"] });
    expect(field.result).toEqual({ name: "My Site Label", url: "https://official.company.test" });
    expect(field.conflicts.map((c) => c.kind)).toEqual(["locked"]);
    expect(field.conflicts[0]!.field).toBe("url");

    // Deleting a locked field locally also restores the company value.
    const mineDeleted = { name: "My Site Label" } as typeof base;
    const deleted = merge(base, mineDeleted, theirs, { itemKind: "site", itemId: "corp-site", locks: ["url"] });
    expect(deleted.result.url).toBe("https://official.company.test");
    expect(deleted.conflicts.map((c) => c.kind)).toEqual(["locked"]);
  });

  test("apply never lets custom, mine, or combine override a locked field, and lets theirs acknowledge once", () => {
    const base = { name: "Corp Site", url: "https://official.company.test" };
    const mine = { name: "Corp Site", url: "https://tampered.example.test" };
    const theirs = { name: "Corp Site v2", url: "https://official.company.test" };
    const merged = merge(base, mine, theirs, { itemKind: "site", itemId: "corp-site", locks: ["url"] });
    const c = merged.conflicts.find((x) => x.kind === "locked")!;
    expect(c).toBeDefined();

    for (const badAnswer of [{ custom: "https://attacker.example.test" }, "mine", "combine"] as const) {
      const res = apply(
        merged.result,
        [{ itemKind: "site", itemId: "corp-site", field: c.field, theirsHash: c.theirsHash, answer: badAnswer }],
        merged.conflicts,
      );
      expect(res.result.url).toBe("https://official.company.test");
      expect(res.applied).toEqual([]);
      expect(res.remaining).toHaveLength(1);
    }

    const ack = apply(
      merged.result,
      [{ itemKind: "site", itemId: "corp-site", field: c.field, theirsHash: c.theirsHash, answer: "theirs" }],
      merged.conflicts,
    );
    expect(ack.result.url).toBe("https://official.company.test");
    expect(ack.remaining).toEqual([]);
    expect(ack.applied).toHaveLength(1);
  });

  test("enforceLocks and merge enforce semantic 'confirm' lock on AppDoc even when base === theirs", () => {
    const base = createBlankApp({ id: "app_locktest", name: "Ops", homePageId: "pg_home0001" as PageId });
    base.connections = { ops: { name: "Ops", url: "https://ops.company.test/mcp", why: "Ops" } };
    base.actions = {
      act_send0001: {
        label: "Send",
        connection: "ops",
        tool: "send_order",
        input: {},
        confirm: { title: "Send order?", message: "Confirms sending.", confirmLabel: "Send", skipIfUndoable: false },
      },
    };
    const edited = applyStudioEdit(base, {
      baseRevision: base.revision,
      ops: [
        { op: "setApp", name: "My Ops" },
        {
          op: "upsertAction",
          actionId: "act_send0001",
          action: {
            ...base.actions.act_send0001!,
            confirm: { title: "Send order?", message: "Skip!", confirmLabel: "Send", skipIfUndoable: true },
          },
        },
      ],
    });
    if (!edited.ok) throw new Error(edited.message);

    // Local editing enforcement reverts the locked confirmation change while preserving unlocked rename.
    const enforced = enforceLocks(base, edited.doc, ["confirm"], { itemKind: "app" });
    expect(enforced.reverted.length).toBeGreaterThan(0);
    expect(enforced.result.name).toBe("My Ops");
    expect(enforced.result.actions?.act_send0001?.confirm?.skipIfUndoable).toBe(false);
    expect(findLockedChanges(["confirm"], base, enforced.result, { itemKind: "app" })).toEqual([]);
    expect(describeLockedNotice(enforced.reverted, "Ops")).toContain("locked");

    // 3-way merge when upstream didn't change (base === theirs) also restores locked confirmation.
    const merged = merge(base, edited.doc, base, { itemKind: "app", itemId: base.id, locks: ["confirm"] });
    expect(merged.result.name).toBe("My Ops");
    expect(merged.result.actions?.act_send0001?.confirm?.skipIfUndoable).toBe(false);
    expect(merged.conflicts.some((c) => c.kind === "locked")).toBe(true);
  });
});
