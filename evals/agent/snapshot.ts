#!/usr/bin/env bun
/**
 * Copies the live pod's agent configuration (role instructions, skills, habits) into `owner/`, so
 * evals run with what the agent really has. `owner/` is private and gitignored. Read-only on the DB.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const db = new Database(process.argv[2] ?? join(homedir(), ".helm", "helm.db"), { readonly: true });
const dir = join(import.meta.dir, "owner");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const save = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value, null, 2), { mode: 0o600 });
const drop = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== ""));

const role = db.query("SELECT name, description, system_instructions AS systemInstructions FROM agent_roles WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1").get();
const skills = db.query("SELECT slug, title, description, body, default_effort AS defaultEffort FROM skills WHERE archived_at IS NULL AND builtin = 0").all() as Record<string, unknown>[];
const habits = db.query("SELECT action_key AS actionKey, target_pattern AS targetPattern, context_summary AS contextSummary, stance FROM user_habits WHERE archived_at IS NULL").all() as Record<string, unknown>[];
save("role.json", role);
save("skills.json", skills.map(drop));
save("habits.json", habits.map(drop));
console.log(`role: ${role ? "yes" : "none"}, skills: ${skills.length}, habits: ${habits.length} -> ${dir}`);
