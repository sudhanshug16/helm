import {
  CODEX_KNOWN_MODELS,
  nowIso,
  ReasoningEffort,
  type AcpModelOption,
  type AcpModelsResult,
  type AcpPreset,
  type ModelConfig,
} from "@helm/protocol";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorMessage } from "../util/log";
import type { HarnessAccess } from "./access";
import { probeClaudeCliModels } from "./claude-cli";
import { ACP_ERRORS, AcpProcess, AcpRpcError, acp, type AcpConfigOption, type AcpNewSessionResult } from "./client";
import { probeCodexAppServerModels, withTimeout } from "./codex-app-server";
import { findExecutable, resolveAcpLaunch } from "./presets";

export interface AcpModelsQuery {
  preset: AcpPreset;
  command?: string;
  args?: string[];
  refresh?: boolean;
}

export interface AcpModelRegistryOptions {
  access: HarnessAccess;
  clientVersion: string;
  /** Hard limit for one probe (spawn → initialize → session/new). Default 20s. */
  timeoutMs?: number;
  /** How long a successful probe is reused. Default 10 minutes. */
  ttlMs?: number;
  /** Empty directory the probe session runs in. Default `$TMPDIR/helm-acp-probe`. */
  probeCwd?: string;
  logger?: { debug(msg: string, data?: Record<string, unknown>): void };
}

type Parsed = Pick<AcpModelsResult, "models" | "defaultModelId" | "efforts" | "defaultEffort">;

const EFFORT_ALIASES: Record<string, ReasoningEffort> = { off: "none", disabled: "none", extra: "xhigh" };

/** Map a harness's thought-level value onto Helm's `ReasoningEffort` (unknown values → undefined). */
export function toReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  const parsed = ReasoningEffort.safeParse(EFFORT_ALIASES[v] ?? v);
  return parsed.success ? parsed.data : undefined;
}

type FlatOption = { value: string; name?: string; description?: string };
const flatOptions = (o: AcpConfigOption): FlatOption[] =>
  ((o.options ?? []) as (FlatOption | { options?: FlatOption[] })[]).flatMap((x) =>
    "value" in x && typeof x.value === "string" ? [x as FlatOption] : ((x as { options?: FlatOption[] }).options ?? []),
  );

/** Unique efforts in `ReasoningEffort` order; undefined entries are dropped. */
export const sortEfforts = (efforts: Iterable<ReasoningEffort | undefined>): ReasoningEffort[] => {
  const set = new Set(efforts);
  return ReasoningEffort.options.filter((e) => set.has(e));
};

/**
 * Pull models + efforts out of a `session/new` result: `configOptions`
 * (`model` / `thought_level` categories) first, then the legacy
 * `models.availableModels`. For `codex-acp`, flagship models its bundled list
 * may predate are appended (it accepts any model id via set_config_option).
 */
export function parseAcpModels(preset: AcpPreset, res: AcpNewSessionResult | null | undefined): Parsed {
  const config = res?.configOptions ?? [];
  const models: AcpModelOption[] = [];
  const seen = new Set<string>();
  const add = (o: AcpModelOption) => {
    if (!o.id || seen.has(o.id)) return;
    seen.add(o.id);
    models.push(o);
  };
  let defaultModelId: string | undefined;

  const modelOpt = config.find((o) => o.category === "model");
  if (modelOpt) {
    for (const o of flatOptions(modelOpt)) add({ id: o.value, name: o.name || o.value, ...(o.description ? { description: o.description } : {}) });
    if (typeof modelOpt.currentValue === "string" && modelOpt.currentValue) defaultModelId = modelOpt.currentValue;
  } else if (res?.models) {
    for (const o of res.models.availableModels ?? []) {
      const desc = (o as { description?: unknown }).description;
      add({ id: o.modelId, name: o.name || o.modelId, ...(typeof desc === "string" && desc ? { description: desc } : {}) });
    }
    if (res.models.currentModelId) defaultModelId = res.models.currentModelId;
  }

  let efforts: ReasoningEffort[] = [];
  let defaultEffort: ReasoningEffort | undefined;
  const effortOpt = config.find((o) => o.category === "thought_level");
  if (effortOpt) {
    efforts = sortEfforts(flatOptions(effortOpt).map((o) => toReasoningEffort(o.value)).filter((e): e is ReasoningEffort => !!e));
    defaultEffort = toReasoningEffort(effortOpt.currentValue);
    if (defaultEffort && !efforts.includes(defaultEffort)) efforts = sortEfforts([...efforts, defaultEffort]);
  }

  if (preset === "codex-acp") for (const known of CODEX_KNOWN_MODELS) add({ ...known });

  return {
    models,
    ...(defaultModelId ? { defaultModelId } : {}),
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
  };
}

/**
 * Launch a harness in an empty temp dir with no MCP servers and Helm
 * credentials stripped, read what `session/new` advertises, and kill it.
 * `codex-acp` / `claude-acp` without a custom command ask the installed native
 * CLI instead (`codex app-server` `model/list`, `claude --help`), matching the
 * backend `AcpRunner` actually runs them on.
 * Throws on any failure (missing binary, sign-in needed, timeout).
 */
