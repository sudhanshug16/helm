import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

if (!globalThis.localStorage) {
  const items = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => { items.set(key, value); },
      removeItem: (key: string) => { items.delete(key); },
      clear: () => items.clear(),
    },
  });
}

const { applyAutocorrectPreference, applyAutocorrectToElement, MANAGED_ATTR, saveAutocorrect, savedAutocorrect, useInputPrefs } = await import("../lib/input-prefs");
const { useHelmStore } = await import("../store/useHelmStore");
const { SettingsLayout, SettingsView, SETTINGS_TABS } = await import("../views/SettingsView");

/** Just enough of an Element for the input-prefs helpers. */
class FakeElement {
  attrs = new Map<string, string>();
  constructor(public tagName: string, attrs: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(attrs)) this.attrs.set(key, value);
  }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  hasAttribute(name: string) { return this.attrs.has(name); }
  removeAttribute(name: string) { this.attrs.delete(name); }
}

function fakeRoot(elements: FakeElement[]) {
  const body = { spellcheck: true } as HTMLElement;
  return { body, querySelectorAll: () => elements as unknown as NodeListOf<Element> } as unknown as Pick<Document, "querySelectorAll"> & { body: HTMLElement };
}

const el = (tag: string, attrs?: Record<string, string>) => new FakeElement(tag, attrs);
const asEl = (item: FakeElement) => item as unknown as Element;

describe("autocorrect preference", () => {
  beforeEach(() => localStorage.removeItem("helm.autocorrect"));

  test("is off by default and persists to localStorage", () => {
    expect(savedAutocorrect()).toBe(false);
    saveAutocorrect(true);
    expect(localStorage.getItem("helm.autocorrect")).toBe("on");
    expect(savedAutocorrect()).toBe(true);
    saveAutocorrect(false);
    expect(localStorage.getItem("helm.autocorrect")).toBe("off");
    expect(savedAutocorrect()).toBe(false);
  });

  test("store setter persists", () => {
    useInputPrefs.getState().setAutocorrect(true);
    expect(useInputPrefs.getState().autocorrect).toBe(true);
    expect(localStorage.getItem("helm.autocorrect")).toBe("on");
    useInputPrefs.getState().setAutocorrect(false);
    expect(useInputPrefs.getState().autocorrect).toBe(false);
  });

  test("disabling turns off spellcheck, autocorrect and autocapitalize on text inputs, textareas and contenteditable", () => {
    const text = el("INPUT"), search = el("input", { type: "search" }), area = el("TEXTAREA"), editable = el("DIV", { contenteditable: "true" });
    const root = fakeRoot([text, search, area, editable]);
    applyAutocorrectPreference(false, root)();
    expect(root.body.spellcheck).toBe(false);
    for (const item of [text, search, area, editable]) {
      expect(item.getAttribute("spellcheck")).toBe("false");
      expect(item.getAttribute("autocorrect")).toBe("off");
      expect(item.getAttribute("autocapitalize")).toBe("off");
      expect(item.hasAttribute(MANAGED_ATTR)).toBe(true);
    }
  });

  test("leaves non-text inputs alone", () => {
    const password = el("INPUT", { type: "password" }), checkbox = el("INPUT", { type: "checkbox" }), plain = el("DIV", { contenteditable: "false" });
    for (const item of [password, checkbox, plain]) applyAutocorrectToElement(asEl(item), false);
    for (const item of [password, checkbox, plain]) expect(item.hasAttribute("spellcheck")).toBe(false);
  });

  test("re-enabling restores managed fields but keeps explicit spellcheck=false on code / secret inputs", () => {
    const prose = el("TEXTAREA"), code = el("INPUT", { type: "url", spellcheck: "false" });
    const root = fakeRoot([prose, code]);
    applyAutocorrectPreference(false, root)();
    expect(code.hasAttribute(MANAGED_ATTR)).toBe(false);
    applyAutocorrectPreference(true, root)();
    expect(root.body.spellcheck).toBe(true);
    expect(prose.getAttribute("spellcheck")).toBe("true");
    expect(prose.getAttribute("autocorrect")).toBe("on");
    expect(prose.getAttribute("autocapitalize")).toBe("sentences");
    expect(prose.hasAttribute(MANAGED_ATTR)).toBe(false);
    expect(code.getAttribute("spellcheck")).toBe("false");
    // Toggling again keeps the code field opted out.
    applyAutocorrectPreference(false, root)();
    applyAutocorrectPreference(true, root)();
    expect(code.getAttribute("spellcheck")).toBe("false");
  });
});

