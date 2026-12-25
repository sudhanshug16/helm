import { afterEach, beforeEach, expect, test } from "bun:test";
import { ChromeRelay, WAKE_ALARM } from "../background/relay";

const alarms = new Map<string, unknown>();
let stored: Record<string, unknown> = {};
let sockets: FakeSocket[] = [];
const original = { chrome: (globalThis as Record<string, unknown>).chrome, WebSocket: globalThis.WebSocket };

class FakeSocket {
  static readonly OPEN = 1;
  readyState = 1;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  constructor(readonly url: string) { sockets.push(this); }
  send() {}
  close() { this.onclose?.(); }
}

beforeEach(() => {
  alarms.clear();
  stored = {};
  sockets = [];
  const area = {
    setAccessLevel: async () => {},
    get: async (key: string) => ({ [key]: stored[key] }),
    set: async (values: Record<string, unknown>) => { Object.assign(stored, values); },
  };
  Object.assign(globalThis, {
    WebSocket: FakeSocket,
    chrome: {
      storage: { local: area, session: area },
      runtime: { getManifest: () => ({ version: "1.0.0" }) },
      alarms: {
        get: async (name: string) => alarms.get(name),
        create: async (name: string, info: unknown) => { alarms.set(name, info); },
        clear: async (name: string) => alarms.delete(name),
      },
    },
  });
});
afterEach(() => { Object.assign(globalThis, original); });

const pair = (relay: ChromeRelay, token: string) =>
  relay.popup({ kind: "pair", settings: { podUrl: "ws://127.0.0.1:4242", token } });

test("an unpaired extension has no wake alarm, and drops one left by an older version", async () => {
  alarms.set(WAKE_ALARM, { periodInMinutes: 0.5 });
  await new ChromeRelay().wake();
  expect(alarms.size).toBe(0);
  expect(sockets).toHaveLength(0);
});

test("pairing arms the alarm, waking keeps it, and unpairing clears it", async () => {
  const relay = new ChromeRelay();
  await relay.wake();
  await pair(relay, "secret");
  expect(alarms.get(WAKE_ALARM)).toEqual({ periodInMinutes: 0.5 });
  expect(sockets).toHaveLength(1);
  await relay.wake();
  expect(alarms.has(WAKE_ALARM)).toBe(true);
  await pair(relay, "");
  expect(alarms.has(WAKE_ALARM)).toBe(false);
});

test("a rejected token clears the alarm until the owner pairs again", async () => {
  const relay = new ChromeRelay();
  await pair(relay, "wrong");
  sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "auth_failed", reason: "Bad token" }) });
  await Bun.sleep(5);
  expect(alarms.has(WAKE_ALARM)).toBe(false);
  await pair(relay, "right");
  expect(alarms.has(WAKE_ALARM)).toBe(true);
  await pair(relay, "");
});
