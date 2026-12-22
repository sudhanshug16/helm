import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FocusController, isShellIntentInput, type FocusControllerOptions } from "../../electron/focus-controller";

/**
 * Simulated window: one shell webContents + one visible embedded tab, a fake clock, and the
 * same synchronous event ordering Electron uses (`webContents.focus()` emits `focus` on the
 * newly focused contents before returning; a mouse down makes the clicked contents first
 * responder — shell `focus` — *before* the shell's `input-event`).
 */
function harness(opts: FocusControllerOptions & { tabVisible?: boolean } = {}) {
  let now = 1_000;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  type Focused = "shell" | "tab" | "none";
  const world: {
    windowFocused: boolean; focused: Focused; tabVisible: boolean; tabDestroyed: boolean; tabFocusCalls: number; logs: string[];
  } = {
    windowFocused: true,
    focused: "none",
    tabVisible: opts.tabVisible ?? true,
    tabDestroyed: false,
    tabFocusCalls: 0,
    logs: [] as string[],
  };
  const tab = {
    focus: () => {
      world.tabFocusCalls++;
      if (!world.windowFocused || world.focused === "tab") return;
      world.focused = "tab";
      ctl.tabFocused(true);
    },
    isFocused: () => world.focused === "tab",
    isDestroyed: () => world.tabDestroyed,
  };
  const ctl = new FocusController({
    isWindowFocused: () => world.windowFocused,
    isShellFocused: () => world.focused === "shell",
    visibleTab: () => (world.tabVisible ? tab : undefined),
    now: () => now,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: (id) => { timers.delete(id as number); },
    log: (message) => world.logs.push(message),
  }, opts);

  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      timers.delete(due[0]);
      now = Math.max(now, due[1].at);
      due[1].fn();
    }
    now = end;
  };

  /** The OS (or Electron's RestoreFocus) hands focus to the shell webContents with no user input. */
  const osFocusShell = () => {
    if (world.focused === "shell") return;
    world.focused = "shell";
    ctl.shellFocused();
  };
  /** User clicks somewhere in the shell UI (sidebar, drawer input, search…). */
  const clickShell = () => {
    if (world.focused !== "shell") { world.focused = "shell"; ctl.shellFocused(); }
    ctl.shellInput({ type: "mouseDown" });
  };
  /** User clicks inside the embedded page. */
  const clickTab = () => tab.focus();
  const blurWindow = () => {
    world.windowFocused = false;
    world.focused = "none";
    ctl.windowBlurred();
  };
  /** macOS activation: Electron's RestoreFocus focuses the shell, then `win.on("focus")` fires. */
  const activate = ({ shellFirst = true }: { shellFirst?: boolean } = {}) => {
    world.windowFocused = true;
    if (shellFirst) osFocusShell();
    ctl.windowFocused();
  };

  return { ctl, world, tab, advance, osFocusShell, clickShell, clickTab, blurWindow, activate, pendingTimers: () => timers.size };
}

