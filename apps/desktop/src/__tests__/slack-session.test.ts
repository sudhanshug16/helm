import { describe, expect, test } from "bun:test";
import {
  isSlackUrl, mergeSlackWorkspaces, parseSlackLocalConfig, parseSlackPageExtract, SLACK_EXTRACT_SCRIPT,
  SlackSessionChangeDetector, slackSessionFingerprint, validSlackCookie,
} from "../../electron/slack-session";
import { setSlackAutoSync, slackAutoSyncEnabled, startSlackSessionSync, syncSlackSession } from "../lib/slack-session";
import type { DesktopSlackSession } from "../lib/desktop-bridge";

const TOKEN_A = "xoxc-1111111111-2222222222-3333333333-aaaaaaaa";
const TOKEN_B = "xoxc-4444444444-5555555555-6666666666-bbbbbbbb";
const COOKIE = "xoxd-AbC%2FdEf%2BgHi%3D%3D";

const localConfig = (teams: Record<string, unknown>, lastActiveTeamId?: string) => JSON.stringify({ teams, ...(lastActiveTeamId ? { lastActiveTeamId } : {}) });

describe("parseSlackLocalConfig", () => {
  test("extracts every signed-in workspace, last active first", () => {
    const raw = localConfig({
      T0ACME: { id: "T0ACME", name: "NoScrubs", domain: "noscrubs", url: "https://noscrubs.slack.com/", token: TOKEN_A, user_id: "U1" },
      T0BETA: { id: "T0BETA", name: "Beta", domain: "beta", url: "https://beta.slack.com/", token: TOKEN_B },
    }, "T0BETA");
    expect(parseSlackLocalConfig(raw)).toEqual([
      { teamId: "T0BETA", name: "Beta", domain: "beta", url: "https://beta.slack.com/", token: TOKEN_B },
      { teamId: "T0ACME", name: "NoScrubs", domain: "noscrubs", url: "https://noscrubs.slack.com/", token: TOKEN_A },
    ]);
  });

  test("ignores malformed, non-xoxc and duplicate entries", () => {
    const raw = localConfig({
      T0ACME: { id: "T0ACME", name: "NoScrubs", token: TOKEN_A },
      T0DUPE: { id: "T0ACME", name: "Duplicate", token: TOKEN_B },
      T0BOT: { id: "T0BOT", token: "xoxb-123-456-bot" },
      T0NONE: { id: "T0NONE", name: "Signed out" },
      T0SHORT: { id: "T0SHORT", token: "xoxc-1" },
      "bad id": { token: TOKEN_B },
      T0JUNK: "not an object",
    });
    expect(parseSlackLocalConfig(raw)).toEqual([{ teamId: "T0ACME", name: "NoScrubs", token: TOKEN_A }]);
    for (const junk of [null, undefined, "", "{", "[]", "{\"teams\":[]}", "{\"teams\":null}", "42"]) expect(parseSlackLocalConfig(junk)).toEqual([]);
  });

  test("page extract merges localConfig_v2 with the legacy boot_data token", () => {
    const raw = JSON.stringify({
      localConfig: localConfig({ T0ACME: { id: "T0ACME", name: "NoScrubs", token: TOKEN_A } }),
      boot: { team_id: "T0BETA", team_name: "Beta", team_domain: "beta", team_url: "https://beta.slack.com/", api_token: TOKEN_B },
    });
    expect(parseSlackPageExtract(raw).map((w) => w.teamId)).toEqual(["T0ACME", "T0BETA"]);
    expect(parseSlackPageExtract(JSON.stringify({ localConfig: null, boot: { team_id: "T0ACME", api_token: TOKEN_B } }))).toEqual([{ teamId: "T0ACME", token: TOKEN_B }]);
    expect(parseSlackPageExtract(null)).toEqual([]);
    expect(parseSlackPageExtract("garbage")).toEqual([]);
    expect(mergeSlackWorkspaces([{ teamId: "T1", token: TOKEN_A }], [{ teamId: "T1", token: TOKEN_B }, { teamId: "T2", token: TOKEN_B }]))
      .toEqual([{ teamId: "T1", token: TOKEN_A }, { teamId: "T2", token: TOKEN_B }]);
  });

  test("the injected page script is ASCII and reads localStorage", () => {
    expect(/^[\x00-\x7f]*$/.test(SLACK_EXTRACT_SCRIPT)).toBe(true);
    expect(SLACK_EXTRACT_SCRIPT).toContain('localStorage.getItem("localConfig_v2")');
  });
});

