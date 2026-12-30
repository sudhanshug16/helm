import { useEffect, useSyncExternalStore } from "react";
import type { HubWebhook, HubWebhookCreateInput, HubWebhookId, HubWebhookNewSecretInput, HubWebhookUpdateInput, HubWebhookWithSecret } from "@helm/protocol";
import { errorText, useHelmStore } from "../store/useHelmStore";

/**
 * The person's Hub webhooks, held once for every place that shows them, so that no two disagree. A secret the Hub just
 * made is kept here too (in memory only, never stored): it can't be asked for again, so it stays when its panel goes.
 */
export interface HubWebhooksState {
  webhooks?: HubWebhook[];
  error?: string;
  secret?: { id: HubWebhookId; name: string; value: string; copied: boolean };
  /** The one deleted last, to make it again. */
  deleted?: HubWebhook;
}

/** By pod: another one may belong to somebody else, and going back finds a secret still there. */
const states = new Map<string, HubWebhooksState>();
const listeners = new Set<() => void>();
const NONE: HubWebhooksState = {};
/** How often something was changed here. A list asked for before that is out of date. */
let changes = 0;

const origin = () => useHelmStore.getState().origin;
const at = (pod: string) => states.get(pod) ?? NONE;
const current = () => at(origin());
function set(pod: string, patch: HubWebhooksState) {
  states.set(pod, { ...at(pod), ...patch });
  for (const listener of listeners) listener();
}
const callSystem = () => useHelmStore.getState().callSystem;

export async function loadHubWebhooks(signal?: AbortSignal): Promise<void> {
  const pod = origin();
  try {
    for (;;) {
      const before = changes, { webhooks } = await callSystem()("hub.webhooks.list", {}, signal);
      if (signal?.aborted) return;
      if (before !== changes && pod === origin()) continue;
      const { secret } = at(pod);
      return set(pod, { webhooks, error: undefined, ...(secret && !webhooks.some((w) => w.id === secret.id) && { secret: undefined }) });
    }
  } catch (reason) {
    if (!signal?.aborted) set(pod, { error: errorText(reason) });
  }
}

/** A secret that nobody copied, on any pod: there is only one chance to. */
export const secretAtRisk = () => [...states.values()].find(({ secret }) => secret && !secret.copied)?.secret;

/** Another webhook's secret must not push one out before it is copied. */
function makeRoom(id?: HubWebhookId) {
  const { secret } = current();
  if (secret && !secret.copied && secret.id !== id) throw new Error(`Copy the secret of ${secret.name} first. It can’t be shown again.`);
}

/** Runs one change on the pod it was asked on, even when the person has moved on before the answer. */
async function change<T>(run: () => Promise<T>, apply: (now: HubWebhooksState, result: T) => HubWebhooksState): Promise<T> {
  const pod = origin(), result = await run();
  changes++;
  set(pod, apply(at(pod), result));
  return result;
}
const held = ({ webhook, secret }: HubWebhookWithSecret): HubWebhooksState => secret ? { secret: { id: webhook.id, name: webhook.name, value: secret, copied: false } } : {};
const put = (now: HubWebhooksState, webhook: HubWebhook) => ({ webhooks: (now.webhooks ?? []).map((w) => (w.id === webhook.id ? webhook : w)) });

export async function createHubWebhook(input: HubWebhookCreateInput): Promise<void> {
  makeRoom();
  await change(() => callSystem()("hub.webhooks.create", input), (now, made) => ({ webhooks: [made.webhook, ...(now.webhooks ?? [])], error: undefined, deleted: undefined, ...held(made) }));
}

export async function updateHubWebhook(input: HubWebhookUpdateInput): Promise<void> {
  await change(() => callSystem()("hub.webhooks.update", input), (now, { webhook }) => put(now, webhook));
}

export async function newHubWebhookSecret(input: HubWebhookNewSecretInput): Promise<void> {
  makeRoom(input.id);
  await change(() => callSystem()("hub.webhooks.newSecret", input), (now, made) => ({ ...put(now, made.webhook), ...held(made) }));
}

export async function deleteHubWebhook(webhook: HubWebhook): Promise<void> {
  await change(() => callSystem()("hub.webhooks.delete", { id: webhook.id }),
    (now) => ({ webhooks: (now.webhooks ?? []).filter((w) => w.id !== webhook.id), deleted: webhook, ...(now.secret?.id === webhook.id && { secret: undefined }) }));
}

export const hubSecretCopied = () => { const { secret } = current(); if (secret) set(origin(), { secret: { ...secret, copied: true } }); };
export const closeHubSecret = () => set(origin(), { secret: undefined });
export const forgetDeletedHubWebhook = () => set(origin(), { deleted: undefined });

export const useHubWebhooks = (): HubWebhooksState => useSyncExternalStore((listener) => {
  listeners.add(listener);
  const off = useHelmStore.subscribe((next, before) => { if (next.origin !== before.origin) listener(); });
  return () => { listeners.delete(listener); off(); };
}, current, current);

/** Asks the Hub when a place that shows webhooks opens. */
export function useLoadHubWebhooks() {
  const pod = useHelmStore((s) => s.origin);
  useEffect(() => {
    const controller = new AbortController();
    void loadHubWebhooks(controller.signal);
    return () => controller.abort();
  }, [pod]);
}

export function resetHubWebhooksForTests() { states.clear(); }
