import { afterEach, describe, expect, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { resetNative } from "./helpers/native-mocks";

const { NativeBlocksView } = await import("../components/chat/UiPart");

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
});