export async function probeAcpModels(query: AcpModelsQuery, opts: AcpModelRegistryOptions): Promise<Parsed & { label: string }> {
  const launchCreds = await opts.access.launch(query.command ? undefined : query.preset);
  const { env, args } = launchCreds;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  let proc: AcpProcess | undefined;
  try {
    if (!query.command) {
      if (query.preset === "codex-acp") {
        const codex = findExecutable("codex", env);
        // Live `model/list` metadata from the installed binary: no CODEX_KNOWN_MODELS guesses appended.
        if (codex) {
          return await probeCodexAppServerModels({
            command: codex.path,
            args: ["app-server", "--stdio", ...args],
            env,
            timeoutMs,
            clientVersion: opts.clientVersion,
            ...(opts.probeCwd ? { cwd: opts.probeCwd } : {}),
          });
        }
      } else if (query.preset === "claude-acp") {
        const claude = findExecutable("claude", env);
        if (claude) {
          // Async `--version` + `--help`, each capped so a wedged CLI can't hold the probe for long.
          const { version: _version, ...parsed } = await probeClaudeCliModels({ command: claude.path, env, timeoutMs: Math.min(timeoutMs, 10_000) });
          return parsed;
        }
      }
    }
    const cwd = opts.probeCwd ?? join(tmpdir(), "helm-acp-probe");
    mkdirSync(cwd, { recursive: true });
    const launch = resolveAcpLaunch(
      {
        provider: "acp",
        model: "default",
        acpPreset: query.preset,
        ...(query.command ? { acpCommand: query.command } : {}),
        ...(query.args ? { acpArgs: query.args } : {}),
        acpCwd: cwd,
      } as ModelConfig,
      env,
    );
    proc = new AcpProcess({
      command: launch.command,
      args: [...launch.args, ...args],
      cwd: launch.cwd,
      env,
      handlers: {
        request: async (method) => {
          throw new AcpRpcError(ACP_ERRORS.methodNotFound, `Helm's model probe handles no requests (${method})`);
        },
        notification: () => {},
      },
    });
    const p = proc;
    const res = await withTimeout(
      (async () => {
        await acp.initialize(p, opts.clientVersion, timeoutMs);
        try {
          return await acp.newSession(p, launch.cwd, [], timeoutMs);
        } catch (e) {
          if (e instanceof AcpRpcError && e.code === ACP_ERRORS.authRequired) {
            throw new Error(`${launch.label} needs you to sign in first: run it once in a terminal and log in.`);
          }
          throw e;
        }
      })(),
      timeoutMs,
      `${launch.label} model probe`,
    );
    return { ...parseAcpModels(query.preset, res), label: launch.label };
  } finally {
    proc?.kill();
    launchCreds.release?.();
  }
}

/**
 * Cached, de-duplicated model discovery for local ACP harnesses (`acp.models`).
 * Never throws: a failed probe yields an empty `catalog` result with a `note`.
 */
export class AcpModelRegistry {
  private readonly cache = new Map<string, { at: number; ok: boolean; result: AcpModelsResult }>();
  private readonly inflight = new Map<string, Promise<AcpModelsResult>>();
  /** Probes actually started (for diagnostics / tests). */
  probes = 0;

  constructor(private readonly opts: AcpModelRegistryOptions) {}

  static key(q: Pick<AcpModelsQuery, "preset" | "command" | "args">): string {
    return JSON.stringify([q.preset, q.command ?? null, q.args ?? null]);
  }

  /** Model ids from the last successful probe of `preset`, if cached. */
  cachedModels(preset: AcpPreset): readonly string[] | undefined {
    const hit = this.cache.get(AcpModelRegistry.key({ preset }));
    if (!hit?.ok || !hit.result.models.length) return undefined;
    return hit.result.models.map((m) => m.id);
  }

  async get(query: AcpModelsQuery): Promise<AcpModelsResult> {
    const key = AcpModelRegistry.key(query);
    if (!query.refresh) {
      const hit = this.cache.get(key);
      const ttl = hit?.ok ? (this.opts.ttlMs ?? 10 * 60_000) : 60_000;
      if (hit && Date.now() - hit.at < ttl) return hit.ok ? { ...hit.result, source: "cached" } : hit.result;
    }
    const running = this.inflight.get(key);
    if (running) return running;
    const run = this.probe(query).finally(() => {
      if (this.inflight.get(key) === run) this.inflight.delete(key);
    });
    this.inflight.set(key, run);
    return run;
  }

  private async probe(query: AcpModelsQuery): Promise<AcpModelsResult> {
    const key = AcpModelRegistry.key(query);
    this.probes++;
    try {
      const { label: _label, ...parsed } = await probeAcpModels(query, this.opts);
      const result: AcpModelsResult = { preset: query.preset, ...parsed, fetchedAt: nowIso(), source: "acp_probe" };
      this.cache.set(key, { at: Date.now(), ok: true, result });
      return result;
    } catch (e) {
      const message = errorMessage(e).split("\n--- agent stderr ---")[0]!.trim();
      this.opts.logger?.debug("acp model probe failed", { preset: query.preset, error: message });
      const augmented = query.preset === "codex-acp" ? parseAcpModels("codex-acp", undefined) : { models: [], efforts: [] };
      const result: AcpModelsResult = {
        preset: query.preset,
        models: augmented.models,
        efforts: augmented.efforts,
        fetchedAt: nowIso(),
        source: "catalog",
        note: `Couldn't list models from the harness: ${message}. Pick "Harness default" or enter a custom model id.`,
      };
      this.cache.set(key, { at: Date.now(), ok: false, result });
      return result;
    }
  }
}
