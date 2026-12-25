import { afterEach, describe, expect, test } from "bun:test";
import { installMockElectron, mockGlobalShortcuts } from "./mock-electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from "../components/ui";
import { buildDictationStreamUrl } from "../lib/browser";
import { classifyDictationIssue, SARVAM_DASHBOARD_URL } from "../lib/dictation-issues";
import {
  downsampleToPcm16, getDictationState, pickVoiceAgentThread, resolveVoiceAgent, sendVoiceToAgent, STOP_TAIL_DRAIN_MS, toggleDictation,
} from "../lib/dictation-recorder";
import {
  createShortcutRecorder,
  formatAccelerator,
  formatAcceleratorLabel,
  isSingleModifierShortcut,
  keyboardEventToAccelerator,
  modifierFromKeyboardCode,
  normalizeShortcut,
  shortcutsCollide,
  SINGLE_MODIFIER_SHORTCUTS,
} from "../lib/shortcut-recorder";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import {
  ModifierHotkeyMonitor, modifierHotkeyAction, modifierKeyCodeFor, parseModifierHotkeyEvent, type ModifierHotkeyAction,
} from "../../electron/modifier-hotkey";
import { modifierKeyHelperPlan } from "../../scripts/prepare-sidecar";
import {
  computeHardwareSetup,
  rememberMicForCurrentSetup,
  resolveActiveMic,
  saveManualMicProfile,
  selectMicProfileMode,
} from "../lib/mic-profiles";
import { DictationSettings } from "../views/DictationSettings";
import { useHelmStore } from "../store/useHelmStore";
import type { AgentRole, Thread, ThreadMessage } from "@helm/protocol";

