/**
 * In-page script fragments shared by helmd's CDP browser and Helm Desktop's
 * Electron runner. Each `*_BODY` runs inside {@link findRef} with `el` bound
 * to the `data-helm-ref` element.
 */

/** Wrap `body` in an IIFE that resolves `el` from a snapshot ref (or throws). */
export const findRef = (ref: string, body: string) => `(() => {
  const el = document.querySelector('[data-helm-ref=' + CSS.escape(${JSON.stringify(ref)}) + ']');
  if (!el) throw new Error('Unknown ref. Take a fresh ARIA snapshot.');
  ${body}
})()`;

/**
 * Scroll `el` into view and return a click point strictly inside both the
 * element's visible part and the viewport. Throws when nothing of it is on screen.
 */
const CLICK_GEOMETRY = `
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rect = el.getBoundingClientRect();
  if (!rect.width || !rect.height) throw new Error('Element is not visible.');
  const vw = innerWidth, vh = innerHeight;
  if (rect.right <= 0 || rect.left >= vw || rect.bottom <= 0 || rect.top >= vh) throw new Error('Element is outside the viewport.');
  const clamp = (v, max) => Math.min(Math.max(v, 0), Math.max(0, max - 1));
  const left = Math.max(0, rect.left), right = Math.min(vw, rect.right);
  const top = Math.max(0, rect.top), bottom = Math.min(vh, rect.bottom);
  const point = { x: clamp((left + right) / 2, vw), y: clamp((top + bottom) / 2, vh) };
`;

export const CLICK_POINT_BODY = `${CLICK_GEOMETRY}
  return point;
`;

/**
 * Click via DOM events for hidden views, where Chromium drops synthesized CDP
 * mouse input. `el.click()` fires the real click (link navigation, form submit,
 * framework handlers) exactly once.
 */
export const DOM_CLICK_BODY = `${CLICK_GEOMETRY}
  const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: point.x, clientY: point.y, button: 0 };
  const pointer = (type, extra) => el.dispatchEvent(typeof PointerEvent === 'function'
    ? new PointerEvent(type, { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true, ...extra })
    : new MouseEvent(type, { ...init, ...extra }));
  const mouse = (type, extra) => el.dispatchEvent(new MouseEvent(type, { ...init, ...extra }));
  pointer('pointerover'); mouse('mouseover');
  pointer('pointerenter', { bubbles: false, cancelable: false }); mouse('mouseenter', { bubbles: false, cancelable: false });
  pointer('pointerdown', { buttons: 1 }); mouse('mousedown', { buttons: 1 });
  if (typeof el.focus === 'function' && (el.tabIndex >= 0 || el.isContentEditable)) el.focus({ preventScroll: true });
  pointer('pointerup', { buttons: 0 }); mouse('mouseup', { buttons: 0 });
  el.click();
  return point;
`;

/** Focus `el` (for `press` with a ref). */
export const FOCUS_REF_BODY = `
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  el.focus();
  if (document.activeElement !== el && !el.contains(document.activeElement)) throw new Error('Element cannot be focused.');
`;

/** Focus and select an editable `el` before text insertion. */
export const TYPE_PREPARE_BODY = `
  el.focus();
  if (document.activeElement !== el) throw new Error('Element cannot be focused.');
  if (el.isContentEditable) {
    getSelection().selectAllChildren(el);
  } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (el.disabled || el.readOnly) throw new Error('Element is read-only.');
    el.select();
  } else {
    throw new Error('Element is not editable.');
  }
`;

/**
 * Hidden-view fallback for `type`: if `Input.insertText` did not land, set the
 * value through the native setter (so React/Vue trackers notice) or
 * `execCommand` for contentEditable, then fire bubbling `input` + `change`.
 * Returns whether the fallback was needed.
 */
export const domTypeFallbackBody = (text: string) => `
  const text = ${JSON.stringify(text)};
  const current = el.isContentEditable ? el.textContent : el.value;
  if (current === text) return false;
  if (el.isContentEditable) {
    el.focus();
    getSelection().selectAllChildren(el);
    if (!document.execCommand('insertText', false, text)) el.textContent = text;
  } else {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, text); else el.value = text;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
`;

const DOM_KEY_CODES: Record<string, string> = { Enter: "Enter", Tab: "Tab", Escape: "Escape", Backspace: "Backspace", " ": "Space" };

/**
 * Hidden-view `press`: dispatch DOM `keydown`/`keyup` on the focused element.
 * Enter on a link/button activates it, and inside a form submits it, unless
 * `keydown` was prevented.
 */
export function domPressScript(chord: string, modifiers = 0): string {
  const parts = chord === "+" ? [chord] : chord.split("+");
  const key = parts.pop() || "+";
  const mods = new Set(parts.map((part) => part === "Ctrl" ? "Control" : part));
  const init = {
    key,
    code: DOM_KEY_CODES[key] ?? (/^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : key),
    altKey: mods.has("Alt") || !!(modifiers & 1),
    ctrlKey: mods.has("Control") || !!(modifiers & 2),
    metaKey: mods.has("Meta") || !!(modifiers & 4),
    shiftKey: mods.has("Shift") || !!(modifiers & 8),
    bubbles: true, cancelable: true, composed: true,
  };
  return `(() => {
    const target = document.activeElement || document.body;
    const init = ${JSON.stringify(init)};
    const proceed = target.dispatchEvent(new KeyboardEvent('keydown', init));
    if (proceed && init.key === 'Enter' && !init.altKey && !init.ctrlKey && !init.metaKey) {
      if ((target.tagName === 'A' && target.hasAttribute('href')) || target.tagName === 'BUTTON'
        || (target.tagName === 'INPUT' && ['submit', 'button', 'reset', 'image'].includes(target.type))) {
        target.click();
      } else if (target.tagName === 'INPUT' && target.form) {
        const form = target.form;
        if (typeof form.requestSubmit === 'function') form.requestSubmit(); else form.submit();
      }
    }
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    return proceed;
  })()`;
}
