import { describe, expect, test } from "bun:test";
import { checkAddress, runStep, type Page } from "../../ardia-plugin/src/agent-actions";
import { EXTRACT, isSlack, parseWorkspaces } from "../../ardia-plugin/src/slack-parse";

const TOKEN_A = "xoxc-1111111111-2222222222-3333333333-aaaaaaaa";
const TOKEN_B = "xoxc-4444444444-5555555555-6666666666-bbbbbbbb";

describe("Connect Slack in Ardia's plugin", () => {
  test("finds every signed-in workspace, last active first", () => {
    const raw = JSON.stringify({ lastActiveTeamId: "T0BETA", teams: {
      T0ACME: { id: "T0ACME", name: "NoScrubs", domain: "noscrubs", url: "https://noscrubs.slack.com/", token: TOKEN_A, user_id: "U1" },
      T0BETA: { id: "T0BETA", name: "Beta", domain: "beta", url: "https://beta.slack.com/", token: TOKEN_B },
    } });
    expect(parseWorkspaces(raw)).toEqual([
      { teamId: "T0BETA", name: "Beta", domain: "beta", url: "https://beta.slack.com/", token: TOKEN_B },
      { teamId: "T0ACME", name: "NoScrubs", domain: "noscrubs", url: "https://noscrubs.slack.com/", token: TOKEN_A },
    ]);
  });

  test("ignores malformed, non-xoxc and duplicate workspaces", () => {
    const raw = JSON.stringify({ teams: {
      T0ACME: { id: "T0ACME", name: "NoScrubs", token: TOKEN_A },
      T0DUPE: { id: "T0ACME", name: "Duplicate", token: TOKEN_B },
      T0BOT: { id: "T0BOT", token: "xoxb-123-456-bot" },
      T0NONE: { id: "T0NONE", name: "Signed out" },
      T0SHORT: { id: "T0SHORT", token: "xoxc-1" },
      "bad id": { token: TOKEN_B },
      T0JUNK: "not an object",
    } });
    expect(parseWorkspaces(raw)).toEqual([{ teamId: "T0ACME", name: "NoScrubs", token: TOKEN_A }]);
    for (const junk of [null, undefined, "", "{", "[]", "{\"teams\":[]}", "{\"teams\":null}", "42"]) expect(parseWorkspaces(junk)).toEqual([]);
  });

  test("reads only Slack's own web app, with a plain ASCII script", () => {
    expect(isSlack("https://app.slack.com/client/T0ACME/C1")).toBe(true);
    for (const no of ["http://app.slack.com/", "https://slack.com.evil.io/", "https://app.slack.com.evil.io/", undefined]) expect(isSlack(no)).toBe(false);
    expect(/^[\x00-\x7f]*$/.test(EXTRACT)).toBe(true);
    expect(EXTRACT).toContain('localStorage.getItem("localConfig_v2")');
  });
});

describe("agents in Ardia's tabs", () => {
  const own = ["http://helm.localhost:4242"];

  test("only ordinary web pages, without credentials, and never Helm's own", () => {
    for (const ok of ["https://example.com/a", "http://localhost:3000/"]) expect(() => checkAddress(ok, own)).not.toThrow();
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "chrome://settings", "https://user:pw@example.com", "about:blank", ""]) {
      expect(() => checkAddress(bad, own)).toThrow("Only ordinary web pages");
    }
    for (const helm of ["http://helm.localhost:4242/app/", "http://127.0.0.1:4242/"]) expect(() => checkAddress(helm, own)).toThrow("Helm's own pages");
  });

  test("a step refuses such an address before the page goes there, also through its history", async () => {
    const sent: string[] = [];
    const page: Page = {
      cdp: async (method) => {
        sent.push(method);
        return method === "Page.getNavigationHistory" ? { currentIndex: 1, entries: [{ id: 7, url: "file:///etc/passwd" }, { id: 8, url: "https://example.com/" }] } : {};
      },
      undo: async () => ({}), picture: async () => undefined, pause: async () => {}, now: () => 0, allowed: (url) => checkAddress(url, own),
    };
    await expect(runStep({ kind: "navigate", url: "file:///etc/passwd" }, page)).rejects.toThrow("Only ordinary web pages");
    await expect(runStep({ kind: "go_back" }, page)).rejects.toThrow("Only ordinary web pages");
    expect(sent).toEqual(["Page.getNavigationHistory"]);
    await runStep({ kind: "navigate", url: "https://example.com/" }, page);
    expect(sent.at(-1)).toBe("Page.navigate");
  });

  test("answering a dialog when none is open says so", async () => {
    const page: Page = {
      cdp: async () => { throw new Error("No dialog is showing"); },
      undo: async () => ({}), picture: async () => undefined, pause: async () => {}, now: () => 0, allowed: () => {},
    };
    await expect(runStep({ kind: "dialog", accept: false }, page)).rejects.toThrow("No JavaScript dialog is open on this tab");
  });
});
