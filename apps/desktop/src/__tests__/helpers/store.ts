import { afterEach } from "bun:test";
import type { RpcInput, RpcMethod } from "@helm/protocol";
import { useHelmStore, type HelmState } from "../../store/useHelmStore";

/** Restore zustand's mutable initial-state object completely, including deleting keys added by patches. */
export function restoreServerState(target: HelmState, snapshot: HelmState): void {
  for (const key of Object.keys(target)) {
    if (!(key in snapshot)) delete (target as unknown as Record<string, unknown>)[key];
  }
  Object.assign(target, snapshot);
}

/**
 * Restores the store after every test of the calling file. Each file must call this itself: a hook registered
 * while this module loads would only run for the first file that imports it.
 */
export function storeHarness(): { serverState: HelmState; initial: HelmState; renderState: (patch: Partial<HelmState>) => void } {
  const serverState = useHelmStore.getInitialState();
  const initial: HelmState = { ...serverState };
  afterEach(() => {
    restoreServerState(serverState, initial);
    useHelmStore.setState(initial, true);
  });
  /** SSR renders read zustand's server snapshot (the initial state object), so patch that too. */
  const renderState = (patch: Partial<HelmState>) => {
    Object.assign(serverState, patch);
    useHelmStore.setState(patch);
  };
  return { serverState, initial, renderState };
}

/** Replace the live transport with a scripted one; returns the recorded calls. */
export function fakeTransport(handlers: Partial<Record<string, (params: never) => unknown>>) {
  const calls: { method: string; params: unknown }[] = [];
  const handle = async (method: string, params: unknown) => {
    calls.push({ method, params });
    const handler = handlers[method];
    if (!handler) throw new Error(`no fake for ${method}`);
    return handler(params as never);
  };
  useHelmStore.setState({
    call: ((method: RpcMethod, params: RpcInput<RpcMethod>) => handle(method, params)) as HelmState["call"],
    callSystem: ((method: string, params: unknown) => handle(method, params)) as HelmState["callSystem"],
  });
  return calls;
}
