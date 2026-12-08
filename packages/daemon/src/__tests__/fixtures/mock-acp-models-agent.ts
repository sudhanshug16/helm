#!/usr/bin/env bun
/**
 * A tiny ACP agent for `acp.models` probing tests. Behavior via env:
 *   MOCK_MODELS_MODE  config (default) | legacy | codex-old | auth | hang | crash
 *   MOCK_MODELS_DELAY ms to wait before answering session/new
 *   MOCK_MODELS_LOG   file: one JSON line per spawn ({ pid, cwd, leaked, mcpServers })
 */
import { appendFileSync } from "node:fs";

const MODE = process.env.MOCK_MODELS_MODE ?? "config";
const DELAY = Number(process.env.MOCK_MODELS_DELAY ?? 0);
const LOG = process.env.MOCK_MODELS_LOG;
const send = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);

if (MODE === "crash") process.exit(3);

const sessionResult = (): Record<string, unknown> => {
  if (MODE === "legacy") {
    return {
      sessionId: "s1",
      models: {
        currentModelId: "legacy-pro",
        availableModels: [
          { modelId: "legacy-pro", name: "Legacy Pro", description: "the big one" },
          { modelId: "legacy-lite" },
        ],
      },
    };
  }
  if (MODE === "codex-old") {
    return {
      sessionId: "s1",
      configOptions: [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-6-luna",
          options: [{ value: "gpt-5-codex", name: "GPT-5 Codex" }, { value: "gpt-6-luna", name: "GPT-6 Luna (bundled)" }] },
        { id: "reasoning", name: "Reasoning", category: "thought_level", type: "select", currentValue: "medium",
          options: [{ value: "minimal" }, { value: "low" }, { value: "medium" }, { value: "high" }] },
      ],
    };
  }
  return {
    sessionId: "s1",
    // configOptions wins over the legacy list when both are present.
    models: { currentModelId: "ignored", availableModels: [{ modelId: "ignored", name: "Ignored" }] },
    configOptions: [
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default" }] },
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon",
        options: [
          { group: "Flagship", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-4-carbon", name: "Gemini 4 Carbon", description: "Deep reasoning" }] },
          { group: "Fast", options: [{ value: "gemini-3-flash" }] },
        ] },
      { id: "thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: "Medium",
        options: [{ value: "off" }, { value: "low" }, { value: "Medium" }, { value: "high" }, { value: "extra" }, { value: "ultra-galaxy" }] },
    ],
  };
};

const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream() as unknown as AsyncIterable<Uint8Array>) {
  buf += decoder.decode(chunk, { stream: true });
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line) as { id?: number; method?: string; params?: any };
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    } else if (msg.method === "session/new") {
      if (LOG) {
        const leaked = Object.keys(process.env).filter((k) => /^HELM_.*(TOKEN|SECRET|KEY)/.test(k));
        appendFileSync(LOG, `${JSON.stringify({ pid: process.pid, cwd: process.cwd(), paramsCwd: msg.params?.cwd, leaked, mcpServers: msg.params?.mcpServers })}\n`);
      }
      if (MODE === "hang") continue;
      if (MODE === "auth") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
        continue;
      }
      const id = msg.id;
      setTimeout(() => send({ jsonrpc: "2.0", id, result: sessionResult() }), DELAY);
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown ${msg.method}` } });
    }
  }
}
