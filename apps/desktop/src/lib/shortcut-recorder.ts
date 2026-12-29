/**
 * Arbitrary global-shortcut recorder helpers for Electron `globalShortcut.register`.
 *
 * Uses `event.code` first so macOS Option+Key combinations (where `event.key` turns into
 * dead keys or Unicode symbols like `∂`, `√`, or `\u00a0`) still map cleanly to valid
 * Electron accelerators (`Alt+D`, `Alt+V`, `Alt+Space`, `Control+Alt+Space`, `F5`, etc.).
 */

export interface KeyEventLike {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

const MODIFIER_KEYS = new Set([
  "Meta",
  "Control",
  "Alt",
  "Shift",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Fn",
  "FnLock",
  "Super",
  "Hyper",
  "OS",
  "Dead",
  "Process",
  "Unidentified",
]);

const CODE_TO_ACCEL_KEY: Record<string, string> = {
  Space: "Space",
  Tab: "Tab",
  Enter: "Return",
  NumpadEnter: "Return",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  NumpadAdd: "numadd",
  NumpadSubtract: "numsub",
  NumpadMultiply: "nummult",
  NumpadDivide: "numdiv",
  NumpadDecimal: "numdec",
};

const KEY_FALLBACK_MAP: Record<string, string> = {
  " ": "Space",
  "\u00a0": "Space",
  Spacebar: "Space",
  Enter: "Return",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
};

function resolveMainKey(event: KeyEventLike): { key: string; isFunctionKey: boolean } | null {
  const code = event.code ?? "";
  if (/^Key[A-Z]$/.test(code)) {
    return { key: code.slice(3), isFunctionKey: false };
  }
  if (/^Digit[0-9]$/.test(code)) {
    return { key: code.slice(5), isFunctionKey: false };
  }
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) {
    return { key: code, isFunctionKey: true };
  }
  if (/^Numpad[0-9]$/.test(code)) {
    return { key: `num${code.slice(6)}`, isFunctionKey: false };
  }
  if (CODE_TO_ACCEL_KEY[code]) {
    return { key: CODE_TO_ACCEL_KEY[code]!, isFunctionKey: false };
  }

  const rawKey = event.key;
  if (!rawKey || MODIFIER_KEYS.has(rawKey)) return null;
  if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(rawKey)) {
    return { key: rawKey.toUpperCase(), isFunctionKey: true };
  }
  if (KEY_FALLBACK_MAP[rawKey]) {
    return { key: KEY_FALLBACK_MAP[rawKey]!, isFunctionKey: false };
  }
  if (rawKey.length === 1 && /^[a-z0-9\-=[\]\\;',./`]$/i.test(rawKey)) {
    return { key: rawKey.toUpperCase(), isFunctionKey: false };
  }
  return null;
}

export type ShortcutCaptureResult =
  | { ok: true; accelerator: string }
  | { ok: false; reason: "modifier-only" | "cancel" | "needs-modifier" | "unsupported" };

/**
 * Convert an arbitrary DOM `KeyboardEvent` into an Electron `globalShortcut` accelerator.
 * - Accepts any combination of Cmd / Ctrl / Option / Shift + any main key.
 * - Accepts standalone Function keys (`F1`–`F24`).
 * - Rejects bare printable keys or Shift+letter so normal typing is never hijacked globally.
 */
export function keyboardEventToAccelerator(event: KeyEventLike, isMac = false): ShortcutCaptureResult {
  if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
    return { ok: false, reason: "cancel" };
  }
  if (MODIFIER_KEYS.has(event.key)) {
    return { ok: false, reason: "modifier-only" };
  }

  const resolved = resolveMainKey(event);
  if (!resolved) {
    return { ok: false, reason: "unsupported" };
  }

  const mods: string[] = [];
  if (isMac) {
    if (event.ctrlKey) mods.push("Control");
    if (event.altKey) mods.push("Alt");
    if (event.shiftKey) mods.push("Shift");
    if (event.metaKey) mods.push("CommandOrControl");
  } else {
    if (event.ctrlKey) mods.push("CommandOrControl");
    if (event.altKey) mods.push("Alt");
    if (event.shiftKey) mods.push("Shift");
    if (event.metaKey) mods.push("Super");
  }

  const hasNonShiftMod = Boolean(event.metaKey || event.ctrlKey || event.altKey);
  if (!resolved.isFunctionKey && !hasNonShiftMod) {
    return { ok: false, reason: "needs-modifier" };
  }

  return { ok: true, accelerator: [...mods, resolved.key].join("+") };
}

