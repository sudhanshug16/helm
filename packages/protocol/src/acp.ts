import { z } from "zod";
import type { PolicyRule } from "./policy";

/**
 * ACP (Agent Client Protocol) harnesses: local coding agents (OpenCode,
 * Claude Code, Codex, Gemini CLI, …) that Helm drives over stdio JSON-RPC.
 * They bring their own auth (subscription / CLI login), so ACP roles need no
 * raw API keys; Helm hands them its own tools through its `/mcp` server.
 */
export const AcpPreset = z.enum(["opencode", "claude-acp", "codex-acp", "gemini-acp", "antigravity-acp", "custom"]);
export type AcpPreset = z.infer<typeof AcpPreset>;

export interface AcpPresetSpec {
  label: string;
  /** Binary looked up on PATH and known install locations. */
  command: string;
  args: string[];
  /** npm package runnable via `npx -y <pkg>` when the binary is not installed. */
  npxPackage?: string;
  description: string;
}

export const ACP_PRESETS: Readonly<Record<Exclude<AcpPreset, "custom">, AcpPresetSpec>> = {
  opencode: {
    label: "OpenCode",
    command: "opencode",
    args: ["acp"],
    description: "sst/opencode in ACP mode (`opencode acp`).",
  },
  "claude-acp": {
    label: "Claude Code (ACP)",
    command: "claude-agent-acp",
    args: [],
    npxPackage: "@zed-industries/claude-agent-acp",
    description: "Claude Code via Zed's ACP adapter; uses your Claude login.",
  },
  "codex-acp": {
    label: "Codex (ACP)",
    command: "codex-acp",
    args: [],
    npxPackage: "@zed-industries/codex-acp",
    description: "OpenAI Codex via Zed's ACP adapter; uses your Codex/ChatGPT login.",
  },
  "gemini-acp": {
    label: "Gemini CLI (ACP)",
    command: "gemini",
    args: ["--acp"],
    description: "Google Gemini CLI in ACP mode (`gemini --acp`); uses your Google login.",
  },
  "antigravity-acp": {
    label: "Antigravity (ACP)",
    command: "agy",
    args: ["acp"],
    description: "Google Antigravity CLI in ACP mode (`agy acp`); uses your Google login.",
  },
};

/** `ModelConfig.model` value meaning "whatever the ACP agent defaults to". */
export const ACP_DEFAULT_MODEL = "default";

/** Tool globs a new ACP role starts with: Helm's tools (via `/mcp`) plus the agent's own tool kinds. */
export const ACP_DEFAULT_ALLOWED_TOOLS: readonly string[] = ["helm.*", "memory.*", "acp.*"];

/**
 * Starter rules for ACP roles. Permission requests from the harness are
 * evaluated as `acp.<kind>` (`acp.read`, `acp.edit`, `acp.execute`, `acp.fetch`, …);
 * shell execution and deletes go to the Decision Inbox by default.
 */
export const ACP_DEFAULT_POLICY_RULES: readonly PolicyRule[] = [
  { id: "acp-execute-ask", description: "Shell commands run by the ACP agent need approval.", toolPattern: "acp.execute", verdict: "needs_approval" },
  { id: "acp-delete-ask", description: "Deletes by the ACP agent need approval.", toolPattern: "acp.delete", verdict: "needs_approval" },
];

export const AcpAgentSource = z.enum(["path", "known_location", "npx", "custom"]);
export type AcpAgentSource = z.infer<typeof AcpAgentSource>;

/** A locally detected ACP-capable harness on a pod (`acp.discover`). */
export const AcpAgentInfo = z.object({
  preset: AcpPreset,
  label: z.string(),
  /** What Helm spawns (binary path, or `npx`). */
  command: z.string(),
  args: z.array(z.string()),
  /** The harness binary itself is installed. */
  installed: z.boolean(),
  /** Helm can launch it now (installed, or runnable through npx). */
  available: z.boolean(),
  source: AcpAgentSource,
  path: z.string().optional(),
  version: z.string().optional(),
  note: z.string().optional(),
});
export type AcpAgentInfo = z.infer<typeof AcpAgentInfo>;
