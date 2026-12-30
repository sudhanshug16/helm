/**
 * Runs in a site's own page, before the site. Notifications are shown as the site asks, only without the system's sound:
 * `silent` is the one thing it sets. It reads no title or text and sends nothing.
 *
 * Ardia puts its own Notification in the page at the same moment, and either of the two can come first. So the place
 * where it lives is watched: whatever is put there, by Ardia or by the site, is handed out wrapped.
 */
export const SILENT_PAGE = `(() => {
  const key = Symbol.for("helm.silent");
  if (window[key]) { window[key].on = true; return; }
  const state = { on: true };
  Object.defineProperty(window, key, { value: state });
  const { apply, construct } = Reflect, { create, defineProperty, getOwnPropertyDescriptor, getOwnPropertyDescriptors } = Object;
  // All else is what the site gave, its own fields and inherited ones, so that a copy of it is complete too. A silent one with a vibration is refused by the browser.
  const silent = (given) => {
    if (!state.on || (given !== undefined && given !== null && typeof given !== "object")) return given;
    return create(given ?? null, { ...getOwnPropertyDescriptors(given ?? {}), silent: { value: true, enumerable: true }, vibrate: { value: undefined, enumerable: true } });
  };
  const wrapped = new WeakMap(), ours = new WeakSet();
  const wrap = (value) => {
    if (typeof value !== "function" || ours.has(value)) return value;
    let proxy = wrapped.get(value);
    if (!proxy) {
      proxy = new Proxy(value, {
        construct: (target, args, made) => construct(target, args.length ? [args[0], silent(args[1]), ...args.slice(2)] : args, made === proxy ? target : made),
        apply: (target, self, args) => apply(target, self, args.length ? [args[0], silent(args[1]), ...args.slice(2)] : args),
      });
      wrapped.set(value, proxy); ours.add(proxy);
    }
    return proxy;
  };
  const watch = (owner, name) => {
    const was = owner && getOwnPropertyDescriptor(owner, name);
    if (!was || !was.configurable || !("value" in was)) return;
    let value = was.value;
    defineProperty(owner, name, { configurable: true, enumerable: was.enumerable, get: () => wrap(value),
      // On one registration only, a site's own replacement stays with that one.
      set(next) { if (owner === window || this === owner) value = next; else defineProperty(this, name, { configurable: true, enumerable: true, writable: true, value: next }); } });
  };
  watch(window, "Notification");
  watch(window.ServiceWorkerRegistration?.prototype, "showNotification");
})();`;
export const LOUD_PAGE = `(() => { const state = window[Symbol.for("helm.silent")]; if (state) state.on = false; })();`;
