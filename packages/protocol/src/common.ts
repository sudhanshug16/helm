import { z } from "zod";

/** ISO-8601 timestamp with offset (always serialize as `new Date().toISOString()`). */
export const Timestamp = z.iso.datetime({ offset: true });
export type Timestamp = z.infer<typeof Timestamp>;

export const nowIso = (): Timestamp => new Date().toISOString();

/** Arbitrary JSON object payload. */
export const JsonObject = z.record(z.string(), z.unknown());
export type JsonObject = z.infer<typeof JsonObject>;

/** Who authored a message / requested an action. */
export const AuthorType = z.enum(["owner", "team_member", "agent", "system"]);
export type AuthorType = z.infer<typeof AuthorType>;

export const Attachment = z.object({
  id: z.string().min(1),
  kind: z.enum(["file", "image", "link", "screenshot", "snippet"]),
  name: z.string(),
  mimeType: z.string().optional(),
  url: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  /** Inline content for small text snippets. */
  text: z.string().optional(),
});
export type Attachment = z.infer<typeof Attachment>;

/** `stopped`: cut off with its run (Stop, or a message that interrupted it), not failed by itself. */
export const ToolCallStatus = z.enum(["pending", "running", "succeeded", "failed", "blocked", "stopped"]);
export type ToolCallStatus = z.infer<typeof ToolCallStatus>;

/** The parts of a tool call that can be large. */
export const ToolValueKey = z.enum(["input", "output", "error"]);
export type ToolValueKey = z.infer<typeof ToolValueKey>;

export const ToolCall = z.object({
  id: z.string().min(1),
  tool: z.string().min(1),
  input: z.unknown(),
  output: z.unknown().optional(),
  status: ToolCallStatus,
  error: z.string().optional(),
  startedAt: Timestamp.optional(),
  finishedAt: Timestamp.optional(),
  /** The call returned and its work goes on beside the agent, which takes messages up meanwhile. Only while it runs. */
  background: z.boolean().optional(),
  /** Values left out of this copy because the reader set a limit (`toolValueBudget`). Never stored. */
  omitted: z.array(ToolValueKey).optional(),
  /** `toolInputLine` of an `omitted` input. Never stored. */
  inputLine: z.string().optional(),
  /** `toolLabel` of an `omitted` input. Never stored. */
  label: z.string().optional(),
  /** `toolExitCode` of an output that is `omitted` or cut. Never stored. */
  exitCode: z.number().int().optional(),
});
export type ToolCall = z.infer<typeof ToolCall>;

/** The text a client shows for a tool value. */
const toolValueText = (value: unknown): string | undefined => typeof value === "string" ? value : JSON.stringify(value, null, 2);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const MAX_LABEL_CHARS = 80;

