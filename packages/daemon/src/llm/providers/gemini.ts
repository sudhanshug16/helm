import { newId } from "@helm/protocol";
import { parseSse } from "../../util/sse";
import {
  emptyUsage,
  LlmError,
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

function toContents(messages: LlmMessage[]): Raw[] {
  return messages
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: m.content.flatMap((b): Raw[] => {
        switch (b.type) {
          case "text":
            return b.text ? [{ text: b.text }] : [];
          case "image":
            return [{ inlineData: { mimeType: b.mimeType, data: b.data } }];
          case "tool_use":
            return [
              {
                functionCall: { name: b.name, args: b.input, ...(b.id.startsWith("gem_") ? {} : { id: b.id }) },
                ...(b.meta?.thoughtSignature ? { thoughtSignature: b.meta.thoughtSignature } : {}),
              },
            ];
          case "tool_result":
            return [
              {
                functionResponse: {
                  name: b.toolName,
                  ...(b.toolUseId.startsWith("gem_") ? {} : { id: b.toolUseId }),
                  response: b.isError ? { error: b.content } : { result: b.content },
                },
              },
            ];
          case "opaque":
            return b.provider === "gemini" ? [b.raw as Raw] : [];
        }
      }),
    }))
    .filter((c) => c.parts.length > 0);
}

/** Helm effort → Gemini 3/4 `thinkingLevel` (Gemini 2.5 uses a dynamic thinking budget; `none` turns thinking off). */
function thinkingConfig(model: string, effort: string | undefined): Raw | undefined {
  if (!effort) return undefined;
  if (effort === "none") {
    if (/gemini-2\.5/.test(model)) return { thinkingBudget: 0 };
    if (/gemini-[34]/.test(model)) return { thinkingLevel: "minimal" };
    return undefined;
  }
  if (/gemini-[34]/.test(model)) return { thinkingLevel: effort === "low" || effort === "medium" ? "low" : "high" };
  if (/gemini-2\.5/.test(model)) return { thinkingBudget: effort === "low" ? 1024 : -1 };
  return undefined;
}

const FINISH: Record<string, LlmStopReason> = {
  STOP: "end_turn",
  MAX_TOKENS: "max_tokens",
  SAFETY: "refusal",
  PROHIBITED_CONTENT: "refusal",
  BLOCKLIST: "refusal",
  RECITATION: "refusal",
};

/** Google Generative Language API (`:streamGenerateContent?alt=sse`) with function calling. */
export class GeminiProvider implements LlmProvider {
  readonly id = "gemini";

  async complete(req: LlmRequest, ctx: ProviderContext): Promise<LlmResponse> {
    const cfg = req.config;
    if (!ctx.apiKey) throw new LlmError(`gemini: missing credential ${cfg.apiKeyEnvOrRef ?? "(apiKeyEnvOrRef not set)"}`);
    const base = (cfg.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
    const generationConfig: Raw = {};
    if (cfg.maxTokens) generationConfig.maxOutputTokens = cfg.maxTokens;
    if (cfg.temperature !== undefined) generationConfig.temperature = cfg.temperature;
    const thinking = thinkingConfig(cfg.model, cfg.effort);
    if (thinking) generationConfig.thinkingConfig = thinking;
    if (req.responseFormat) generationConfig.responseMimeType = "application/json";
    const body: Raw = {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: toContents(req.messages),
      ...(req.tools.length
        ? {
            tools: [
              {
                functionDeclarations: req.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parametersJsonSchema: t.inputSchema,
                })),
              },
            ],
          }
        : {}),
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    };
    const model = cfg.model.replace(/^models\//, "");
    const res = await ctx.fetch(`${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { ...ctx.extraHeaders, "content-type": "application/json", "x-goog-api-key": ctx.apiKey },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok) await throwHttpError("gemini", res);

    const usage = emptyUsage();
    let text = "";
    let stop: LlmStopReason = "end_turn";
    let served = cfg.model;
    const calls: LlmBlock[] = [];
    for await (const ev of parseSse(res.body)) {
      if (!ev.data) continue;
      const data = JSON.parse(ev.data) as Raw;
      if (data.error) throw new LlmError(`gemini stream error: ${JSON.stringify(data.error).slice(0, 300)}`, undefined, "gemini");
      if (typeof data.modelVersion === "string") served = data.modelVersion;
      const cand = ((data.candidates as Raw[]) ?? [])[0];
      if (cand) {
        for (const part of (((cand.content ?? {}) as Raw).parts as Raw[]) ?? []) {
          if (typeof part.text === "string" && !part.thought) {
            text += part.text;
            req.onTextDelta?.(part.text);
          } else if (part.functionCall) {
            const fc = part.functionCall as Raw;
            calls.push({
              type: "tool_use",
              id: typeof fc.id === "string" ? fc.id : `gem_${newId("command").slice(4)}`,
              name: String(fc.name),
              input: (fc.args ?? {}) as Record<string, unknown>,
              ...(part.thoughtSignature ? { meta: { thoughtSignature: part.thoughtSignature } } : {}),
            });
          }
        }
        if (typeof cand.finishReason === "string") stop = FINISH[cand.finishReason] ?? "other";
      }
      const u = data.usageMetadata as Raw | undefined;
      if (u) {
        const cached = Number(u.cachedContentTokenCount ?? 0);
        usage.inputTokens = Math.max(0, Number(u.promptTokenCount ?? 0) - cached);
        usage.cacheReadTokens = cached;
        usage.outputTokens = Number(u.candidatesTokenCount ?? 0) + Number(u.thoughtsTokenCount ?? 0);
      }
    }
    const content: LlmBlock[] = [];
    if (text) content.push({ type: "text", text });
    content.push(...calls);
    if (calls.length && stop === "end_turn") stop = "tool_use";
    return { content, stopReason: stop, usage, model: served };
  }
}
