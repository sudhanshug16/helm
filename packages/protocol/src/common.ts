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

export const ToolCallStatus = z.enum(["pending", "running", "succeeded", "failed", "blocked"]);
export type ToolCallStatus = z.infer<typeof ToolCallStatus>;

export const ToolCall = z.object({
  id: z.string().min(1),
  tool: z.string().min(1),
  input: z.unknown(),
  output: z.unknown().optional(),
  status: ToolCallStatus,
  /** Set when the call was gated by policy and parked on a decision. */
  decisionId: z.string().optional(),
  error: z.string().optional(),
  startedAt: Timestamp.optional(),
  finishedAt: Timestamp.optional(),
});
export type ToolCall = z.infer<typeof ToolCall>;

/**
 * Minimal glob matcher used for tool / target / channel patterns.
 * `*` matches any run of characters except `/`, `**` matches anything,
 * `?` matches one character, `{a,b}` matches either alternative.
 * Matching is case-sensitive and anchored.
 */
export function globMatch(pattern: string, value: string): boolean {
  let re = "";
  let braceDepth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string;
    if (ch === "{") {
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
  return new RegExp(`^${re}$`).test(value);
}
