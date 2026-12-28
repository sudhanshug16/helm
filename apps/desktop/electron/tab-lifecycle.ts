/**
 * Tab Page Lifecycle freezing + in-memory scroll & form-draft snapshot/restore.
 *
 * Pure helper module (zero Electron runtime imports) so it can be unit-tested cleanly.
 *
 * Security & UX guarantees:
 *  - Snapshots live strictly in RAM on the Tab object and are NEVER written to disk.
 *  - Password, hidden, file, OTP, credit-card, and token/secret fields are NEVER captured.
 *  - Restoring only fills fields that are currently empty or unchanged from their defaultValue,
 *    and dispatches native prototype setters + `input`/`change` events for React/Vue controlled forms.
 *  - Scroll restoration retries briefly for SPA hydration and cancels immediately on user input.
 */
import type { CdpDebugger } from "./browser-core";

export interface TabScrollerState {
  selector: string;
  index: number;
  scrollTop: number;
  scrollLeft: number;
}

export interface TabFieldDraft {
  tag: "input" | "textarea" | "select" | "contenteditable";
  inputType?: string;
  id?: string;
  name?: string;
  ariaLabel?: string;
  placeholder?: string;
  index: number;
  value?: string;
  checked?: boolean;
  selectedValues?: string[];
}

export interface TabStateSnapshot {
  url: string;
  capturedAt: number;
  scrollX: number;
  scrollY: number;
  scrollers: TabScrollerState[];
  drafts: TabFieldDraft[];
}

export interface TabLifecycleDebugger extends CdpDebugger {
  detach(): void;
}

const MAX_DRAFTS = 30;
const MAX_FIELD_CHARS = 32_768;
const MAX_TOTAL_DRAFT_CHARS = 128_000;
const MAX_SCROLLERS = 20;

/** Input names / IDs / labels that must NEVER be captured into a tab state snapshot. */
export const SENSITIVE_FIELD_RE = /passw|pwd|secret|token|otp|one.?time|2fa|mfa|totp|cvv|cvc|csc|card.?num|cc.?num|credit.?card|expir|ssn|tax.?id|pin\b|api.?key|private.?key/i;

/** Normalize a tab URL (`origin + pathname + search`) for matching a saved state snapshot on wake. */
export function normalizeSnapshotUrl(raw: string | undefined): string {
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return "";
  }
}