describe("Helm Dictation UI & crash-safe Electron guards", () => {
  test("DictationSettings renders Gemini Transcribe 1, arbitrary shortcut recorder, Smart Polish above Microphones, and no live-streaming toggle", () => {
    const html = renderToStaticMarkup(<DictationSettings />);
    expect(html).toContain("Voice Dictation (System-Wide)");
    expect(html).toContain("Gemini Transcribe 1 (gemini-transcribe-1)");
    expect(html).toContain("gemini-transcribe-1");
    expect(html).toContain("data-shortcut-recorder");
    expect(html).toContain("data-shortcut-capture");
    expect(html).toContain("Auto-paste at cursor");
    expect(html).toContain("Restore clipboard");
    expect(html).toContain("Personal Dictionary");
    expect(html).toContain("Voice Snippets");
    expect(html).toContain("Recent Dictations &amp; Recovery");
    expect(html).toContain("helm_dictation_dictionary_add");
    expect(html).toContain("Gemini Transcribe 1");
    expect(html).toContain("Romanized Hinglish");
    expect(html).toContain("Microphones &amp; Desk Setups");
    expect(html).toContain("Raw 16kHz capture");
    expect(html.indexOf("Smart Polish, Dictionary &amp; Snippets")).toBeLessThan(html.indexOf("Microphones &amp; Desk Setups"));

    const source = readFileSync(join(import.meta.dir, "..", "views/DictationSettings.tsx"), "utf8");
    expect(source).toContain('callSystem("secrets.set"');
    expect(source).toContain('role="alert" data-dictation-error');
    expect(source).toContain("data-provider-key-input");
    expect(STOP_TAIL_DRAIN_MS).toBeGreaterThanOrEqual(300);
  });

  test("arbitrary shortcut recorder converts any modifier+key or function key (including macOS Option+key symbols) cleanly", () => {
    // macOS Option+D produces key "∂" with code "KeyD"
    expect(keyboardEventToAccelerator({ key: "∂", code: "KeyD", altKey: true }, true)).toEqual({ ok: true, accelerator: "Alt+D" });
    expect(keyboardEventToAccelerator({ key: "\u00a0", code: "Space", ctrlKey: true, altKey: true }, true)).toEqual({ ok: true, accelerator: "Control+Alt+Space" });
    expect(keyboardEventToAccelerator({ key: "v", code: "KeyV", metaKey: true, shiftKey: true }, true)).toEqual({ ok: true, accelerator: "Shift+CommandOrControl+V" });
    expect(keyboardEventToAccelerator({ key: "F5", code: "F5" }, true)).toEqual({ ok: true, accelerator: "F5" });
    expect(keyboardEventToAccelerator({ key: "a", code: "KeyA" }, true)).toEqual({ ok: false, reason: "needs-modifier" });
    expect(keyboardEventToAccelerator({ key: "Escape", code: "Escape" }, true)).toEqual({ ok: false, reason: "cancel" });
    expect(keyboardEventToAccelerator({ key: "Meta", code: "MetaLeft", metaKey: true }, true)).toEqual({ ok: false, reason: "modifier-only" });

    expect(formatAccelerator("Control+Alt+Space", true)).toBe("⌃ ⌥ Space");
    expect(formatAccelerator("CommandOrControl+Shift+V", true)).toBe("⌘ ⇧ V");
    expect(formatAccelerator("Alt+D", false)).toBe("Alt + D");
  });

  test("single modifier shortcut tokens (Right Option & co.) are recognized, labelled, and mapped to macOS key codes", () => {
    expect(isSingleModifierShortcut("RightOption")).toBe(true);
    expect(isSingleModifierShortcut("Fn")).toBe(true);
    expect(isSingleModifierShortcut("Alt+Space")).toBe(false);
    expect(isSingleModifierShortcut("Alt")).toBe(false);

    expect(formatAcceleratorLabel("RightOption", true)).toBe("Right Option (⌥)");
    expect(formatAcceleratorLabel("LeftOption", true)).toBe("Left Option (⌥)");
    expect(formatAcceleratorLabel("RightCommand", true)).toBe("Right Command (⌘)");
    expect(formatAcceleratorLabel("RightOption", false)).toBe("Right Alt");
    expect(formatAcceleratorLabel("Control+Alt+Space", true)).toBe("⌃ ⌥ Space");

    expect(modifierFromKeyboardCode("AltRight")).toBe("RightOption");
    expect(modifierFromKeyboardCode("AltLeft")).toBe("LeftOption");
    expect(modifierFromKeyboardCode("MetaRight")).toBe("RightCommand");
    expect(modifierFromKeyboardCode("ControlRight")).toBe("RightControl");
    expect(modifierFromKeyboardCode("ShiftRight")).toBe("RightShift");
    expect(modifierFromKeyboardCode("KeyD")).toBeUndefined();

    const codes = Object.fromEntries(SINGLE_MODIFIER_SHORTCUTS.map((m) => [m.id, m.macKeyCode]));
    expect(codes).toEqual({
      RightOption: 61, LeftOption: 58, RightCommand: 54, LeftCommand: 55,
      RightControl: 62, LeftControl: 59, RightShift: 60, LeftShift: 56, Fn: 63,
    });
    expect(modifierKeyCodeFor("RightOption")).toBe(61);
    expect(modifierKeyCodeFor("Fn")).toBe(63);
    expect(modifierKeyCodeFor("Alt+Space")).toBeUndefined();
  });

  test("shortcut recorder captures a bare modifier tap on keyup but still records modifier+key combos", () => {
    const rec = createShortcutRecorder(true);
    // Tap and release Right Option alone -> RightOption
    expect(rec.keyDown({ key: "Alt", code: "AltRight", altKey: true })).toEqual({ ok: false, reason: "pending" });
    expect(rec.keyUp({ key: "Alt", code: "AltRight" })).toEqual({ ok: true, accelerator: "RightOption" });

    // Right Option + D -> Alt+D on keydown, and the release afterwards captures nothing
    rec.keyDown({ key: "Alt", code: "AltRight", altKey: true });
    expect(rec.keyDown({ key: "∂", code: "KeyD", altKey: true })).toEqual({ ok: true, accelerator: "Alt+D" });
    expect(rec.keyUp({ key: "Alt", code: "AltRight" })).toEqual({ ok: false, reason: "pending" });

    // Two modifiers together never become a bare-modifier hotkey
    rec.keyDown({ key: "Control", code: "ControlLeft", ctrlKey: true });
    rec.keyDown({ key: "Alt", code: "AltRight", ctrlKey: true, altKey: true });
    expect(rec.keyUp({ key: "Alt", code: "AltRight", ctrlKey: true })).toEqual({ ok: false, reason: "pending" });
    expect(rec.keyUp({ key: "Control", code: "ControlLeft" })).toEqual({ ok: false, reason: "pending" });

    // Other single modifiers work too; Escape still cancels
    rec.keyDown({ key: "Meta", code: "MetaRight", metaKey: true });
    expect(rec.keyUp({ key: "Meta", code: "MetaRight" })).toEqual({ ok: true, accelerator: "RightCommand" });
    expect(rec.keyDown({ key: "Escape", code: "Escape" })).toEqual({ ok: false, reason: "cancel" });
  });

  test("helm-modifier-key protocol parses tap / hold / error events into dictation actions", () => {
    expect(parseModifierHotkeyEvent('{"event":"ready","keyCode":61,"holdMs":350}')).toEqual({ event: "ready" });
    expect(parseModifierHotkeyEvent('{"event":"toggle"}\n')).toEqual({ event: "toggle" });
    expect(parseModifierHotkeyEvent('{"event":"hold_start"}')).toEqual({ event: "hold_start" });
    expect(parseModifierHotkeyEvent('{"event":"hold_end"}')).toEqual({ event: "hold_end" });
    expect(parseModifierHotkeyEvent('{"event":"error","code":"permission_denied","message":"Grant Accessibility or Input Monitoring permission"}')).toEqual({
      event: "error", code: "permission_denied", message: "Grant Accessibility or Input Monitoring permission",
    });
    expect(parseModifierHotkeyEvent("")).toBeUndefined();
    expect(parseModifierHotkeyEvent("not json")).toBeUndefined();
    expect(parseModifierHotkeyEvent('{"event":"mystery"}')).toBeUndefined();

    expect(modifierHotkeyAction({ event: "toggle" })).toBe("toggle");
    expect(modifierHotkeyAction({ event: "hold_start" })).toBe("start");
    expect(modifierHotkeyAction({ event: "hold_end" })).toBe("stop");
    expect(modifierHotkeyAction({ event: "ready" })).toBeUndefined();

    // Swift helper only builds for macOS targets on a macOS host
    expect(modifierKeyHelperPlan("linux-x64", "linux")).toBeUndefined();
    expect(modifierKeyHelperPlan("darwin-arm64", "linux")).toBeUndefined();
    const plan = modifierKeyHelperPlan("darwin-arm64", "darwin", "/app");
    expect(plan?.outfile).toBe("/app/resources/bin/helm-modifier-key");
    expect(plan?.command).toEqual(["swiftc", "-O", "-target", "arm64-apple-macos13.0", "-o", "/app/resources/bin/helm-modifier-key", "/app/scripts/helm-modifier-key.swift"]);

    const swift = readFileSync(join(import.meta.dir, "..", "..", "scripts/helm-modifier-key.swift"), "utf8");
    expect(swift).toContain("permission_denied");
    expect(swift).toContain(".tapDisabledByTimeout");
    expect(swift).toContain("fflush(stdout)");
    expect(swift).toContain("makeProcessSource");

    const main = readFileSync(join(import.meta.dir, "..", "..", "electron/dictation.ts"), "utf8");
    expect(main).toContain("isSingleModifierShortcut(accel)");
    expect(main).toContain("this.modifierMonitors.dictate.dispose()");
    expect(main).toContain("this.modifierMonitors.agent.dispose()");
  });

  test("ModifierHotkeyMonitor spawns the helper, forwards tap/hold actions, surfaces permission_denied, and stops cleanly", async () => {
    const children: Array<{ child: ChildProcess; stdout: PassThrough; stdin: PassThrough; args: string[]; killed: boolean }> = [];
    const spawnProcess = (_binary: string, args: string[]) => {
      const stdout = new PassThrough();
      const stdin = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdout, stdin, stderr: new PassThrough() }) as unknown as ChildProcess;
      const entry = { child, stdout, stdin, args, killed: false };
      (child as unknown as { kill: () => boolean }).kill = () => { entry.killed = true; return true; };
      children.push(entry);
      return child;
    };
    const failures: string[] = [];
    const monitor = new ModifierHotkeyMonitor({ findBinary: () => "/bin/helm-modifier-key", spawnProcess, onFailure: (code) => failures.push(code) });
    const actions: ModifierHotkeyAction[] = [];

    const started = monitor.start(61, (a) => actions.push(a));
    children[0]!.stdout.write('{"event":"ready","keyCode":61}\n');
    expect(await started).toEqual({ ok: true });
    expect(children[0]!.args).toEqual(["61"]);
    children[0]!.stdout.write('{"event":"toggle"}\n{"event":"hold_start"}\n{"event":"hold_end"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(actions).toEqual(["toggle", "start", "stop"]);

    monitor.stop();
    expect(children[0]!.killed).toBe(true);
    expect(children[0]!.stdin.writableEnded).toBe(true);
    expect(monitor.running).toBe(false);
    children[0]!.child.emit("exit", null, "SIGTERM");
    expect(failures).toEqual([]);

    const denied = monitor.start(61, () => {});
    children[1]!.stdout.write('{"event":"error","code":"permission_denied","message":"Grant Accessibility or Input Monitoring permission in System Settings to use a single modifier key."}\n');
    expect(await denied).toMatchObject({ ok: false, code: "permission_denied" });
    children[1]!.child.emit("exit", 3, null);
    expect(failures).toEqual([]);
    expect(monitor.running).toBe(false);

    const missing = new ModifierHotkeyMonitor({ findBinary: () => undefined });
    expect(await missing.start(61, () => {})).toMatchObject({ ok: false, code: "missing_helper" });
    monitor.dispose();
  });

  test("DictationSettings offers a one-click Right Option (⌥) preset and tap prompt on macOS", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { platform: "MacIntel", userAgent: "Macintosh" },
    });
    try {
      const html = renderToStaticMarkup(<DictationSettings />);
      expect(html).toContain("Right Option (⌥)");
      expect(html).toContain("tap to toggle, hold to talk");
    } finally {
      if (original) Object.defineProperty(globalThis, "navigator", original);
    }
    const linuxHtml = renderToStaticMarkup(<DictationSettings />);
    expect(linuxHtml).not.toContain("Right Option (⌥)");

    const source = readFileSync(join(import.meta.dir, "..", "views/DictationSettings.tsx"), "utf8");
    expect(source).toContain("Press any shortcut or tap Right Option (⌥) — Esc to cancel");
    expect(source).toContain("onKeyUp={handleShortcutKeyUp}");
    expect(source).toContain('errorCode === "permission_denied"');
  });

  test("downsampleToPcm16 converts 48kHz Float32 mic samples to 16kHz signed 16-bit PCM and buildDictationStreamUrl preserves token", () => {
    const input = new Float32Array(480); // 10ms @ 48kHz → 160 samples @ 16kHz
    input.fill(0.5);
    const pcm = downsampleToPcm16(input, 48_000, 16_000);
    expect(pcm.length).toBe(160);
    expect(pcm[0]).toBeGreaterThan(16_000);
    expect(pcm[0]).toBeLessThan(16_500);

    expect(buildDictationStreamUrl("https://pod.tail.ts.net:4242", "tok+1")).toBe("wss://pod.tail.ts.net:4242/api/dictation/stream?token=tok%2B1");
    expect(buildDictationStreamUrl("http://127.0.0.1:4242")).toBe("ws://127.0.0.1:4242/api/dictation/stream");
  });

  test("Composer includes an inline voice dictation mic button", () => {
    const html = renderToStaticMarkup(<Composer placeholder="Message Orchestrator…" send={async () => {}} />);
    expect(html).toContain('aria-label="Dictate message"');
  });

  test("Vaani microphone setup memory & manual profiles match desk hardware and flag disconnected mics", () => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
    });

    const officeMics = [
      { deviceId: "mic_mb", label: "MacBook Air Microphone" },
      { deviceId: "mic_yeti", label: "Blue Yeti USB" },
    ];
    const travelMics = [
      { deviceId: "mic_mb", label: "MacBook Air Microphone" },
      { deviceId: "mic_ap", label: "AirPods Pro" },
    ];

    expect(computeHardwareSetup(officeMics).label).toBe("Blue Yeti USB + MacBook Air Microphone");
    const s1 = rememberMicForCurrentSetup(officeMics, officeMics[1]!);
    const s2 = rememberMicForCurrentSetup(travelMics, travelMics[1]!);

    // Automatic mode resolves the exact remembered mic per desk setup
    expect(resolveActiveMic(officeMics, s1).device?.deviceId).toBe("mic_yeti");
    expect(resolveActiveMic(travelMics, s2).device?.deviceId).toBe("mic_ap");
    expect(resolveActiveMic(officeMics, s2).device?.deviceId).toBe("mic_yeti");

    // Manual profile pins the mic across hardware changes and flags when disconnected
    const { state: s3 } = saveManualMicProfile("Studio", officeMics[1]!, true);
    expect(resolveActiveMic(officeMics, s3).device?.deviceId).toBe("mic_yeti");
    const unplugged = resolveActiveMic(travelMics, s3);
    expect(unplugged.missingPreferred).toBe(true);
    expect(unplugged.device).toBeUndefined();

    // Returning to Automatic restores desk matching
    const s4 = selectMicProfileMode(null);
    expect(resolveActiveMic(travelMics, s4).device?.deviceId).toBe("mic_ap");
  });

  test("classifyDictationIssue maps Sarvam credits, API auth, mic permission, and network errors to clear actions", () => {
    const credits = classifyDictationIssue("Sarvam AI transcription failed (402): insufficient credits");
    expect(credits.title).toBe("Sarvam credits exhausted");
    expect(credits.action).toEqual({ kind: "sarvam_dashboard", label: "Open Sarvam dashboard", url: SARVAM_DASHBOARD_URL });

    const auth = classifyDictationIssue("Sarvam AI transcription failed (401): Invalid subscription key");
    expect(auth.action.kind).toBe("voice_settings");

    const perm = classifyDictationIssue("NotAllowedError: Microphone permission denied");
    expect(perm.action.kind).toBe("permissions");

    const mic = classifyDictationIssue('Preferred microphone "Blue Yeti" is disconnected');
    expect(mic.action.kind).toBe("microphones");
  });
});

