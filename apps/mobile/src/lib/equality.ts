/**
 * Fast, allocation-free deep value equality and reference-preserving reconciliation helpers.
 * Used across stores so equal network/cache/event payloads keep exact object/array identity.
 */

export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameValue(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  let countA = 0;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    const valA = recA[key];
    if (valA === undefined) continue;
    countA++;
    if (!sameValue(valA, recB[key])) return false;
  }
  let countB = 0;
  for (let i = 0; i < keysB.length; i++) {
    if (recB[keysB[i]!] !== undefined) countB++;
  }
  return countA === countB;
}

/**
 * Reconciles `next` against `prev` by item key: each item equal to its previous version keeps
 * the previous object reference, and if every element keeps its reference in the same order,
 * `prev` itself is returned.
 */
export function reconcileArray<T>(
  prev: readonly T[],
  next: readonly T[],
  keyOf: (item: T) => string,
): T[] {
  if (prev === next) return prev as T[];
  if (prev.length === 0 && next.length === 0) return prev as T[];
  const byKey = new Map<string, T>();
  for (let i = 0; i < prev.length; i++) {
    byKey.set(keyOf(prev[i]!), prev[i]!);
  }
  let sameOrder = prev.length === next.length;
  const out = new Array<T>(next.length);
  for (let i = 0; i < next.length; i++) {
    const candidate = next[i]!;
    const known = byKey.get(keyOf(candidate));
    const kept = known !== undefined && sameValue(known, candidate) ? known : candidate;
    out[i] = kept;
    if (sameOrder && kept !== prev[i]) sameOrder = false;
  }
  return sameOrder ? (prev as T[]) : out;
}

/**
 * Reconciles a string-keyed record against `prev`: unchanged entries keep their previous
 * reference, and if all keys and references match, `prev` itself is returned.
 */
export function reconcileRecord<T>(
  prev: Record<string, T>,
  next: Record<string, T>,
): Record<string, T> {
  if (prev === next) return prev;
  const nextKeys = Object.keys(next);
  const prevKeys = Object.keys(prev);
  let allSame = nextKeys.length === prevKeys.length;
  const out: Record<string, T> = {};
  for (let i = 0; i < nextKeys.length; i++) {
    const key = nextKeys[i]!;
    const candidate = next[key]!;
    const known = prev[key];
    const kept = known !== undefined && sameValue(known, candidate) ? known : candidate;
    out[key] = kept;
    if (allSame && kept !== known) allSame = false;
  }
  return allSame ? prev : out;
}

/** Returns `prev` if `next` has identical string elements in the same order. */
export function reconcileStrings<T extends string>(prev: readonly T[], next: readonly T[]): readonly T[] {
  if (prev === next) return prev;
  if (prev.length === next.length) {
    let same = true;
    for (let i = 0; i < prev.length; i++) {
      if (prev[i] !== next[i]) { same = false; break; }
    }
    if (same) return prev;
  }
  return next;
}