describe("FocusController — returning to Helm restores the embedded tab (macOS activation)", () => {
  test("Scenario 1: working in Slack → ⌘Tab away → ⌘Tab back: focus is in Slack, not the sidebar", () => {
    const h = harness();
    h.clickTab();
    expect(h.ctl.tabOwnsFocus).toBe(true);
    h.blurWindow();
    h.activate();
    expect(h.world.focused).toBe("tab");
    h.advance(1_000);
    expect(h.world.focused).toBe("tab");
    expect(h.ctl.tabOwnsFocus).toBe(true);
  });

  test.each([16, 20, 120, 249, 600, 2_000])("a late AppKit/Chromium shell refocus %ims after activation is reverted to the tab", (delay) => {
    const h = harness();
    h.clickTab();
    h.blurWindow();
    h.activate({ shellFirst: false });
    expect(h.world.focused).toBe("tab");
    h.advance(delay);
    h.osFocusShell(); // responder pass lands after any fixed timer would have fired
    expect(h.world.focused).toBe("shell");
    h.advance(100);
    expect(h.world.focused).toBe("tab");
    expect(h.ctl.tabOwnsFocus).toBe(true);
  });

  test("activation that leaves nothing focused (responder dropped, no shell focus event) is fixed by the settle check", () => {
    const h = harness();
    h.clickTab();
    h.blurWindow();
    h.world.windowFocused = true;
    h.world.focused = "none";
    // Pretend the immediate focus() call was swallowed by AppKit before the window became key.
    const realFocus = h.tab.focus;
    h.tab.focus = () => { h.world.tabFocusCalls++; };
    h.ctl.windowFocused();
    h.tab.focus = realFocus;
    expect(h.world.focused as string).toBe("none");
    h.advance(60);
    expect(h.world.focused as string).toBe("tab");
  });

  test("Scenarios 2/3: clicking the page, the titlebar, or the Dock icon to return all land in Slack", () => {
    // Page click: the tab itself becomes first responder.
    const page = harness();
    page.clickTab();
    page.blurWindow();
    page.world.windowFocused = true;
    page.clickTab();
    page.ctl.windowFocused();
    page.advance(500);
    expect(page.world.focused).toBe("tab");

    // Titlebar drag region / Dock icon: shell gets restored focus, no shell input event.
    for (const shellFirst of [true, false]) {
      const h = harness();
      h.clickTab();
      h.blurWindow();
      h.activate({ shellFirst });
      if (!shellFirst) h.osFocusShell();
      h.advance(500);
      expect(h.world.focused).toBe("tab");
    }
  });

  test("Scenario 4: returning by clicking straight into shell UI keeps focus where the user clicked", () => {
    const h = harness();
    h.clickTab();
    h.blurWindow();
    // Click-through activation onto the Agent Drawer input, in AppKit order: windowDidBecomeKey
    // (RestoreFocus → shell, then `focus` → we restore the tab), then sendEvent makes the clicked
    // shell view first responder (shell `focus`) and forwards the mouse down (`input-event`).
    h.activate();
    expect(h.world.focused).toBe("tab");
    h.clickShell();
    h.advance(1_000);
    expect(h.world.focused).toBe("shell");
    expect(h.ctl.tabOwnsFocus).toBe(false);
  });

  test("Scenario 4b: after the user deliberately clicked into the shell, a later app switch leaves the shell alone", () => {
    const h = harness();
    h.clickTab();
    h.clickShell(); // e.g. Agent Drawer input / Search / Board
    expect(h.ctl.tabOwnsFocus).toBe(false);
    h.advance(1_000);
    expect(h.world.focused).toBe("shell");
    h.blurWindow();
    h.activate();
    h.advance(1_000);
    expect(h.world.focused).toBe("shell");
    expect(h.world.tabFocusCalls).toBe(1); // only the original click
  });

  test("a shell click within the grace window after an unexplained shell focus wins over the pending restore", () => {
    const h = harness();
    h.clickTab();
    h.osFocusShell(); // shell focus first (Chromium makes the clicked view first responder)…
    h.advance(5);
    h.ctl.shellInput({ type: "mouseDown" }); // …then forwards the mouse down
    h.advance(500);
    expect(h.world.focused).toBe("shell");
    expect(h.ctl.tabOwnsFocus).toBe(false);
  });

  test("bare modifier key presses (⌘ still held from ⌘Tab) are not shell intent", () => {
    // before-input-event (has `key`): bare modifiers are not intent, real keys are.
    expect(isShellIntentInput({ type: "keyDown", key: "Meta" })).toBe(false);
    expect(isShellIntentInput({ type: "keyDown", key: "Shift" })).toBe(false);
    expect(isShellIntentInput({ type: "keyDown", key: "a" })).toBe(true);
    expect(isShellIntentInput({ type: "keyDown", key: "Escape" })).toBe(true);
    // input-event (no `key`, verified on Electron 45): keyboard ignored there, pointers count.
    expect(isShellIntentInput({ type: "rawKeyDown" })).toBe(false);
    expect(isShellIntentInput({ type: "keyUp", key: "a" })).toBe(false);
    expect(isShellIntentInput({ type: "mouseMove" })).toBe(false);
    expect(isShellIntentInput({ type: "mouseDown" })).toBe(true);
    expect(isShellIntentInput({ type: "touchStart" })).toBe(true);

    const h = harness();
    h.clickTab();
    h.blurWindow();
    h.activate();
    h.ctl.shellInput({ type: "keyDown", key: "Meta" });
    h.ctl.shellInput({ type: "rawKeyDown" });
    h.advance(500);
    expect(h.world.focused).toBe("tab");
  });
});