/** The short words an agent sent with a call to say what it is for: Antigravity's `toolSummary`, `description` of a Claude command. */
export function toolLabel(call: Pick<ToolCall, "input" | "label">): string | undefined {
  if (call.label) return call.label;
  // ACP wraps the arguments: `{ title, input: { CommandLine, toolSummary } }`.
  for (const layer of isRecord(call.input) ? [call.input, call.input.input] : []) {
    if (!isRecord(layer)) continue;
    const words = layer.toolSummary ?? (typeof layer.command === "string" ? layer.description : undefined);
    const text = typeof words === "string" ? words.replace(/\s+/g, " ").trim() : "";
    if (text) return text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS - 1).trimEnd()}…` : text;
  }
  return undefined;
}

/**
 * What a command exited with, as its harness reported it. A harness can call a command done although it ended with an
 * error, so this says more than `status`.
 */
export function toolExitCode(call: Pick<ToolCall, "output" | "exitCode" | "error">): number | undefined {
  if (call.exitCode !== undefined) return call.exitCode;
  // Claude: a command that ended with an error has no output, only this.
  const claude = call.error && /^Exit code (\d{1,10})\b/.exec(call.error);
  if (claude) return Number(claude[1]);
  const { output } = call;
  if (isRecord(output)) {
    const code = output.exit_code ?? output.exitCode;
    if (typeof code === "number" && Number.isInteger(code)) return code;
  }
  // Antigravity writes the code above the output. A long output was stored as the start of its JSON.
  const text = isRecord(output) ? output.truncated ?? output.output : output;
  if (typeof text !== "string") return undefined;
  const head = /^(?:\{"output":")?(?:Duration: [^\n\\]*(?:\n|\\n))?(?:The )?[Cc]ommand exited with code (-?\d{1,10})\b/.exec(text)
    ?? /"exit_?[cC]ode":(-?\d{1,10})\}$/.exec(text);
  return head ? Number(head[1]) : undefined;
}

/** What a closed row says about values that are cut or left out. */
function rowFacts(call: ToolCall): Pick<ToolCall, "label" | "exitCode"> {
  const label = toolLabel(call);
  const exitCode = toolExitCode(call);
  return { ...(label !== undefined && { label }), ...(exitCode !== undefined && { exitCode }) };
}

/**
 * Lets tool values through until `maxChars` of them have passed, for clients that load the rest when it is needed.
 * A value that no longer fits is removed from its call (`input` is required, so it becomes null) and named in `omitted`; what a closed row says
 * about it stays.
 */
export function toolValueBudget(maxChars: number): (call: ToolCall) => ToolCall {
  let left = maxChars;
  return (call) => {
    const omitted = ToolValueKey.options.filter((key) => {
      const length = toolValueText(call[key])?.length ?? 0;
      if (length > left) return true;
      left -= length;
      return false;
    });
    if (!omitted.length) return call;
    const out: ToolCall = { ...call, omitted, ...(omitted.includes("input") && { inputLine: toolInputLine(call.input) }), ...rowFacts(call) };
    for (const key of omitted) key === "input" ? out.input = null : delete out[key];
    return out;
  };
}

/** One line about a tool call's arguments: `{"path":"src/a.ts"}` → `path: src/a.ts`. */
export function toolInputLine(input: unknown, max = 60): string {
  if (input === undefined || input === null) return "";
  let text: string;
  if (typeof input === "object" && !Array.isArray(input)) {
    text = Object.entries(input as Record<string, unknown>)
      .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join(", ");
  } else {
    text = typeof input === "string" ? input : JSON.stringify(input);
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Something an agent has going in a turn: a command, in the foreground or the background, or another tool call. */
export const RunWork = z.object({
  toolCallId: z.string().min(1),
  /** The command line, else what the harness calls the tool call. */
  title: z.string(),
  /** What the agent said it is for. */
  label: z.string().optional(),
  startedAt: Timestamp.optional(),
});
export type RunWork = z.infer<typeof RunWork>;

/** The tool call has not finished. */
export const isToolCallGoing = (call: Pick<ToolCall, "status">): boolean => call.status === "running" || call.status === "pending";

function toRunWork(call: ToolCall): RunWork {
  const outer = (call.input ?? {}) as Record<string, unknown>;
  // Harness calls carry the tool's own arguments in `input`, beside a title.
  const args = (typeof outer.input === "object" && outer.input !== null ? outer.input : outer) as Record<string, unknown>;
  const text = (...values: unknown[]) => values.find((v): v is string => typeof v === "string" && !!v.trim())?.replace(/\s+/g, " ").trim().slice(0, 300);
  const title = text(args.command, args.CommandLine, outer.title) ?? text(call.inputLine, toolInputLine(call.input, 300)) ?? call.tool;
  const label = toolLabel(call);
  return { toolCallId: call.id, title, ...(label && { label }), ...(call.startedAt && { startedAt: call.startedAt }) };
}

/** What a live run has going, from its streamed tool calls. */
export const workGoing = (calls: readonly ToolCall[]): RunWork[] => calls.filter(isToolCallGoing).map(toRunWork);

/** What ended with a run that was stopped, from the tool calls of its stored messages. */
export const workEnded = (calls: readonly ToolCall[]): RunWork[] =>
  calls.filter((call) => call.status === "stopped").map(toRunWork);

/**
 * `toolValueBudget` for clients whose closed rows show errors: those always come (they do not count towards `maxChars`).
 */
export function toolRowBudget(maxChars: number): (call: ToolCall) => ToolCall {
  const fit = toolValueBudget(maxChars);
  return (call) => {
    const { error, ...values } = call;
    const out = fit(values);
    if (!out.omitted) return call;
    return { ...out, ...(error !== undefined && { error }) };
  };
}

function cutToolValue(value: unknown, maxChars: number): unknown {
  const text = toolValueText(value);
  if (text === undefined || text.length <= maxChars) return value;
  // Drop a surrogate pair that straddles the cut instead of sending half of it.
  const splitsPair = /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(maxChars - 1, maxChars + 1));
  return text.slice(0, splitsPair ? maxChars - 1 : maxChars);
}

/**
 * A copy of `call` for clients that only show the start of each value: input, output and error are cut to
 * `maxChars`. A longer structured value becomes the start of its 2-space indented JSON; shorter values are untouched.
 */
export function previewToolCall(call: ToolCall, maxChars: number): ToolCall {
  const out: ToolCall = { ...call, ...rowFacts(call), input: cutToolValue(call.input, maxChars) };
  if (call.output !== undefined) out.output = cutToolValue(call.output, maxChars);
  if (call.error !== undefined) out.error = cutToolValue(call.error, maxChars) as string;
  return out;
}

/**
 * Minimal glob matcher used for tool / target / channel patterns.
 * `*` matches any run of characters except `/`, `**` matches anything,
 * `?` matches one character, `{a,b}` matches either alternative.
 * All wildcards match line breaks; a `{` without its `}` is a literal. Matching is case-sensitive and anchored.
 */
export function globMatch(pattern: string, value: string): boolean {
  const unclosed: number[] = [];
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "{") unclosed.push(i);
    else if (pattern[i] === "}") unclosed.pop();
  }
  const literalBraces = new Set(unclosed);
  let re = "";
  let braceDepth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string;
    if (ch === "{" && !literalBraces.has(i)) {
      braceDepth++;
      re += "(?:";
    } else if (ch === "}" && braceDepth > 0) {
      braceDepth--;
      re += ")";
    } else if (ch === "," && braceDepth > 0) {
      re += "|";
    } else if (ch === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i++;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += ".";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`, "s").test(value);
}
