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

type Raw = Record<string, unknown>;

const imagesOf = (m: LlmMessage) => m.content.filter((b): b is Extract<LlmBlock, { type: "image" }> => b.type === "image");
const dataUrl = (b: { mimeType: string; data: string }): string => `data:${b.mimeType};base64,${b.data}`;

/** Helm effort → OpenAI `reasoning.effort` (`max` maps to the highest tier OpenAI exposes; `none` disables reasoning). */
const effortOf = (e: string | undefined): string | undefined => (e === "max" ? "xhigh" : e);

/* ========================================================================== */
/* OpenAI Responses API                                                       */
/* ========================================================================== */

function toResponsesInput(messages: LlmMessage[]): Raw[] {
  const items: Raw[] = [];
  for (const m of messages) {
    const text = m.content.filter((b): b is Extract<LlmBlock, { type: "text" }> => b.type === "text").map((b) => b.text).join("\n");
    for (const b of m.content) {
      if (b.type === "opaque" && b.provider === "openai") items.push(b.raw as Raw);
    }
    if (m.role === "user") {
      const content: Raw[] = [
        ...(text ? [{ type: "input_text", text }] : []),
        ...imagesOf(m).map((b) => ({ type: "input_image", image_url: dataUrl(b) })),
      ];
      if (content.length) items.push({ role: "user", content });
    } else if (text) {
      items.push({ role: "assistant", content: [{ type: "output_text", text }] });
    }
    for (const b of m.content) {
      if (b.type === "tool_use") items.push({ type: "function_call", call_id: b.id, name: b.name, arguments: JSON.stringify(b.input) });
      else if (b.type === "tool_result") items.push({ type: "function_call_output", call_id: b.toolUseId, output: b.content });
    }
  }
  return items;
}

/** OpenAI Responses API (`POST /v1/responses`, streaming) with reasoning effort and encrypted reasoning replay. */
export class OpenAIResponsesProvider implements LlmProvider {
  readonly id = "openai";