/* ------------------------------------------------------------------------ */
/* Talk to Agent (voice handoff)                                             */
/* ------------------------------------------------------------------------ */

const now = "2026-12-01T00:00:00.000Z";
const role = (id: string, name: string, slug: string, kind: "permanent" | "ephemeral" = "permanent") =>
  ({ id, name, slug, kind, description: "", createdAt: now, updatedAt: now }) as unknown as AgentRole;
const thread = (id: string, roleId: string, kind: Thread["kind"], status: Thread["status"] = "active", updatedAt = now) =>
  ({ id, roleId, kind, status, title: id, unreadCount: 0, autoArchiveOnTaskLand: false, createdAt: now, updatedAt, ...(kind === "task_thread" && { taskId: "tsk_1" }) }) as unknown as Thread;

describe("Talk to Agent shortcuts", () => {
  test("normalizeShortcut / shortcutsCollide ignore case, modifier order and aliases", () => {
    expect(normalizeShortcut("Space+CommandOrControl", true)).toBe("command+space");
    expect(shortcutsCollide("CommandOrControl+Space", "cmd+space", true)).toBe(true);
    expect(shortcutsCollide("Alt+Space", "option+space")).toBe(true);
    expect(shortcutsCollide("Alt+Space", "Alt+Shift+Space")).toBe(false);
    expect(shortcutsCollide("RightOption", "rightoption")).toBe(true);
    expect(shortcutsCollide("RightOption", "RightCommand")).toBe(false);
    expect(shortcutsCollide("", "")).toBe(false);
    expect(shortcutsCollide("Alt+Space", undefined)).toBe(false);
  });
});

