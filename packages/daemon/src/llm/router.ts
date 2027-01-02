import { HUB_CHAT_HEADER, isHubKey, normalizeHubChatHeader, type HubAgentMode, type InternalCloudProvider, type ModelProvider } from "@helm/protocol";
import { isLoginError } from "../acp/access";
import type { SecretStore } from "../secrets";
import { estimateCostUsd, DEFAULT_PRICING, type Price } from "./pricing";
import { AnthropicProvider } from "./providers/anthropic";
import { GeminiProvider } from "./providers/gemini";
import { ChatCompletionsProvider, OpenAIResponsesProvider } from "./providers/openai";
import { MockLlmProvider } from "./providers/mock";
import { LlmError, type LlmProvider, type LlmRequest, type LlmResult } from "./types";

export * from "./types";
export { estimateCostUsd, lookupPrice, DEFAULT_PRICING, type Price } from "./pricing";
export { MockLlmProvider, type MockTurn, type MockScript } from "./providers/mock";

export interface LlmRouterOptions {
  secrets: SecretStore;
  fetch?: typeof fetch;
  /** Replace or add providers by id (tests register a `MockLlmProvider` as `anthropic`). */
  providers?: Partial<Record<ModelProvider | string, LlmProvider>>;
  /** Helm Hub, for requests whose model config names no `baseUrl` of its own. */
  hub?: HubLlm;
}

/** Vendors whose API Helm Hub can stand in for. */
export type HubProxiedLlmProvider = "anthropic" | "openai" | "gemini" | "openrouter";
/** `absent`: the Hub has nothing of the kind for this person. Without it, what it has can't be used right now. */
export type HubLlmRoute = { ready: true; baseUrl: string; apiKey: string; unreachable?: string } | { ready: false; message: string; absent?: true };

export interface HubLlm {
  agentMode(): HubAgentMode;
  /** From the Hub's last answer; `undefined` when no Hub is connected. */
  llmRoute(provider: HubProxiedLlmProvider): HubLlmRoute | undefined;
  /** Ask the Hub again, unless its last answer is younger than this. */
  refreshLlm(maxAgeMs: number): Promise<void>;
  /** A key of the person's Hub account, whatever it looks like. */
  isHubKey(value: string): boolean;
}

/** The credential of one request: this computer's own, the Hub, or why there is none. */
type Credential = { apiKey?: string | undefined; baseUrl?: string; viaHub?: boolean; missing?: string };

const HUB_PROXIED: ReadonlySet<string> = new Set<HubProxiedLlmProvider>(["anthropic", "openai", "gemini", "openrouter"]);

/** Where a vendor's key is looked for when the model config names none (secret first, then env). */
const CLOUD_CREDENTIAL_REFS: Readonly<Record<Exclude<InternalCloudProvider, "openai-compatible">, string[]>> = {
  openai: ["secret:openai_api_key", "env:OPENAI_API_KEY"],
  anthropic: ["secret:anthropic_api_key", "env:ANTHROPIC_API_KEY"],
  gemini: ["secret:gemini_api_key", "env:GEMINI_API_KEY"],
  openrouter: ["secret:openrouter_api_key", "env:OPENROUTER_API_KEY"],
};

/** An own key the vendor refused is left alone this long. A new key is tried at once. */
const REFUSED_MS = 10 * 60_000;

/**
 * Flagship-first model router: one `complete()` for every provider, native
 * `fetch` streaming adapters, credentials resolved only from `env:` /
 * `secret:` references at call time, and per-call USD cost estimation.
 */
export class LlmRouter {
  private readonly providers = new Map<string, LlmProvider>();
  private readonly pricing: Record<string, Price>;
  private readonly fetchImpl: typeof fetch;
  /** Own keys the vendor refused, and until when they are left alone. */
  private readonly refused = new Map<string, number>();

