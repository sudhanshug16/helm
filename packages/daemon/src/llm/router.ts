import type { HubAgentMode, ModelProvider } from "@helm/protocol";
import type { SecretStore } from "../secrets";
import { estimateCostUsd, DEFAULT_PRICING, type Price } from "./pricing";
import { AnthropicProvider } from "./providers/anthropic";
import { GeminiProvider } from "./providers/gemini";
import { ChatCompletionsProvider, OpenAIResponsesProvider } from "./providers/openai";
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
export type HubLlmRoute = { ready: true; baseUrl: string; apiKey: string; unreachable?: string } | { ready: false; message: string };

export interface HubLlm {
  agentMode(): HubAgentMode;
  /** From the Hub's last answer; `undefined` when no Hub is connected. */
  llmRoute(provider: HubProxiedLlmProvider): HubLlmRoute | undefined;
  /** Ask the Hub again, unless its last answer is younger than this. */
  refreshLlm(maxAgeMs: number): Promise<void>;
}

/** The credential of one request: this computer's own, the Hub, or why there is none. */
type Credential = { apiKey?: string | undefined; baseUrl?: string; viaHub?: boolean; missing?: string };

const HUB_PROXIED: ReadonlySet<string> = new Set<HubProxiedLlmProvider>(["anthropic", "openai", "gemini", "openrouter"]);

/**
 * Flagship-first model router: one `complete()` for every provider, native
 * `fetch` streaming adapters, credentials resolved only from `env:` /
 * `secret:` references at call time, and per-call USD cost estimation.
 */
export class LlmRouter {
  private readonly providers = new Map<string, LlmProvider>();
  private readonly pricing: Record<string, Price>;
  private readonly fetchImpl: typeof fetch;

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
    if (req.config.provider === "acp" && !this.providers.has("acp")) {
      throw new LlmError("acp roles run through the ACP runner (local agent harness), not the direct LLM router", undefined, "acp");
    }
    const provider = this.providers.get(req.config.provider);
    if (!provider) throw new LlmError(`no provider registered for ${req.config.provider}`);
    if (this.mayUseHub(req.config)) await this.opts.hub?.refreshLlm(10_000);
    const cred = this.credential(req.config);
    if (cred.missing) throw new LlmError(cred.missing, undefined, req.config.provider);
    if (cred.baseUrl) req = { ...req, config: { ...req.config, baseUrl: cred.baseUrl } };
    let res;
    try {
      res = await provider.complete(req, { apiKey: cred.apiKey, fetch: this.fetchImpl });
    } catch (e) {
      if (!cred.viaHub || req.signal?.aborted) throw e;
      // The Hub knows better than a status code why it stopped the request.
      await this.opts.hub?.refreshLlm(0);
      const now = this.opts.hub?.llmRoute(req.config.provider as HubProxiedLlmProvider);
      const reason = now?.ready ? now.unreachable : now?.message;
      throw reason ? new LlmError(reason, undefined, req.config.provider) : e;
    }
    return { ...res, costUsd: estimateCostUsd(res.model || req.config.model, res.usage, this.pricing) };
  }

  /**
   * Whether `config` can be served without a network probe: a registered provider plus a resolvable
   * credential (its own or the Hub's, or an `openai-compatible` base URL that may need no key).
   */
  canServe(config: LlmRequest["config"]): boolean {
    if (!this.providers.has(config.provider) || config.provider === "acp") return false;
    if (config.provider === "openai-compatible" && config.baseUrl) return true;
    const cred = this.credential(config);
    return !cred.missing && !!cred.apiKey;
  }

  /** The Hub comes into question: its kind of API, no address of its own, and no own key that goes first. */
  private mayUseHub(config: LlmRequest["config"]): boolean {
    const mode = this.opts.hub?.agentMode() ?? "never";
    if (mode === "never" || config.baseUrl || !HUB_PROXIED.has(config.provider)) return false;
    return mode === "hub_first" || !this.ownKey(config).apiKey;
  }

  private ownKey(config: LlmRequest["config"]): Credential {
    try {
      return { apiKey: this.opts.secrets.resolveRef(config.apiKeyEnvOrRef) };
    } catch (e) {
      return { missing: (e as Error).message };
    }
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
