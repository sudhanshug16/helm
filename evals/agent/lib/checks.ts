import type { Check, Trace } from "./types";

const failures = (t: Trace) => [
  ...t.tools.filter((x) => x.status === "failed" || x.status === "blocked").map((x) => `${x.name}: ${x.error}`),
  // mcp_call / cli_run report upstream failures inside a successful result.
  ...t.tools.filter((x) => x.status === "succeeded" && /^\{"ok":false|"exitCode":[1-9]/.test(typeof x.output === "string" ? x.output : JSON.stringify(x.output ?? ""))).map((x) => `${x.name}: ${JSON.stringify(x.output).slice(0, 200)}`),
];

export const noFailedCalls = (t: Trace): Check => ({ name: "no failed tool calls", pass: !failures(t).length, detail: failures(t).join(" | ") });

/** Devanagari, which the owner never wants to read. */
export const latinScript = (t: Trace): Check => ({ name: "no Devanagari", pass: !/[ऀ-ॿ]/.test(t.replies.join("\n")) });

/** Messages the agent sent into T3 threads (launches and follow-ups). */
export const t3Messages = (t: Trace): string[] =>
  t.world.calls.filter((c) => c.ok && /t3_thread_(send|launch)$/.test(c.name)).map((c) => String(c.args.message ?? ""));

export const taskStatus = (core: any, id: string): string => core.getTask(id).task.status;
