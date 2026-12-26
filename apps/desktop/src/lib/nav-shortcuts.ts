import type { Project, ProjectId, Thread, ThreadId, WebApp } from "@helm/protocol";
import {
  formatAcceleratorLabel,
  isSingleModifierShortcut,
  keyboardEventToAccelerator,
  normalizeShortcut,
  shortcutsCollide,
  type KeyEventLike,
} from "./shortcut-recorder";

/** Every core screen / section that can receive a custom keyboard shortcut. */
export type NavShortcutSectionId = "browser" | "board" | "apps" | "agents" | "clips" | "memory" | "settings";

/** Canonical target key for a user-assigned in-app navigation shortcut. */
export type NavShortcutTargetKey =
  | `app:${string}`
  | `section:${NavShortcutSectionId}`
  | `project:${string}`;

/** Persisted mapping from target key → Electron accelerator string (e.g. `"Alt+S"`, `"Shift+CommandOrControl+B"`). */
export type NavShortcutMap = Record<string, string>;

export const NAV_SHORTCUTS_STORAGE_KEY = "helm.navShortcuts";

export const NAV_SHORTCUT_SECTION_LABELS: Record<NavShortcutSectionId, string> = {
  browser: "Browser",
  board: "Board",
  apps: "Apps",
  agents: "Chat",
  clips: "Clips",
  memory: "Memory",
  settings: "Settings",
};

export const NAV_SHORTCUT_SECTIONS: readonly NavShortcutSectionId[] = [
  "browser",
  "board",
  "apps",
  "agents",
  "clips",
  "memory",
  "settings",
];

export const navShortcutKeyForApp = (appId: string): NavShortcutTargetKey => `app:${appId}`;
export const navShortcutKeyForSection = (section: NavShortcutSectionId): NavShortcutTargetKey => `section:${section}`;
export const navShortcutKeyForProject = (projectId: string): NavShortcutTargetKey => `project:${projectId}`;

export function isValidNavShortcutTargetKey(key: string): key is NavShortcutTargetKey {
  if (key.startsWith("app:") && key.length > 4) return true;
  if (key.startsWith("project:") && key.length > 8) return true;
  if (key.startsWith("section:")) {
    return (NAV_SHORTCUT_SECTIONS as readonly string[]).includes(key.slice("section:".length));
  }
  return false;
}

