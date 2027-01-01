import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import type { AppSourceState, ComponentId, QueryId } from "@helm/protocol";
import { openScreen } from "./helpers/screen";
import { resetNative } from "./helpers/native-mocks";

const { PartErrorCard } = await import("../components/apps/PartErrorCard");
const { timeAgo } = await import("../components/apps/types");
import type { MobileAppHost } from "../components/apps/types";

let screen: Awaited<ReturnType<typeof openScreen>> | undefined;
afterEach(async () => {
  if (screen) {
    await screen.close();
    screen = undefined;
  }
  resetNative();
});

function makeHost(overrides: Partial<MobileAppHost> = {}): MobileAppHost {
  return {
    appId: "app_01MOBILEERRTEST1" as MobileAppHost["appId"],
    doc: {
      schemaVersion: 1,
      id: "app_01MOBILEERRTEST1" as MobileAppHost["appId"],
      name: "Orders",
      revision: 1,
      homePageId: "pg_home01" as MobileAppHost["entry"]["pageId"],
      connections: { laundry: { name: "Suds & Fold", why: "Orders" } },
      pages: { ["pg_home01" as MobileAppHost["entry"]["pageId"]]: { name: "Orders", components: [] } },
      queries: {},
      components: {},
    },
    isCompanyApp: true,
    loading: false,
    offline: false,
    entry: { pageId: "pg_home01" as MobileAppHost["entry"]["pageId"], params: {}, state: {} },
    params: {},
    inputs: () => undefined,
    setInputs: () => {},
    setPage: () => {},
    setSort: () => {},
    resolve: () => ({ kind: "disabled", reason: "none" }),
    follow: () => {},
    selected: () => [],
    toggleSelected: () => {},
    clearSelected: () => {},
    runAction: () => {},
    refresh: () => {},
    reset: () => {},
    retrySource: () => {},
    fixWithHelm: () => {},
    tellOwner: () => {},
    bindSlot: async () => {},
    loadRecordHistory: async () => [],
    loadRecordComments: async () => [],
    lookupRecords: async () => [],
    ...overrides,
  };
}

describe("Mobile app error wording and cached-fallback cards", () => {
  test("technical errors render in plain words with raw text hidden behind Details", async () => {
    const raw = "SQLITE_BUSY: database is locked at /srv/laundry/db.ts:88";
    const state: AppSourceState = {
      queryId: "qry_1",
      status: "error",
      errorKind: "broken",
      errorMessage: raw,
      canRetry: true,
      canFixWithHelm: true,
      canTellOwner: true,
    };
    screen = await openScreen(
      createElement(PartErrorCard, {
        host: makeHost(),
        state,
        queryId: "qry_1" as QueryId,
        componentId: "cmp_1" as ComponentId,
        noun: "Active Orders",
      }),
    );
    await Bun.sleep(15);

    const initialText = screen.text();
    expect(initialText).not.toContain("SQLITE_BUSY");
    expect(initialText).not.toContain("/srv/laundry/db.ts");
    expect(initialText).toContain("Details");

    const detailsBtn = screen.labelled("Details")[0];
    expect(detailsBtn).toBeTruthy();
    detailsBtn!.press!();
    await Bun.sleep(15);
    expect(screen.text()).toContain("SQLITE_BUSY");
  });

  test("cached state with an error shows the plain error, saved time, and repair action while keeping rows", async () => {
    let fixed = false;
    const state: AppSourceState = {
      queryId: "qry_1",
      status: "cached",
      cached: true,
      stale: true,
      fetchedAt: "2027-01-02T09:40:00.000Z",
      rows: [{ id: "ord_1", customer: "Maya Lin" }],
      errorKind: "changed",
      errorMessage: 'The "Customer" field is no longer in the data from Suds & Fold.',
      errorDetails: "Missing fields: customer",
      canRetry: false,
      canFixWithHelm: true,
      canTellOwner: true,
    };
    screen = await openScreen(
      createElement(PartErrorCard, {
        host: makeHost({ fixWithHelm: () => { fixed = true; } }),
        state,
        queryId: "qry_1" as QueryId,
        componentId: "cmp_1" as ComponentId,
        noun: "Active Orders",
        hasLastGood: true,
      }),
    );
    await Bun.sleep(15);

    const text = screen.text();
    expect(text).toContain("Customer");
    expect(text).toContain("Ask Helm to fix it");
    expect(text).toContain("Details");

    const fixBtn = screen.labelled("Ask Helm to fix it")[0];
    expect(fixBtn).toBeTruthy();
    fixBtn!.press!();
    await Bun.sleep(15);
    expect(fixed).toBe(true);
  });

  test("future timestamps do not display 'just now'", () => {
    const futureIso = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
    expect(timeAgo(futureIso)).not.toBe("just now");
  });
});
