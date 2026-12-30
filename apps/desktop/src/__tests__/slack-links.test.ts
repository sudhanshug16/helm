import { expect, test } from "bun:test";
import { convertSlackDeepLink } from "../lib/web-app-routing";

test("converts slack:// deep links into navigable app.slack.com URLs", () => {
  expect(convertSlackDeepLink("slack://channel?team=T123&id=C456")).toBe("https://app.slack.com/client/T123/C456");
  expect(convertSlackDeepLink("slack://channel?team=T123&id=C456&message=1700000000.123456")).toBe("https://app.slack.com/archives/C456/p1700000000123456");
  expect(convertSlackDeepLink("slack://channel?team=T123&id=C456&message=1700000000.123456&thread_ts=1700000000.000100"))
    .toBe("https://app.slack.com/archives/C456/p1700000000123456?thread_ts=1700000000.000100&cid=C456");
  expect(convertSlackDeepLink("slack://user?team=T123&id=U789")).toBe("https://app.slack.com/client/T123/U789");
  expect(convertSlackDeepLink("slack://open?team=T123")).toBe("https://app.slack.com/client/T123");
  expect(convertSlackDeepLink("https://example.com/")).toBeUndefined();
});
