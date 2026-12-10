import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from "../components/ui";
import { buildDictationStreamUrl } from "../lib/browser";
import { classifyDictationIssue, SARVAM_DASHBOARD_URL } from "../lib/dictation-issues";
import { downsampleToPcm16, STOP_TAIL_DRAIN_MS } from "../lib/dictation-recorder";
import { formatAccelerator, keyboardEventToAccelerator } from "../lib/shortcut-recorder";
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
