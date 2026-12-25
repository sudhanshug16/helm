/** Runs INSIDE the sandbox: plain Claude Code on a Helm checkout (tests AGENTS.md and the repo's skills). */
import { writeFileSync } from "node:fs";
import type { Check, EvalCase, Judge, ToolUse, Trace, World } from "./types";

export async function runRepoCase(c: EvalCase, world: World, model: string, effort: string, judge: Judge): Promise<void> {
  const cwd = "/home/owner/repo";
  const ctx = { world } as any;
  await c.seed(ctx);
  const started = Date.now();
  const p = Bun.spawn(["claude", "-p", "--output-format", "stream-json", "--verbose", "--model", model, "--effort", effort, "--permission-mode", "bypassPermissions", "--strict-mcp-config", "--max-turns", String(c.repo!.maxTurns ?? 80)], {
    cwd, env: process.env, stdin: new TextEncoder().encode(c.repo!.prompt), stdout: "pipe", stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; p.kill(); }, c.timeoutMs ?? 240_000);
  const out = await new Response(p.stdout).text();
  clearTimeout(timer);

  const tools = new Map<string, ToolUse>();
  const replies: string[] = [];
  let result: any;
  for (const line of out.split("\n").filter(Boolean)) {
    const m = JSON.parse(line);
    if (m.type === "result") result = m;
    if (m.parent_tool_use_id) continue;
    for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
      if (b.type === "text" && m.type === "assistant") replies.push(b.text);
      if (b.type === "tool_use") tools.set(b.id, { name: b.name, input: b.input, status: "running" });
      if (b.type === "tool_result") {
        const t = tools.get(b.tool_use_id);
        const text = typeof b.content === "string" ? b.content : JSON.stringify(b.content);
        if (t) Object.assign(t, { status: b.is_error ? "failed" : "succeeded", output: text.slice(0, 4_000) });
      }
    }
  }
  const trace: Trace = {
    tools: [...tools.values()], final: result?.result ?? replies.at(-1) ?? "", replies, world, prompt: { stable: c.repo!.prompt, volatile: "" },
    run: { status: timedOut ? "timeout" : result?.is_error ? "failed" : "completed", costUsd: result?.total_cost_usd ?? 0, outputTokens: result?.usage?.output_tokens ?? 0, durationMs: Date.now() - started },
  };
  const infra = !result && !timedOut ? `claude exited without a result: ${(await new Response(p.stderr).text()).slice(-500)}` : undefined;
  let checks: Check[] = [];
  let checkError: string | undefined;
  if (!infra) try {
    checks = [{ name: "finished", pass: !timedOut, detail: trace.run.status }, ...(await c.check(trace, ctx, judge))];
  } catch (e) {
    checkError = (e as Error).stack;
  }
  writeFileSync("/home/owner/result.json", JSON.stringify({ checks, infra, checkError, trace }, null, 2));
}