/** Validate and bound raw data returned by `buildCaptureTabStateScript()`. */
export function parseTabStateSnapshot(raw: unknown, expectedUrl: string, capturedAt = Date.now()): TabStateSnapshot | undefined {
  const normUrl = normalizeSnapshotUrl(expectedUrl);
  if (!normUrl || !raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const rawUrl = typeof obj.url === "string" ? normalizeSnapshotUrl(obj.url) : normUrl;
  if (rawUrl && rawUrl !== normUrl) return undefined;

  const scrollX = typeof obj.scrollX === "number" && Number.isFinite(obj.scrollX) && obj.scrollX >= 0 ? Math.round(obj.scrollX) : 0;
  const scrollY = typeof obj.scrollY === "number" && Number.isFinite(obj.scrollY) && obj.scrollY >= 0 ? Math.round(obj.scrollY) : 0;

  const scrollers: TabScrollerState[] = [];
  if (Array.isArray(obj.scrollers)) {
    for (const item of obj.scrollers) {
      if (scrollers.length >= MAX_SCROLLERS) break;
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const selector = typeof rec.selector === "string" ? rec.selector.slice(0, 200) : "";
      const index = typeof rec.index === "number" && Number.isInteger(rec.index) && rec.index >= 0 ? rec.index : -1;
      const scrollTop = typeof rec.scrollTop === "number" && Number.isFinite(rec.scrollTop) && rec.scrollTop >= 0 ? Math.round(rec.scrollTop) : 0;
      const scrollLeft = typeof rec.scrollLeft === "number" && Number.isFinite(rec.scrollLeft) && rec.scrollLeft >= 0 ? Math.round(rec.scrollLeft) : 0;
      if (!selector || index < 0 || (scrollTop === 0 && scrollLeft === 0)) continue;
      scrollers.push({ selector, index, scrollTop, scrollLeft });
    }
  }

  const drafts: TabFieldDraft[] = [];
  let totalChars = 0;
  if (Array.isArray(obj.drafts)) {
    for (const item of obj.drafts) {
      if (drafts.length >= MAX_DRAFTS || totalChars >= MAX_TOTAL_DRAFT_CHARS) break;
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const tag = rec.tag;
      if (tag !== "input" && tag !== "textarea" && tag !== "select" && tag !== "contenteditable") continue;
      const inputType = typeof rec.inputType === "string" ? rec.inputType.toLowerCase().slice(0, 32) : undefined;
      if (tag === "input" && (inputType === "password" || inputType === "hidden" || inputType === "file")) continue;
      const id = typeof rec.id === "string" && rec.id ? rec.id.slice(0, 160) : undefined;
      const name = typeof rec.name === "string" && rec.name ? rec.name.slice(0, 160) : undefined;
      const ariaLabel = typeof rec.ariaLabel === "string" && rec.ariaLabel ? rec.ariaLabel.slice(0, 160) : undefined;
      const placeholder = typeof rec.placeholder === "string" && rec.placeholder ? rec.placeholder.slice(0, 160) : undefined;
      const hint = [id, name, ariaLabel, placeholder].filter(Boolean).join(" ");
      if (hint && SENSITIVE_FIELD_RE.test(hint)) continue;
      const index = typeof rec.index === "number" && Number.isInteger(rec.index) && rec.index >= 0 ? rec.index : 0;
      const draft: TabFieldDraft = {
        tag,
        ...(inputType && { inputType }),
        ...(id && { id }),
        ...(name && { name }),
        ...(ariaLabel && { ariaLabel }),
        ...(placeholder && { placeholder }),
        index,
      };
      if (typeof rec.checked === "boolean") {
        draft.checked = rec.checked;
      } else if (Array.isArray(rec.selectedValues)) {
        const vals = rec.selectedValues.filter((v): v is string => typeof v === "string").slice(0, 20).map((v) => v.slice(0, 500));
        if (vals.length === 0) continue;
        draft.selectedValues = vals;
      } else if (typeof rec.value === "string") {
        if (!rec.value || rec.value.length > MAX_FIELD_CHARS) continue;
        if (totalChars + rec.value.length > MAX_TOTAL_DRAFT_CHARS) continue;
        draft.value = rec.value;
        totalChars += rec.value.length;
      } else {
        continue;
      }
      drafts.push(draft);
    }
  }

  if (scrollX === 0 && scrollY === 0 && scrollers.length === 0 && drafts.length === 0) {
    return undefined;
  }
  return { url: normUrl, capturedAt, scrollX, scrollY, scrollers, drafts };
}

/**
 * Self-contained page script that captures scroll positions + unsaved non-sensitive form drafts.
 * Runs inside the tab's renderer via `webContents.executeJavaScript(..., false)`.
 */
export function buildCaptureTabStateScript(): string {
  return `(() => {
    try {
      const SENSITIVE_RE = ${SENSITIVE_FIELD_RE.toString()};
      const SKIP_TYPES = new Set(["password", "hidden", "file", "submit", "button", "reset", "image"]);
      const isSensitive = (el) => {
        const ac = (el.getAttribute && el.getAttribute("autocomplete") || "").toLowerCase();
        if (/\\b(current-password|new-password|one-time-code|cc-[a-z-]+)\\b/.test(ac)) return true;
        const hint = [
          el.id || "",
          el.getAttribute && el.getAttribute("name") || "",
          el.getAttribute && el.getAttribute("aria-label") || "",
          el.getAttribute && el.getAttribute("placeholder") || "",
        ].join(" ");
        return !!hint && SENSITIVE_RE.test(hint);
      };
      const scrollers = [];
      const seenSelectors = new Map();
      const all = document.querySelectorAll("main, section, article, [role='main'], [data-testid], div");
      for (let i = 0; i < all.length && scrollers.length < ${MAX_SCROLLERS}; i++) {
        const el = all[i];
        if (el === document.body || el === document.documentElement) continue;
        const top = Math.round(el.scrollTop || 0);
        const left = Math.round(el.scrollLeft || 0);
        if (top <= 0 && left <= 0) continue;
        if (el.scrollHeight <= el.clientHeight + 4 && el.scrollWidth <= el.clientWidth + 4) continue;
        const sel = el.id ? ("#" + CSS.escape(el.id))
          : el.getAttribute("data-testid") ? ("[data-testid=" + JSON.stringify(el.getAttribute("data-testid")) + "]")
          : el.getAttribute("role") ? (el.tagName.toLowerCase() + "[role=" + JSON.stringify(el.getAttribute("role")) + "]")
          : el.tagName.toLowerCase();
        const matches = document.querySelectorAll(sel);
        let idx = -1;
        for (let j = 0; j < matches.length; j++) { if (matches[j] === el) { idx = j; break; } }
        if (idx < 0) continue;
        const key = sel + "::" + idx;
        if (seenSelectors.has(key)) continue;
        seenSelectors.set(key, true);
        scrollers.push({ selector: sel, index: idx, scrollTop: top, scrollLeft: left });
      }

      const drafts = [];
      let totalChars = 0;
      const fields = document.querySelectorAll("input, textarea, select, [contenteditable='true'], [contenteditable='']");
      const tagBuckets = new Map();
      for (let i = 0; i < fields.length && drafts.length < ${MAX_DRAFTS} && totalChars < ${MAX_TOTAL_DRAFT_CHARS}; i++) {
        const el = fields[i];
        const rawTag = el.tagName ? el.tagName.toLowerCase() : "";
        const isCe = rawTag !== "input" && rawTag !== "textarea" && rawTag !== "select";
        const tag = isCe ? "contenteditable" : rawTag;
        const idx = tagBuckets.get(tag) || 0;
        tagBuckets.set(tag, idx + 1);
        if (el.disabled || el.readOnly) continue;
        if (isSensitive(el)) continue;

        const base = {
          tag,
          index: idx,
          ...(el.id ? { id: String(el.id).slice(0, 160) } : {}),
          ...(el.getAttribute("name") ? { name: String(el.getAttribute("name")).slice(0, 160) } : {}),
          ...(el.getAttribute("aria-label") ? { ariaLabel: String(el.getAttribute("aria-label")).slice(0, 160) } : {}),
          ...(el.getAttribute("placeholder") ? { placeholder: String(el.getAttribute("placeholder")).slice(0, 160) } : {}),
        };

        if (tag === "input") {
          const type = String(el.type || "text").toLowerCase();
          if (SKIP_TYPES.has(type)) continue;
          if (type === "checkbox" || type === "radio") {
            if (el.checked === el.defaultChecked) continue;
            drafts.push({ ...base, inputType: type, checked: !!el.checked });
          } else {
            const val = String(el.value || "");
            if (!val || val === String(el.defaultValue || "") || val.length > ${MAX_FIELD_CHARS}) continue;
            if (totalChars + val.length > ${MAX_TOTAL_DRAFT_CHARS}) continue;
            totalChars += val.length;
            drafts.push({ ...base, inputType: type, value: val });
          }
        } else if (tag === "textarea") {
          const val = String(el.value || "");
          if (!val || val === String(el.defaultValue || "") || val.length > ${MAX_FIELD_CHARS}) continue;
          if (totalChars + val.length > ${MAX_TOTAL_DRAFT_CHARS}) continue;
          totalChars += val.length;
          drafts.push({ ...base, value: val });
        } else if (tag === "select") {
          const opts = Array.from(el.options || []);
          const changed = opts.some((o) => o.selected !== o.defaultSelected);
          if (!changed) continue;
          const selectedValues = opts.filter((o) => o.selected).map((o) => String(o.value));
          if (selectedValues.length === 0) continue;
          drafts.push({ ...base, selectedValues });
        } else {
          const val = String(el.innerText || el.textContent || "");
          if (!val.trim() || val.length > ${MAX_FIELD_CHARS}) continue;
          if (totalChars + val.length > ${MAX_TOTAL_DRAFT_CHARS}) continue;
          totalChars += val.length;
          drafts.push({ ...base, value: val });
        }
      }

      return {
        url: location.href,
        scrollX: Math.round(window.scrollX || document.documentElement.scrollLeft || 0),
        scrollY: Math.round(window.scrollY || document.documentElement.scrollTop || 0),
        scrollers,
        drafts,
      };
    } catch {
      return null;
    }
  })()`;
}

/**
 * Self-contained page script that restores saved scroll positions + unsaved non-sensitive form drafts
 * after waking a sleeping tab. Never fights user interaction and never overwrites server-filled values.
 */
export function buildRestoreTabStateScript(snapshot: TabStateSnapshot): string {
  const payload = JSON.stringify({
    scrollX: snapshot.scrollX,
    scrollY: snapshot.scrollY,
    scrollers: snapshot.scrollers,
    drafts: snapshot.drafts,
  });
  return `(() => {
    try {
      const data = ${payload};
      const SENSITIVE_RE = ${SENSITIVE_FIELD_RE.toString()};
      const isSensitive = (el) => {
        const ac = (el.getAttribute && el.getAttribute("autocomplete") || "").toLowerCase();
        if (/\\b(current-password|new-password|one-time-code|cc-[a-z-]+)\\b/.test(ac)) return true;
        const hint = [
          el.id || "",
          el.getAttribute && el.getAttribute("name") || "",
          el.getAttribute && el.getAttribute("aria-label") || "",
          el.getAttribute && el.getAttribute("placeholder") || "",
        ].join(" ");
        return !!hint && SENSITIVE_RE.test(hint);
      };
      const setNativeValue = (el, value) => {
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
      };
      const findDraftTarget = (d) => {
        if (d.id) {
          const byId = document.getElementById(d.id);
          if (byId) return byId;
        }
        const query = d.tag === "contenteditable"
          ? "[contenteditable='true'], [contenteditable='']"
          : d.tag;
        const list = Array.from(document.querySelectorAll(query));
        const matchMeta = (el) => {
          if (d.name && el.getAttribute("name") !== d.name) return false;
          if (d.ariaLabel && el.getAttribute("aria-label") !== d.ariaLabel) return false;
          if (d.placeholder && el.getAttribute("placeholder") !== d.placeholder) return false;
          if (d.tag === "input" && d.inputType && String(el.type || "text").toLowerCase() !== d.inputType) return false;
          return true;
        };
        if (d.name || d.ariaLabel || d.placeholder) {
          const filtered = list.filter(matchMeta);
          if (filtered.length === 1) return filtered[0];
          if (filtered[d.index]) return filtered[d.index];
          if (filtered.length > 0) return filtered[0];
        }
        const at = list[d.index];
        return at && matchMeta(at) ? at : null;
      };

      const restoredDrafts = new Set();
      const applyDrafts = () => {
        for (let i = 0; i < data.drafts.length; i++) {
          if (restoredDrafts.has(i)) continue;
          const d = data.drafts[i];
          const el = findDraftTarget(d);
          if (!el || el.disabled || el.readOnly || isSensitive(el)) continue;
          if (d.tag === "input") {
            const type = String(el.type || "text").toLowerCase();
            if (type === "password" || type === "hidden" || type === "file") continue;
            if (typeof d.checked === "boolean" && (type === "checkbox" || type === "radio")) {
              if (el.checked !== el.defaultChecked) { restoredDrafts.add(i); continue; }
              if (el.checked !== d.checked) {
                el.checked = d.checked;
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.dispatchEvent(new Event("change", { bubbles: true }));
              }
              restoredDrafts.add(i);
            } else if (typeof d.value === "string") {
              if (el.value && el.value !== el.defaultValue) { restoredDrafts.add(i); continue; }
              setNativeValue(el, d.value);
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              restoredDrafts.add(i);
            }
          } else if (d.tag === "textarea" && typeof d.value === "string") {
            if (el.value && el.value !== el.defaultValue) { restoredDrafts.add(i); continue; }
            setNativeValue(el, d.value);
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            restoredDrafts.add(i);
          } else if (d.tag === "select" && Array.isArray(d.selectedValues)) {
            const wanted = new Set(d.selectedValues);
            let any = false;
            for (const opt of Array.from(el.options || [])) {
              const next = wanted.has(String(opt.value));
              if (opt.selected !== next) { opt.selected = next; any = true; }
            }
            if (any) {
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
            }
            restoredDrafts.add(i);
          } else if (d.tag === "contenteditable" && typeof d.value === "string") {
            if ((el.innerText || el.textContent || "").trim()) { restoredDrafts.add(i); continue; }
            el.textContent = d.value;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            restoredDrafts.add(i);
          }
        }
      };

      let userInteracted = false;
      const markUser = () => { userInteracted = true; };
      const listenOpts = { passive: true, capture: true, once: true };
      window.addEventListener("wheel", markUser, listenOpts);
      window.addEventListener("pointerdown", markUser, listenOpts);
      window.addEventListener("keydown", markUser, listenOpts);
      window.addEventListener("touchstart", markUser, listenOpts);

      const applyScroll = () => {
        if (userInteracted) return;
        if (data.scrollX > 0 || data.scrollY > 0) {
          window.scrollTo(data.scrollX, data.scrollY);
        }
        for (const sc of data.scrollers || []) {
          try {
            const el = document.querySelectorAll(sc.selector)[sc.index];
            if (el) {
              if (sc.scrollTop > 0) el.scrollTop = sc.scrollTop;
              if (sc.scrollLeft > 0) el.scrollLeft = sc.scrollLeft;
            }
          } catch {}
        }
      };

      applyScroll();
      applyDrafts();
      // Retry briefly for async SPA hydration (e.g. GitHub diffs, Linear, Gmail), stopping immediately if the user acts.
      setTimeout(() => { if (!userInteracted) { applyScroll(); applyDrafts(); } }, 150);
      setTimeout(() => { if (!userInteracted) { applyScroll(); applyDrafts(); } }, 500);
      return true;
    } catch {
      return false;
    }
  })()`;
}

/**
 * Transition a tab's Chromium Page Lifecycle state (`"frozen"` or `"active"`) via CDP.
 *
 * Attaches `webContents.debugger` only if not already attached, and detaches immediately afterwards
 * only if we performed the attach — so Playwright / DevTools sessions are never disturbed.
 * `Page.setWebLifecycleState` updates `WebContents::SetPageFrozen` persistently in Chromium even after detach.
 */
export async function applyWebLifecycleState(
  target: TabLifecycleDebugger | undefined,
  state: "frozen" | "active",
): Promise<boolean> {
  if (!target || typeof target.sendCommand !== "function") return false;
  let attachedByUs = false;
  try {
    if (!target.isAttached()) {
      target.attach("1.3");
      attachedByUs = true;
    }
    await target.sendCommand("Page.setWebLifecycleState", { state });
    return true;
  } catch {
    return false;
  } finally {
    if (attachedByUs) {
      try {
        if (target.isAttached()) target.detach();
      } catch {
        /* tab already destroyed */
      }
    }
  }
}