describe("Slack session detection helpers", () => {
  test("Slack URLs and d cookies", () => {
    expect(isSlackUrl("https://app.slack.com/client/T0ACME/C1")).toBe(true);
    expect(isSlackUrl("https://noscrubs.slack.com/archives/C1")).toBe(true);
    expect(isSlackUrl("http://app.slack.com/")).toBe(false);
    expect(isSlackUrl("https://slack.com.evil.io/")).toBe(false);
    expect(isSlackUrl(undefined)).toBe(false);
    expect(validSlackCookie(COOKIE)).toBe(COOKIE);
    expect(validSlackCookie("abc")).toBeUndefined();
    expect(validSlackCookie(undefined)).toBeUndefined();
  });

  test("fingerprint changes on new login, added workspace or rotated token, not on reordering", () => {
    const a: DesktopSlackSession = { cookieD: COOKIE, workspaces: [{ teamId: "T0ACME", token: TOKEN_A }, { teamId: "T0BETA", token: TOKEN_B }] };
    const reordered: DesktopSlackSession = { ...a, workspaces: [...a.workspaces].reverse() };
    expect(slackSessionFingerprint(a)).toBe(slackSessionFingerprint(reordered));
    expect(slackSessionFingerprint(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(slackSessionFingerprint(a)).not.toContain("xoxc");

    const detector = new SlackSessionChangeDetector();
    expect(detector.changed(a)).toBe(true);
    expect(detector.changed(reordered)).toBe(false);
    expect(detector.changed({ ...a, cookieD: "xoxd-NewLogin%2Fxyz123" })).toBe(true);
    expect(detector.changed({ ...a, cookieD: "xoxd-NewLogin%2Fxyz123", workspaces: [{ teamId: "T0ACME", token: TOKEN_B }] })).toBe(true);
  });
});

describe("renderer auto-sync", () => {
  const session: DesktopSlackSession = { cookieD: COOKIE, workspaces: [{ teamId: "T0ACME", name: "NoScrubs", domain: "noscrubs", token: TOKEN_A }] };

  test("syncSlackSession forwards credentials to slack.session.sync only", async () => {
    const calls: [string, unknown][] = [];
    const callSystem = (async (method: string, params: unknown) => {
      calls.push([method, params]);
      return { ok: true, workspaces: [{ teamId: "T0ACME", name: "NoScrubs" }], updatedAt: "2026-12-15T00:00:00.000Z" };
    }) as never;
    const out = await syncSlackSession(callSystem, session);
    expect(out.workspaces[0]!.name).toBe("NoScrubs");
    expect(calls).toEqual([["slack.session.sync", {
      cookieD: COOKIE, source: "browser", workspaces: [{ teamId: "T0ACME", token: TOKEN_A, name: "NoScrubs", domain: "noscrubs" }],
    }]]);
  });

  test("startSlackSessionSync syncs on start and on change events, and stops cleanly", async () => {
    const synced: unknown[] = [];
    let listener: ((s: DesktopSlackSession) => void) | undefined;
    const bridge = {
      browser: {
        extractSlackSession: async () => session,
        onSlackSession: (fn: (s: DesktopSlackSession) => void) => { listener = fn; return () => { listener = undefined; }; },
      },
    } as never;
    const callSystem = (async (_m: string, params: unknown) => {
      synced.push(params);
      return { ok: true, workspaces: [], updatedAt: "x" };
    }) as never;
    const stop = startSlackSessionSync(bridge, () => callSystem);
    await new Promise((r) => setTimeout(r, 0));
    expect(synced.length).toBe(1);
    listener!({ ...session, cookieD: "xoxd-Rotated%2Fabc123" });
    await new Promise((r) => setTimeout(r, 0));
    expect(synced.length).toBe(2);
    stop();
    expect(listener).toBeUndefined();
  });

  test("Disconnect turns background auto-sync off until a manual sync", async () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const items = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
      getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value); }, removeItem: (key: string) => { items.delete(key); },
    } });
    try {
      setSlackAutoSync(false);
      expect(slackAutoSyncEnabled()).toBe(false);
      let calls = 0;
      const bridge = { browser: { extractSlackSession: async () => session } } as never;
      startSlackSessionSync(bridge, () => (async () => { calls++; return {}; }) as never);
      await new Promise((r) => setTimeout(r, 0));
      expect(calls).toBe(0);
      setSlackAutoSync(true);
      expect(slackAutoSyncEnabled()).toBe(true);
    } finally {
      if (saved) Object.defineProperty(globalThis, "localStorage", saved);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
});