describe("DictationManager dual hotkeys (electron mocked)", () => {
  installMockElectron();
  const bound = mockGlobalShortcuts;

  const fakeWindow = () => {
    const sent: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    let focused = 0;
    const win = {
      isDestroyed: () => false,
      isFocused: () => true,
      isMinimized: () => false,
      restore: () => {},
      show: () => {},
      focus: () => { focused++; },
      webContents: { send: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload }) },
    };
    return { win, sent, focused: () => focused };
  };
  const fakeMonitor = () => {
    const state: { keyCode?: number; onAction?: (a: ModifierHotkeyAction) => void; stops: number } = { stops: 0 };
    const monitor = {
      start: async (keyCode: number, onAction: (a: ModifierHotkeyAction) => void) => { state.keyCode = keyCode; state.onAction = onAction; return { ok: true as const }; },
      stop: () => { state.stops++; state.keyCode = undefined; },
      dispose: () => {},
    } as unknown as ModifierHotkeyMonitor;
    return { monitor, state };
  };
  const flush = () => new Promise((r) => setTimeout(r, 5));
  afterEach(() => bound.clear());

  test("rejects a Talk to Agent hotkey that equals the Dictation hotkey instead of colliding", async () => {
    const { DictationManager } = await import("../../electron/dictation");
    const { win } = fakeWindow();
    const manager = new DictationManager(win as never, { platform: "linux", spoolDir: "/nonexistent" });
    const res = await manager.configureShortcut({ enabled: true, shortcut: "Alt+Space", agentShortcut: "option+space" });
    expect(res).toMatchObject({ ok: false, registered: true, shortcut: "Alt+Space", agentRegistered: false, agentShortcut: "option+space", agentErrorCode: "conflict" });
    expect(res.agentError).toContain("Dictate & Paste");
    expect([...bound.keys()]).toEqual(["Alt+Space"]);
    manager.dispose();
    expect(bound.size).toBe(0);
  });

  test("registers two independent combos and tags each toggle with its mode", async () => {
    const { DictationManager } = await import("../../electron/dictation");
    const { win, sent, focused } = fakeWindow();
    const manager = new DictationManager(win as never, { platform: "linux", spoolDir: "/nonexistent" });
    const res = await manager.configureShortcut({ enabled: true, shortcut: "Alt+Space", agentShortcut: "CommandOrControl+Shift+Space", agentName: "Main" });
    expect(res).toMatchObject({ ok: true, registered: true, agentRegistered: true, agentShortcut: "CommandOrControl+Shift+Space" });
    expect([...bound.keys()].sort()).toEqual(["Alt+Space", "CommandOrControl+Shift+Space"]);

    bound.get("CommandOrControl+Shift+Space")!();
    bound.get("Alt+Space")!();
    await flush();
    expect(sent.map((s) => s.payload)).toEqual([
      { appName: "Helm", helmFocused: true, action: "toggle", mode: "agent", view: { helmFocused: true } },
      { appName: "Helm", helmFocused: true, action: "toggle", mode: "dictate" },
    ]);

    // Backwards compatible: the old `{ enabled, shortcut }` call drops the agent hotkey.
    const legacy = await manager.configureShortcut({ enabled: true, shortcut: "Alt+Space" });
    expect(legacy).toMatchObject({ ok: true, registered: true, agentRegistered: false, agentShortcut: "" });
    expect([...bound.keys()]).toEqual(["Alt+Space"]);

    const off = await manager.configureShortcut({ enabled: false, shortcut: "Alt+Space", agentShortcut: "Alt+Shift+Space" });
    expect(off).toMatchObject({ registered: false, agentRegistered: false });
    expect(bound.size).toBe(0);

    manager.focusMainWindow();
    expect(focused()).toBe(1);
    manager.dispose();
  });

  test("Talk to Agent captures OS focus at hotkey time; dictate toggles stay unchanged", async () => {
    const { DictationManager, parseFrontmostWindowOutput } = await import("../../electron/dictation");
    const { win, sent } = fakeWindow();
    win.isFocused = () => false;
    // win32: no OS introspection helper, so the capture degrades to just "Helm is not focused".
    const manager = new DictationManager(win as never, { platform: "win32", spoolDir: "/nonexistent" });
    await manager.configureShortcut({ enabled: true, shortcut: "Alt+Space", agentShortcut: "CommandOrControl+Shift+Space" });
    bound.get("CommandOrControl+Shift+Space")!();
    await flush();
    expect(sent.at(-1)!.payload).toMatchObject({ helmFocused: false, mode: "agent", view: { helmFocused: false } });
    expect(await manager.captureViewInfo()).toEqual({ helmFocused: false });
    manager.dispose();

    expect(parseFrontmostWindowOutput("Google Chrome\nPR #123 · helm")).toEqual({ appName: "Google Chrome", windowTitle: "PR #123 · helm" });
    // No Accessibility: the title query fails inside `try`, the app name still arrives.
    expect(parseFrontmostWindowOutput("Code\n")).toEqual({ appName: "Code" });
    expect(parseFrontmostWindowOutput("Finder\nmissing value")).toEqual({ appName: "Finder" });
    expect(parseFrontmostWindowOutput("Slack\nSlack")).toEqual({ appName: "Slack" });
    expect(parseFrontmostWindowOutput("")).toEqual({});
  });

  test("supports a bare single-modifier Talk to Agent hotkey on macOS via its own monitor", async () => {
    const { DictationManager } = await import("../../electron/dictation");
    const { win, sent } = fakeWindow();
    const dictate = fakeMonitor();
    const agent = fakeMonitor();
    const manager = new DictationManager(win as never, { platform: "darwin", spoolDir: "/nonexistent", modifierMonitor: dictate.monitor, agentModifierMonitor: agent.monitor });
    const res = await manager.configureShortcut({ enabled: true, shortcut: "RightOption", agentShortcut: "RightCommand" });
    expect(res).toMatchObject({ ok: true, registered: true, agentRegistered: true });
    expect(dictate.state.keyCode).toBe(61);
    expect(agent.state.keyCode).toBe(54);
    expect(bound.size).toBe(0);

    agent.state.onAction!("start");
    agent.state.onAction!("stop");
    dictate.state.onAction!("toggle");
    await flush();
    expect(sent.map((s) => [s.payload.action, s.payload.mode])).toEqual([["start", "agent"], ["stop", "agent"], ["toggle", "dictate"]]);

    const clash = await manager.configureShortcut({ enabled: true, shortcut: "RightOption", agentShortcut: "RightOption" });
    expect(clash).toMatchObject({ registered: true, agentRegistered: false, agentErrorCode: "conflict" });
    expect(agent.state.keyCode).toBeUndefined();
    manager.dispose();
  });

  /** Another app is in front; every OS command stays pending until the test answers it. */
  const frontAppHarness = async (platform: NodeJS.Platform, native?: () => string | undefined) => {
    const { DictationManager } = await import("../../electron/dictation");
    const { win, sent } = fakeWindow();
    win.isFocused = () => false;
    const monitor = fakeMonitor();
    const commands: Array<{ cmd: string; args: string[]; answer: (stdout: string) => void; fail: (error: Error) => void }> = [];
    let lookups = 0;
    const manager = new DictationManager(win as never, {
      platform, spoolDir: "/nonexistent", modifierMonitor: monitor.monitor, hudIdleDestroyMs: 0,
      // Without a native answer, use the real lookup: this path has no addon, like a build that lacks it.
      ...(native ? { frontmostAppName: () => { lookups++; return native(); } } : { appRoot: "/nonexistent" }),
      runCommand: (cmd, args) => new Promise((resolve, reject) => {
        commands.push({ cmd, args, answer: (stdout) => resolve({ ok: true, stdout }), fail: reject });
      }),
    });
    await manager.configureShortcut({ enabled: true, shortcut: platform === "darwin" ? "RightOption" : "Alt+Space" });
    const press = (action: ModifierHotkeyAction = "toggle") => (platform === "darwin" ? monitor.state.onAction!(action) : bound.get("Alt+Space")!());
    return { manager, win, sent, commands, press, lookups: () => lookups };
  };
  const SYSTEM_EVENTS_APP = ["-e", 'tell application "System Events" to get name of first application process whose frontmost is true'];

  for (const action of ["toggle", "start"] as const) {
    test(`macOS dictate ${action}: the in-process app name is sent while System Events is still waking up`, async () => {
      const h = await frontAppHarness("darwin", () => "Slack");
      h.press(action);
      await flush();
      expect(h.sent.map((s) => s.payload)).toEqual([{ appName: "Slack", helmFocused: false, action, mode: "dictate" }]);
      // One background call, still unanswered. Its late answer or failure changes nothing.
      expect(h.commands.map((c) => [c.cmd, c.args])).toEqual([["osascript", SYSTEM_EVENTS_APP]]);
      h.commands[0]!.fail(new Error("spawn failed"));
      await flush();
      expect(h.sent).toHaveLength(1);
      h.press("stop");
      await flush();
      expect(h.sent[1]!.payload).toEqual({ appName: undefined, helmFocused: false, action: "stop", mode: "dictate" });
      expect([h.lookups(), h.commands.length]).toEqual([1, 1]);
      h.manager.dispose();
    });
  }

  test("macOS dictate start: without an in-process name it waits for one System Events lookup, keeping hotkey order", async () => {
    const h = await frontAppHarness("darwin");
    h.press("start");
    h.press("stop");
    await flush();
    expect(h.sent).toEqual([]);
    expect(h.commands.map((c) => [c.cmd, c.args])).toEqual([["osascript", SYSTEM_EVENTS_APP]]);
    h.commands[0]!.answer("Notes");
    await flush();
    expect(h.sent.map((s) => [s.payload.action, s.payload.appName])).toEqual([["start", "Notes"], ["stop", undefined]]);
    expect(h.commands).toHaveLength(1);
    h.manager.dispose();
  });

  test("macOS toggle hotkey: the press that stops a recording looks nothing up", async () => {
    const h = await frontAppHarness("darwin", () => "Slack");
    // The phase the pill was last told; set directly because the HUD window is not faked here.
    const live = h.manager as unknown as { hudState?: { phase: string; level: number; durationMs: number } };
    live.hudState = { phase: "listening", level: 0, durationMs: 0 };
    h.press();
    await flush();
    expect(h.sent.map((s) => s.payload)).toEqual([{ appName: undefined, helmFocused: false, action: "toggle", mode: "dictate" }]);
    expect([h.lookups(), h.commands.length]).toEqual([0, 0]);
    live.hudState = { phase: "done", level: 0, durationMs: 0 };
    h.press();
    await flush();
    expect(h.sent[1]!.payload.appName).toBe("Slack");
    expect([h.lookups(), h.commands.length]).toEqual([1, 1]);
    h.manager.dispose();
  });

  test("macOS: dictating into Helm itself looks nothing up", async () => {
    const h = await frontAppHarness("darwin", () => "Slack");
    h.win.isFocused = () => true;
    h.press();
    await flush();
    expect(h.sent[0]!.payload).toEqual({ appName: "Helm", helmFocused: true, action: "toggle", mode: "dictate" });
    expect([h.lookups(), h.commands.length]).toEqual([0, 0]);
    h.manager.dispose();
  });

  test("Linux still waits for xdotool on every toggle and Windows still sends no name", async () => {
    const linux = await frontAppHarness("linux", () => "Slack");
    const live = linux.manager as unknown as { hudState?: { phase: string; level: number; durationMs: number } };
    for (const phase of ["idle", "listening"]) {
      live.hudState = { phase, level: 0, durationMs: 0 };
      linux.press();
      await flush();
      const command = linux.commands.at(-1)!;
      expect([command.cmd, command.args]).toEqual(["xdotool", ["getactivewindow", "getwindowname"]]);
      command.answer("Terminal");
      await flush();
    }
    expect(linux.sent.map((s) => s.payload.appName)).toEqual(["Terminal", "Terminal"]);
    expect([linux.lookups(), linux.commands.length]).toEqual([0, 2]);
    linux.manager.dispose();

    const windows = await frontAppHarness("win32", () => "Slack");
    windows.press();
    await flush();
    expect(windows.sent.map((s) => s.payload)).toEqual([{ appName: undefined, helmFocused: false, action: "toggle", mode: "dictate" }]);
    expect([windows.lookups(), windows.commands.length]).toEqual([0, 0]);
    windows.manager.dispose();
  });

  test("floating HUD has a distinct violet Talk to Agent identity", async () => {
    const { hudHtml } = await import("../../electron/dictation-hud-html");
    const page = hudHtml(false);
    expect(page).toContain("#8b5cf6");
    expect(page).toContain("#a78bfa");
    expect(page).toContain('"Listening for " + who');
    expect(page).toContain('"Sent to " + who + " \\u2713"');
    const main = readFileSync(join(import.meta.dir, "..", "..", "electron/dictation.ts"), "utf8");
    expect(main).not.toContain("hud.setIgnoreMouseEvents(true)");
    expect(main).toContain("movable: true");
  });

  test("the listening pill follows the active display, reusing a drag only on the display it was saved on", async () => {
    const { dictationHudPoint } = await import("../../electron/dictation");
    const primary = { id: 1, workArea: { x: 0, y: 24, width: 1280, height: 800 } };
    const left = { id: 2, workArea: { x: -1024, y: -80, width: 1024, height: 768 } };
    const size = [360, 56];
    const saved = { displayId: 2, left: 54, top: 86 };
    // Saved on display 2, working on display 2: the dragged spot (clamped on screen).
    expect(dictationHudPoint([primary, left], left, size, saved)).toEqual({ x: -970, y: 6 });
    expect(dictationHudPoint([primary, left], left, size, { ...saved, left: -80, top: 9999 })).toEqual({ x: -1024, y: 632 });
    // Saved on display 2, working on display 1: bottom-center of display 1 (never stranded on 2).
    expect(dictationHudPoint([primary, left], primary, size, saved)).toEqual({ x: 460, y: 746 });
    // Saved on display 1 (primary), working on secondary display 2: follows display 2.
    expect(dictationHudPoint([primary, left], left, size, { displayId: 1, left: 10, top: 10 })).toEqual({ x: -692, y: 610 });
    expect(dictationHudPoint([primary, left], primary, size, { displayId: 1, left: 10, top: 10 })).toEqual({ x: 10, y: 34 });
    expect(dictationHudPoint([primary], primary, size, saved)).toEqual({ x: 460, y: 746 });
    expect(dictationHudPoint([primary], primary, size)).toEqual({ x: 460, y: 746 });
  });
});

