#!/usr/bin/env bun
/**
 * Automated Tool Inventory Scorecard: TypeScript Daemon vs `helmd-blood --alone`.
 * Scans every tool registered in `packages/daemon/src/` and checks which ones are
 * implemented in `packages/helmd-blood/daemon/mcp_server.blood` (and sibling `mcp_*.blood` / `agents_*.blood`).
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const TS_DAEMON = join(ROOT, "packages/daemon/src");
const BLOOD_DAEMON = join(ROOT, "packages/helmd-blood/daemon");

interface ToolEntry {
  name: string;
  category: string;
  source: string;
}

function scanTsTools(): ToolEntry[] {
  const entries: ToolEntry[] = [];
  const seen = new Set<string>();

  const files: { rel: string; category: string; prefix?: string }[] = [
    { rel: "agents/tools.ts", category: "core" },
    { rel: "agents/self-config-tools.ts", category: "self-config", prefix: "helm_" },
    { rel: "agents/trigger-tools.ts", category: "schedules" },
    { rel: "agents/chat-ui-tools.ts", category: "chat-ui" },
    { rel: "agents/app-tools.ts", category: "apps" },
    { rel: "agents/automation-tools.ts", category: "automations" },
    { rel: "continuity/wait-tool.ts", category: "continuity" },
    { rel: "debug/chat-debug.ts", category: "debug" },
    { rel: "clips/service.ts", category: "clips" },
    { rel: "dictation/service.ts", category: "dictation" },
    { rel: "slack/tools.ts", category: "slack" },
  ];

  for (const f of files) {
    const abs = join(TS_DAEMON, f.rel);
    let src = "";
    try {
      src = readFileSync(abs, "utf8");
    } catch {
      continue;
    }

    if (f.rel === "agents/self-config-tools.ts") {
      for (const m of src.matchAll(/\bregister\(\s*"([a-z0-9_]+)"/g)) {
        const name = `${f.prefix ?? ""}${m[1]}`;
        if (!seen.has(name)) {
          seen.add(name);
          entries.push({ name, category: f.category, source: f.rel });
        }
      }
      continue;
    }

    if (f.rel === "continuity/wait-tool.ts") {
      const name = "helm_wait_for_computer";
      if (!seen.has(name)) {
        seen.add(name);
        entries.push({ name, category: f.category, source: f.rel });
      }
      continue;
    }

    // Match tool registrations (`t({ name: "..." })`, `read({`, `write({`, or `register({ name: "..." })`)
    const blocks = src.split(/(?:\b(?:t|read|write|registry\.register|tools\.register|reg\.register)\(\s*\{)/);
    for (let i = 1; i < blocks.length; i++) {
      const head = blocks[i]!.slice(0, 260);
      const m = head.match(/\bname:\s*"([a-z0-9_]+)"/);
      if (m) {
        const name = m[1]!;
        if (!seen.has(name)) {
          seen.add(name);
          let cat = f.category;
          if (f.rel === "agents/tools.ts") {
            if (name.startsWith("helm_project_")) cat = "projects";
            else if (name.startsWith("helm_task_")) cat = "tasks";
            else if (name.startsWith("helm_thread_") || name.startsWith("helm_chat_link") || name === "helm_handoff") cat = "threads";
            else if (name.startsWith("memory_") || name.startsWith("helm_habit_")) cat = "memory-habits";
            else if (name.startsWith("skill_")) cat = "skills";
            else if (name.startsWith("helm_browser_")) cat = "browser";
            else if (name.startsWith("mcp_")) cat = "external-mcp";
            else if (name.startsWith("cli_")) cat = "cli";
            else if (name === "slack_post_message") cat = "slack";
            else if (name === "android_command") cat = "android";
            else cat = "core";
          }
          entries.push({ name, category: cat, source: f.rel });
        }
      }
    }
  }

  return entries.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
}

function scanBloodTools(): Set<string> {
  const found = new Set<string>();
  const dirs = [BLOOD_DAEMON, join(ROOT, "packages/helmd-blood/connect")];
  for (const dir of dirs) {
    let bloodFiles: string[] = [];
    try {
      bloodFiles = readdirSync(dir).filter((f) => f.endsWith(".blood"));
    } catch {
      continue;
    }
    for (const file of bloodFiles) {
      const src = readFileSync(join(dir, file), "utf8");
      // Match `CoreToolMeta { name: "..."` and `BrowserToolDef { name: "..."` in Blood MCP/tool registries
      for (const m of src.matchAll(/(?:CoreToolMeta|BrowserToolDef)\s*\{\s*name:\s*"([a-z0-9_]+)"/g)) {
        found.add(m[1]!);
      }
    }
  }
  return found;
}

const tsTools = scanTsTools();
const bloodTools = scanBloodTools();

const byCat = new Map<string, { total: number; done: string[]; missing: string[] }>();
for (const t of tsTools) {
  const cur = byCat.get(t.category) ?? { total: 0, done: [], missing: [] };
  cur.total++;
  if (bloodTools.has(t.name)) cur.done.push(t.name);
  else cur.missing.push(t.name);
  byCat.set(t.category, cur);
}

const totalDone = tsTools.filter((t) => bloodTools.has(t.name)).length;
const pct = ((totalDone / tsTools.length) * 100).toFixed(1);

console.log(`=== Helm Agent Tool Scorecard (Blood vs TypeScript) ===`);
console.log(`Total: ${totalDone} / ${tsTools.length} (${pct}%)\n`);
console.log(`Category          | Done / Total | Missing`);
console.log(`------------------|--------------|--------`);
for (const [cat, info] of [...byCat.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  const padCat = cat.padEnd(17);
  const ratio = `${info.done.length}/${info.total}`.padEnd(12);
  const miss = info.missing.length ? info.missing.join(", ") : "(all done)";
  console.log(`${padCat} | ${ratio} | ${miss}`);
}
