import { emptyUsage, type LlmBlock, type LlmProvider, type LlmRequest, type LlmResponse, type LlmUsage } from "../types";

/** One scripted turn: text and/or tool calls. */
export interface MockTurn {
  text?: string;
  toolCalls?: { name: string; input: Record<string, unknown>; id?: string }[];
  usage?: Partial<LlmUsage>;
  stopReason?: LlmResponse["stopReason"];
}

export type MockScript = MockTurn[] | ((req: LlmRequest, callIndex: number) => MockTurn | Promise<MockTurn>);

/**
 * Deterministic LLM for tests and offline demos. Replays a script of turns (or
 * a function of the request), streams text deltas in small chunks, and records
 * every request for assertions.
 */
export class MockLlmProvider implements LlmProvider {
  readonly id: string;
  readonly requests: LlmRequest[] = [];
  private calls = 0;
  private toolSeq = 0;

  constructor(
    private script: MockScript = [{ text: "ok" }],
    opts: { id?: string } = {},
  ) {
    this.id = opts.id ?? "mock";
  }

  setScript(script: MockScript): void {
    this.script = script;
    this.calls = 0;
  }

  get callCount(): number {
    return this.calls;
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.requests.push(structuredClone({ ...req, signal: undefined, onTextDelta: undefined }) as LlmRequest);
    const idx = this.calls++;
    const turn: MockTurn =
      typeof this.script === "function"
        ? await this.script(req, idx)
        : (this.script[Math.min(idx, this.script.length - 1)] ?? { text: "" });
    const content: LlmBlock[] = [];
    if (turn.text) {
      for (const chunk of turn.text.match(/.{1,8}/gs) ?? []) req.onTextDelta?.(chunk);
      content.push({ type: "text", text: turn.text });
    }
    for (const call of turn.toolCalls ?? []) {
      content.push({ type: "tool_use", id: call.id ?? `toolu_mock_${++this.toolSeq}`, name: call.name, input: call.input });
    }
    const usage = { ...emptyUsage(), inputTokens: 100, outputTokens: 20, ...turn.usage };
    return {
      content,
      stopReason: turn.stopReason ?? (turn.toolCalls?.length ? "tool_use" : "end_turn"),
      usage,
      model: req.config.model,
    };
  }
}
