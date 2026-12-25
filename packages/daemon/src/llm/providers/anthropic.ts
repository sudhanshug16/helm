import { parseSse } from "../../util/sse";
import {
  emptyUsage,
  LlmError,
  parseToolArgs,
  throwHttpError,
  type LlmBlock,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmStopReason,
  type ProviderContext,
} from "../types";

const DEFAULT_BASE = "https://api.anthropic.com";
/** Models that take adaptive thinking (`thinking: {type: "adaptive"}`) and `output_config.effort`. */
const ADAPTIVE = /claude-(fable|mythos|opus|sonnet|haiku)-(5|4-[6-9])/;
/** Models that accept the server-side refusal fallback (`fallbacks: "default"`). */
const FALLBACK_MODELS = /^claude-(fable-5-2|fable-5-1|mythos-5-2|mythos-5-1|opus-5-5|opus-5|sonnet-5-5)$/;
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export interface AnthropicOptions {
  /** Send `fallbacks: "default"` on supporting models against the first-party API (default true). */
  serverSideFallbacks?: boolean;
}

type Raw = Record<string, unknown>;

function toWire(messages: LlmMessage[]): Raw[] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content.flatMap((b): Raw[] => {
      switch (b.type) {
        case "text":
          return b.text ? [{ type: "text", text: b.text }] : [];
        case "image":
          return [{ type: "image", source: { type: "base64", media_type: b.mimeType, data: b.data } }];
        case "tool_use":
          return [{ type: "tool_use", id: b.id, name: b.name, input: b.input }];
        case "tool_result":
          return [{ type: "tool_result", tool_use_id: b.toolUseId, content: b.content, ...(b.isError ? { is_error: true } : {}) }];
        case "opaque":
          return b.provider === "anthropic" ? [b.raw as Raw] : [];
      }
    }),
  }));
}

const CACHE = { cache_control: { type: "ephemeral" } } as const;

/** A block that may carry `cache_control`: thinking and replayed opaque blocks may not, nor may empty ones. */
const cacheable = (b: Raw): boolean => b.type === "image" || (b.type === "text" && !!b.text) || (b.type === "tool_result" && !!b.content);

/**
 * Cache the conversation at the end of the last two user messages, so each step of a tool loop pays full
 * price only for what it appended. The newest marker writes the entry the next step reads. The one before it
 * sits exactly where the previous step wrote, so a step that adds more blocks than the 20-block lookback
 * still hits. With tools and system that makes 4 breakpoints, the most a request may have.
 */
function cacheConversation(messages: Raw[]): Raw[] {
  const marked = new Set(messages.flatMap((m, i) => (m.role === "user" ? [i] : [])).slice(-2));
  return messages.map((m, i) => {
    if (!marked.has(i)) return m;
    const content = m.content as Raw[];
    const at = content.findLastIndex(cacheable);
    return at < 0 ? m : { ...m, content: content.with(at, { ...content[at], ...CACHE }) };
  });
}

const STOP: Record<string, LlmStopReason> = {
  end_turn: "end_turn",
  tool_use: "tool_use",
  max_tokens: "max_tokens",
  refusal: "refusal",
  stop_sequence: "stop_sequence",
  pause_turn: "pause_turn",
};

/**
 * Anthropic Messages API over streaming SSE with prompt caching (tool
 * definitions, system and conversation), adaptive thinking + `output_config.effort`, eager
 * tool-input streaming, and opt-in server-side refusal fallbacks. Thinking and
 * other non-text blocks are replayed verbatim on the next turn.
 */
export class AnthropicProvider implements LlmProvider {
  readonly id = "anthropic";
  constructor(private readonly opts: AnthropicOptions = {}) {}

