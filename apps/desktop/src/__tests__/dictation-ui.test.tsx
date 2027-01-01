import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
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

describe("Helm Dictation UI", () => {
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
    expect(html).toContain("Advanced audio");
    expect(html).toContain("Disable automatic microphone gain");
    expect(html).not.toContain("Skip browser AGC for cleaner Hinglish");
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
