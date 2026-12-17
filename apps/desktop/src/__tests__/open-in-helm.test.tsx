import { afterEach, describe, expect, test } from "bun:test";
import { openInHelm } from "../components/ui";
import { useHelmStore } from "../store/useHelmStore";

const g = globalThis as unknown as { window?: Record<string, unknown> };
const origWindow = g.window;

afterEach(() => {
  g.window = origWindow;
  useHelmStore.setState({ webApps: [], nativeBrowser: undefined, section: "agents", activeAppId: undefined, activeBrowserTabId: undefined });
});

describe("openInHelm link routing", () => {
  test("delegates HTTP(S) and slack:// links to desktop bridge.browser.openUrl (never externalUrl)", async () => {
    const openedInHelm: Array<{ url: string; opts?: { background?: boolean } }> = [];
    const openedExternal: string[] = [];
    g.window = {
      helmDesktop: {
        externalUrl: async (url: string) => { openedExternal.push(url); },
        browser: {
          openUrl: async (url: string, opts?: { background?: boolean }) => { openedInHelm.push({ url, opts }); },
        },
      },
    };

    await openInHelm("https://noscrubsgroup.slack.com/archives/C08DJ4LQFYp/p1796697804905079");
    await openInHelm("https://github.com/noscrubs-dev/noscrubs/pull/5224", { background: true });
    await openInHelm("slack://channel?team=T01DZ9UR2KW&id=C08DJ4LQFYp");

    expect(openedExternal).toEqual([]);
    expect(openedInHelm).toEqual([
      { url: "https://noscrubsgroup.slack.com/archives/C08DJ4LQFYp/p1796697804905079", opts: {} },
      { url: "https://github.com/noscrubs-dev/noscrubs/pull/5224", opts: { background: true } },
      { url: "slack://channel?team=T01DZ9UR2KW&id=C08DJ4LQFYp", opts: {} },
    ]);
  });

  test("falls back to Web App urlPatterns matching or Helm built-in Browser when preload lacks openUrl", async () => {
    const openedTabs: Array<Record<string, unknown>> = [];
    const openedExternal: string[] = [];
    const browserApi = {
      openTab: async (input: Record<string, unknown>) => {
        openedTabs.push(input);
        const tab = { tabId: openedTabs.length, url: String(input.url ?? ""), title: "", active: true, appId: input.appId as string | undefined };
        return { tab, tabs: [tab] };
      },
      updateTab: async () => ({ tab: { tabId: 1, url: "", title: "", active: true }, tabs: [] }),
    };
    g.window = {
      helmDesktop: {
        externalUrl: async (url: string) => { openedExternal.push(url); },
        browser: browserApi,
      },
    };
    useHelmStore.setState({
      nativeBrowser: browserApi as never,
      webApps: [{
        id: "app_slack",
        name: "Slack",
        url: "https://app.slack.com/client/T01DZ9UR2KW",
        urlPatterns: ["^https://noscrubsgroup\\.slack\\.com.*"],
        order: 0,
        createdAt: "2026-12-17T00:00:00.000Z",
      }],
    });

    await openInHelm("https://noscrubsgroup.slack.com/archives/C08DJ4LQFYp/p179");
    expect(openedExternal).toEqual([]);
    expect(openedTabs[0]).toMatchObject({
      appId: "app_slack",
      url: "https://noscrubsgroup.slack.com/archives/C08DJ4LQFYp/p179",
      activate: true,
    });
    expect(useHelmStore.getState().activeAppId).toBe("app_slack");

    await openInHelm("https://github.com/noscrubs-dev/noscrubs/pull/5224");
    expect(openedExternal).toEqual([]);
    expect(openedTabs[1]).toMatchObject({
      url: "https://github.com/noscrubs-dev/noscrubs/pull/5224",
      activate: true,
    });
    expect(useHelmStore.getState().section).toBe("browser");
  });

  test("rejects non-web schemes and URLs with embedded credentials", async () => {
    g.window = { helmDesktop: { externalUrl: async () => {}, browser: { openUrl: async () => {} } } };
    await expect(openInHelm("javascript:alert(1)")).rejects.toThrow();
    await expect(openInHelm("https://user:pass@example.com/")).rejects.toThrow();
  });
});