  async complete(req: LlmRequest, ctx: ProviderContext): Promise<LlmResponse> {
    const cfg = req.config;
    if (!ctx.apiKey) throw new LlmError(`anthropic: missing credential ${cfg.apiKeyEnvOrRef ?? "(apiKeyEnvOrRef not set)"}`);
    const base = (cfg.baseUrl ?? DEFAULT_BASE).replace(/\/$/, "");
    const firstParty = base === DEFAULT_BASE;
    const tools = req.tools.map((t, i) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
      eager_input_streaming: true,
      ...(i === req.tools.length - 1 ? CACHE : {}),
    }));
    const messages = toWire(req.messages);
    const body: Raw = {
      model: cfg.model,
      max_tokens: cfg.maxTokens ?? 64_000,
      stream: true,
      system: [{ type: "text", text: req.system, ...CACHE }],
      // Without tools the request is a one-shot (chat title, memory writer): nothing reads it again, so a cache write only adds 25%.
      messages: tools.length ? cacheConversation(messages) : messages,
      ...(tools.length ? { tools } : {}),
    };
    // `effort: "none"` = thinking disabled: send neither `thinking` nor `output_config`.
    if (ADAPTIVE.test(cfg.model) && cfg.effort !== "none") {
      body.thinking = { type: "adaptive" };
      if (cfg.effort) body.output_config = { effort: cfg.effort };
    }
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "x-api-key": ctx.apiKey,
    };
    if (firstParty && this.opts.serverSideFallbacks !== false && FALLBACK_MODELS.test(cfg.model)) {
      headers["anthropic-beta"] = FALLBACK_BETA;
      body.fallbacks = "default";
    }

    const res = await ctx.fetch(`${base}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok) await throwHttpError("anthropic", res);

    const usage = emptyUsage();
    const blocks: (Raw & { _json?: string })[] = [];
    let stop: LlmStopReason = "end_turn";
    let model = cfg.model;

    for await (const ev of parseSse(res.body)) {
      if (!ev.data) continue;
      const data = JSON.parse(ev.data) as Raw;
      switch (data.type) {
        case "message_start": {
          const msg = data.message as Raw;
          if (typeof msg.model === "string") model = msg.model;
          const u = (msg.usage ?? {}) as Raw;
          usage.inputTokens = Number(u.input_tokens ?? 0);
          usage.cacheReadTokens = Number(u.cache_read_input_tokens ?? 0);
          usage.cacheWriteTokens = Number(u.cache_creation_input_tokens ?? 0);
          usage.outputTokens = Number(u.output_tokens ?? 0);
          break;
        }
        case "content_block_start": {
          const block = { ...(data.content_block as Raw) };
          if (block.type === "tool_use") block._json = "";
          blocks[Number(data.index)] = block;
          break;
        }
        case "content_block_delta": {
          const block = blocks[Number(data.index)];
          const delta = data.delta as Raw;
          if (!block) break;
          if (delta.type === "text_delta") {
            block.text = String(block.text ?? "") + String(delta.text);
            req.onTextDelta?.(String(delta.text));
          } else if (delta.type === "input_json_delta") {
            block._json = (block._json ?? "") + String(delta.partial_json ?? "");
          } else if (delta.type === "thinking_delta") {
            block.thinking = String(block.thinking ?? "") + String(delta.thinking ?? "");
          } else if (delta.type === "signature_delta") {
            block.signature = String(delta.signature ?? "");
          } else if (delta.type === "citations_delta") {
            block.citations = [...((block.citations as unknown[]) ?? []), delta.citation];
          }
          break;
        }
        case "message_delta": {
          const delta = data.delta as Raw;
          if (typeof delta.stop_reason === "string") stop = STOP[delta.stop_reason] ?? "other";
          // Cumulative totals; `null` means not reported here and must not erase what `message_start` said.
          const u = (data.usage ?? {}) as Raw;
          if (u.output_tokens != null) usage.outputTokens = Number(u.output_tokens);
          if (u.input_tokens != null) usage.inputTokens = Number(u.input_tokens);
          if (u.cache_read_input_tokens != null) usage.cacheReadTokens = Number(u.cache_read_input_tokens);
          if (u.cache_creation_input_tokens != null) usage.cacheWriteTokens = Number(u.cache_creation_input_tokens);
          break;
        }
        case "error": {
          const err = (data.error ?? {}) as Raw;
          throw new LlmError(`anthropic stream error: ${String(err.type ?? "")} ${String(err.message ?? "")}`.trim(), undefined, "anthropic");
        }
        default:
          break;
      }
    }

    const content: LlmBlock[] = [];
    for (const b of blocks) {
      if (!b) continue;
      if (b.type === "text") content.push({ type: "text", text: String(b.text ?? "") });
      else if (b.type === "tool_use") {
        const { input, invalid } = parseToolArgs(b._json ?? "");
        content.push({
          type: "tool_use",
          id: String(b.id),
          name: String(b.name),
          input,
          ...(invalid !== undefined ? { invalidInput: invalid } : {}),
        });
      } else {
        const { _json, ...raw } = b;
        void _json;
        content.push({ type: "opaque", provider: "anthropic", raw });
      }
    }
    return { content, stopReason: stop, usage, model };
  }
}