describe("FocusController — intentional shell focus is never yanked back", () => {
  test("Scenario 5: ⌘P / ⌘J / ⌘L / ⌘F hand-off from inside the tab keeps focus in the shell", () => {
    const h = harness();
    h.clickTab();
    h.ctl.focusShell();
    h.osFocusShell(); // main calls win.webContents.focus() right after
    h.advance(1_000);
    expect(h.world.focused).toBe("shell");
    expect(h.ctl.tabOwnsFocus).toBe(false);
    // …and an app switch while the palette/drawer has focus doesn't steal it either.
    h.blurWindow();
    h.activate();
    h.advance(1_000);
    expect(h.world.focused).toBe("shell");
  });

  test("Scenario 5b: closing the palette / find / drawer hands focus back, and the next app switch restores the tab", () => {
    const h = harness();
    h.clickTab();
    h.ctl.focusShell();
    h.osFocusShell();
    h.ctl.focusTab(); // setBounds re-show (palette) or renderer focusTab (find / drawer close)
    expect(h.world.focused).toBe("tab");
    expect(h.ctl.tabOwnsFocus).toBe(true);
    h.blurWindow();
    h.activate();
    h.advance(500);
    expect(h.world.focused).toBe("tab");
  });

  test("Scenario 5c: clicking back into Slack after using the drawer re-claims focus for activation", () => {
    const h = harness();
    h.clickTab();
    h.clickShell();
    h.clickTab();
    expect(h.ctl.tabOwnsFocus).toBe(true);
    h.blurWindow();
    h.activate();
    h.advance(500);
    expect(h.world.focused).toBe("tab");
  });

  test("hiding the tab (Board / Settings / modal) releases ownership; activation then leaves the shell alone", () => {
    const h = harness();
    h.clickTab();
    h.world.tabVisible = false;
    h.ctl.releaseToShell();
    h.osFocusShell();
    h.blurWindow();
    h.activate();
    h.advance(1_000);
    expect(h.world.focused).toBe("shell");
    expect(h.world.tabFocusCalls).toBe(1);
  });
});

describe("FocusController — switching apps / tabs", () => {
  test("Scenario 6: a regular Browser tab the user was typing in is restored after an app switch", () => {
    const h = harness();
    h.clickShell(); // address bar / tab strip
    h.clickTab(); // user clicks into the page
    h.blurWindow();
    h.activate();
    h.advance(500);
    expect(h.world.focused).toBe("tab");
  });

  test("Scenario 6b: a Browser tab whose address bar had focus stays on the address bar after an app switch", () => {
    const h = harness();
    h.clickShell();
    h.blurWindow();
    h.activate();
    h.advance(500);
    expect(h.world.focused).toBe("shell");
  });

  test("Scenario 7: re-clicking the already-active Web App in the sidebar focuses its page", () => {
    const h = harness();
    h.clickTab();
    h.clickShell(); // mouse down on the sidebar button
    expect(h.world.focused).toBe("shell");
    h.ctl.focusTab(); // renderer → main `focusTab` IPC on click
    expect(h.world.focused).toBe("tab");
    h.advance(1_000);
    expect(h.world.focused).toBe("tab");
    h.blurWindow();
    h.activate();
    h.advance(500);
    expect(h.world.focused).toBe("tab");
  });

  test("switching Board → Slack via the sidebar: the shell click releases, showing the app claims", () => {
    const h = harness({ tabVisible: false });
    h.clickShell();
    h.world.tabVisible = true;
    h.ctl.focusTab(); // setBounds shows a Web App
    expect(h.world.focused).toBe("tab");
    h.advance(1_000);
    expect(h.world.focused).toBe("tab");
  });

  test("focus events from hidden/background tabs never claim ownership", () => {
    const h = harness();
    h.clickShell();
    h.ctl.tabFocused(false);
    expect(h.ctl.tabOwnsFocus).toBe(false);
  });

  test("notification / status-bar focusApp: claim before activating, the window focus then lands in the app", () => {
    const h = harness();
    h.clickShell();
    h.blurWindow();
    h.ctl.claimForTab();
    h.activate();
    h.advance(500);
    expect(h.world.focused).toBe("tab");
  });
});

describe("FocusController — pop-outs, loop guard and teardown", () => {
  test("Scenario 8: a popped-out Web App window always restores focus to its page", () => {
    // A pop-out has no shell UI: its own blank webContents grabs focus on activation.
    const h = harness({ tabOwnsFocus: true });
    h.blurWindow();
    h.activate();
    h.advance(10);
    h.osFocusShell();
    h.advance(200);
    expect(h.world.focused).toBe("tab");
  });

  test("never fights forever: a shell that re-grabs focus after every restore is capped per second", () => {
    const h = harness({ maxRestores: 3, restoreWindowMs: 1_000 });
    h.clickTab();
    let restores = 0;
    h.tab.focus = () => {
      restores++;
      h.world.focused = "tab";
      h.ctl.tabFocused(true);
      h.osFocusShell(); // pathological: something immediately takes focus back
    };
    h.osFocusShell();
    h.advance(900);
    expect(restores).toBe(3);
    expect(h.world.logs.some((line) => line.includes("suppressed"))).toBe(true);
    expect(h.pendingTimers()).toBe(0);
  });

  test("blurring the window cancels any pending restore (no focus while Helm is in the background)", () => {
    const h = harness();
    h.clickTab();
    h.osFocusShell();
    h.blurWindow();
    h.advance(1_000);
    expect(h.world.tabFocusCalls).toBe(1);
    expect(h.pendingTimers()).toBe(0);
  });

  test("dispose() clears every timer and ignores later events", () => {
    const h = harness();
    h.clickTab();
    h.blurWindow();
    h.activate({ shellFirst: false });
    h.osFocusShell();
    expect(h.pendingTimers()).toBeGreaterThan(0);
    h.ctl.dispose();
    expect(h.pendingTimers()).toBe(0);
    const calls = h.world.tabFocusCalls;
    h.ctl.windowFocused();
    h.ctl.focusTab();
    h.ctl.shellFocused();
    h.advance(1_000);
    expect(h.world.tabFocusCalls).toBe(calls);
    expect(h.pendingTimers()).toBe(0);
  });

  test("never focuses a destroyed tab", () => {
    const h = harness();
    h.clickTab();
    h.blurWindow();
    h.world.tabDestroyed = true;
    const calls = h.world.tabFocusCalls;
    h.activate();
    h.advance(1_000);
    expect(h.world.tabFocusCalls).toBe(calls);
  });
});

