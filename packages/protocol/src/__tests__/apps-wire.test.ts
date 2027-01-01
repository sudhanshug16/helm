import { describe, expect, test } from "bun:test";
import {
  HubAppDetailWireSchema,
  HubAppPartRecallSchema,
  HubAppRecalledErrorSchema,
  HubAppReleaseWireSchema,
  HubAppsCatalogueWireSchema,
  HubRecalledAppSchema,
  createBlankApp,
  inferHubAppPartRecallKind,
} from "../index";

describe("Hub app recall wire schemas", () => {
  test("infers recalled part kind from canonical id prefixes", () => {
    expect(inferHubAppPartRecallKind("pg_orders01")).toBe("page");
    expect(inferHubAppPartRecallKind("act_danger01")).toBe("action");
    expect(inferHubAppPartRecallKind("cmp_code0001")).toBe("component");
  });

  test("parses canonical whole-app and part-level recalls and rejects mismatched field names", () => {
    const tombstone = HubRecalledAppSchema.parse({
      hubAppId: "recalled-ops",
      name: "Recalled Ops",
      reason: "Broken tool",
      at: "2027-01-01T00:00:00.000Z",
    });
    expect(tombstone.hubAppId).toBe("recalled-ops");

    // Wrong field name (`appId` instead of `hubAppId`) must fail instead of being silently dropped.
    expect(
      HubRecalledAppSchema.safeParse({
        appId: "recalled-ops",
        name: "Recalled Ops",
        reason: "Broken tool",
        updatedAt: "2027-01-01T00:00:00.000Z",
      }).success,
    ).toBe(false);

    const part = HubAppPartRecallSchema.parse({
      targetId: "act_danger01",
      kind: "action",
      mode: "remove",
      reason: "Removed unsafe write",
      at: "2027-01-01T00:00:00.000Z",
    });
    expect(part.kind).toBe("action");

    // Missing `kind` must fail rather than guessing.
    expect(
      HubAppPartRecallSchema.safeParse({
        targetId: "act_danger01",
        reason: "Removed unsafe write",
        at: "2027-01-01T00:00:00.000Z",
      }).success,
    ).toBe(false);
  });

  test("parses catalogue, detail, release, and 403 recall error payloads", () => {
    const cat = HubAppsCatalogueWireSchema.parse({
      items: [],
      role: "person",
      recalls: [{ hubAppId: "bad-app", name: "Bad App", reason: "Unsafe", at: "2027-01-01T00:00:00.000Z" }],
    });
    expect(cat.recalls).toHaveLength(1);

    // Missing `recalls` array is a schema error.
    expect(HubAppsCatalogueWireSchema.safeParse({ items: [], role: "person" }).success).toBe(false);

    const err = HubAppRecalledErrorSchema.parse({
      error: "An admin turned this off: Unsafe",
      code: "app_recalled",
      recall: { hubAppId: "bad-app", name: "Bad App", reason: "Unsafe", at: "2027-01-01T00:00:00.000Z" },
    });
    expect(err.code).toBe("app_recalled");

    const detail = HubAppDetailWireSchema.parse({
      hubAppId: "orders-app",
      name: "Orders",
      about: "Track orders",
      icon: "",
      ownerName: "Admin",
      state: "live",
      recalled: false,
      stateReason: "",
      release: 1,
      audience: "everybody",
      latestCommit: "abc123",
      latestHash: "deadbeef",
      locks: [],
      recalls: [
        { targetId: "act_danger01", kind: "action", mode: "remove", reason: "Unsafe", at: "2027-01-01T00:00:00.000Z" },
      ],
      updatedAt: "2027-01-01T00:00:00.000Z",
    });
    expect(detail.recalls[0]?.kind).toBe("action");

    const rel = HubAppReleaseWireSchema.parse({
      hubAppId: "orders-app",
      name: "Orders",
      about: "Track orders",
      icon: "",
      audience: "everybody",
      state: "live",
      recalled: false,
      stateReason: "",
      release: 1,
      commit: "abc123",
      hash: "deadbeef",
      words: "First release",
      authorId: "usr_1",
      authorName: "Admin",
      approvedBy: "admin@company.test",
      at: "2027-01-01T00:00:00.000Z",
      locks: [],
      recalls: [],
      doc: createBlankApp({ name: "Orders" }),
    });
    expect(rel.release).toBe(1);
  });
});
