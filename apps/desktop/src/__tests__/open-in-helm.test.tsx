import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown, openInHelm } from "../components/ui";
import { externalAppUrl } from "../lib/web-app-routing";

const g = globalThis as unknown as { window?: Record<string, unknown> };
const origWindow = g.window;
let opened: unknown[][] = [];

beforeEach(() => {
  opened = [];
  g.window = { open: (...args: unknown[]) => { opened.push(args); } };
});
afterEach(() => { g.window = origWindow; });
/** Every link opens on its own: the page it leads to can't reach back into Helm's. */
const alone = (url: string) => [url, "_blank", "noopener,noreferrer"];

describe("openInHelm link routing", () => {
  test("opens web addresses in a new tab, and slack:// links as their web page", async () => {
    await openInHelm("https://github.com/noscrubs-dev/noscrubs/pull/5224");
    await openInHelm("slack://channel?team=T01DZ9UR2KW&id=C08DJ4LQFYp");
    expect(opened).toEqual([alone("https://github.com/noscrubs-dev/noscrubs/pull/5224"), alone("https://app.slack.com/client/T01DZ9UR2KW/C08DJ4LQFYp")]);
  });

  test("allows custom desktop-app protocols (t3-thread://, t3://, zoommtg://, mailto:) while blocking dangerous schemes", async () => {
    expect(externalAppUrl("t3-thread://v2/env-1/mcp:abc")).toEqual({ scheme: "t3-thread", url: "t3-thread://v2/env-1/mcp:abc" });
    expect(externalAppUrl("t3://threads/abc")).toEqual({ scheme: "t3", url: "t3://threads/abc" });
    expect(externalAppUrl("zoommtg://zoom.us/join?confno=123")).toEqual({ scheme: "zoommtg", url: "zoommtg://zoom.us/join?confno=123" });
    expect(externalAppUrl("mailto:team@example.com")).toEqual({ scheme: "mailto", url: "mailto:team@example.com" });

    // Web, Slack, Helm, local-file and code-execution schemes are never handed to externalAppUrl.
    for (const bad of [
      "https://example.com", "http://127.0.0.1:4242", "slack://channel?id=C1", "helm://chat/thread/1",
      "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "smb://host/share", "chrome-extension://abc",
    ]) {
      expect(externalAppUrl(bad)).toBeUndefined();
    }

    await openInHelm("t3-thread://v2/env-1/mcp:abc");
    expect(opened).toEqual([alone("t3-thread://v2/env-1/mcp:abc")]);

    // Markdown keeps t3-thread:// and slack:// links clickable instead of stripping them.
    const html = renderToStaticMarkup(<Markdown content="Open [T-451](t3-thread://v2/env-1/mcp:abc) or [Slack](slack://channel?team=T1&id=C1)" />);
    expect(html).toContain('href="t3-thread://v2/env-1/mcp:abc"');
    expect(html).toContain('href="slack://channel?team=T1&amp;id=C1"');
  });

  test("rejects non-web schemes and URLs with embedded credentials", async () => {
    await expect(openInHelm("javascript:alert(1)")).rejects.toThrow();
    await expect(openInHelm("file:///etc/passwd")).rejects.toThrow();
    await expect(openInHelm("https://user:pass@example.com/")).rejects.toThrow();
    expect(opened).toEqual([]);
  });
});
