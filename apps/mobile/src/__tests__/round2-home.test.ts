import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import "./helpers/native-mocks";
import { runFixture, secretFixture, threadFixture } from "./helpers/fixtures";
import { HelmStreamStore, type StreamPod } from "../lib/stream-store";

function fakePod(handlers: Record<string, (params?: unknown) => unknown>): StreamPod {
  return {
    onEvent: () => () => undefined,
    subscribe: () => () => undefined,
    getSnapshot: () => ({
      state: "online",
      url: "https://helm.example",
      revision: 1,
      streaming: true,
    }),
    rpc: async (method: string, params?: unknown) => {
      const fn = handlers[method];
      if (!fn) throw new Error(`Unexpected rpc: ${method}`);
      return fn(params) as never;
    },
    callSystem: async (method: string, params?: unknown) => {
      const fn = handlers[method];
      return (fn ? fn(params) : {}) as never;
    },
  };
}

describe("Round 2: Chats badge, canceled fetch suppression, Settings & Computers wording", () => {
  test("needsYouThreads counts chats waiting for the person (waiting_input + pendingSecrets, deduplicated per thread)", async () => {
    const t1 = threadFixture({ unreadCount: 1 });
    const t2 = threadFixture({ unreadCount: 1 });
    const waitingRun = runFixture({ threadId: t1.id, status: "waiting_input" });
    const runningRun = runFixture({ threadId: t2.id, status: "running" });
    const secretOnSameThread = secretFixture({ threadId: t1.id });
    const secretOnOtherThread = secretFixture({ threadId: t2.id });

    const store = new HelmStreamStore(
      fakePod({
        "secrets.requests.list": () => ({ items: [secretOnSameThread, secretOnOtherThread] }),
        "runs.list": () => ({ items: [waitingRun, runningRun] }),
        "threads.list": () => ({ items: [t1, t2] }),
      }),
      10_000,
    );

    await store.refreshSummary();
    expect(store.getSnapshot().badges).toEqual({
      unreadThreads: 2,
      needsYouThreads: 2,
      activeRuns: 2,
    });

    // Resolving secret on t2 leaves only t1 waiting for an answer.
    store.handle({
      type: "secret_request.resolved",
      request: { ...secretOnOtherThread, status: "submitted" },
    });
    expect(store.getSnapshot().badges.needsYouThreads).toBe(1);

    // Resolving secret on t1 while waiting_input run is still active keeps needsYouThreads at 1.
    store.handle({
      type: "secret_request.resolved",
      request: { ...secretOnSameThread, status: "submitted" },
    });
    expect(store.getSnapshot().badges.needsYouThreads).toBe(1);

    // Completing t1's run drops needsYouThreads to 0 while unreadThreads stays 2 (tab shows dot only).
    store.handle({
      type: "run.updated",
      run: { ...waitingRun, status: "completed" },
    });
    expect(store.getSnapshot().badges.needsYouThreads).toBe(0);
    expect(store.getSnapshot().badges.unreadThreads).toBe(2);
  });

  test("aborted Pod request canceled errors never surface in threadsError", async () => {
    const store = new HelmStreamStore(
      fakePod({
        "threads.list": () => {
          throw new Error("Pod request canceled");
        },
      }),
      10_000,
    );
    await store.refreshThreads("active");
    expect(store.getSnapshot().threadsError).toBeUndefined();
  });

  test("Settings uses plain words in requested order without jargon or duplicate version/uptime", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "app", "settings.tsx"), "utf8");
    const order = [
      'title="Look"',
      'title="Voice"',
      'title="Computers"',
      'title="Files"',
      'title="Memory"',
      'title="Skills"',
      'title="Company"',
      'title="This phone"',
    ];
    let last = -1;
    for (const marker of order) {
      const idx = src.indexOf(marker);
      expect({ marker, idx }).not.toEqual({ marker, idx: -1 });
      expect(idx).toBeGreaterThan(last);
      last = idx;
    }
    expect(src).toContain("Read my text messages");
    expect(src).toContain("Share phone notifications");
    expect(src).toContain("Control other apps");
    expect(src).toContain("Ask for permission");
    expect(src).not.toContain("SMS bridge");
    expect(src).not.toContain("Notification forwarding");
    expect(src).not.toContain("Needs Android permission");
    expect(src).not.toContain("min uptime");
  });

  test("Computers uses one unified list, merged phones from @helm/protocol, and no top-level Company or Health sections", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "app", "pods.tsx"), "utf8");
    expect(src).toContain("mergePhoneDevices");
    expect(src).toContain("Cloud computer");
    expect(src).toContain("Always on");
    expect(src).toContain('"In use"');
    expect(src).not.toContain('title="Other computers"');
    expect(src).not.toContain('title="Your computers"');
    expect(src).not.toContain('<Section\n              title="Company"');
    expect(src).not.toContain('title="Company"');
    expect(src).not.toContain('<Section\n              title="Health"');
    expect(src).toContain('title="Health"'); // inside computer details Sheet
  });

  test("Tabs layout shows question count when >0, dot only for unread, and safe-area inset + 6 px", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "app", "(tabs)", "_layout.tsx"), "utf8");
    expect(src).toContain("useNeedsYouCount");
    expect(src).toContain("insets.bottom + 6");
    expect(src).toContain("showUnreadDot");
  });
});
