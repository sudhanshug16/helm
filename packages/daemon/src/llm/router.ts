import type { ModelProvider } from "@helm/protocol";
import type { SecretStore } from "../secrets";
import { estimateCostUsd, DEFAULT_PRICING, type Price } from "./pricing";
import { AnthropicProvider, type AnthropicOptions } from "./providers/anthropic";
import { GeminiProvider } from "./providers/gemini";
import { ChatCompletionsProvider, OpenAIResponsesProvider } from "./providers/openai";
import { LlmError, type LlmProvider, type LlmRequest, type LlmResult } from "./types";

export * from "./types";
export { estimateCostUsd, lookupPrice, DEFAULT_PRICING, type Price } from "./pricing";
export { MockLlmProvider, type MockTurn, type MockScript } from "./providers/mock";
export { AnthropicProvider } from "./providers/anthropic";
export { OpenAIResponsesProvider, ChatCompletionsProvider } from "./providers/openai";
export { GeminiProvider } from "./providers/gemini";

export interface LlmRouterOptions {
  secrets: SecretStore;
  fetch?: typeof fetch;
  /** Replace or add providers by id (tests register a `MockLlmProvider` as `anthropic`). */
  providers?: Partial<Record<ModelProvider | string, LlmProvider>>;
  pricing?: Record<string, Price>;
  anthropic?: AnthropicOptions;
  /**
   * Helm Hub LLM proxy: when it returns an override for a provider, requests whose model
   * config has no explicit `baseUrl` go to the hub proxy with the hub API key.
   */
  getHubProxyOverride?: (provider: HubProxiedLlmProvider) => { baseUrl: string; apiKey: string } | undefined;
}

/** Providers the Helm Hub LLM proxy can stand in for. */
export type HubProxiedLlmProvider = "anthropic" | "openai" | "gemini" | "openrouter";
const HUB_PROXIED: ReadonlySet<string> = new Set<HubProxiedLlmProvider>(["anthropic", "openai", "gemini", "openrouter"]);

/**
 * Flagship-first model router: one `complete()` for every provider, native
 * `fetch` streaming adapters, credentials resolved only from `env:` /
 * `secret:` references at call time, and per-call USD cost estimation.
 */
export class LlmRouter {
  private readonly providers = new Map<string, LlmProvider>();
  private pricing: Record<string, Price>;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: LlmRouterOptions) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.pricing = { ...DEFAULT_PRICING, ...envPricing(), ...opts.pricing };
    this.register(new AnthropicProvider(opts.anthropic));
    this.register(new OpenAIResponsesProvider());
    this.register(new GeminiProvider());
    this.register(new ChatCompletionsProvider("openrouter"));
    this.register(new ChatCompletionsProvider("openai-compatible"));
    for (const [id, p] of Object.entries(opts.providers ?? {})) if (p) this.providers.set(id, p);
  }

  register(provider: LlmProvider, id = provider.id): void {
    this.providers.set(id, provider);
  }

  provider(id: string): LlmProvider | undefined {
    return this.providers.get(id);
  }

  setPricing(table: Record<string, Price>): void {
    this.pricing = { ...this.pricing, ...table };
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    if (req.config.provider === "acp" && !this.providers.has("acp")) {
      throw new LlmError("acp roles run through the ACP runner (local agent harness), not the direct LLM router", undefined, "acp");
    }
    const provider = this.providers.get(req.config.provider);
    if (!provider) throw new LlmError(`no provider registered for ${req.config.provider}`);
    const proxy = this.hubProxy(req);
    if (proxy) req = { ...req, config: { ...req.config, baseUrl: proxy.baseUrl } };
    let apiKey: string | undefined = proxy?.apiKey;
    if (!proxy) {
      try {
        apiKey = this.opts.secrets.resolveRef(req.config.apiKeyEnvOrRef);
      } catch (e) {
        throw new LlmError((e as Error).message, undefined, req.config.provider);
      }
    }
    const res = await provider.complete(req, { apiKey, fetch: this.fetchImpl });
    return { ...res, costUsd: estimateCostUsd(res.model || req.config.model, res.usage, this.pricing) };
  }

  /**
   * Whether `config` can be served without a network probe: a registered provider plus a resolvable
   * credential (or the Hub proxy, or an `openai-compatible` base URL that may need no key).
   */
  canServe(config: LlmRequest["config"]): boolean {
    if (!this.providers.has(config.provider) || config.provider === "acp") return false;
    if (this.hubProxy({ config, system: "", messages: [], tools: [] })) return true;
    if (config.provider === "openai-compatible" && config.baseUrl) return true;
    try {
      return !!this.opts.secrets.resolveRef(config.apiKeyEnvOrRef);
    } catch {
      return false;
    }
  }

  /** Hub proxy override for this request, unless the model pins its own `baseUrl`. */
  private hubProxy(req: LlmRequest): { baseUrl: string; apiKey: string } | undefined {
    if (!this.opts.getHubProxyOverride || req.config.baseUrl || !HUB_PROXIED.has(req.config.provider)) return undefined;
    try {
      return this.opts.getHubProxyOverride(req.config.provider as HubProxiedLlmProvider);
    } catch {
      return undefined;
    }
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
