import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, nowIso, parseTabContextPrefix, PodBrowserTab, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { formatMessageWithTabContext } from "../lib/browser";
import { MessageRow } from "../components/chat";
import { storeHarness } from "./helpers/store";

storeHarness();

const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab => PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });

const message = (content: string): ThreadMessage => ({
  id: newId("message") as ThreadMessage["id"], threadId: newId("thread") as ThreadId, authorType: "owner", authorId: "owner", authorName: "Sam",
  content, attachments: [], toolCalls: [], createdAt: nowIso(),
});

describe("message tab context", () => {
  test("parseTabContextPrefix round-trips formatMessageWithTabContext with an app name", () => {
    const slack = tab({ tabId: 7, title: "Slack | #ops — weekly", url: "https://app.slack.com/client/T1/C2", appId: "app_1" });
    const parsed = parseTabContextPrefix(formatMessageWithTabContext("Summarize this channel\n\nand list owners", slack, { name: "Slack" }));
    expect(parsed).toMatchObject({
      part: { kind: "context", source: "tab", tabId: 7, label: "Slack", url: "https://app.slack.com/client/T1/C2", appName: "Slack" },
      rest: "Summarize this channel\n\nand list owners",
    });
  });

  test("parseTabContextPrefix round-trips without an app name, labelling with the title", () => {
    const parsed = parseTabContextPrefix(formatMessageWithTabContext("Check it", tab({ tabId: 3, title: "Admin — Users", url: "https://admin.example.com/u" })));
    expect(parsed).toMatchObject({ part: { kind: "context", source: "tab", tabId: 3, label: "Admin — Users", url: "https://admin.example.com/u" }, rest: "Check it" });
  });

  test("plain messages (and look-alikes not at the start) are untouched", () => {
    expect(parseTabContextPrefix("hello")).toEqual({ rest: "hello" });
    const quoted = "See [Browser Tab #3: x — https://a.com/]\n\nbody";
    expect(parseTabContextPrefix(quoted)).toEqual({ rest: quoted });
    expect(parseTabContextPrefix("[Browser Tab #3: x — https://a.com/] no blank line")).toEqual({ rest: "[Browser Tab #3: x — https://a.com/] no blank line" });
  });

  test("MessageRow renders a tab pill and the clean body, never the raw bracketed prefix", () => {
    const content = formatMessageWithTabContext("Summarize **this** channel", tab({ tabId: 7, title: "Slack", url: "https://app.slack.com/client" }), { name: "Slack" });
    const html = renderToStaticMarkup(<MessageRow message={message(content)} focused={false} />);
    expect(html).not.toContain("[Browser Tab #");
    expect(html).toMatch(/data-tab-ref="7"><a href="https:\/\/app\.slack\.com\/client" target="_blank" rel="noreferrer"/); // opens the address
    expect(html).toContain(">Slack</span>");
    expect(html).toContain("app.slack.com");
    expect(html).toContain("<strong>this</strong>");
  });

  test("a tab whose address is no web page is not a link", () => {
    for (const url of ["about:blank", "javascript:alert(1)", "file:///etc/passwd"]) {
      const html = renderToStaticMarkup(<MessageRow message={message(formatMessageWithTabContext("Look", tab({ tabId: 7, title: "Odd", url })))} focused={false} />);
      expect(html).toContain('data-tab-ref="7"');
      expect(html).not.toContain("href=");
    }
  });
});
