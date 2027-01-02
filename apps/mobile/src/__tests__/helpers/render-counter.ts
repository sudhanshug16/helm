import { Profiler, createElement, type ComponentType, type ReactNode } from "react";

export interface RenderCounter {
  /** Wraps `node` in a React Profiler that increments `name` on every commit. */
  track(name: string, node: ReactNode): ReactNode;
  /** Returns a component that counts each render of `Component` under `name`. */
  wrap<P extends object>(name: string, Component: ComponentType<P>): ComponentType<P>;
  /** Increments `name` directly (useful inside custom test probes). */
  bump(name: string): void;
  /** Current count for `name` since the last reset. */
  count(name: string): number;
  /** Copy of all counts recorded since the last reset. */
  counts(): Record<string, number>;
  /** Resets all counts (or one named counter) to 0 and returns the previous snapshot. */
  take(): Record<string, number>;
  reset(name?: string): void;
}

/**
 * Tracks React commit counts by component name so tests can assert exactly which
 * screens/rows render for each store event.
 */
export function createRenderCounter(): RenderCounter {
  const map = new Map<string, number>();

  const bump = (name: string) => {
    map.set(name, (map.get(name) ?? 0) + 1);
  };

  return {
    track(name, node) {
      if (!map.has(name)) map.set(name, 0);
      return createElement(Profiler, { id: name, onRender: () => bump(name) }, node);
    },
    wrap<P extends object>(name: string, Component: ComponentType<P>): ComponentType<P> {
      if (!map.has(name)) map.set(name, 0);
      return function Counted(props: P) {
        bump(name);
        return createElement(Component, props);
      };
    },
    bump,
    count: (name) => map.get(name) ?? 0,
    counts: () => Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b))),
    take() {
      const snap = Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
      for (const key of map.keys()) map.set(key, 0);
      return snap;
    },
    reset(name) {
      if (name !== undefined) {
        map.set(name, 0);
        return;
      }
      for (const key of map.keys()) map.set(key, 0);
    },
  };
}