/** Format an Electron accelerator cleanly for display (e.g. `⌥ Space` on macOS, `Alt + Space` elsewhere). */
export function formatAccelerator(accelerator: string, isMac = false): string {
  const parts = accelerator.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return "Not set";
  const mapped = parts.map((part) => {
    const lower = part.toLowerCase();
    if (lower === "commandorcontrol" || lower === "cmdorctrl") return isMac ? "⌘" : "Ctrl";
    if (lower === "command" || lower === "cmd") return "⌘";
    if (lower === "control" || lower === "ctrl") return isMac ? "⌃" : "Ctrl";
    if (lower === "alt" || lower === "option") return isMac ? "⌥" : "Alt";
    if (lower === "shift") return isMac ? "⇧" : "Shift";
    if (lower === "super" || lower === "meta") return isMac ? "⌘" : "Win";
    if (lower === "return") return "↵";
    if (lower === "backspace") return "⌫";
    if (lower === "up") return "↑";
    if (lower === "down") return "↓";
    if (lower === "left") return "←";
    if (lower === "right") return "→";
    return part.length === 1 ? part.toUpperCase() : part;
  });
  return isMac ? mapped.join(" ") : mapped.join(" + ");
}

/**
 * Canonical comparison key for a shortcut (case-insensitive, modifier order and aliases ignored), so
 * `CommandOrControl+Space`, `Space+Cmd` and `command+space` all compare equal on macOS.
 */
export function normalizeShortcut(shortcut: string, isMac = false): string {
  const trimmed = shortcut.trim();
  if (!trimmed) return "";
  if (isSingleModifierShortcut(trimmed)) return trimmed.toLowerCase();
  const alias = (part: string): string => {
    const lower = part.toLowerCase();
    if (lower === "commandorcontrol" || lower === "cmdorctrl") return isMac ? "command" : "control";
    if (lower === "command" || lower === "cmd") return "command";
    if (lower === "control" || lower === "ctrl") return "control";
    if (lower === "alt" || lower === "option" || lower === "altgr") return "alt";
    if (lower === "super" || lower === "meta") return isMac ? "command" : "super";
    return lower;
  };
  const modifierOrder = ["command", "control", "alt", "shift", "super"];
  const parts = trimmed.split("+").map((p) => alias(p.trim())).filter(Boolean);
  const mods = [...new Set(parts.filter((p) => modifierOrder.includes(p)))].sort((a, b) => modifierOrder.indexOf(a) - modifierOrder.indexOf(b));
  const keys = parts.filter((p) => !modifierOrder.includes(p));
  return [...mods, ...keys].join("+");
}

/** True when two configured shortcuts would fire on the same key press (both must be non-empty). */
export function shortcutsCollide(a: string | undefined, b: string | undefined, isMac = false): boolean {
  const left = normalizeShortcut(a ?? "", isMac);
  return Boolean(left) && left === normalizeShortcut(b ?? "", isMac);
}

/* ------------------------------------------------------------------------ */
/* Bare single-modifier hotkeys (e.g. tap Right Option)                     */
/* ------------------------------------------------------------------------ */

/**
 * Canonical single-modifier shortcut tokens. They live in the same `shortcut` config string as
 * Electron accelerators (no schema migration). Electron's `globalShortcut` cannot bind a bare
 * modifier, so on macOS the main process listens via the bundled `helm-modifier-key` CGEventTap helper.
 */
export type SingleModifierShortcut =
  | "RightOption"
  | "LeftOption"
  | "RightCommand"
  | "LeftCommand"
  | "RightControl"
  | "LeftControl"
  | "RightShift"
  | "LeftShift"
  | "Fn";

export interface SingleModifierShortcutInfo {
  id: SingleModifierShortcut;
  /** macOS label, e.g. `Right Option (⌥)`. */
  label: string;
  /** Label on Windows/Linux keyboards, e.g. `Right Alt`. */
  otherLabel: string;
  /** macOS virtual key code (`CGKeyCode`) reported in `flagsChanged` events. */
  macKeyCode: number;
  /** DOM `KeyboardEvent.code` values that map to this modifier. */
  codes: readonly string[];
}

