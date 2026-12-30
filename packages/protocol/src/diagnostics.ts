import { z } from "zod";

export const DiagnosticIssue = z.object({
  kind: z.enum(["connector_unavailable", "pending_event", "failed_run", "missing_secret", "missing_default_agent", "missing_catch_all", "memory_copy_failed"]),
  target: z.string(),
  message: z.string(),
  cause: z.string().optional(),
});
export type DiagnosticIssue = z.infer<typeof DiagnosticIssue>;

export const DiagnosticsResult = z.object({
  ok: z.boolean(),
  summary: z.string(),
  issues: z.array(DiagnosticIssue),
});
export type DiagnosticsResult = z.infer<typeof DiagnosticsResult>;
