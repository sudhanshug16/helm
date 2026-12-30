import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, nowIso, PodBrowserTab, type ThreadId, type ThreadMessage, type WebApp } from "@helm/protocol";
import { currentTab, formatMessageWithTabContext, parseMessageTabContext } from "../lib/browser";
import { MessageRow } from "../components/ThreadMessages";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();

const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab => PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://noscrubsgroup.slack.com/", order: 0, createdAt: nowIso() };

describe("message tab context", () => {
  test("parseMessageTabContext round-trips formatMessageWithTabContext with an app name", () => {
    const slack = tab({ tabId: 7, title: "Slack | #ops — weekly", url: "https://app.slack.com/client/T1/C2", appId: "app_1" });
    const parsed = parseMessageTabContext(formatMessageWithTabContext("Summarize this channel\n\nand list owners", slack, { name: "Slack" }));
    expect(parsed).toEqual({
      tabRef: { tabId: 7, label: "Slack", url: "https://app.slack.com/client/T1/C2", appName: "Slack" },
      body: "Summarize this channel\n\nand list owners",
    });
  });

  test("parseMessageTabContext round-trips without an app name, labelling with the title", () => {
    const parsed = parseMessageTabContext(formatMessageWithTabContext("Check it", tab({ tabId: 3, title: "Admin — Users", url: "https://admin.example.com/u" })));
    expect(parsed).toEqual({ tabRef: { tabId: 3, label: "Admin — Users", url: "https://admin.example.com/u" }, body: "Check it" });
  });

  test("plain messages (and look-alikes not at the start) are untouched", () => {
    expect(parseMessageTabContext("hello")).toEqual({ body: "hello" });
    const quoted = "See [Browser Tab #3: x — https://a.com/]\n\nbody";
    expect(parseMessageTabContext(quoted)).toEqual({ body: quoted });
    expect(parseMessageTabContext("[Browser Tab #3: x — https://a.com/] no blank line")).toEqual({ body: "[Browser Tab #3: x — https://a.com/] no blank line" });
  });

  test("MessageRow renders a tab pill and the clean body, never the raw bracketed prefix", () => {
    renderState({ browserTabs: [tab({ tabId: 7, url: "https://app.slack.com/client", appId: "app_slack" })], webApps: [slackApp] });
    const content = formatMessageWithTabContext("Summarize **this** channel", tab({ tabId: 7, title: "Slack", url: "https://app.slack.com/client" }), { name: "Slack" });
    const message: ThreadMessage = {
      id: newId("message") as ThreadMessage["id"], threadId: newId("thread") as ThreadId, authorType: "owner", authorId: "owner", authorName: "Sam",
      content, attachments: [], toolCalls: [], createdAt: nowIso(),
    };
    const html = renderToStaticMarkup(<MessageRow message={message} focused={false} />);
    expect(html).not.toContain("[Browser Tab #");
    expect(html).toContain('data-tab-ref="7"');
    expect(html).toContain(">Slack</span>");
    expect(html).toContain("app.slack.com");
    expect(html).toContain("<strong>this</strong>");
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*data-tab-ref="7"/); // the tab is open, so the chip is clickable
  });
});

describe("tab helpers", () => {
  test("currentTab follows the Web App in app mode and the active non-app tab in Browser", () => {
    const browserTabs = [tab({ tabId: 1 }), tab({ tabId: 2, pinned: true }), tab({ tabId: 3, appId: "app_slack" })];
    expect(currentTab({ section: "browser", browserTabs, activeBrowserTabId: 1 })?.tabId).toBe(1);
    expect(currentTab({ section: "browser", browserTabs, activeBrowserTabId: 3 })?.tabId).toBe(2); // app tabs never lead the Browser
    expect(currentTab({ section: "app", browserTabs, activeAppId: "app_slack" })?.tabId).toBe(3);
    expect(currentTab({ section: "board", browserTabs, activeBrowserTabId: 1 })).toBeUndefined();
  });
});