export const SINGLE_MODIFIER_SHORTCUTS: readonly SingleModifierShortcutInfo[] = [
  { id: "RightOption", label: "Right Option (⌥)", otherLabel: "Right Alt", macKeyCode: 61, codes: ["AltRight"] },
  { id: "LeftOption", label: "Left Option (⌥)", otherLabel: "Left Alt", macKeyCode: 58, codes: ["AltLeft"] },
  { id: "RightCommand", label: "Right Command (⌘)", otherLabel: "Right Win", macKeyCode: 54, codes: ["MetaRight", "OSRight"] },
  { id: "LeftCommand", label: "Left Command (⌘)", otherLabel: "Left Win", macKeyCode: 55, codes: ["MetaLeft", "OSLeft"] },
  { id: "RightControl", label: "Right Control (⌃)", otherLabel: "Right Ctrl", macKeyCode: 62, codes: ["ControlRight"] },
  { id: "LeftControl", label: "Left Control (⌃)", otherLabel: "Left Ctrl", macKeyCode: 59, codes: ["ControlLeft"] },
  { id: "RightShift", label: "Right Shift (⇧)", otherLabel: "Right Shift", macKeyCode: 60, codes: ["ShiftRight"] },
  { id: "LeftShift", label: "Left Shift (⇧)", otherLabel: "Left Shift", macKeyCode: 56, codes: ["ShiftLeft"] },
  { id: "Fn", label: "Fn (🌐)", otherLabel: "Fn", macKeyCode: 63, codes: ["Fn"] },
];

const SINGLE_MODIFIER_BY_ID = new Map<string, SingleModifierShortcutInfo>(SINGLE_MODIFIER_SHORTCUTS.map((m) => [m.id, m]));
const SINGLE_MODIFIER_BY_CODE = new Map<string, SingleModifierShortcutInfo>(
  SINGLE_MODIFIER_SHORTCUTS.flatMap((m) => m.codes.map((code) => [code, m] as const)),
);

/** Whether an accelerator holds Cmd, Ctrl or Alt / Option, so plain typing can never set it off. */
export const hasModifier = (shortcut: string): boolean =>
  shortcut.split("+").slice(0, -1).some((part) => /^(cmd|command|ctrl|control|cmdorctrl|commandorcontrol|alt|option|altgr|super|meta)$/i.test(part.trim()));

export function isSingleModifierShortcut(shortcut: string): shortcut is SingleModifierShortcut {
  return SINGLE_MODIFIER_BY_ID.has(shortcut.trim());
}

export function singleModifierInfo(shortcut: string): SingleModifierShortcutInfo | undefined {
  return SINGLE_MODIFIER_BY_ID.get(shortcut.trim());
}

/** Map a DOM `KeyboardEvent.code` (`AltRight`, `MetaLeft`, …) to its single-modifier token. */
export function modifierFromKeyboardCode(code: string | undefined): SingleModifierShortcut | undefined {
  return code ? SINGLE_MODIFIER_BY_CODE.get(code)?.id : undefined;
}

/** Display label for either a single-modifier token or a regular Electron accelerator. */
export function formatAcceleratorLabel(shortcut: string, isMac = false): string {
  const info = singleModifierInfo(shortcut);
  if (info) return isMac ? info.label : info.otherLabel;
  return formatAccelerator(shortcut, isMac);
}

export type ShortcutRecordResult = ShortcutCaptureResult | { ok: false; reason: "pending" };

/**
 * Stateful recorder that accepts both `modifier+key` combos (captured on keydown, as before) and a
 * bare modifier tap: press a modifier, release it with no other key in between → `RightOption` etc.
 */
export function createShortcutRecorder(isMac = false) {
  let pendingModifier: SingleModifierShortcut | undefined;
  return {
    keyDown(event: KeyEventLike): ShortcutRecordResult {
      const modifier = modifierFromKeyboardCode(event.code);
      if (modifier) {
        // First modifier pressed becomes the candidate; a second one disqualifies the bare tap.
        pendingModifier = pendingModifier === undefined && !hasOtherModifier(event, modifier) ? modifier : undefined;
        return { ok: false, reason: "pending" };
      }
      pendingModifier = undefined;
      return keyboardEventToAccelerator(event, isMac);
    },
    keyUp(event: KeyEventLike): ShortcutRecordResult {
      const modifier = modifierFromKeyboardCode(event.code);
      const candidate = pendingModifier;
      pendingModifier = undefined;
      if (modifier && candidate === modifier) return { ok: true, accelerator: modifier };
      return { ok: false, reason: "pending" };
    },
    reset() {
      pendingModifier = undefined;
    },
  };
}

function hasOtherModifier(event: KeyEventLike, self: SingleModifierShortcut): boolean {
  const family = self.replace(/^(Left|Right)/, "");
  return Boolean(
    (event.metaKey && family !== "Command")
    || (event.ctrlKey && family !== "Control")
    || (event.altKey && family !== "Option")
    || (event.shiftKey && family !== "Shift"),
  );
}
