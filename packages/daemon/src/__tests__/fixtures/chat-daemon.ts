#!/usr/bin/env bun
/**
 * A throwaway helmd for tests of Helm's interface, whose agent is `mock-acp-agent.ts`. Arguments: a folder for its files,
 * and `prompt` or `ext` when the agent takes messages during a turn. Prints its address and runs until stdin closes.
 */
import { ACP_DEFAULT_ALLOWED_TOOLS, helmAgentTemplate } from "@helm/protocol";
import { join } from "node:path";
import { cleanupDirs, OWNER_TOKEN, startDaemon } from "../helpers";

const [work, steer] = process.argv.slice(2) as [string, string | undefined];
const t = await startDaemon({
  env: { PATH: process.env.PATH ?? "", HOME: work, MOCK_ACP_LOG: join(work, "acp.log") },
  ...(process.env.HELM_WEB_DIR && { config: { webDir: process.env.HELM_WEB_DIR } }),
});
t.daemon.core.upsertRole({
  role: {
    ...helmAgentTemplate(),
    allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS],
    modelConfig: {
      provider: "acp", model: "mock-large", acpPreset: steer === "prompt" ? "antigravity-acp" : "custom", acpCwd: work,
      acpCommand: process.execPath, acpArgs: [join(import.meta.dir, "mock-acp-agent.ts"), ...(steer ? [`--steer=${steer}`] : [])],
    },
  },
});
console.log(`${t.url} ${OWNER_TOKEN}`);
process.stdin.resume();
process.stdin.on("end", async () => {
  await t.stop();
  cleanupDirs();
  process.exit(0);
});
