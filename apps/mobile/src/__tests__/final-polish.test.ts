import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { android } from "./helpers/native-mocks";
import { threadFixture } from "./helpers/fixtures";
import type { DictationPod } from "../lib/dictation";

const { buildSingleRowModel } = await import("../lib/chat-list-model");
const { DictationController, createNativeCapture } = await import("../lib/dictation");

const mobileRoot = join(import.meta.dir, "..", "..");

function dummyDictationPod(): DictationPod {
  return {
    callSystem: async () => ({} as never),
    getSnapshot: () => ({ state: "online", url: "https://helm.example", revision: 1, streaming: true }),
    subscribe: () => () => undefined,
    getPods: () => [],
    subscribePods: () => () => undefined,
  };
}

describe("Final polish (xd/phone-final)", () => {
  test("1. New chat uses ThreadScreenView + ThreadConversation (VoiceComposer) with no router.replace jump", () => {
    const newSrc = readFileSync(join(mobileRoot, "app", "thread", "new.tsx"), "utf8");
    expect(newSrc).toContain("ThreadScreenView");
    expect(newSrc).toContain("autoFocus");
    expect(newSrc).toContain("onCreateThread");
    expect(newSrc).not.toContain("router.replace");
    expect(newSrc).not.toContain("Attach file");
    expect(newSrc).not.toContain("Send message");
  });

  test("2. 'Beginning of conversation' is removed from ChatConversation", () => {
    const convSrc = readFileSync(join(mobileRoot, "src", "components", "chat", "ChatConversation.tsx"), "utf8");
    expect(convSrc).not.toContain("Beginning of conversation");
  });

  test("3. Untitled chats are always called 'New chat' everywhere (never 'Helm · New chat')", () => {
    const thread = threadFixture({ title: "" });
    const row = buildSingleRowModel({
      thread,
      group: "today",
      pendingSecrets: [],
      roleName: "Helm",
    });
    expect(row.title).toBe("New chat");

    const screenSrc = readFileSync(join(mobileRoot, "src", "components", "chat", "ThreadScreenView.tsx"), "utf8");
    expect(screenSrc).not.toContain("· New chat");
    expect(screenSrc).toContain('"New chat"');
  });

  test("4. Open chat '...' menu matches list actions (Rename, Mark unread, Archive, Copy link) with no Voice settings", () => {
    const screenSrc = readFileSync(join(mobileRoot, "src", "components", "chat", "ThreadScreenView.tsx"), "utf8");
    expect(screenSrc).toContain('label: "Rename"');
    expect(screenSrc).toContain('label: "Mark unread"');
    expect(screenSrc).toContain('label: isArchived ? "Unarchive" : "Archive"');
    expect(screenSrc).toContain('label: "Copy link"');
    expect(screenSrc).not.toContain("Voice settings");
  });

  test("5. 'Talk to Helm' asks for microphone and sets permissionDenied when refused (calm Allow in Settings)", async () => {
    const chatSrc = readFileSync(join(mobileRoot, "app", "(tabs)", "chat.tsx"), "utf8");
    expect(chatSrc).toContain("Talk to Helm");
    expect(chatSrc).not.toContain("Talk to agent");
    expect(chatSrc).toContain("Allow in Settings");
    expect(chatSrc).toContain("Linking.openSettings");

    const prevGet = android.getCapabilities;
    const prevReq = android.requestPermissions;
    try {
      android.getCapabilities = async () => ({ isSupported: true, microphone: false }) as never;
      android.requestPermissions = async () => ({ isSupported: true, microphone: false }) as never;
      const controller = new DictationController(dummyDictationPod(), undefined, createNativeCapture);
      const ok = await controller.startRecording("agent");
      expect(ok).toBe(false);
      expect(controller.getSnapshot().phase).toBe("error");
      expect(controller.getSnapshot().permissionDenied).toBe(true);
    } finally {
      android.getCapabilities = prevGet;
      android.requestPermissions = prevReq;
    }
  });

  test("6. Schedule chat with no messages shows schedule cadence, and empty idle row omits blank second line", () => {
    const scheduleThread = threadFixture({ title: "Morning digest", unreadCount: 0 });
    const withSchedule = buildSingleRowModel({
      thread: scheduleThread,
      group: "today",
      pendingSecrets: [],
      scheduleWords: "Every weekday, 8:30",
    });
    expect(withSchedule.snippet).toBe("Every weekday, 8:30");

    const emptyChat = buildSingleRowModel({
      thread: threadFixture({ title: "Empty draft", unreadCount: 0 }),
      group: "today",
      pendingSecrets: [],
    });
    expect(emptyChat.snippet).toBe("");
    expect(emptyChat.stateKind).toBe("idle");

    const rowSrc = readFileSync(join(mobileRoot, "src", "components", "home", "ChatSwipeRow.tsx"), "utf8");
    expect(rowSrc).toContain('row.snippet || row.stateKind !== "idle"');
  });

  test("7. Settings bottom padding clears Android 3-button nav bar", () => {
    const settingsSrc = readFileSync(join(mobileRoot, "app", "settings.tsx"), "utf8");
    expect(settingsSrc).toContain("Math.max(insets.bottom");
  });
});
