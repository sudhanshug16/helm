import { describe, expect, test } from "bun:test";
import { setSlackAutoSync, slackAutoSyncEnabled, startSlackSessionSync, syncSlackSession } from "../lib/slack-session";
import type { DesktopSlackSession } from "../lib/desktop-bridge";

const TOKEN_A = "xoxc-1111111111-2222222222-3333333333-aaaaaaaa";
const COOKIE = "xoxd-AbC%2FdEf%2BgHi%3D%3D";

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
