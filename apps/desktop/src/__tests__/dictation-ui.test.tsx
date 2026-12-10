import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from "../components/ui";
import { buildDictationStreamUrl } from "../lib/browser";
import { classifyDictationIssue, SARVAM_DASHBOARD_URL } from "../lib/dictation-issues";
import { downsampleToPcm16, STOP_TAIL_DRAIN_MS } from "../lib/dictation-recorder";
import {
  createShortcutRecorder,
  formatAccelerator,
  formatAcceleratorLabel,
  isSingleModifierShortcut,
  keyboardEventToAccelerator,
  modifierFromKeyboardCode,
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

describe("Helm Dictation UI & crash-safe Electron guards", () => {
  test("DictationSettings renders Gemini Transcribe 1, arbitrary shortcut recorder, Smart Polish above Microphones, and no live-streaming toggle", () => {
    const html = renderToStaticMarkup(<DictationSettings />);
    expect(html).toContain("Voice Dictation (System-Wide)");
    expect(html).toContain("Gemini Transcribe 1 (gemini-transcribe-1)");
    expect(html).toContain("gemini-transcribe-1");
    expect(html).not.toContain("gemini-3.5-transcribe");
    expect(html).not.toContain("Live audio streaming");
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
    expect(main).toContain("this.modifierMonitor.dispose()");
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

  test("DictationSettings uses shallow store selectors and no idle animations", () => {
    const source = readFileSync(join(import.meta.dir, "..", "views/DictationSettings.tsx"), "utf8");
    expect(source).not.toMatch(/useHelmStore\(\s*\)/);
    expect(source).not.toContain("animate-pulse");
    expect(source).not.toContain("animate-bounce");
  });

  test("Electron DictationManager spools audio incrementally to disk and keeps floating HUD non-focusable", () => {
    const main = readFileSync(join(import.meta.dir, "..", "..", "electron/dictation.ts"), "utf8");
    expect(main).toContain("focusable: false");
    expect(main).toContain("skipTransformProcessType: true");
    expect(main).toContain("showInactive()");
    expect(main).toContain("appendFileSync");
    expect(main).toContain("globalShortcut.register");
    expect(main).toContain("isTrustedAccessibilityClient");

    const recorder = readFileSync(join(import.meta.dir, "..", "lib/dictation-recorder.ts"), "utf8");
    expect(recorder).toContain("recorder.start(2000)");
    expect(recorder).toContain("audioBitsPerSecond: 32_000");
    expect(recorder).toContain("appendSpoolChunk");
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
