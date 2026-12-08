const modifiersByName: Record<string, number> = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8 };
const keyCodes: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Escape: 27,
  " ": 32, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38,
  ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46, Meta: 91,
};

export function keyEvent(action: "down" | "up" | "char", key: string, code?: string, text?: string, keyCode?: number, modifiers = 0) {
  const character = action === "up" || modifiers & 7 ? undefined : text ?? (key === "Enter" ? "\r" : key.length === 1 ? key : undefined);
  const virtualCode = keyCode ?? keyCodes[key] ?? (/^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0)
    : /^F([1-9]|1[0-2])$/.test(key) ? 111 + Number(key.slice(1)) : undefined);
  const physicalCode = code ?? (/^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}`
    : key === " " ? "Space" : key in modifiersByName ? `${key}Left` : key);
  return {
    type: action === "up" ? "keyUp" : action === "char" ? "char" : character ? "keyDown" : "rawKeyDown",
    key, code: physicalCode, text: character, windowsVirtualKeyCode: virtualCode, modifiers,
  };
}

export function keyChord(chord: string, modifiers = 0) {
  const parts = chord === "+" ? [chord] : chord.split("+");
  const key = parts.pop() || "+";
  for (const modifier of parts) {
    if (!modifiersByName[modifier]) throw new Error(`Unknown key modifier: ${modifier}`);
    modifiers |= modifiersByName[modifier];
  }
  return [
    keyEvent("down", key, undefined, undefined, undefined, modifiers),
    keyEvent("up", key, undefined, undefined, undefined, modifiers),
  ];
}