  async complete(req: LlmRequest, ctx: ProviderContext): Promise<LlmResponse> {
    const cfg = req.config;
    if (!ctx.apiKey) throw new LlmError(`openai: missing credential ${cfg.apiKeyEnvOrRef ?? "(apiKeyEnvOrRef not set)"}`);
    const base = (cfg.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    const body: Raw = {
      model: cfg.model,
      ...(cfg.fast && { service_tier: "priority" }),
      instructions: req.system,
      input: toResponsesInput(req.messages),
      stream: true,
      store: false,
      // Thinking disabled: nothing to replay, so skip the encrypted reasoning payload.
      ...(cfg.effort === "none" ? {} : { include: ["reasoning.encrypted_content"] }),
      ...(cfg.maxTokens ? { max_output_tokens: cfg.maxTokens } : {}),
      ...(req.tools.length
        ? { tools: req.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema, strict: false })) }
        : {}),
      ...(cfg.effort ? { reasoning: { effort: effortOf(cfg.effort) } } : {}),
      ...(req.responseFormat ? { text: { format: { type: "json_schema", name: req.responseFormat.name, schema: req.responseFormat.schema, strict: false } } } : {}),
    };
    const res = await ctx.fetch(`${base}/responses`, {
      method: "POST",
      headers: { ...ctx.extraHeaders, "content-type": "application/json", authorization: `Bearer ${ctx.apiKey}` },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok) await throwHttpError("openai", res);

    const usage = emptyUsage();
    const content: LlmBlock[] = [];
    let stop: LlmStopReason = "end_turn";
    let model = cfg.model;
    for await (const ev of parseSse(res.body)) {
      if (!ev.data || ev.data === "[DONE]") continue;
      const data = JSON.parse(ev.data) as Raw;
      const type = String(data.type ?? ev.event ?? "");
      if (type === "response.output_text.delta") {
        req.onTextDelta?.(String(data.delta ?? ""));
      } else if (type === "response.output_item.done") {
        const item = data.item as Raw;
        if (item.type === "message") {
          const text = ((item.content as Raw[]) ?? [])
            .filter((c) => c.type === "output_text")
            .map((c) => String(c.text ?? ""))
            .join("");
          if (text) content.push({ type: "text", text });
          if (((item.content as Raw[]) ?? []).some((c) => c.type === "refusal")) stop = "refusal";
        } else if (item.type === "function_call") {
          const { input, invalid } = parseToolArgs(String(item.arguments ?? ""));
          content.push({
            type: "tool_use",
            id: String(item.call_id),
            name: String(item.name),
            input,
            ...(invalid !== undefined ? { invalidInput: invalid } : {}),
          });
        } else if (item.type === "reasoning") {
          content.push({ type: "opaque", provider: "openai", raw: item });
        }
      } else if (type === "response.completed" || type === "response.incomplete") {
        const r = data.response as Raw;
        if (typeof r.model === "string") model = r.model;
        const u = (r.usage ?? {}) as Raw;
        const cached = Number(((u.input_tokens_details ?? {}) as Raw).cached_tokens ?? 0);
        usage.inputTokens = Math.max(0, Number(u.input_tokens ?? 0) - cached);
        usage.cacheReadTokens = cached;
        usage.outputTokens = Number(u.output_tokens ?? 0);
        if (type === "response.incomplete") {
          const reason = String(((r.incomplete_details ?? {}) as Raw).reason ?? "");
          stop = reason === "max_output_tokens" ? "max_tokens" : reason === "content_filter" ? "refusal" : "other";
        }
      } else if (type === "response.failed" || type === "error") {
        const err = ((data.response as Raw | undefined)?.error ?? data.error ?? data) as Raw;
        throw new LlmError(`openai stream error: ${String(err.message ?? JSON.stringify(err))}`, undefined, "openai");
      }
    }
    if (stop === "end_turn" && content.some((b) => b.type === "tool_use")) stop = "tool_use";
    return { content, stopReason: stop, usage, model };
  }
}

/* ========================================================================== */
/* Chat Completions (OpenRouter, any OpenAI-compatible endpoint, local proxies) */
/* ========================================================================== */

function toChatMessages(system: string, messages: LlmMessage[]): Raw[] {
  const out: Raw[] = [{ role: "system", content: system }];
  for (const m of messages) {
    const text = m.content.filter((b): b is Extract<LlmBlock, { type: "text" }> => b.type === "text").map((b) => b.text).join("\n");
    if (m.role === "assistant") {
      const calls = m.content.filter((b): b is Extract<LlmBlock, { type: "tool_use" }> => b.type === "tool_use");
      out.push({
        role: "assistant",
        content: text || null,
        ...(calls.length
          ? { tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.input) } })) }
          : {}),
      });
    } else {
      for (const b of m.content) {
        if (b.type === "tool_result") out.push({ role: "tool", tool_call_id: b.toolUseId, content: b.content });
      }
      const images = imagesOf(m);
      if (images.length) {
        out.push({ role: "user", content: [...(text ? [{ type: "text", text }] : []), ...images.map((b) => ({ type: "image_url", image_url: { url: dataUrl(b) } }))] });
      } else if (text) out.push({ role: "user", content: text });
    }
  }
  return out;
}

const FINISH: Record<string, LlmStopReason> = {
  stop: "end_turn",
  tool_calls: "tool_use",
  function_call: "tool_use",
  length: "max_tokens",
  content_filter: "refusal",
};

/** Chat Completions streaming adapter. `openrouter` defaults to openrouter.ai; `openai-compatible` requires `baseUrl`. */
export class ChatCompletionsProvider implements LlmProvider {
  constructor(readonly id: "openrouter" | "openai-compatible" | string) {}

