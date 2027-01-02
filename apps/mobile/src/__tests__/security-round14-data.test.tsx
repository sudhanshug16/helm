import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { android, androidCalls, emitAndroid, platform, storage } from "./helpers/native-mocks";
import { installDom } from "./helpers/dom";
import { openSql } from "./helpers/sql";
import { messageFixture, threadFixture } from "./helpers/fixtures";
import { newId, type MessageId, type ThreadId } from "@helm/protocol";

const { ChatStore } = await import("../lib/chat-store");
const { ChatOutbox } = await import("../lib/outbox");
const { ChatSync } = await import("../lib/chat-sync");
const { PodClient } = await import("../lib/pod-client");
const { HelmStreamStore } = await import("../lib/stream-store");
const { ThreadDataCache } = await import("../lib/thread-cache");
const { AndroidBridge } = await import("../lib/android-bridge");
const { DictationController } = await import("../lib/dictation");
const { getDraft, setDraft, clearAllDrafts } = await import("../lib/drafts");
const { purgeMobileCompanyData, unsentDeleteWarning } = await import("../lib/company-data");
const { splitMarkdownIntoFeedBlocks } = await import("../components/chat/feed-blocks");
const { getThreadScrollPosition, saveThreadScrollPosition } = await import("../components/chat/feed-scroll");
const { copyText } = await import("../lib/clipboard");
const { acquireScreenSecure, resetScreenSecurityForTests } = await import("../lib/screen-security");

let dom: Awaited<ReturnType<typeof installDom>>;
// Other test files of the same run go on with the phone they found.
const [osBefore, supportedBefore] = [platform.OS, android.isSupported];
beforeAll(async () => { dom = await installDom(); });
afterAll(() => dom.restore());

beforeEach(() => {
  storage.clear();
  clearAllDrafts();
  androidCalls.length = 0;
  android.isSupported = true;
  platform.OS = "android";
  resetScreenSecurityForTests();
});

afterEach(async () => {
  await dom.unmount();
  android.isSupported = supportedBefore;
  platform.OS = osBefore;
  resetScreenSecurityForTests();
});

