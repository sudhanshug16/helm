import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from "../components/ui";
import { buildDictationStreamUrl } from "../lib/browser";
import { downsampleToPcm16 } from "../lib/dictation-recorder";
import { DictationSettings } from "../views/DictationSettings";

describe("Helm Dictation UI & crash-safe Electron guards", () => {
  test("DictationSettings renders Sarvam AI, streaming toggle, hotkey presets, inline key vault setup, and recovery section", () => {
    const html = renderToStaticMarkup(<DictationSettings />);
    expect(html).toContain("Voice Dictation (System-Wide)");
    expect(html).toContain("Sarvam AI (saaras:v4 · live streaming)");
    expect(html).toContain("OpenAI Transcribe (gpt-transcribe · live streaming)");
    expect(html).toContain("Gemini 3.5 Transcribe (1-shot)");
    expect(html).toContain("Live audio streaming");
    expect(html).toContain("Option / Alt + Space");
    expect(html).toContain("Smart polish (Wispr Flow style)");
    expect(html).toContain("Auto-paste at cursor");
    expect(html).toContain("Restore previous clipboard after paste");
    expect(html).toContain("Personal Dictionary");
    expect(html).toContain("Voice Snippets");
    expect(html).toContain("Recent Dictations &amp; Recovery");
    expect(html).toContain("helm_dictation_dictionary_add");

    const source = readFileSync(join(import.meta.dir, "..", "views/DictationSettings.tsx"), "utf8");
    expect(source).toContain('callSystem("secrets.set"');
    expect(source).toContain('role="alert" data-dictation-error');
    expect(source).toContain("data-provider-key-input");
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
});
