import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { installMockElectron, mockGlobalShortcuts } from "./mock-electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from "../components/ui";
import { classifyDictationIssue, SARVAM_DASHBOARD_URL } from "../lib/dictation-issues";
import { getDictationState, STOP_TAIL_DRAIN_MS, toggleDictation } from "../lib/dictation-recorder";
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
  type ModifierHotkeyStartResult,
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
import { DictationConfig, mergeDictationConfig, type DictationConfigPatch } from "@helm/protocol";
import { installDom, press, type, type TestDom } from "./helpers/dom";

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
    // It is started again and again while the permission is missing, so it must never make macOS ask.
    expect(swift).not.toContain("CGRequest");
    expect(swift.indexOf("guard helmIsTrusted || mayListen()")).toBeLessThan(swift.indexOf("= CGEvent.tapCreate("));
    expect(swift).toContain(".tapDisabledByTimeout");
    expect(swift).toContain("fflush(stdout)");
    expect(swift).toContain("makeProcessSource");

    const main = readFileSync(join(import.meta.dir, "..", "..", "electron/dictation.ts"), "utf8");
    expect(main).toContain("isSingleModifierShortcut(accel)");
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
    const monitor = new ModifierHotkeyMonitor({ findBinary: () => "/bin/helm-modifier-key", spawnProcess });
    const actions: ModifierHotkeyAction[] = [];

    const started = monitor.start(61, (a) => actions.push(a), (code) => failures.push(code));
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

    // With the app's own permission the helper tries even when it can't see one for itself.
    const trusted = new ModifierHotkeyMonitor({ findBinary: () => "/bin/helm-modifier-key", spawnProcess, trusted: () => true });
    void trusted.start(61, () => {});
    expect(children.at(-1)!.args).toEqual(["61", "trusted"]);
    trusted.stop();
  });

  test("DictationSettings offers a one-click Right Option (⌥) preset and tap prompt on macOS", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const renderOn = (navigator: { platform: string; userAgent: string }) => {
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: navigator });
      return renderToStaticMarkup(<DictationSettings />);
    };
    try {
      const html = renderOn({ platform: "MacIntel", userAgent: "Macintosh" });
      expect(html).toContain("Right Option (⌥)");
      expect(html).toContain("tap to toggle, hold to talk");
      const linuxHtml = renderOn({ platform: "Linux x86_64", userAgent: "X11; Linux x86_64" });
      expect(linuxHtml).not.toContain("Right Option (⌥)");
    } finally {
      if (original) Object.defineProperty(globalThis, "navigator", original);
    }

    const source = readFileSync(join(import.meta.dir, "..", "views/DictationSettings.tsx"), "utf8");
    expect(source).toContain("Press any shortcut or tap Right Option (⌥) — Esc to cancel");
    expect(source).toContain("onKeyUp={handleShortcutKeyUp}");
    expect(source).toContain('errorCode === "permission_denied"');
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