describe("Round 14 mobile security — full sign-out purge, unsent warning, Android clipboard/FLAG_SECURE, and zero-network join", () => {
  test("P14-F4a + F2c: full purge wipes outbox + copied files, all drafts, cached chats, memory caches, previews, and dictation", async () => {
    const sql = openSql();
    const chats = new ChatStore(sql);
    const pod = new PodClient();
    const chatSync = new ChatSync(pod, chats);
    const streamStore = new HelmStreamStore(chatSync);
    const threadCache = new ThreadDataCache(pod, chats, chatSync);
    const bridge = new AndroidBridge(pod);
    const dictation = new DictationController(pod, bridge);

    const discardedUris: string[] = [];
    const outbox = new ChatOutbox(pod, chats, {
      keep: (file) => ({ ...file, uri: `file:///outbox/${file.name}` }),
      discard: (file) => { discardedUris.push(file.uri); },
      upload: async () => ({ id: "att_1", kind: "file", name: "a.txt" }),
    });

    const thrId = newId("thread") as ThreadId;
    const msgId = newId("message") as MessageId;
    const thread = threadFixture({ id: thrId, title: "Private chat" });
    const msg = messageFixture({ id: msgId, threadId: thrId, content: "Secret message" });

    // Seed every store on the phone:
    chats.save({ threads: [thread], messages: [msg] });
    outbox.send({
      threadId: thrId,
      content: "Unsent secret",
      files: [{ uri: "file:///tmp/photo.jpg", name: "photo.jpg", mimeType: "image/jpeg" }],
    });
    setDraft(`chat.thread.${thrId}`, "Unsent draft");
    setDraft("chat.new", "New chat draft");
    streamStore.handle({ type: "thread.created", thread });
    threadCache.getSnapshot(thrId);
    saveThreadScrollPosition(thrId, { atEnd: false, offset: 420 });
    const cachedBlocks = splitMarkdownIntoFeedBlocks("Cached settled paragraph", false);
    // Huge >24 KB message must never be pinned in settledSplitCache:
    const huge = `HUGE_${"x".repeat(30_000)}`;
    expect(splitMarkdownIntoFeedBlocks(huge, false) === splitMarkdownIntoFeedBlocks(huge, false)).toBe(false);

    // Seed AndroidBridge notification preview
    bridge.start();
    await bridge.savePreferences({ notifications: true, sms: false, accessibility: false, allowedPackages: ["com.example.chat"] });
    emitAndroid("onNotificationReceived", {
      type: "notification_received",
      notificationKey: "k1",
      packageName: "com.example.chat",
      appName: "Chat",
      title: "Secret OTP 123456",
      text: "Code 123456",
      postedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(bridge.getSnapshot().preview.length).toBeGreaterThan(0);

    // Run canonical purge for disconnect / sign-out:
    await purgeMobileCompanyData({
      reason: "disconnect",
      pod,
      chats,
      outbox,
      threadCache,
      streamStore,
      bridge,
      dictation,
    });

    expect(outbox.getEntries()).toEqual([]);
    expect(chats.outbox()).toEqual([]);
    expect(discardedUris).toEqual(["file:///outbox/photo.jpg"]);
    expect(getDraft(`chat.thread.${thrId}`)).toBeUndefined();
    expect(getDraft("chat.new")).toBeUndefined();
    expect(chats.threads("active", 50)).toEqual([]);
    expect(chats.messages(thrId)).toEqual([]);
    expect(streamStore.getSnapshot().threads).toEqual({});
    expect(getThreadScrollPosition(thrId)).toBeUndefined();
    expect(splitMarkdownIntoFeedBlocks("Cached settled paragraph", false) === cachedBlocks).toBe(false);
    expect(bridge.getSnapshot().preview).toEqual([]);
    expect(bridge.getSnapshot().voiceEvents).toEqual([]);
    expect(androidCalls.some((c) => c.method === "configureVoice" && c.args[0] === null)).toBe(true);
    expect(dictation.getSnapshot().history).toEqual([]);
    expect(dictation.getSnapshot().lastText).toBeUndefined();

    bridge.stop();
  });

  test("unsentDeleteWarning uses plain single/plural sentences", () => {
    expect(unsentDeleteWarning(1)).toBe("1 message is not sent yet. It will be deleted.");
    expect(unsentDeleteWarning(2)).toBe("2 messages are not sent yet. They will be deleted.");
  });

  test("P14-F4b: copyText marks sensitive clips EXTRA_IS_SENSITIVE and ref-counted FLAG_SECURE toggles only while active", async () => {
    await copyText("my-secret-token", { sensitive: true });
    expect(androidCalls.at(-1)).toEqual({ method: "copyToClipboard", args: ["my-secret-token", true] });

    await copyText("normal-text");
    expect(androidCalls.at(-1)).toEqual({ method: "copyToClipboard", args: ["normal-text", false] });

    // Ref-counted FLAG_SECURE: enables on first field, stays on while second is open, clears only when both close.
    androidCalls.length = 0;
    const releaseA = acquireScreenSecure();
    const releaseB = acquireScreenSecure();
    expect(androidCalls).toEqual([{ method: "setScreenSecure", args: [true] }]);

    releaseA();
    expect(androidCalls).toEqual([{ method: "setScreenSecure", args: [true] }]);

    releaseB();
    expect(androidCalls).toEqual([
      { method: "setScreenSecure", args: [true] },
      { method: "setScreenSecure", args: [false] },
    ]);
  });

  test("join.tsx sends zero network requests on deep-link arrival before the person taps", async () => {
    const fetchCalls: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCalls.push(String(input));
      return new Response(JSON.stringify({ hubName: "Acme", email: "a@acme.test", name: "Ada" }), { status: 200 });
    }) as unknown as typeof fetch;

    const { mock } = await import("bun:test");
    const routerBefore = { ...(await import("expo-router")) };
    try {
      const inviteLink = "https://hub.evil.example/join#inv_0123456789abcdef";
      const params = { link: inviteLink };
      const router = { replace: () => undefined, push: () => undefined, back: () => undefined };
      mock.module("expo-router", () => ({
        ...routerBefore,
        useLocalSearchParams: () => params,
        useRouter: () => router,
      }));
      const JoinScreen = (await import("../../app/join")).default;
      const rendered = await dom.mount(<JoinScreen />);
      await new Promise((r) => setTimeout(r, 30));

      // Zero network requests before the user taps!
      expect(fetchCalls).toEqual([]);
      expect(rendered.text()).toContain("hub.evil.example");
      expect(rendered.text()).toContain("Nothing has been sent");
    } finally {
      globalThis.fetch = prevFetch;
      mock.module("expo-router", () => routerBefore); // a mocked module stays for the files after this one
    }
  });
});