  async complete(req: LlmRequest, ctx: ProviderContext): Promise<LlmResponse> {
    const cfg = req.config;
    const base = (cfg.baseUrl ?? (this.id === "openrouter" ? "https://openrouter.ai/api/v1" : "")).replace(/\/$/, "");
    if (!base) throw new LlmError(`${this.id}: baseUrl is required`);
    if (this.id === "openrouter" && !ctx.apiKey) {
      throw new LlmError(`openrouter: missing credential ${cfg.apiKeyEnvOrRef ?? "(apiKeyEnvOrRef not set)"}`);
    }
    const body: Raw = {
      model: cfg.model,
      messages: toChatMessages(req.system, req.messages),
      stream: true,
      stream_options: { include_usage: true },
      ...(cfg.maxTokens ? { max_tokens: cfg.maxTokens } : {}),
      ...(cfg.temperature !== undefined ? { temperature: cfg.temperature } : {}),
      ...(req.tools.length
        ? { tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })) }
        : {}),
    };
    if (cfg.effort) {
      if (this.id === "openrouter") body.reasoning = { effort: effortOf(cfg.effort) };
      else body.reasoning_effort = effortOf(cfg.effort);
    }
    if (this.id === "openrouter") body.usage = { include: true };
    if (req.responseFormat) body.response_format = { type: "json_schema", json_schema: { name: req.responseFormat.name, schema: req.responseFormat.schema, strict: false } };
    const headers: Record<string, string> = { ...ctx.extraHeaders, "content-type": "application/json" };
    if (ctx.apiKey) headers.authorization = `Bearer ${ctx.apiKey}`;
    const res = await ctx.fetch(`${base}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok) await throwHttpError(this.id, res);

    const usage = emptyUsage();
    let text = "";
    let stop: LlmStopReason = "end_turn";
    let model = cfg.model;
    const calls: { id: string; name: string; args: string }[] = [];
    for await (const ev of parseSse(res.body)) {
      if (!ev.data || ev.data === "[DONE]") continue;
      const data = JSON.parse(ev.data) as Raw;
      if (data.error) throw new LlmError(`${this.id} stream error: ${JSON.stringify(data.error).slice(0, 300)}`, undefined, this.id);
      if (typeof data.model === "string") model = data.model;
      const choice = ((data.choices as Raw[]) ?? [])[0];
      if (choice) {
        const delta = (choice.delta ?? {}) as Raw;
        if (typeof delta.content === "string" && delta.content) {
          text += delta.content;
          req.onTextDelta?.(delta.content);
        }
        for (const tc of (delta.tool_calls as Raw[]) ?? []) {
          const idx = Number(tc.index ?? calls.length);
          const fn = (tc.function ?? {}) as Raw;
          const slot = (calls[idx] ??= { id: "", name: "", args: "" });
          if (tc.id) slot.id = String(tc.id);
          if (fn.name) slot.name += String(fn.name);
          if (fn.arguments) slot.args += String(fn.arguments);
        }
        if (typeof choice.finish_reason === "string") stop = FINISH[choice.finish_reason] ?? "other";
      }
      const u = data.usage as Raw | undefined;
      if (u) {
        const cached = Number(((u.prompt_tokens_details ?? {}) as Raw).cached_tokens ?? 0);
        usage.inputTokens = Math.max(0, Number(u.prompt_tokens ?? 0) - cached);
        usage.cacheReadTokens = cached;
        usage.outputTokens = Number(u.completion_tokens ?? 0);
        if (typeof u.cost === "number") usage.reportedCostUsd = u.cost;
      }
    }
    const content: LlmBlock[] = [];
    if (text) content.push({ type: "text", text });
    calls.forEach((c, i) => {
      const { input, invalid } = parseToolArgs(c.args);
      content.push({
        type: "tool_use",
        id: c.id || `call_${i}`,
        name: c.name,
        input,
        ...(invalid !== undefined ? { invalidInput: invalid } : {}),
      });
    });
    if (calls.length && stop === "end_turn") stop = "tool_use";
    return { content, stopReason: stop, usage, model };
  }
}