describe("shortcut comparison", () => {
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

describe("DictationManager hotkey (electron mocked)", () => {
  installMockElectron();
  const bound = mockGlobalShortcuts;

  const fakeWindow = () => {
    const sent: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    const win = {
      isDestroyed: () => false,
      isFocused: () => true,
      webContents: { send: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload }) },
    };
    return { win, sent };
  };
  const fakeMonitor = () => {
    const state: { keyCode?: number; onAction?: (a: ModifierHotkeyAction) => void; stops: number } = { stops: 0 };
    const monitor = {
      start: async (keyCode: number, onAction: (a: ModifierHotkeyAction) => void) => { state.keyCode = keyCode; state.onAction = onAction; return { ok: true as const }; },
      stop: () => { state.stops++; state.keyCode = undefined; },
    } as unknown as ModifierHotkeyMonitor;
    return { monitor, state };
  };
  const flush = () => new Promise((r) => setTimeout(r, 5));
  afterEach(() => bound.clear());

  test("registers the Dictation hotkey, sends its toggle, replaces it, and drops it when disabled", async () => {
    const { DictationManager } = await import("../../electron/dictation");
    const { win, sent } = fakeWindow();
    const manager = new DictationManager(win as never, { platform: "linux", spoolDir: "/nonexistent" });
    expect(await manager.configureShortcut({ enabled: true, shortcut: "Alt+Space" })).toMatchObject({ ok: true, registered: true, shortcut: "Alt+Space" });
    expect([...bound.keys()]).toEqual(["Alt+Space"]);
    bound.get("Alt+Space")!();
    await flush();
    expect(sent.map((s) => s.payload)).toEqual([{ appName: "Helm", helmFocused: true, action: "toggle" }]);

    expect(await manager.configureShortcut({ enabled: true, shortcut: "Control+Alt+D" })).toMatchObject({ ok: true, registered: true, shortcut: "Control+Alt+D" });
    expect([...bound.keys()]).toEqual(["Control+Alt+D"]);

    expect(await manager.configureShortcut({ enabled: false, shortcut: "Control+Alt+D" })).toMatchObject({ ok: true, registered: false });
    expect(bound.size).toBe(0);

    await manager.configureShortcut({ enabled: true, shortcut: "Alt+Space" });
    manager.dispose();
    expect(bound.size).toBe(0);
  });

  test("reports a hotkey that another app already holds, and a bare modifier outside macOS", async () => {
    const { DictationManager } = await import("../../electron/dictation");
    const manager = new DictationManager(fakeWindow().win as never, { platform: "linux", spoolDir: "/nonexistent" });
    const other = () => {};
    bound.set("Alt+Space", other);
    const taken = await manager.configureShortcut({ enabled: true, shortcut: "Alt+Space" });
    expect(taken).toMatchObject({ ok: false, registered: false, shortcut: "Alt+Space" });
    expect(taken.error).toContain("already claimed by another app");
    expect(await manager.configureShortcut({ enabled: true, shortcut: "RightOption" })).toMatchObject({ ok: false, registered: false, errorCode: "unsupported_platform" });
    manager.dispose();
    // The other app's binding is never released by us.
    expect(bound.get("Alt+Space")).toBe(other);
  });

  test("macOS bare-modifier hotkey: tap toggles, hold is push-to-talk, disabling stops the monitor", async () => {
    const { DictationManager } = await import("../../electron/dictation");
    const { win, sent } = fakeWindow();
    const { monitor, state } = fakeMonitor();
    const manager = new DictationManager(win as never, { platform: "darwin", spoolDir: "/nonexistent", modifierMonitor: monitor });
    expect(await manager.configureShortcut({ enabled: true, shortcut: "RightOption" })).toMatchObject({ ok: true, registered: true });
    expect(state.keyCode).toBe(61);
    expect(bound.size).toBe(0);

    state.onAction!("start");
    state.onAction!("stop");
    state.onAction!("toggle");
    await flush();
    expect(sent.map((s) => s.payload.action)).toEqual(["start", "stop", "toggle"]);

    await manager.configureShortcut({ enabled: true, shortcut: "RightCommand" });
    expect(state.keyCode).toBe(54);
    await manager.configureShortcut({ enabled: false, shortcut: "RightCommand" });
    expect(state.keyCode).toBeUndefined();
    manager.dispose();
  });

  /** A helper whose answers and ends the test decides. */
  const scriptedMonitor = (answers: ModifierHotkeyStartResult[]) => {
    const state = { starts: 0, end: (_code: string) => {}, press: (_action: ModifierHotkeyAction) => {} };
    const monitor = {
      start: async (_key: number, onAction: (a: ModifierHotkeyAction) => void, onLost: (code: string, error: string) => void) => {
        state.starts++; state.press = onAction; state.end = (code) => onLost(code, `helper: ${code}`);
        return answers.length > 1 ? answers.shift()! : answers[0]!;
      },
      stop() {},
    } as unknown as ModifierHotkeyMonitor;
    return { monitor, state };
  };
  const DENIED = { ok: false as const, code: "permission_denied", error: "macOS doesn't let Helm hear this key yet." };
  const hotkeyManager = async (answers: ModifierHotkeyStartResult[]) => {
    const { DictationManager } = await import("../../electron/dictation");
    const { win, sent } = fakeWindow(), { monitor, state } = scriptedMonitor(answers), seen: string[] = [];
    const manager: InstanceType<typeof DictationManager> = new DictationManager(win as never, {
      platform: "darwin", spoolDir: "/nonexistent", modifierMonitor: monitor, hotkeyWaits: { permission: 10, restart: 2 }, onHotkey: () => { seen.push(manager.hotkey.state); },
    });
    return { manager, state, seen, sent };
  };
  const settled = async (check: () => boolean) => { for (let i = 0; i < 300 && !check(); i++) await Bun.sleep(2); expect(check()).toBe(true); };

  test("the hotkey works by itself soon after macOS allows it, without a restart", async () => {
    const { manager, state, seen, sent } = await hotkeyManager([DENIED, DENIED, DENIED, { ok: true }]);
    expect(await manager.configureShortcut({ enabled: true, shortcut: "RightOption" })).toMatchObject({ registered: false, errorCode: "permission_denied" });
    expect(manager.hotkey).toEqual({ shortcut: "RightOption", state: "permission", error: DENIED.error });
    await settled(() => manager.hotkey.state === "on");
    expect([state.starts, seen]).toEqual([4, ["permission", "on"]]);
    state.press("toggle"); await flush();
    expect(sent).toHaveLength(1);
    await Bun.sleep(40);
    expect(state.starts).toBe(4);
    manager.dispose();
  });

  test("a permission macOS honours only after a restart is told apart, and taken away later it shows again", async () => {
    const { manager, state } = await hotkeyManager([{ ok: false, code: "restart_needed", error: "again" }, { ok: true }]);
    await manager.configureShortcut({ enabled: true, shortcut: "RightOption" });
    expect(manager.hotkey.state).toBe("restart");
    await settled(() => manager.hotkey.state === "on");
    state.end("permission_denied");
    expect(manager.hotkey.state).toBe("permission");
    await settled(() => manager.hotkey.state === "on");
    manager.dispose();
  });

  test("a helper that ends is started again, a few times; then the person is told and can try again", async () => {
    const { manager, state, seen } = await hotkeyManager([{ ok: true }]);
    await manager.configureShortcut({ enabled: true, shortcut: "RightOption" });
    for (let round = 1; round <= 5; round++) { state.end("exited"); await settled(() => state.starts === round + 1); await flush(); }
    // Back each time, so nobody was bothered.
    expect(seen).toEqual(["on"]);
    state.end("exited");
    await Bun.sleep(100);
    expect([state.starts, manager.hotkey.state, manager.hotkey.error]).toEqual([6, "failed", "helper: exited"]);
    await manager.retryHotkey();
    expect([state.starts, manager.hotkey.state]).toEqual([7, "on"]);
    manager.dispose();
  });

  test("a helper that ends while the key is held doesn't leave the microphone open", async () => {
    const { manager, state, sent } = await hotkeyManager([{ ok: true }]);
    await manager.configureShortcut({ enabled: true, shortcut: "RightOption" });
    state.press("start"); state.end("exited"); await flush();
    expect(sent.map((item) => item.payload.action)).toEqual(["start", "stop"]);
    await settled(() => state.starts === 2);
    // Said once, and a tap needs no such end.
    state.press("toggle"); state.end("exited"); await flush();
    expect(sent.map((item) => item.payload.action)).toEqual(["start", "stop", "toggle"]);
    // Changing the key ends a hold too; the same key again, as after helmd came back, doesn't disturb it.
    await settled(() => state.starts === 3);
    state.press("start"); await flush();
    expect(await manager.configureShortcut({ enabled: true, shortcut: "RightOption" })).toMatchObject({ ok: true, registered: true });
    expect([state.starts, sent.length]).toEqual([3, 4]);
    await manager.configureShortcut({ enabled: true, shortcut: "RightCommand" }); await flush();
    expect(sent.at(-1)!.payload.action).toBe("stop");
    manager.dispose();
  });

  test("a key macOS refuses although it is allowed is tried a few times only: each try could make macOS ask", async () => {
    const { manager, state } = await hotkeyManager([{ ok: false, code: "restart_needed", error: "again" }]);
    await manager.configureShortcut({ enabled: true, shortcut: "RightOption" });
    await Bun.sleep(150);
    expect([state.starts, manager.hotkey.state]).toEqual([6, "restart"]);
    manager.dispose();
  });

  test("another hotkey, none, or quitting ends the looking", async () => {
    for (const end of [(m: { configureShortcut: (input: { enabled: boolean; shortcut: string }) => unknown }) => m.configureShortcut({ enabled: true, shortcut: "Alt+D" }),
      (m: { configureShortcut: (input: { enabled: boolean; shortcut: string }) => unknown }) => m.configureShortcut({ enabled: false, shortcut: "RightOption" }), (m: { dispose: () => void }) => m.dispose()]) {
      const { manager, state } = await hotkeyManager([DENIED]);
      await manager.configureShortcut({ enabled: true, shortcut: "RightOption" });
      await end(manager);
      const { starts } = state;
      await Bun.sleep(40);
      expect(state.starts).toBe(starts);
      manager.dispose();
    }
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
      expect(h.sent.map((s) => s.payload)).toEqual([{ appName: "Slack", helmFocused: false, action }]);
      // One background call, still unanswered. Its late answer or failure changes nothing.
      expect(h.commands.map((c) => [c.cmd, c.args])).toEqual([["osascript", SYSTEM_EVENTS_APP]]);
      h.commands[0]!.fail(new Error("spawn failed"));
      await flush();
      expect(h.sent).toHaveLength(1);
      h.press("stop");
      await flush();
      expect(h.sent[1]!.payload).toEqual({ appName: undefined, helmFocused: false, action: "stop" });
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
    expect(h.sent.map((s) => s.payload)).toEqual([{ appName: undefined, helmFocused: false, action: "toggle" }]);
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
    expect(h.sent[0]!.payload).toEqual({ appName: "Helm", helmFocused: true, action: "toggle" });
    expect([h.lookups(), h.commands.length]).toEqual([0, 0]);
    h.manager.dispose();
  });

  test("Linux still waits for xdotool on every toggle", async () => {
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
  });

  test("the floating HUD window stays movable and clickable", () => {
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

describe("Dictation settings & dispatch", () => {
  test("DictationSettings shows standalone dictation and one universal composer", () => {
    const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "MacIntel", userAgent: "Macintosh" } });
    try {
      const html = renderToStaticMarkup(<DictationSettings />);
      expect(html).toContain("Ask Helm");
      expect(html).toContain("data-point-shortcut-recorder");
      expect(html).toContain("data-clear-activity");
      expect(html).toContain("Test Dictation");
    } finally {
      if (nav) Object.defineProperty(globalThis, "navigator", nav);
    }
    const source = readFileSync(join(import.meta.dir, "..", "views/DictationSettings.tsx"), "utf8");
    expect(source).toContain("<PointAskSettings");
  });

  test("a stop never starts a new session", async () => {
    await toggleDictation({ action: "stop" });
    expect(getDictationState().phase).toBe("idle");
  });
});

describe("DictationSettings after a failed settings load", () => {
  let dom: TestDom;
  const original = useHelmStore.getState();
  beforeAll(async () => { dom = await installDom(); });
  afterEach(async () => { await dom.cleanup(); useHelmStore.setState({ callSystem: original.callSystem }); });
  afterAll(() => dom.restore());

  const inputWith = (root: ParentNode, placeholder: string) =>
    [...root.querySelectorAll("input")].find((node) => node.placeholder.includes(placeholder)) as HTMLInputElement;

  test("adding a dictionary term or a snippet keeps the saved lists", async () => {
    let stored = DictationConfig.parse({ dictionary: ["Vaani"], snippets: [{ trigger: "my link", replacement: "https://example.com" }] });
    let online = false;
    const patches: DictationConfigPatch[] = [];
    useHelmStore.setState({
      callSystem: (async (method: string, params: { config: DictationConfigPatch }) => {
        if (method === "dictation.get" && online) return { config: stored, status: null, history: [] };
        if (method === "dictation.set" && online) {
          patches.push(params.config);
          stored = mergeDictationConfig(stored, params.config);
          return { config: stored, status: null };
        }
        throw new Error("Pod is unreachable");
      }) as never,
    });
    const { container } = await dom.mount(<DictationSettings />);

    // Still offline: nothing is written.
    await type(inputWith(container, "Add names, repos,"), "Helm");
    await press(inputWith(container, "Add names, repos,"), "Enter");
    expect(patches).toEqual([]);

    online = true;
    await press(inputWith(container, "Add names, repos,"), "Enter");
    expect(patches).toEqual([{ dictionary: ["Vaani", "Helm"] }]);
    await dom.cleanup();

    online = false;
    const again = await dom.mount(<DictationSettings />);
    online = true;
    await type(inputWith(again.container, "Spoken trigger"), "sig");
    await type(inputWith(again.container, "Replacement text"), "Regards");
    await press(inputWith(again.container, "Replacement text"), "Enter");
    expect(stored.snippets).toEqual([{ trigger: "my link", replacement: "https://example.com" }, { trigger: "sig", replacement: "Regards" }]);
  }, 20_000);

  test("a custom polish address has its own key, saved without changing the dictation engine", async () => {
    let config = DictationConfig.parse({});
    const writes: { method: string; params: unknown }[] = [];
    useHelmStore.setState({
      callSystem: (async (method: string, params: unknown) => {
        if (method === "dictation.get") return { config, status: null, history: [] };
        if (method === "secrets.set" || method === "dictation.set") {
          writes.push({ method, params });
          return { ref: "secret:dictation_polish_api_key/https/polish.other.example" };
        }
        throw new Error("Pod is unreachable");
      }) as never,
    });
    const without = await dom.mount(<DictationSettings />);
    expect(inputWith(without.container, "dictation_polish_api_key")).toBeUndefined();
    await dom.cleanup();

    config = DictationConfig.parse({ polishBaseUrl: "https://polish.other.example/v1" });
    const { container } = await dom.mount(<DictationSettings />);
    await type(inputWith(container, "dictation_polish_api_key"), "own-polish-key");
    await press(inputWith(container, "dictation_polish_api_key"), "Enter");
    expect(writes).toEqual([{ method: "secrets.set", params: { name: "dictation_polish_api_key/https/polish.other.example", value: "own-polish-key" } }]);
  }, 20_000);
});