describe("Talk to Agent settings & dispatch", () => {
  const roles = [role("agt_main", "Main", "main"), role("agt_builder", "Builder", "builder"), role("agt_new", "Scout", "scout")];
  const original = useHelmStore.getState();
  afterEach(() => {
    useHelmStore.setState({ roles: original.roles, defaultRoleId: original.defaultRoleId, threads: original.threads, call: original.call, messages: original.messages, threadId: original.threadId, section: original.section });
    delete (globalThis as { window?: unknown }).window;
  });

  test("DictationSettings shows standalone dictation and one universal composer", () => {
    useHelmStore.setState({ roles, defaultRoleId: roles[0]!.id });
    // Server rendering reads zustand's initial-state snapshot; seed the roles there for this render only.
    const initialState = useHelmStore.getInitialState();
    const saved = { roles: initialState.roles, defaultRoleId: initialState.defaultRoleId };
    Object.assign(initialState, { roles, defaultRoleId: roles[0]!.id });
    const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "MacIntel", userAgent: "Macintosh" } });
    try {
      const html = renderToStaticMarkup(<DictationSettings />);
      expect(html).toContain("Ask Helm");
      expect(html).toContain("data-point-shortcut-recorder");
      expect(html).toContain("data-clear-activity");
      expect(html).toContain("Test Dictation");
    } finally {
      Object.assign(initialState, saved);
      if (nav) Object.defineProperty(globalThis, "navigator", nav);
    }
    const source = readFileSync(join(import.meta.dir, "..", "views/DictationSettings.tsx"), "utf8");
    expect(source).toContain("<PointAskSettings");
  });

  test("resolveVoiceAgent is Helm; pickVoiceAgentThread skips archived, task and hidden threads (never filters by role)", () => {
    expect(resolveVoiceAgent({ roles, defaultRoleId: roles[0]!.id })?.name).toBe("Main");
    expect(resolveVoiceAgent({ roles: [], defaultRoleId: undefined })).toBeUndefined();

    const threads = [
      thread("thr_task", "agt_builder", "task_thread", "active", "2026-12-05T00:00:00.000Z"),
      thread("thr_arch", "agt_builder", "side_chat", "archived", "2026-12-04T00:00:00.000Z"),
      thread("thr_old", "agt_builder", "side_chat", "active", "2026-12-02T00:00:00.000Z"),
      thread("thr_new", "agt_builder", "side_chat", "active", "2026-12-03T00:00:00.000Z"),
      thread("thr_main_arch", "agt_main", "role_main", "archived"),
      thread("thr_main", "agt_main", "role_main"),
    ];
    expect(pickVoiceAgentThread(threads)?.id).toBe("thr_main");
    expect(pickVoiceAgentThread(threads.filter((t) => t.kind !== "role_main"))?.id).toBe("thr_new");
    expect(pickVoiceAgentThread([])).toBeUndefined();
  });

  test("sendVoiceToAgent posts to Helm's main chat, creates one if needed, and never pastes", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let created = 0;
    const call = (async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "threads.create") {
        created++;
        return { thread: thread(`thr_created_${created}`, "agt_main", "side_chat") };
      }
      if (method === "threads.send") {
        const message = { id: `msg_${calls.length}`, threadId: params.threadId, content: params.content, createdAt: now } as unknown as ThreadMessage;
        return { message };
      }
      throw new Error(`unexpected ${method}`);
    }) as unknown as ReturnType<typeof useHelmStore.getState>["call"];
    useHelmStore.setState({
      roles,
      defaultRoleId: roles[0]!.id,
      threads: [thread("thr_main", "agt_main", "role_main"), thread("thr_b", "agt_builder", "side_chat")],
      call,
    });
    const pasted: string[] = [];
    let focusCalls = 0;
    (globalThis as { window?: unknown }).window = {
      helmDesktop: { dictation: {
        insertText: async (input: { text: string }) => { pasted.push(input.text); return { mode: "pasted" }; },
        focusMainWindow: async () => { focusCalls++; },
        updateHud: () => {},
      } },
    };

    const toHelm = await sendVoiceToAgent("  Ship the release notes  ");
    expect(toHelm).toMatchObject({ threadId: "thr_main", created: false });
    expect(toHelm.role.name).toBe("Main");
    expect(calls.at(-1)).toEqual({ method: "threads.send", params: { threadId: "thr_main", content: "Ship the release notes", wake: true } });

    useHelmStore.setState({ threads: [] });
    const fresh = await sendVoiceToAgent("Hello scout", { openOnSend: true });
    expect(fresh).toMatchObject({ threadId: "thr_created_1", created: true });
    expect(calls.find((c) => c.method === "threads.create")?.params).toEqual({ kind: "side_chat", title: "Voice handoff" });
    expect(useHelmStore.getState().threads.some((t) => t.id === "thr_created_1")).toBe(true);
    expect(useHelmStore.getState().threadId).toBe("thr_created_1");
    expect(useHelmStore.getState().messages["thr_created_1"]?.length).toBe(1);
    expect(focusCalls).toBe(1);
    await expect(sendVoiceToAgent("   ")).rejects.toThrow("no speech");
    expect(pasted).toEqual([]);

    const recorder = readFileSync(join(import.meta.dir, "..", "lib/dictation-recorder.ts"), "utf8");
    // The agent branch returns before the clipboard / insertText paste path.
    expect(recorder.indexOf('if (session.mode === "agent")')).toBeLessThan(recorder.indexOf("desktop.insertText("));
  });

  test("toggleDictation keeps the no-arg form and a stop never starts a new session", async () => {
    expect(getDictationState().mode).toBe("dictate");
    await toggleDictation({ action: "stop", mode: "agent" });
    expect(getDictationState().phase).toBe("idle");
  });
});