  constructor(private readonly opts: LlmRouterOptions) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.pricing = { ...DEFAULT_PRICING, ...envPricing() };
    this.register(new AnthropicProvider());
    this.register(new OpenAIResponsesProvider());
    this.register(new GeminiProvider());
    this.register(new ChatCompletionsProvider("openrouter"));
    this.register(new ChatCompletionsProvider("openai-compatible"));
    for (const [id, p] of Object.entries(opts.providers ?? {})) if (p) this.providers.set(id, p);
  }

  register(provider: LlmProvider): void {
    this.providers.set(provider.id, provider);
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    return this.completeAttempt(req, false);
  }

  private async completeAttempt(req: LlmRequest, retried: boolean): Promise<LlmResult> {
    if (req.config.provider === "acp" && !this.providers.has("acp")) {
      throw new LlmError("acp roles run through the ACP runner (local agent harness), not the direct LLM router", undefined, "acp");
    }
    const provider = this.providers.get(req.config.provider);
    if (!provider) throw new LlmError(`no provider registered for ${req.config.provider}`);
    if (this.mayUseHub(req.config)) await this.opts.hub?.refreshLlm(10_000);
    const cred = this.credential(req.config);
    if (cred.missing) throw new LlmError(cred.missing, undefined, req.config.provider);
    let res;
    let shown = false;
    const watched: LlmRequest = { ...req, ...(req.onTextDelta && { onTextDelta: (delta: string) => { shown = true; req.onTextDelta!(delta); } }) };
    const chat = cred.viaHub ? normalizeHubChatHeader(req.chatId) : undefined;
    const extraHeaders = chat ? { [HUB_CHAT_HEADER]: chat } : undefined;
    try {
      res = await provider.complete(
        cred.baseUrl ? { ...watched, config: { ...req.config, baseUrl: cred.baseUrl } } : watched,
        { apiKey: cred.apiKey, fetch: this.fetchImpl, ...(extraHeaders ? { extraHeaders } : {}) },
      );
    } catch (e) {
      if (req.signal?.aborted) throw e;
      if (!cred.viaHub) {
        if (!cred.apiKey || !isLoginError(e)) throw e;
        this.refused.set(cred.apiKey, Date.now() + REFUSED_MS);
        if (!this.mayUseHub(req.config)) throw e;
        await this.opts.hub?.refreshLlm(10_000);
        if (!retried && this.credential(req.config).viaHub) return this.completeAttempt(req, true);
        throw e;
      }
      // The Hub knows better than a status code why it stopped the request, and may have another route ready now.
      await this.opts.hub?.refreshLlm(0);
      // Not once a part of the answer is shown: it would stand there twice.
      if (!retried && !shown) {
        const next = this.credential(req.config);
        if (!next.missing && next.apiKey && (next.baseUrl !== cred.baseUrl || next.viaHub !== cred.viaHub || next.apiKey !== cred.apiKey)) {
          return this.completeAttempt(req, true);
        }
      }
      const now = this.opts.hub?.llmRoute(req.config.provider as HubProxiedLlmProvider);
      const reason = (now?.ready ? now.unreachable : now?.message) ?? (e instanceof LlmError ? e.hubMessage : undefined);
      throw reason ? new LlmError(reason, e instanceof LlmError ? e.status : undefined, req.config.provider) : e;
    }
    return { ...res, costUsd: estimateCostUsd(res.model || req.config.model, res.usage, this.pricing) };
  }

  /**
   * Whether `config` can be served without a network probe: a registered provider plus a resolvable
   * credential (its own or the Hub's, or an `openai-compatible` base URL that may need no key).
   */
  canServe(config: LlmRequest["config"], opts: { allowMock?: boolean } = {}): boolean {
    const provider = this.providers.get(config.provider);
    if (!provider || config.provider === "acp") return false;
    if (config.provider === "openai-compatible" && config.baseUrl) return true;
    const cred = this.credential(config);
    if (cred.missing) return false;
    if (opts.allowMock !== false && provider instanceof MockLlmProvider) return true;
    return !!cred.apiKey;
  }

  /** Whether `config` is answered now, may be later (the Hub has it, but not at the moment, or did not say yet), or never. */
  async reach(config: LlmRequest["config"]): Promise<"now" | "later" | "never"> {
    const viaHub = this.mayUseHub(config);
    if (viaHub) await this.opts.hub?.refreshLlm(10_000);
    if (this.canServe(config)) return "now";
    const route = viaHub ? this.opts.hub?.llmRoute(config.provider as HubProxiedLlmProvider) : undefined;
    return route && !route.ready && !route.absent ? "later" : "never";
  }

  /** The Hub comes into question: its kind of API, no address of its own, and no own key that goes first. */
  private mayUseHub(config: LlmRequest["config"]): boolean {
    const mode = this.opts.hub?.agentMode() ?? "never";
    if (mode === "never" || config.baseUrl || !HUB_PROXIED.has(config.provider)) return false;
    const { apiKey } = this.ownKey(config);
    return mode === "hub_first" || !apiKey || (this.refused.get(apiKey) ?? 0) > Date.now();
  }

  private ownKey(config: LlmRequest["config"]): Credential {
    const refs = config.baseUrl ? [] : (CLOUD_CREDENTIAL_REFS[config.provider as keyof typeof CLOUD_CREDENTIAL_REFS] ?? []);
    if (config.apiKeyEnvOrRef) {
      try {
        const apiKey = this.opts.secrets.resolveRef(config.apiKeyEnvOrRef);
        const resolved = config.baseUrl ? apiKey : this.vendorKey(apiKey);
        if (resolved || !refs.includes(config.apiKeyEnvOrRef)) return { apiKey: resolved };
      } catch (e) {
        return { missing: (e as Error).message };
      }
    }
    // A key found by the vendor's name only ever goes to that vendor, not to an address in the config.
    return { apiKey: refs.map((ref) => this.vendorKey(this.opts.secrets.resolveRef(ref))).find((key) => key) };
  }

  /** `helm hub setup` puts the person's Hub key in OPENAI_API_KEY and GEMINI_API_KEY. It opens their account, and is not for a vendor. */
  private vendorKey(key: string | undefined): string | undefined {
    return key && (this.opts.hub ? this.opts.hub.isHubKey(key) : isHubKey(key)) ? undefined : key;
  }

  private credential(config: LlmRequest["config"]): Credential {
    const own = this.ownKey(config);
    const route = this.mayUseHub(config) ? this.opts.hub?.llmRoute(config.provider as HubProxiedLlmProvider) : undefined;
    if (route?.ready) return { apiKey: route.apiKey, baseUrl: route.baseUrl, viaHub: true };
    return route && !own.apiKey ? { missing: route.message } : own;
  }
}

function envPricing(): Record<string, Price> {
  const raw = process.env.HELM_MODEL_PRICING;
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, Price>;
  } catch {
    return {};
  }
}
