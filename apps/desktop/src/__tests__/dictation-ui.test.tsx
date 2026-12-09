import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from "../components/ui";
import { DictationSettings } from "../views/DictationSettings";

describe("Helm Dictation UI & crash-safe Electron guards", () => {
  test("DictationSettings renders hotkey presets, polish toggle, dictionary, snippets, and recovery section", () => {
    const html = renderToStaticMarkup(<DictationSettings />);
    expect(html).toContain("Voice Dictation (System-Wide)");
    expect(html).toContain("Option / Alt + Space");
    expect(html).toContain("Smart polish (Wispr Flow style)");
    expect(html).toContain("Auto-paste at cursor");
    expect(html).toContain("Restore previous clipboard after paste");
    expect(html).toContain("Personal Dictionary");
    expect(html).toContain("Voice Snippets");
    expect(html).toContain("Recent Dictations &amp; Recovery");
    expect(html).toContain("helm_dictation_dictionary_add");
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