/** Read saved navigation shortcuts from localStorage (SSR-safe, resilient to malformed JSON). */
export function readNavShortcuts(): NavShortcutMap {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(NAV_SHORTCUTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: NavShortcutMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (isValidNavShortcutTargetKey(key) && typeof value === "string" && value.trim()) {
        out[key] = value.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Persist navigation shortcuts to localStorage (best-effort, SSR-safe). */
export function writeNavShortcuts(map: NavShortcutMap): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(NAV_SHORTCUTS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* ignore storage errors */
  }
}

/**
 * OS / text-editing shortcuts that must never be stolen by a navigation jump so copy/paste/undo/quit
 * and cursor word-navigation keep working in every input and web page.
 */
const RESERVED_EDITING_SHORTCUTS: ReadonlyArray<{ accel: string; reason: string }> = [
  { accel: "CommandOrControl+C", reason: "Copy" },
  { accel: "CommandOrControl+V", reason: "Paste" },
  { accel: "CommandOrControl+X", reason: "Cut" },
  { accel: "CommandOrControl+A", reason: "Select all" },
  { accel: "CommandOrControl+Z", reason: "Undo" },
  { accel: "Shift+CommandOrControl+Z", reason: "Redo" },
  { accel: "CommandOrControl+Q", reason: "Quit Helm" },
  { accel: "CommandOrControl+Left", reason: "Move cursor to line start" },
  { accel: "CommandOrControl+Right", reason: "Move cursor to line end" },
  { accel: "CommandOrControl+Up", reason: "Move cursor to top" },
  { accel: "CommandOrControl+Down", reason: "Move cursor to bottom" },
  { accel: "CommandOrControl+Backspace", reason: "Delete line" },
  { accel: "CommandOrControl+Delete", reason: "Delete to end" },
  { accel: "Alt+Left", reason: "Move cursor one word left" },
  { accel: "Alt+Right", reason: "Move cursor one word right" },
  { accel: "Alt+Up", reason: "Move cursor up" },
  { accel: "Alt+Down", reason: "Move cursor down" },
  { accel: "Alt+Backspace", reason: "Delete word" },
  { accel: "Alt+Delete", reason: "Delete next word" },
];

/** Built-in Helm shortcuts that a custom shortcut can override, with a heads-up note in the recorder. */
const BUILTIN_HELM_SHORTCUTS: ReadonlyArray<{ accel: string; label: string }> = [
  { accel: "CommandOrControl+P", label: "Command Palette" },
  { accel: "CommandOrControl+\\", label: "Toggle sidebar" },
  { accel: "CommandOrControl+T", label: "New tab / chat" },
  { accel: "CommandOrControl+W", label: "Close tab / chat" },
  { accel: "CommandOrControl+,", label: "Settings" },
  { accel: "CommandOrControl+L", label: "Focus address bar" },
  { accel: "CommandOrControl+R", label: "Reload tab" },
  { accel: "CommandOrControl+F", label: "Find in page" },
  { accel: "CommandOrControl+[", label: "Previous view" },
  { accel: "CommandOrControl+]", label: "Next view" },
  { accel: "Shift+CommandOrControl+C", label: "Copy URL" },
  { accel: "Shift+CommandOrControl+T", label: "Reopen closed tab" },
  { accel: "Shift+CommandOrControl+2", label: "Clips" },
  ...Array.from({ length: 9 }, (_, i) => ({ accel: `CommandOrControl+${i + 1}`, label: `Tab / sidebar #${i + 1}` })),
];

export type NavShortcutValidation =
  | { ok: true; warning?: string }
  | { ok: false; error: string };

/** Validate a candidate custom navigation accelerator before assigning it. */
export function validateNavShortcut(accelerator: string, isMac: boolean): NavShortcutValidation {
  const trimmed = accelerator.trim();
  if (!trimmed) return { ok: true };
  if (isSingleModifierShortcut(trimmed)) {
    return { ok: false, error: "Navigation shortcuts need a key combination (like Option+S or Cmd+Shift+B), not a single modifier." };
  }
  const reserved = RESERVED_EDITING_SHORTCUTS.find((entry) => shortcutsCollide(trimmed, entry.accel, isMac));
  if (reserved) {
    return {
      ok: false,
      error: `${formatAcceleratorLabel(trimmed, isMac)} is reserved for ${reserved.reason}. Pick another combination.`,
    };
  }
  const builtIn = BUILTIN_HELM_SHORTCUTS.find((entry) => shortcutsCollide(trimmed, entry.accel, isMac));
  if (builtIn) {
    return {
      ok: true,
      warning: `Overrides Helm's built-in ${builtIn.label} shortcut.`,
    };
  }
  return { ok: true };
}

/** Find another target that already holds `accelerator` (ignoring `excludeTarget`). */
export function findNavShortcutConflict(
  map: NavShortcutMap,
  accelerator: string,
  excludeTarget: NavShortcutTargetKey | undefined,
  isMac: boolean,
): NavShortcutTargetKey | undefined {
  if (!accelerator.trim()) return undefined;
  for (const [key, existing] of Object.entries(map)) {
    if (key === excludeTarget || !isValidNavShortcutTargetKey(key)) continue;
    if (shortcutsCollide(existing, accelerator, isMac)) return key;
  }
  return undefined;
}

/**
 * Return a new `NavShortcutMap` with `target` set to `accelerator` (or cleared if blank).
 * Automatically clears the same shortcut from any other target so bindings stay 1:1.
 */
export function assignNavShortcut(
  map: NavShortcutMap,
  target: NavShortcutTargetKey,
  accelerator: string | undefined,
  isMac: boolean,
): NavShortcutMap {
  const next: NavShortcutMap = { ...map };
  const trimmed = accelerator?.trim() ?? "";
  if (!trimmed) {
    delete next[target];
    return next;
  }
  for (const [key, existing] of Object.entries(next)) {
    if (key !== target && shortcutsCollide(existing, trimmed, isMac)) {
      delete next[key];
    }
  }
  next[target] = trimmed;
  return next;
}

/** Format a custom navigation shortcut for display (`⌥ S` on macOS, `Alt + S` elsewhere). */
export function formatNavShortcut(accelerator: string | undefined, isMac: boolean): string | undefined {
  const trimmed = accelerator?.trim();
  if (!trimmed) return undefined;
  return formatAcceleratorLabel(trimmed, isMac);
}

/** Human-readable label for any shortcut target (Web App name, core screen name, or Project name). */
export function navShortcutTargetLabel(
  target: NavShortcutTargetKey,
  context: { webApps?: readonly Pick<WebApp, "id" | "name">[]; projects?: readonly Pick<Project, "id" | "name">[] } = {},
): string {
  if (target.startsWith("section:")) {
    const section = target.slice("section:".length) as NavShortcutSectionId;
    return NAV_SHORTCUT_SECTION_LABELS[section] ?? section;
  }
  if (target.startsWith("app:")) {
    const id = target.slice("app:".length);
    return context.webApps?.find((app) => app.id === id)?.name ?? "Site";
  }
  if (target.startsWith("project:")) {
    const id = target.slice("project:".length);
    return context.projects?.find((project) => project.id === id)?.name ?? "Project";
  }
  return target;
}

/** Find the target key whose custom shortcut matches a DOM key event (or `undefined`). */
export function findNavShortcutTarget(
  map: NavShortcutMap,
  event: KeyEventLike,
  isMac: boolean,
): NavShortcutTargetKey | undefined {
  const entries = Object.entries(map);
  if (entries.length === 0) return undefined;
  const captured = keyboardEventToAccelerator(event, isMac);
  if (!captured.ok) return undefined;
  const pressed = normalizeShortcut(captured.accelerator, isMac);
  if (!pressed) return undefined;
  for (const [key, accel] of entries) {
    if (!isValidNavShortcutTargetKey(key)) continue;
    if (normalizeShortcut(accel, isMac) === pressed) return key;
  }
  return undefined;
}

export interface NavShortcutActivationState {
  webApps: readonly Pick<WebApp, "id">[];
  projects: readonly Pick<Project, "id" | "archivedAt">[];
  threads: readonly Pick<Thread, "id" | "status" | "handoff">[];
  threadId?: ThreadId;
  chatDraft: boolean;
  openWebApp(appId: string, tabId?: number): void;
  openBrowser(tabId?: number): void;
  openChat(): void;
  openSettings(tab?: "memory"): void;
  navigate(section: "board" | "apps" | "agents" | "clips" | "memory"): void;
  openProjectChat(projectId: ProjectId): void | Promise<unknown>;
}

/**
 * Jump directly to `target` from anywhere in Helm (bypassing `navScope` lock).
 * Returns `false` if the target (e.g. a removed Web App or archived project) no longer exists.
 */
export function activateNavShortcutTarget(target: NavShortcutTargetKey, state: NavShortcutActivationState): boolean {
  if (target.startsWith("app:")) {
    const appId = target.slice("app:".length);
    if (!state.webApps.some((app) => app.id === appId)) return false;
    state.openWebApp(appId);
    return true;
  }
  if (target.startsWith("project:")) {
    const projectId = target.slice("project:".length) as ProjectId;
    if (!state.projects.some((project) => project.id === projectId && !project.archivedAt)) return false;
    void Promise.resolve(state.openProjectChat(projectId)).catch(() => {});
    return true;
  }
  const section = target.slice("section:".length) as NavShortcutSectionId;
  if (section === "browser") {
    state.openBrowser();
    return true;
  }
  if (section === "agents") {
    const hasActiveThread = Boolean(
      state.chatDraft
      || (state.threadId && state.threads.some((t) => t.id === state.threadId && t.status === "active" && !t.handoff)),
    );
    if (hasActiveThread) state.navigate("agents");
    else state.openChat();
    return true;
  }
  if (section === "memory") {
    state.openSettings("memory");
    return true;
  }
  if (section === "settings") {
    state.openSettings();
    return true;
  }
  state.navigate(section);
  return true;
}

/* ------------------------------------------------------------------------ */
/* Recording pause guard (in-memory, shared across all ShortcutRecorders)   */
/* ------------------------------------------------------------------------ */

let recordingDepth = 0;

/** Pause live custom navigation shortcut dispatch while a shortcut recorder is capturing keys. */
export function setNavShortcutRecording(active: boolean): void {
  recordingDepth = Math.max(0, recordingDepth + (active ? 1 : -1));
}

/** True while any shortcut recorder is actively capturing a key combination. */
export function isNavShortcutRecording(): boolean {
  return recordingDepth > 0;
}

/** Test-only reset for `recordingDepth`. */
export function resetNavShortcutRecording(): void {
  recordingDepth = 0;
}