describe("settings navigation", () => {
  const initial = useHelmStore.getInitialState();
  afterEach(() => { useHelmStore.setState(initial, true); });

  test("starts on General; openSettings(tab) switches sub-page and closes the task drawer", () => {
    expect(useHelmStore.getState().settingsTab).toBe("general");
    useHelmStore.setState({ taskId: "task_1" as never });
    useHelmStore.getState().openSettings("integrations");
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "integrations", taskId: undefined });
    useHelmStore.getState().navigate("board");
    useHelmStore.getState().openSettings();
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "integrations" });
  });

  test("openSettings(\"habits\") lands on Settings → Habits", () => {
    useHelmStore.getState().navigate("board");
    useHelmStore.getState().openSettings("habits");
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "habits" });
  });

  test("openPods / openUpdates land on their sub-pages", () => {
    useHelmStore.getState().openPods();
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "pods", taskId: undefined });
    useHelmStore.getState().openUpdates();
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "updates", taskId: undefined });
    expect("podsFocus" in useHelmStore.getState()).toBe(false);
    expect("updatesFocus" in useHelmStore.getState()).toBe(false);
  });
});

describe("SettingsView", () => {
  const initial = useHelmStore.getInitialState();
  afterEach(() => { useHelmStore.setState(initial, true); });

  test("General shows the autocorrect toggle, off by default", () => {
    useInputPrefs.setState({ autocorrect: false });
    const html = renderToStaticMarkup(<SettingsView />);
    expect(html).toContain("Enable autocorrect &amp; spellcheck");
    const toggle = html.match(/<input type="checkbox"[^>]*name="autocorrect"[^>]*>/)?.[0];
    expect(toggle).toBeDefined();
    expect(toggle).not.toContain("checked");
    expect(html).toContain("Pod connection");
    expect(html).toContain("Auto (fastest)");
    expect(html).toContain("Connect to another pod");
  });

  test("Habits sits right after General in the rail (no approval-mode or decision-model chrome)", () => {
    expect(SETTINGS_TABS[1]).toMatchObject({ id: "habits", label: "Habits" });
    const html = renderToStaticMarkup(<SettingsLayout tab="habits" onSelect={() => {}} />);
    expect(html).toContain("standing preferences in plain English");
    expect(html).toContain("New habit");
    expect(html).not.toContain("Always ask");
    expect(html).not.toContain("Decision Model");
    expect(html).not.toContain("Open (Automatic)");
    expect(html).toMatch(/aria-current="page"[^>]*>.*?Habits/);
  });

  test("renders every sub-page, one at a time", () => {
    const pages: Record<string, string> = {
      general: "Appearance", habits: "added directly to every Helm agent&#x27;s context", quiet: "Let urgent requests break through", permissions: "OS and per-site browser permissions", dictation: "Voice Dictation (System-Wide)", browser: "Ad Blocker &amp; Chrome Extensions", pods: "Pods &amp; browser routing", hub: "Universal Webhook URL", integrations: "Routing rules", skills: "New skill", harnesses: "ACP harnesses", secrets: "Import history", updates: "Check now",
    };
    expect(SETTINGS_TABS.map((tab) => tab.id)).toEqual(["general", "habits", "quiet", "permissions", "dictation", "browser", "pods", "hub", "integrations", "skills", "harnesses", "secrets", "updates"]);
    for (const tab of SETTINGS_TABS) {
      const html = renderToStaticMarkup(<SettingsLayout tab={tab.id} onSelect={() => {}} />);
      expect(html).toContain(pages[tab.id]!);
      for (const other of SETTINGS_TABS) if (other.id !== tab.id) expect(html).not.toContain(pages[other.id]!);
      expect(html).toMatch(new RegExp(`aria-current="page"[^>]*>.*?${tab.label.replace("&", "&amp;")}`));
    }
  });

  test("Harnesses & Runs shows Usage by model (no Usage by role or Agent column)", () => {
    const now = new Date().toISOString();
    const runs = [
      {
        id: "run_00000000000000000000000001" as const, agentId: "agt_00000000000000000000000001" as const, threadId: "thr_00000000000000000000000001" as const,
        podId: "pod_00000000000000000000000001" as const, status: "completed" as const, model: "claude-opus-4-6",
        inputTokens: 1200, outputTokens: 300, cachedTokens: 0, estimatedCostUsd: 0.42, startedAt: now, finishedAt: now,
      },
      {
        id: "run_00000000000000000000000002" as const, agentId: "agt_00000000000000000000000001" as const, threadId: "thr_00000000000000000000000001" as const,
        podId: "pod_00000000000000000000000001" as const, status: "running" as const, model: "gpt-5.4",
        inputTokens: 500, outputTokens: 100, cachedTokens: 0, estimatedCostUsd: 0, startedAt: now,
      },
    ];
    const prevRuns = initial.runs;
    initial.runs = runs;
    try {
      useHelmStore.setState({ runs });
      const html = renderToStaticMarkup(<SettingsLayout tab="harnesses" onSelect={() => {}} />);
      expect(html).toContain("Usage by model");
      expect(html).not.toContain("Usage by role");
      expect(html).toContain("claude-opus-4-6");
      expect(html).toContain("gpt-5.4");
      expect(html).toContain("$0.42");
      expect(html).toContain(">Model<");
      expect(html).not.toContain(">Agent<");
    } finally {
      initial.runs = prevRuns;
    }
  });
});
