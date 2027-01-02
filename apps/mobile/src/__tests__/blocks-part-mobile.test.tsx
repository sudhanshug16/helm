import { afterEach, describe, expect, test } from "bun:test";
import {
  canonicalAppDoc,
  createBlankApp,
  type ActionId,
  type AppId,
  type ComponentId,
  type PageId,
  type QueryId,
} from "@helm/protocol";
import { openScreen } from "./helpers/screen";
import { resetNative } from "./helpers/native-mocks";
import type { MobileAppHost } from "../components/apps/types";

const { NativeBlocksView } = await import("../components/chat/UiPart");
const { AppPageRenderer } = await import("../components/apps/AppPageRenderer");

let screen: Awaited<ReturnType<typeof openScreen>> | undefined;
const settle = () => new Promise((r) => setTimeout(r, 20));

afterEach(async () => {
  await screen?.close();
  screen = undefined;
  resetNative();
});

describe("Mobile NativeBlocksView filters and actions", () => {
  test("selects filter option, types query, applies filters to onParamsChange, and invokes onAction", async () => {
    const applied: Record<string, unknown>[] = [];
    const actions: { action: string; payload?: Record<string, unknown> }[] = [];

    screen = await openScreen(
      <NativeBlocksView
        spec={{
          title: "Facilities Dispatch Board",
          blocks: [
            {
              type: "header",
              title: "Facilities Dispatch Board",
              subtitle: "Live queue",
              actions: [{ id: "sync", label: "Sync now", action: "refresh_queue" }],
            },
            {
              type: "filters",
              fields: [
                { name: "q", label: "Search", type: "text", placeholder: "Order…" },
                {
                  name: "days",
                  label: "Window",
                  type: "select",
                  options: [
                    { label: "Last 7 days", value: "7" },
                    { label: "Last 30 days", value: "30" },
                  ],
                },
              ],
              values: { days: "30" },
            },
            { type: "metrics", items: [{ label: "Open orders", value: 4 }] },
          ],
        }}
        params={{ days: "30" }}
        onAction={(action, payload) => actions.push({ action, payload })}
        onParamsChange={(next) => applied.push(next)}
      />,
    );
    await settle();

    const pressByText = (label: string) => {
      const target = [...document.querySelectorAll<HTMLElement & { press?: () => void }>('[data-view="Pressable"]')]
        .find((el) => el.textContent?.trim() === label);
      expect(target).toBeDefined();
      target!.press?.();
    };

    const searchInput = screen.labelled("Search")[0]!;
    searchInput.type?.("boiler");
    await settle();

    pressByText("Last 7 days");
    await settle();

    pressByText("Apply");
    await settle();

    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({ q: "boiler", days: "7" });

    pressByText("Sync now");
    await settle();
    expect(actions).toEqual([{ action: "refresh_queue", payload: undefined }]);
  });

  test("BlocksPart on mobile replaces undeclared legacy buttons once with Ask Helm notice and runs declared doc.actions", async () => {
    const appId = "app_mobblk0001" as AppId;
    const pageId = "pg_mobblk0001" as PageId;
    const qid = "qry_mobblk0001" as QueryId;
    const cid = "cmp_mobblk0001" as ComponentId;
    const declaredId = "act_sync001" as ActionId;

    const doc = createBlankApp({ id: appId, homePageId: pageId, name: "Mobile Blocks" });
    doc.connections = { ops: { name: "Ops", template: "ops", why: "Ops" } };
    doc.queries[qid] = { kind: "script", pageId, automationId: "mob-blocks", code: "export async function render(){ return { title: 'x', blocks: [] }; }" };
    doc.actions = {
      [declaredId]: {
        label: "Sync now",
        connection: "ops",
        tool: "sync_queue",
        input: {},
        confirm: { title: "Sync?" },
      },
    };
    doc.components[cid] = { type: "blocks", title: "Mobile Blocks", query: qid };
    doc.pages[pageId]!.components.push(cid);

    const ran: { actionKey: string; actionId?: string }[] = [];
    const fixed: { prompt?: string }[] = [];

    const host: MobileAppHost = {
      appId,
      doc: canonicalAppDoc(doc),
      isCompanyApp: false,
      loading: false,
      offline: false,
      entry: { pageId, params: {}, state: {} },
      params: {},
      pageData: {
        appId,
        pageId,
        docHash: "h1",
        fetchedAt: "2026-04-10T10:00:00.000Z",
        offline: false,
        connections: [{ slot: "ops", name: "Ops", why: "Ops", state: "matched", boundConnectionId: "ops", candidates: [] }],
        warnings: [],
        sources: {
          [qid]: {
            queryId: qid,
            status: "ok",
            data: {
              title: "Mobile Blocks",
              blocks: [
                {
                  type: "header",
                  title: "Mobile Blocks",
                  actions: [
                    { id: "sync", label: "Sync now", action: declaredId },
                    { id: "old", label: "Legacy Action", action: "old_on_action" },
                  ],
                },
              ],
            },
          },
        },
      },
      inputs: () => undefined,
      setInputs: () => {},
      setPage: () => {},
      setSort: () => {},
      resolve: () => ({ kind: "disabled", reason: "none" }),
      follow: () => {},
      selected: () => [],
      toggleSelected: () => {},
      clearSelected: () => {},
      runAction: (t) => ran.push({ actionKey: t.actionKey, actionId: t.actionId }),
      refresh: () => {},
      reset: () => {},
      retrySource: () => {},
      fixWithHelm: (c) => fixed.push(c),
      tellOwner: () => {},
      bindSlot: async () => {},
      loadRecordHistory: async () => [],
      loadRecordComments: async () => [],
      lookupRecords: async () => [],
    };

    screen = await openScreen(<AppPageRenderer host={host} />);
    await settle();

    const fullText = document.body.textContent ?? "";
    expect(fullText).toContain("The buttons of this page need to be set up again");
    expect(fullText).not.toContain("Legacy Action");

    const pressByText = (label: string) => {
      const target = [...document.querySelectorAll<HTMLElement & { press?: () => void }>('[data-view="Pressable"]')]
        .find((el) => el.textContent?.trim() === label);
      expect(target).toBeDefined();
      target!.press?.();
    };

    pressByText("Ask Helm to do it");
    await settle();
    expect(fixed).toHaveLength(1);
    expect(fixed[0]!.prompt).toContain("onAction");

    pressByText("Sync now");
    await settle();
    expect(ran).toEqual([{ actionKey: declaredId, actionId: declaredId }]);
  });
});