describe("Focus restoration wiring (BrowserManager / main / renderer)", () => {
  const read = (rel: string) => readFileSync(join(import.meta.dir, "..", "..", rel), "utf8");

  test("BrowserManager routes every focus transition through FocusController (no timing heuristics left)", () => {
    const manager = read("electron/browser-manager.ts");
    expect(manager).toContain('this.win.on("blur", this.onWinBlur)');
    expect(manager).toContain('this.win.on("focus", this.onWinFocus)');
    expect(manager).toContain('this.win.webContents.on("focus", this.onShellFocus)');
    expect(manager).toContain('this.win.webContents.on("input-event", this.onShellInput)');
    expect(manager).toContain('this.win.webContents.removeListener("input-event", this.onShellInput)');
    expect(manager).toContain('this.win.webContents.on("before-input-event", this.onShellKey)');
    expect(manager).toContain('this.win.webContents.removeListener("before-input-event", this.onShellKey)');
    expect(manager).toContain('contents.on("focus", () => this.onTabFocus(tab));');
    // The on-screen tab claims focus; a hidden tab that grabbed it hands it straight back — each through the
    // FocusController of the window hosting the tab (main or pop-out).
    expect(manager).toMatch(/const host = this\.hostForTab\(tab\);\s*if \(host\.visibleId === tab\.info\.tabId\) \{\s*host\.focus\.tabFocused\(true\);\s*return;\s*\}\s*host\.focus\.focusStolen\(\);/);
    // ⌘P / ⌘J / ⌘L / ⌘F / ⌘Y and "Site Permissions…" are explicit, intentional shell hand-offs (to the tab's own shell).
    expect(manager).toContain('if (key === "p" || key === "j" || key === "l" || key === "f" || key === "y") this.focusShell(host);');
    // The only direct shell focus is one helper, used by focusShell() (which records the intent first)
    // and by FocusController restoring a shell owner whose focus a hidden view grabbed.
    expect(manager.match(/this\.win\.webContents\.focus\(\)/g)?.length).toBe(1);
    expect(manager).toContain("this.focus.dispose();");
    expect(manager).toContain("{ tabOwnsFocus: true }"); // pop-outs
    expect(manager).not.toContain("tabHadFocus");
    expect(manager).not.toContain("lastWinTransitionAt");
    expect(manager).not.toContain("restoreFocusTimer");
  });

  test("renderer can hand focus back to the page without re-activating (no route echo)", () => {
    expect(read("electron/channels.ts")).toContain('browserFocusTab: "helm:browser:focus-tab"');
    expect(read("electron/preload.ts")).toContain("focusTab: (tabId) => ipcRenderer.send(IPC.browserFocusTab, tabId)");
    expect(read("electron/main.ts")).toContain("browserManager?.focusTab(Number(tabId), event.sender)");
    const view = read("src/views/BrowserView.tsx");
    expect(view).toContain("useRefocusTabOnClose(drawerOpen,");
    expect(view).toContain("useRefocusTabOnClose(findOpen,");
    const nav = read("src/components/SidebarNav.tsx");
    expect(nav).not.toContain("onClick={() => openWebApp(");
  });

  test("hiding a visible Web App / Browser tab hands keyboard focus back to the shell when the window is focused", () => {
    const manager = read("electron/browser-manager.ts");
    // Switching from Slack/Admin → Board / Automations / Settings hides the focused WebContentsView.
    // Explicitly calling focusShell() (only while win.isFocused()) ensures ⌘1–9 keep working immediately.
    // `win` / `host` are the window whose shell called `setBounds` (main or pop-out).
    expect(manager).toContain("const win = host.window;");
    expect(manager).toMatch(/if \(!this\.disposed && !win\.isDestroyed\(\) && win\.isFocused\(\) && \(prev \|\| !win\.webContents\.isFocused\(\)\)\) this\.focusShell\(host\);\s*else host\.focus\.releaseToShell\(\);/);
  });
});
