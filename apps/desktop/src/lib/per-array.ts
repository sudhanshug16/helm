/**
 * `derive(source)`, computed once per array and forgotten with it. For values many components read from a store array
 * on every store write. Only for arrays that are replaced, never changed in place, as the store's are.
 */
export function perArray<S extends readonly unknown[], R>(derive: (source: S) => R): (source: S) => R {
  const cache = new WeakMap<S, { value: R }>();
  return (source) => {
    let hit = cache.get(source);
    if (!hit) cache.set(source, hit = { value: derive(source) });
    return hit.value;
  };
}
