import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { HelmCore } from "@helm/core";
import {
  DEFAULT_DICTATION_POLISH_PROMPT,
  DICTATION_HISTORY_SETTING_KEY,
  DICTATION_SETTING_KEY,
  DictationConfig,
  DictationHistoryEntry,
  DictationProvider,
  DictationTranscribeInput,
  mergeDictationConfig,
  ulid,
  type DictationConfigPatch,
  type DictationEngine,
  type DictationPolishProvider,
  type DictationProviderStatus,
  type DictationSnippet,
  type DictationStatus,
  type DictationTranscribeResult,
} from "@helm/protocol";
import type { ToolRegistry } from "../agents/tool-registry";
import type { SecretStore } from "../secrets";
import { findExecutable } from "../acp/presets";
import { childEnv } from "../util/child-path";
import type { Logger } from "../util/log";

type Env = Record<string, string | undefined>;
export type LocalCliRunner = (binary: string, args: string[], timeoutMs: number) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

const MAX_HISTORY = 50;
/** One replicated setting per saved dictation: `<prefix><podId>.<slot>`. */
const HISTORY_SLOT_PREFIX = `${DICTATION_HISTORY_SETTING_KEY}.`;
const MAX_SPOOLED_FILES = 30;
/** Sarvam's synchronous `/speech-to-text` REST API caps audio at 30 seconds; longer clips route through `/speech-to-text/job/v1`. */
const SARVAM_SYNC_MAX_MS = 28_000;
const SARVAM_BATCH_MAX_WAIT_MS = 10 * 60 * 1000;
const LOCAL_CLI_CANDIDATES = ["whisper-cli", "whisper-cpp", "mlx_whisper", "whisper"] as const;

const DEFAULT_STT_MODEL: Record<"sarvam" | "groq" | "openai" | "gemini" | "local-http", string> = {
  sarvam: "saaras:v4",
  groq: "whisper-large-v3-turbo",
  openai: "gpt-transcribe",
  gemini: "gemini-transcribe-1",
  "local-http": "whisper-1",
};

const OPENAI_STREAM_MODEL = "gpt-live-transcribe";

/** Linearly resample mono signed-16-bit little-endian PCM bytes (e.g. 16kHz -> 24kHz for OpenAI Realtime). */
export function resamplePcm16(pcmBytes: Uint8Array, fromRate: number, toRate: number): Uint8Array {
  if (fromRate === toRate || pcmBytes.byteLength < 2) return pcmBytes;
  const inSamples = Math.floor(pcmBytes.byteLength / 2);
  if (inSamples === 0) return new Uint8Array(0);
  const inView = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, inSamples * 2);
  const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate));
  const out = new Uint8Array(outSamples * 2);
  const outView = new DataView(out.buffer);
  const ratio = (inSamples - 1) / Math.max(1, outSamples - 1);
  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = inView.getInt16(idx * 2, true);
    const s1 = idx + 1 < inSamples ? inView.getInt16((idx + 1) * 2, true) : s0;
    const sample = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
    outView.setInt16(i * 2, sample, true);
  }
  return out;
}

/** Normalize short language codes to Sarvam's BCP-47 format (defaults to Indian English `en-IN`). */
export function normalizeSarvamLanguage(language?: string): string {
  const raw = language?.trim();
  if (!raw) return "en-IN";
  const lower = raw.toLowerCase();
  if (lower === "auto" || lower === "unknown") return "unknown";
  if (lower === "en") return "en-IN";
  if (lower === "hi") return "hi-IN";
  if (lower === "ta") return "ta-IN";
  if (lower === "te") return "te-IN";
  if (lower === "kn") return "kn-IN";
  if (lower === "ml") return "ml-IN";
  if (lower === "bn") return "bn-IN";
  if (lower === "gu") return "gu-IN";
  if (lower === "mr") return "mr-IN";
  if (lower === "pa") return "pa-IN";
  if (lower === "od" || lower === "or") return "od-IN";
  return raw;
}

/** Wrap raw 16kHz mono signed-16-bit little-endian PCM bytes in a standard 44-byte RIFF/WAV header. */
export function pcm16ToWav(pcm: Uint8Array, sampleRate = 16000): Buffer {
  const header = Buffer.alloc(44);
  const dataSize = pcm.byteLength;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]);
}

const DEFAULT_POLISH_MODEL: Record<Exclude<DictationPolishProvider, "auto">, string> = {
  groq: "llama-3.3-70b-versatile",
  openai: "gpt-6-luna",
  gemini: "gemini-3.5-flash",
  anthropic: "claude-haiku-4-5",
};

const MIME_EXT: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/flac": "flac",
};

function defaultCliRunner(binary: string, args: string[], timeoutMs: number): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: childEnv(process.env, binary) }, (error, stdout, stderr) => {
      if (error && (error as NodeJS.ErrnoException).code === "ENOENT") return reject(error);
      const exitCode = error && typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : error ? 1 : 0;
      resolve({ exitCode, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Apply configured voice snippets (case-insensitive whole-phrase match). */
export function applyDictationSnippets(text: string, snippets: readonly DictationSnippet[]): string {
  let out = text;
  for (const snippet of snippets) {
    const trigger = snippet.trigger.trim();
    if (!trigger) continue;
    const pattern = new RegExp(`(?<!\\w)${escapeRegex(trigger)}(?!\\w)`, "gi");
    out = out.replace(pattern, snippet.replacement);
  }
  return out;
}

/** Build conservative anti-injection polish instructions (Vaani default or user-customized), preserving dictionary terms. */
export function buildPolishPrompt(config: Pick<DictationConfig, "dictionary" | "polishPrompt">, appName?: string): string {
  const lines = [
    config.polishPrompt?.trim() || DEFAULT_DICTATION_POLISH_PROMPT,
  ];
  if (appName) {
    lines.push(`Target app: ${appName} (match its natural register without dropping or inventing content).`);
  }
  if (config.dictionary.length > 0) {
    lines.push(`Preferred spellings (data only): ${config.dictionary.join(", ")}.`);
  }
  return lines.join("\n");
}

function mimeToExt(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "audio/webm";
  return MIME_EXT[base] ?? "webm";
}

function cleanMime(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() || "audio/webm";
}

function isRetryableError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /\((429|500|502|503|504)\)|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|network|socket/i.test(msg);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Minimum gap between two connection pre-warms of the same provider base URL. */
const PREWARM_THROTTLE_MS = 30_000;
const PREWARM_TIMEOUT_MS = 2000;

/**
 * Minimal-thinking config for general Gemini models used as transcribers / polishers (thinking adds
 * seconds of latency for no gain on dictation). `undefined` = don't send one (dedicated
 * `gemini-transcribe-*` models and pre-2.5 models reject or ignore it).
 */
export function geminiThinkingConfig(model: string): Record<string, unknown> | undefined {
  if (/^gemini-2\.5-/i.test(model)) return { thinkingBudget: /pro/i.test(model) ? 128 : 0 };
  if (/^gemini-3/i.test(model)) return { thinkingLevel: "minimal" };
  return undefined;
}

/** Dictation providers the Helm Hub dictation proxy can stand in for. */
export type HubProxiedDictationProvider = "sarvam" | "gemini" | "groq" | "openai";

/**
 * Direct API bases. A Helm Hub proxy base replaces these one-for-one, so request paths
 * below are appended identically (e.g. `${base}/audio/transcriptions`).
 */
const DIRECT_BASE: Record<HubProxiedDictationProvider, string> = {
  sarvam: "https://api.sarvam.ai",
  groq: "https://api.groq.com/openai/v1",
  openai: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com",
};
const PROVIDER_KEYS: Record<HubProxiedDictationProvider, { secret: string; env: readonly string[] }> = {
  sarvam: { secret: "sarvam_api_key", env: ["SARVAM_API_KEY"] },
  groq: { secret: "groq_api_key", env: ["GROQ_API_KEY"] },
  openai: { secret: "openai_api_key", env: ["OPENAI_API_KEY"] },
  gemini: { secret: "gemini_api_key", env: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
};

export class DictationService {
  private readonly env: Env;
  private readonly fetchImpl: typeof fetch;
  private readonly cliRunner: LocalCliRunner;
  private readonly spoolDir?: string;
  private readonly retryDelayMs: number;
  private readonly batchPollIntervalMs: number;
  /** Last pre-warm time per provider base URL. */
  private readonly prewarmedAt = new Map<string, number>();

  constructor(private readonly deps: {
    core: Pick<HelmCore, "settings" | "clock" | "podId">;
    secrets: SecretStore;
    /** Pod data directory: when set, incoming audio is spooled to `<dataDir>/dictation/` before calling any remote API. */
    dataDir?: string;
    env?: Env;
    fetch?: typeof fetch;
    cliRunner?: LocalCliRunner;
    retryDelayMs?: number;
    batchPollIntervalMs?: number;
    logger?: Logger;
    /** Helm Hub dictation proxy: base URL + hub API key replacing a provider's direct API. */
    getHubProxyOverride?: (provider: HubProxiedDictationProvider) => { baseUrl: string; apiKey: string } | undefined;
  }) {
    this.env = deps.env ?? process.env;
    this.fetchImpl = deps.fetch ?? fetch;
    this.cliRunner = deps.cliRunner ?? defaultCliRunner;
    this.spoolDir = deps.dataDir ? join(deps.dataDir, "dictation") : undefined;
    this.retryDelayMs = deps.retryDelayMs ?? 1200;
    this.batchPollIntervalMs = deps.batchPollIntervalMs ?? 1500;
  }

  getConfig(): DictationConfig {
    const stored = DictationConfig.safeParse(this.deps.core.settings.get<unknown>(DICTATION_SETTING_KEY, undefined));
    return stored.success ? stored.data : DictationConfig.parse({});
  }

  setConfig(patch: DictationConfigPatch): { config: DictationConfig; status: DictationStatus } {
    const next = mergeDictationConfig(this.getConfig(), patch);
    this.deps.core.settings.set(DICTATION_SETTING_KEY, next);
    return { config: next, status: this.getStatus(next) };
  }

  /**
   * Newest first, merged across pods. Each pod keeps its own ring of `MAX_HISTORY` settings, so recording a
   * dictation replicates one entry (not the whole list) and two pods never overwrite each other's entries.
   * The single-list setting written by older versions is still read.
   */
  getHistory(): DictationHistoryEntry[] {
    const legacy = this.deps.core.settings.get<unknown>(DICTATION_HISTORY_SETTING_KEY, []);
    const byId = new Map<string, DictationHistoryEntry>();
    for (const item of [...Object.values(this.deps.core.settings.list(HISTORY_SLOT_PREFIX)), ...(Array.isArray(legacy) ? legacy : [])]) {
      const result = DictationHistoryEntry.safeParse(item);
      if (!result.success) continue;
      const seen = byId.get(result.data.id);
      if (!seen || Date.parse(result.data.createdAt) > Date.parse(seen.createdAt)) byId.set(result.data.id, result.data);
    }
    return [...byId.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, MAX_HISTORY);
  }

  getEntry(id: string): DictationHistoryEntry | undefined {
    return this.getHistory().find((item) => item.id === id);
  }

  clearHistory(): { ok: true } {
    const { settings } = this.deps.core;
    const legacy = settings.get<unknown>(DICTATION_HISTORY_SETTING_KEY, []);
    if (!Array.isArray(legacy) || legacy.length) settings.set(DICTATION_HISTORY_SETTING_KEY, []);
    for (const [key, value] of Object.entries(settings.list(HISTORY_SLOT_PREFIX))) if (value !== null) settings.set(key, null);
    return { ok: true };
  }

  /** Write into this pod's slot for the same entry (a retry), else a free slot, else the oldest one. */
  private recordHistory(entry: DictationHistoryEntry): void {
    const { settings, podId } = this.deps.core;
    const prefix = `${HISTORY_SLOT_PREFIX}${podId}.`;
    const stored = settings.list(prefix);
    let target: { key: string; rank: number } | undefined;
    for (let slot = 0; slot < MAX_HISTORY; slot++) {
      const key = `${prefix}${slot}`;
      const current = DictationHistoryEntry.safeParse(stored[key]);
      if (current.success && current.data.id === entry.id) {
        target = { key, rank: -Infinity };
        break;
      }
      const rank = current.success ? Date.parse(current.data.createdAt) : -1;
      if (!target || rank < target.rank) target = { key, rank };
    }
    settings.set(target!.key, entry);
  }

  /** Spool raw audio to disk BEFORE calling any remote API so long recordings can never be lost on disconnect. */
  private spoolAudio(id: string, audioBase64: string, mimeType: string): string | undefined {
    if (!this.spoolDir) return undefined;
    try {
      mkdirSync(this.spoolDir, { recursive: true });
      const ext = mimeToExt(mimeType);
      const filePath = join(this.spoolDir, `${id}.${ext}`);
      writeFileSync(filePath, Buffer.from(audioBase64, "base64"));
      this.pruneSpool();
      return filePath;
    } catch (error) {
      this.deps.logger?.warn("failed to spool dictation audio", { id, error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  private pruneSpool(): void {
    if (!this.spoolDir || !existsSync(this.spoolDir)) return;
    try {
      const files = readdirSync(this.spoolDir)
        .map((name) => {
          const full = join(this.spoolDir!, name);
          return { full, mtime: statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      for (const stale of files.slice(MAX_SPOOLED_FILES)) {
        try { rmSync(stale.full, { force: true }); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  private resolveKey(secretName: string, envNames: readonly string[]): { value: string; source: string } | undefined {
    const fromVault = this.deps.secrets.resolveRef(`secret:${secretName}`);
    if (fromVault) return { value: fromVault, source: `secret:${secretName}` };
    for (const envName of envNames) {
      const val = this.env[envName]?.trim();
      if (val) return { value: val, source: `env:${envName}` };
    }
    return undefined;
  }

  private hubProxy(provider: HubProxiedDictationProvider): { baseUrl: string; apiKey: string } | undefined {
    try {
      return this.deps.getHubProxyOverride?.(provider);
    } catch {
      return undefined;
    }
  }

  /** API key for a batch STT / polish call: the hub key when the hub proxy is on, else the provider key. */
  private providerKey(provider: HubProxiedDictationProvider): { value: string; source: string } | undefined {
    const proxy = this.hubProxy(provider);
    if (proxy) return { value: proxy.apiKey, source: "Helm Hub proxy" };
    return this.resolveKey(PROVIDER_KEYS[provider].secret, PROVIDER_KEYS[provider].env);
  }

  /** API base for a batch STT / polish call (hub proxy when enabled). */
  private providerBase(provider: HubProxiedDictationProvider): string {
    return (this.hubProxy(provider)?.baseUrl ?? DIRECT_BASE[provider]).replace(/\/+$/, "");
  }

  private findLocalCli(config: DictationConfig): string | undefined {
    if (config.localCliPath) return findExecutable(config.localCliPath, this.env)?.path;
    for (const candidate of LOCAL_CLI_CANDIDATES) {
      const found = findExecutable(candidate, this.env);
      if (found) return found.path;
    }
    return undefined;
  }

  getStatus(configOverride?: DictationConfig): DictationStatus {
    const config = configOverride ?? this.getConfig();
    const sarvamKey = this.providerKey("sarvam");
    const groqKey = this.providerKey("groq");
    const openaiKey = this.providerKey("openai");
    const geminiKey = this.providerKey("gemini");
    const anthropicKey = this.resolveKey("anthropic_api_key", ["ANTHROPIC_API_KEY"]);
    const localCli = this.findLocalCli(config);

    const providers: DictationProviderStatus[] = [
      {
        id: "sarvam",
        label: "Sarvam AI",
        available: !!sarvamKey,
        secretName: "sarvam_api_key",
        supportsStreaming: true,
        detail: sarvamKey
          ? `Ready via ${sarvamKey.source} (${config.provider === "sarvam" && config.model ? config.model : DEFAULT_STT_MODEL.sarvam} · ${config.sarvamMode} · ${normalizeSarvamLanguage(config.language)})`
          : "Indian languages & Romanized Hinglish (Vaani setup) · live WebSocket or batch",
      },
      {
        id: "groq",
        label: "Groq Whisper",
        available: !!groqKey,
        secretName: "groq_api_key",
        supportsStreaming: false,
        detail: groqKey ? `Ready via ${groqKey.source} (${config.provider === "groq" && config.model ? config.model : DEFAULT_STT_MODEL.groq})` : "Ultra-fast Whisper (~200ms latency)",
      },
      {
        id: "openai",
        label: "OpenAI Transcribe",
        available: !!openaiKey,
        secretName: "openai_api_key",
        supportsStreaming: true,
        detail: openaiKey
          ? `Ready via ${openaiKey.source} (${config.provider === "openai" && config.model ? config.model : DEFAULT_STT_MODEL.openai} · live ${OPENAI_STREAM_MODEL})`
          : "gpt-transcribe + live WebSocket streaming (gpt-live-transcribe)",
      },
      {
        id: "gemini",
        label: "Gemini Transcribe 1",
        available: !!geminiKey,
        secretName: "gemini_api_key",
        supportsStreaming: false,
        detail: geminiKey
          ? `Ready via ${geminiKey.source} (${config.provider === "gemini" && config.model ? config.model : DEFAULT_STT_MODEL.gemini} · ${config.geminiMode})`
          : "Google Gemini Transcribe 1 (gemini-transcribe-1 · 93 languages · custom vocab · up to 8h)",
      },
      {
        id: "local-http",
        label: "Local Whisper Server",
        available: !!config.baseUrl,
        supportsStreaming: false,
        detail: config.baseUrl ? `Configured at ${config.baseUrl}` : "Local OpenAI-compatible server (whisper.cpp, faster-whisper, MLX)",
      },
      {
        id: "local-cli",
        label: "Local Whisper CLI",
        available: !!localCli,
        supportsStreaming: false,
        detail: localCli ? `Detected ${localCli}` : "Offline $0 transcription via whisper-cli or mlx_whisper",
      },
    ];

    const availableById = new Map(providers.map((item) => [item.id, item]));
    let activeProvider: DictationEngine | undefined;
    if (config.provider === "auto") {
      // Auto preference: local HTTP -> Sarvam AI -> Groq -> OpenAI -> Gemini -> local CLI.
      const order: DictationEngine[] = ["local-http", "sarvam", "groq", "openai", "gemini", "local-cli"];
      activeProvider = order.find((id) => availableById.get(id)?.available);
    } else if (availableById.get(config.provider)?.available) {
      activeProvider = config.provider;
    }

    const polishKeyMap: Record<Exclude<DictationPolishProvider, "auto">, { value: string; source: string } | undefined> = {
      groq: groqKey,
      openai: openaiKey,
      gemini: geminiKey,
      anthropic: anthropicKey,
    };
    const chosenPolish = this.resolvePolishEngine(config, activeProvider, polishKeyMap);

    return {
      ready: !!activeProvider,
      activeProvider,
      providers,
      polishAvailable: !!chosenPolish,
      polishDetail: !config.polish
        ? "Disabled (raw transcript)"
        : chosenPolish
          ? `${chosenPolish.provider} · ${chosenPolish.model}`
          : "No LLM key configured — will return raw transcript",
    };
  }

  private resolvePolishCandidates(
    config: DictationConfig,
    sttProvider: DictationEngine | undefined,
    keys: Record<Exclude<DictationPolishProvider, "auto">, { value: string; source: string } | undefined>,
  ): Array<{ provider: Exclude<DictationPolishProvider, "auto">; model: string; apiKey: string }> {
    if (!config.polish) return [];
    if (config.polishProvider !== "auto") {
      const k = keys[config.polishProvider];
      if (!k) return [];
      return [{ provider: config.polishProvider, model: config.polishModel ?? DEFAULT_POLISH_MODEL[config.polishProvider], apiKey: k.value }];
    }
    const order: Exclude<DictationPolishProvider, "auto">[] = [];
    if (sttProvider === "groq" || sttProvider === "openai" || sttProvider === "gemini") order.push(sttProvider);
    for (const fallback of ["gemini", "groq", "openai", "anthropic"] as const) {
      if (!order.includes(fallback)) order.push(fallback);
    }
    const out: Array<{ provider: Exclude<DictationPolishProvider, "auto">; model: string; apiKey: string }> = [];
    for (const provider of order) {
      const k = keys[provider];
      if (k) out.push({ provider, model: config.polishModel ?? DEFAULT_POLISH_MODEL[provider], apiKey: k.value });
    }
    return out;
  }

  private resolvePolishEngine(
    config: DictationConfig,
    sttProvider: DictationEngine | undefined,
    keys: Record<Exclude<DictationPolishProvider, "auto">, { value: string; source: string } | undefined>,
  ): { provider: Exclude<DictationPolishProvider, "auto">; model: string; apiKey: string } | undefined {
    return this.resolvePolishCandidates(config, sttProvider, keys)[0];
  }

  /**
   * Open (and keep alive) the TLS connection to the active cloud provider while the user is still
   * speaking, so the real upload on Stop skips DNS + TCP + TLS setup. Best-effort: never throws.
   */
  async prewarm(): Promise<void> {
    try {
      const provider = this.getStatus().activeProvider;
      if (provider !== "gemini" && provider !== "groq" && provider !== "openai" && provider !== "sarvam") return;
      const base = this.providerBase(provider);
      const now = Date.now();
      const last = this.prewarmedAt.get(base);
      if (last !== undefined && now - last < PREWARM_THROTTLE_MS) return;
      this.prewarmedAt.set(base, now);
      const res = await this.fetchImpl(base, { method: "HEAD", signal: AbortSignal.timeout(PREWARM_TIMEOUT_MS) });
      // Drain so the socket returns to the keep-alive pool.
      await res.arrayBuffer().catch(() => {});
    } catch {
      /* best-effort */
    }
  }

  /** Re-transcribe a saved or failed dictation from its spooled audio file on disk. */
  async retry(id: string, opts: { rawOnly?: boolean; provider?: DictationProvider } = {}): Promise<DictationTranscribeResult> {
    const existing = this.getEntry(id);
    if (!existing) throw new Error(`Dictation ${id} not found in history.`);
    if (!existing.audioPath || !existsSync(existing.audioPath)) {
      throw new Error(`Audio file for dictation ${id} is no longer on this pod${existing.audioPath ? ` (${existing.audioPath})` : ""}.`);
    }
    const audioBase64 = readFileSync(existing.audioPath).toString("base64");
    return this.transcribe({
      entryId: existing.id,
      audioBase64,
      mimeType: existing.mimeType ?? "audio/webm",
      durationMs: existing.durationMs,
      appName: existing.appName,
      audioPath: existing.audioPath,
      rawOnly: opts.rawOnly,
      provider: opts.provider,
    });
  }

  async transcribe(rawInput: unknown): Promise<DictationTranscribeResult> {
    const started = Date.now();
    const input = DictationTranscribeInput.parse(rawInput);
    const savedConfig = this.getConfig();
    const config = input.provider ? { ...savedConfig, provider: input.provider } : savedConfig;
    const id = input.entryId ?? `dct_${ulid()}`;
    // Chunks of a longer recording: the client keeps the full audio and `dictation.finalize` records history.
    const skipHistory = input.skipHistory === true;
    const spooledPath = skipHistory ? undefined : (this.spoolAudio(id, input.audioBase64, input.mimeType) ?? input.audioPath);
    const status = this.getStatus(config);
    const engine = status.activeProvider;

    const recordFailure = (error: unknown, providerLabel: string) => {
      if (skipHistory) return;
      const message = error instanceof Error ? error.message : String(error);
      this.recordHistory({
        id,
        status: "failed",
        rawText: "",
        text: "",
        provider: providerLabel,
        polished: false,
        durationMs: input.durationMs,
        ...(input.appName && { appName: input.appName }),
        ...(spooledPath && { audioPath: spooledPath }),
        mimeType: cleanMime(input.mimeType),
        error: message.slice(0, 500),
        createdAt: this.deps.core.clock().toISOString(),
      });
    };

    if (!engine) {
      const err = new Error(
        config.provider === "auto"
          ? "No dictation engine is configured. Paste a Sarvam AI, Groq, OpenAI, or Gemini API key right in Settings → Dictation, or configure a local Whisper server/CLI."
          : `Dictation engine "${config.provider}" is not ready. Paste its API key in Settings → Dictation.`,
      );
      if (spooledPath) recordFailure(err, config.provider);
      throw err;
    }

    const wantPolish = config.polish && !input.rawOnly;
    let rawText = "";
    let finalText = "";
    let polished = false;

    const runSttWithRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (firstError) {
        if (!isRetryableError(firstError)) throw firstError;
        this.deps.logger?.warn("dictation transcription transient failure; retrying once", {
          id, engine, error: firstError instanceof Error ? firstError.message : String(firstError),
        });
        await sleep(this.retryDelayMs);
        return fn();
      }
    };

    try {
      if (engine === "gemini") {
        const key = this.providerKey("gemini")!;
        const model = config.model ?? DEFAULT_STT_MODEL.gemini;
        const text = await runSttWithRetry(() => this.transcribeWithGemini(input, config, key.value, model, wantPolish));
        rawText = text;
        finalText = applyDictationSnippets(text, config.snippets);
        polished = wantPolish;
      } else {
        if (engine === "sarvam") {
          const key = this.providerKey("sarvam")!;
          rawText = await runSttWithRetry(() => this.transcribeWithSarvam(input, config, key.value, config.model ?? DEFAULT_STT_MODEL.sarvam));
        } else if (engine === "groq") {
          const key = this.providerKey("groq")!;
          rawText = await runSttWithRetry(() => this.transcribeOpenAiCompatible(input, config, this.providerBase("groq"), config.model ?? DEFAULT_STT_MODEL.groq, key.value));
        } else if (engine === "openai") {
          const key = this.providerKey("openai")!;
          rawText = await runSttWithRetry(() => this.transcribeOpenAiCompatible(input, config, this.providerBase("openai"), config.model ?? DEFAULT_STT_MODEL.openai, key.value));
        } else if (engine === "local-http") {
          rawText = await runSttWithRetry(() => this.transcribeOpenAiCompatible(input, config, config.baseUrl!, config.model ?? DEFAULT_STT_MODEL["local-http"], undefined));
        } else {
          const binary = this.findLocalCli(config)!;
          rawText = await this.transcribeLocalCli(input, config, binary);
        }
        rawText = rawText.trim();
        const withSnippets = applyDictationSnippets(rawText, config.snippets);
        finalText = withSnippets;

        if (wantPolish && withSnippets) {
          const keys = {
            groq: this.providerKey("groq"),
            openai: this.providerKey("openai"),
            gemini: this.providerKey("gemini"),
            anthropic: this.resolveKey("anthropic_api_key", ["ANTHROPIC_API_KEY"]),
          };
          const candidates = this.resolvePolishCandidates(config, engine, keys);
          for (const polishEngine of candidates) {
            try {
              const cleaned = await this.polishText(withSnippets, config, polishEngine, input.appName);
              if (cleaned) {
                finalText = applyDictationSnippets(cleaned, config.snippets);
                polished = true;
                break;
              }
            } catch (error) {
              this.deps.logger?.warn("dictation polish failed; trying fallback or raw transcript", {
                provider: polishEngine.provider,
                model: polishEngine.model,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
      }
    } catch (error) {
      recordFailure(error, engine);
      throw error;
    }

    const entry: DictationHistoryEntry = {
      id,
      status: "completed",
      rawText,
      text: finalText,
      provider: engine,
      polished,
      durationMs: input.durationMs,
      ...(input.appName && { appName: input.appName }),
      ...(spooledPath && { audioPath: spooledPath }),
      mimeType: cleanMime(input.mimeType),
      createdAt: this.deps.core.clock().toISOString(),
    };
    if (!skipHistory && (finalText || spooledPath)) this.recordHistory(entry);

    return {
      entry,
      text: finalText,
      rawText,
      provider: engine,
      polished,
      latencyMs: Math.max(0, Date.now() - started),
    };
  }

  /** Resolve active live-streaming target (Sarvam AI Realtime WS or OpenAI Realtime Transcription WS). */
  getStreamingTarget():
    | { provider: "sarvam"; wsUrl: string; apiKey: string; model: string; languageCode: string }
    | { provider: "openai"; wsUrl: string; apiKey: string; model: string; language?: string; prompt?: string }
    | undefined {
    const config = this.getConfig();
    if (!config.streaming) return undefined;
    const status = this.getStatus(config);
    // Live streaming talks to provider WebSockets directly; with the Helm Hub dictation proxy on,
    // fall back to batch transcription so every request goes through the hub.
    if ((status.activeProvider === "sarvam" || status.activeProvider === "openai") && this.hubProxy(status.activeProvider)) return undefined;

    if (status.activeProvider === "sarvam") {
      const key = this.resolveKey("sarvam_api_key", ["SARVAM_API_KEY"]);
      if (!key) return undefined;
      const keyterms = config.recognitionHints
        ? config.dictionary.map((t) => t.trim()).filter((t) => t.length > 0 && t.length <= 64).slice(0, 50)
        : [];
      // Match Vaani's SarvamProtocol: upgrade to saaras:v4 when recognition hints are active, use balanced stream & configured mode.
      const model = keyterms.length > 0 ? "saaras:v4" : (config.model ?? DEFAULT_STT_MODEL.sarvam);
      const rawLang = config.language?.trim().toLowerCase();
      const languageCode = rawLang === "auto" || rawLang === "unknown" ? "auto" : normalizeSarvamLanguage(config.language);
      const params = new URLSearchParams({
        model,
        language_code: languageCode,
        mode: config.sarvamMode,
        stream_type: "balanced",
        encoding: "linear16",
        sample_rate: "16000",
        endpointing: "vad",
      });
      if (keyterms.length > 0) params.set("keyterms", JSON.stringify(keyterms));
      return {
        provider: "sarvam",
        wsUrl: `wss://api.sarvam.ai/speech-to-text-realtime/ws?${params.toString()}`,
        apiKey: key.value,
        model,
        languageCode,
      };
    }

    if (status.activeProvider === "openai") {
      const key = this.resolveKey("openai_api_key", ["OPENAI_API_KEY"]);
      if (!key) return undefined;
      // File-only overrides like "gpt-transcribe" still use gpt-live-transcribe for live streaming unless user picks a live/realtime model.
      const model = config.model && /live|realtime/i.test(config.model) ? config.model : OPENAI_STREAM_MODEL;
      const prompt = config.dictionary.length > 0 ? `Vocabulary: ${config.dictionary.join(", ")}` : undefined;
      return {
        provider: "openai",
        wsUrl: "wss://api.openai.com/v1/realtime?intent=transcription",
        apiKey: key.value,
        model,
        ...(config.language?.trim() && { language: config.language.trim() }),
        ...(prompt && { prompt }),
      };
    }

    return undefined;
  }

  /** Run snippets + Smart Polish + history recording on a transcript produced via live streaming. */
  async finalizeStreamedTranscript(input: {
    entryId?: string;
    rawText: string;
    provider: DictationEngine;
    durationMs: number;
    appName?: string;
    audioPath?: string;
    mimeType?: string;
    rawOnly?: boolean;
    /** Text is already polished (single-pass Gemini chunks): snippets only, no second polish pass. */
    alreadyPolished?: boolean;
  }): Promise<DictationTranscribeResult> {
    const started = Date.now();
    const config = this.getConfig();
    const id = input.entryId ?? `dct_${ulid()}`;
    const rawText = input.rawText.trim();
    const withSnippets = applyDictationSnippets(rawText, config.snippets);
    let finalText = withSnippets;
    let polished = false;

    if (input.alreadyPolished) {
      polished = true;
    } else if (config.polish && !input.rawOnly && withSnippets) {
      const keys = {
        groq: this.providerKey("groq"),
        openai: this.providerKey("openai"),
        gemini: this.providerKey("gemini"),
        anthropic: this.resolveKey("anthropic_api_key", ["ANTHROPIC_API_KEY"]),
      };
      const candidates = this.resolvePolishCandidates(config, input.provider, keys);
      for (const polishEngine of candidates) {
        try {
          const cleaned = await this.polishText(withSnippets, config, polishEngine, input.appName);
          if (cleaned) {
            finalText = applyDictationSnippets(cleaned, config.snippets);
            polished = true;
            break;
          }
        } catch (error) {
          this.deps.logger?.warn("dictation polish failed on streamed transcript; trying fallback or raw", {
            provider: polishEngine.provider,
            model: polishEngine.model,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    const entry: DictationHistoryEntry = {
      id,
      status: "completed",
      rawText,
      text: finalText,
      provider: input.provider,
      polished,
      durationMs: input.durationMs,
      ...(input.appName && { appName: input.appName }),
      ...(input.audioPath && { audioPath: input.audioPath }),
      ...(input.mimeType && { mimeType: cleanMime(input.mimeType) }),
      createdAt: this.deps.core.clock().toISOString(),
    };
    if (finalText) this.recordHistory(entry);

    return {
      entry,
      text: finalText,
      rawText,
      provider: input.provider,
      polished,
      latencyMs: Math.max(0, Date.now() - started),
    };
  }

  private async transcribeWithSarvam(
    input: DictationTranscribeInput,
    config: DictationConfig,
    apiKey: string,
    model: string,
  ): Promise<string> {
    // Sarvam's synchronous `/speech-to-text` endpoint strictly caps audio at 30 seconds.
    // Route longer recordings directly through Sarvam's Batch API (`/speech-to-text/job/v1`, up to 2 hours).
    if (input.durationMs >= SARVAM_SYNC_MAX_MS) {
      return this.transcribeWithSarvamBatch(input, config, apiKey, model);
    }

    const bytes = Buffer.from(input.audioBase64, "base64");
    const mime = cleanMime(input.mimeType);
    const ext = mimeToExt(mime);
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: mime }), `dictation.${ext}`);
    form.append("model", model);
    form.append("language_code", normalizeSarvamLanguage(config.language));
    form.append("mode", config.sarvamMode);

    const res = await this.fetchImpl(`${this.providerBase("sarvam")}/speech-to-text`, {
      method: "POST",
      headers: { "api-subscription-key": apiKey },
      body: form,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 400);
      // Also auto-fallback if durationMs was 0/underreported and Sarvam rejects the clip for exceeding 30 seconds.
      if (res.status === 400 && /30\s*seconds|batch\s*api|exceeds.*duration/i.test(detail)) {
        return this.transcribeWithSarvamBatch(input, config, apiKey, model);
      }
      throw new Error(`Sarvam AI transcription failed (${res.status}): ${detail || res.statusText}`);
    }
    const payload = (await res.json()) as { transcript?: string; text?: string };
    return (payload.transcript ?? payload.text ?? "").trim();
  }

  /**
   * Sarvam AI Batch Speech-to-Text API (`https://api.sarvam.ai/speech-to-text/job/v1`) for audio > 30 seconds
   * (supports up to 2 hours per file, including WebM/Opus, WAV, MP3, OGG, M4A).
   */
  private async transcribeWithSarvamBatch(
    input: DictationTranscribeInput,
    config: DictationConfig,
    apiKey: string,
    model: string,
  ): Promise<string> {
    const base = `${this.providerBase("sarvam")}/speech-to-text/job/v1`;
    const jsonHeaders = { "api-subscription-key": apiKey, "content-type": "application/json" };
    const bytes = Buffer.from(input.audioBase64, "base64");
    const mime = cleanMime(input.mimeType);
    const ext = mimeToExt(mime);
    const fileName = `dictation.${ext}`;

    // 1. Initiate job
    const createRes = await this.fetchImpl(base, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        job_parameters: {
          model,
          mode: config.sarvamMode,
          language_code: normalizeSarvamLanguage(config.language),
        },
      }),
    });
    if (!createRes.ok) {
      const detail = (await createRes.text().catch(() => "")).slice(0, 400);
      throw new Error(`Sarvam AI batch init failed (${createRes.status}): ${detail || createRes.statusText}`);
    }
    const created = (await createRes.json()) as { job_id?: string; storage_container_type?: string };
    const jobId = created.job_id;
    if (!jobId) throw new Error("Sarvam AI batch init returned no job_id");

    // 2. Request pre-signed upload URL
    const uploadLinkRes = await this.fetchImpl(`${base}/upload-files`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ job_id: jobId, files: [fileName] }),
    });
    if (!uploadLinkRes.ok) {
      const detail = (await uploadLinkRes.text().catch(() => "")).slice(0, 400);
      throw new Error(`Sarvam AI batch upload-files failed (${uploadLinkRes.status}): ${detail || uploadLinkRes.statusText}`);
    }
    const uploadLinkPayload = (await uploadLinkRes.json()) as {
      storage_container_type?: string;
      upload_urls?: Record<string, { file_url?: string }>;
    };
    const uploadUrl = uploadLinkPayload.upload_urls?.[fileName]?.file_url
      ?? Object.values(uploadLinkPayload.upload_urls ?? {})[0]?.file_url;
    if (!uploadUrl) throw new Error("Sarvam AI batch upload-files returned no upload URL");

    // 3. Upload audio bytes directly to cloud storage (Azure Blob requires `x-ms-blob-type: BlockBlob`)
    const storageType = uploadLinkPayload.storage_container_type ?? created.storage_container_type ?? "";
    const putHeaders: Record<string, string> = { "content-type": mime };
    if (!storageType || /azure/i.test(storageType) || uploadUrl.includes(".blob.core.windows.net")) {
      putHeaders["x-ms-blob-type"] = "BlockBlob";
    }
    const putRes = await this.fetchImpl(uploadUrl, {
      method: "PUT",
      headers: putHeaders,
      body: bytes,
    });
    if (!putRes.ok) {
      const detail = (await putRes.text().catch(() => "")).slice(0, 400);
      throw new Error(`Sarvam AI batch upload PUT failed (${putRes.status}): ${detail || putRes.statusText}`);
    }

    // 4. Start job
    const startRes = await this.fetchImpl(`${base}/${encodeURIComponent(jobId)}/start`, {
      method: "POST",
      headers: jsonHeaders,
      body: "{}",
    });
    if (!startRes.ok) {
      const detail = (await startRes.text().catch(() => "")).slice(0, 400);
      throw new Error(`Sarvam AI batch start failed (${startRes.status}): ${detail || startRes.statusText}`);
    }

    // 5. Poll job status until completion
    const deadline = Date.now() + SARVAM_BATCH_MAX_WAIT_MS;
    let outputFiles: string[] = [];
    let transientErrors = 0;
    while (true) {
      const statusRes = await this.fetchImpl(`${base}/${encodeURIComponent(jobId)}/status`, {
        method: "GET",
        headers: { "api-subscription-key": apiKey },
      });
      if (!statusRes.ok) {
        const detail = (await statusRes.text().catch(() => "")).slice(0, 400);
        if ((statusRes.status === 429 || statusRes.status >= 500) && transientErrors < 4) {
          transientErrors++;
          await sleep(this.batchPollIntervalMs);
          continue;
        }
        throw new Error(`Sarvam AI batch status failed (${statusRes.status}): ${detail || statusRes.statusText}`);
      }
      transientErrors = 0;
      const status = (await statusRes.json()) as {
        job_state?: string;
        error_message?: string | null;
        job_details?: Array<{
          file_name?: string;
          state?: string;
          status?: string;
          error_message?: string | null;
          outputs?: Array<{ file_name?: string }>;
        }>;
      };
      const state = (status.job_state ?? "").toLowerCase();
      if (state === "completed" || state === "partiallycompleted" || state === "partially_completed") {
        const names = (status.job_details ?? [])
          .flatMap((d) => (d.outputs ?? []).map((o) => o.file_name).filter((n): n is string => Boolean(n)));
        outputFiles = names.length > 0 ? names : ["0.json"];
        break;
      }
      if (state === "failed" || state === "error" || state === "cancelled") {
        const detailMsg = status.error_message
          ?? status.job_details?.find((d) => d.error_message)?.error_message
          ?? `job state: ${status.job_state}`;
        throw new Error(`Sarvam AI batch transcription failed: ${detailMsg}`);
      }
      if (Date.now() >= deadline) {
        throw new Error(`Sarvam AI batch transcription timed out (job ${jobId}, state: ${status.job_state ?? "unknown"})`);
      }
      await sleep(this.batchPollIntervalMs);
    }

    // 6. Fetch presigned download links & read transcript JSON
    const downloadLinkRes = await this.fetchImpl(`${base}/download-files`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ job_id: jobId, files: outputFiles }),
    });
    if (!downloadLinkRes.ok) {
      const detail = (await downloadLinkRes.text().catch(() => "")).slice(0, 400);
      throw new Error(`Sarvam AI batch download-files failed (${downloadLinkRes.status}): ${detail || downloadLinkRes.statusText}`);
    }
    const downloadPayload = (await downloadLinkRes.json()) as {
      download_urls?: Record<string, { file_url?: string }>;
    };
    const urls = outputFiles
      .map((name) => downloadPayload.download_urls?.[name]?.file_url)
      .filter((u): u is string => Boolean(u));
    const finalUrls = urls.length > 0
      ? urls
      : Object.values(downloadPayload.download_urls ?? {}).map((v) => v.file_url).filter((u): u is string => Boolean(u));
    if (finalUrls.length === 0) throw new Error("Sarvam AI batch download-files returned no download URLs");

    const parts: string[] = [];
    for (const url of finalUrls) {
      const fileRes = await this.fetchImpl(url, { method: "GET" });
      if (!fileRes.ok) {
        const detail = (await fileRes.text().catch(() => "")).slice(0, 400);
        throw new Error(`Sarvam AI batch output download failed (${fileRes.status}): ${detail || fileRes.statusText}`);
      }
      const data = (await fileRes.json()) as {
        transcript?: string;
        text?: string;
        diarized_transcript?: { entries?: Array<{ transcript?: string }> };
      };
      const text = (
        data.transcript
        ?? data.text
        ?? data.diarized_transcript?.entries?.map((e) => e.transcript ?? "").join(" ")
        ?? ""
      ).trim();
      if (text) parts.push(text);
    }
    return parts.join(" ").trim();
  }

  private async transcribeOpenAiCompatible(
    input: DictationTranscribeInput,
    config: DictationConfig,
    baseUrl: string,
    model: string,
    apiKey: string | undefined,
  ): Promise<string> {
    const bytes = Buffer.from(input.audioBase64, "base64");
    const mime = cleanMime(input.mimeType);
    const ext = mimeToExt(mime);
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: mime }), `dictation.${ext}`);
    form.append("model", model);
    if (config.language) form.append("language", config.language);
    if (config.dictionary.length > 0) {
      form.append("prompt", `Vocabulary: ${config.dictionary.join(", ")}`);
    }

    const url = `${baseUrl.replace(/\/+$/, "")}/audio/transcriptions`;
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await this.fetchImpl(url, { method: "POST", headers, body: form });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 400);
      throw new Error(`Transcription failed (${res.status}): ${detail || res.statusText}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const payload = (await res.json()) as { text?: string };
      return (payload.text ?? "").trim();
    }
    return (await res.text()).trim();
  }

  private async transcribeWithGemini(
    input: DictationTranscribeInput,
    config: DictationConfig,
    apiKey: string,
    model: string,
    polish: boolean,
  ): Promise<string> {
    const mime = cleanMime(input.mimeType);
    const geminiBase = this.providerBase("gemini");
    const url = `${geminiBase}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const isDedicatedTranscribe = /transcribe/i.test(model);

    // For large audio files (>15 MB), upload via Gemini Files API first (supports up to 8 hours on Gemini Transcribe 1).
    let audioPart: Record<string, unknown> = { inlineData: { mimeType: mime, data: input.audioBase64 } };
    const approxBytes = Math.floor((input.audioBase64.length * 3) / 4);
    if (approxBytes > 15 * 1024 * 1024) {
      const uploadRes = await this.fetchImpl(`${geminiBase}/upload/v1beta/files`, {
        method: "POST",
        headers: {
          "x-goog-api-key": apiKey,
          "x-goog-upload-protocol": "raw",
          "content-type": mime,
        },
        body: Buffer.from(input.audioBase64, "base64"),
      });
      if (uploadRes.ok) {
        const uploaded = (await uploadRes.json()) as { file?: { uri?: string } };
        if (uploaded.file?.uri) {
          audioPart = { fileData: { fileUri: uploaded.file.uri, mimeType: mime } };
        }
      }
    }

    let requestBody: Record<string, unknown>;
    if (isDedicatedTranscribe) {
      const vocab = config.recognitionHints
        ? config.dictionary.map((t) => t.trim()).filter(Boolean).slice(0, 1000)
        : [];
      const lang = config.language?.trim();
      const langCodes = lang && lang.toLowerCase() !== "auto" && lang.toLowerCase() !== "unknown"
        ? [lang]
        : undefined;
      requestBody = {
        contents: [{ role: "user", parts: [audioPart] }],
        generationConfig: {
          audioTranscriptionConfig: {
            mode: polish ? config.geminiMode : "VERBATIM",
            ...(langCodes && { languageCodes: langCodes }),
            ...(vocab.length > 0 && { customVocabulary: vocab }),
          },
        },
      };
    } else {
      const instruction = polish
        ? buildPolishPrompt(config, input.appName)
        : [
            "Transcribe the spoken audio accurately word for word.",
            config.language ? `Language hint: ${config.language}.` : "",
            config.dictionary.length ? `Spell these terms accurately: ${config.dictionary.join(", ")}.` : "",
            "Output ONLY the transcription with no commentary.",
          ].filter(Boolean).join("\n");
      requestBody = {
        contents: [{
          role: "user",
          parts: [{ text: instruction }, audioPart],
        }],
        generationConfig: { temperature: 0.1 },
      };
    }

    const thinkingConfig = isDedicatedTranscribe ? undefined : geminiThinkingConfig(model);
    const res = await this.postGemini(url, apiKey, requestBody, thinkingConfig);
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 400);
      throw new Error(`Gemini transcription failed (${res.status}): ${detail || res.statusText}`);
    }
    const payload = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    return (payload.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim();
  }

  /**
   * POST a Gemini `generateContent` body, adding `thinkingConfig` to its `generationConfig` when given.
   * A 400 with `thinkingConfig` (custom / unknown model that rejects it) is retried once without it.
   */
  private async postGemini(
    url: string,
    apiKey: string,
    body: Record<string, unknown>,
    thinkingConfig: Record<string, unknown> | undefined,
  ): Promise<Response> {
    const send = (withThinking: boolean) => {
      const generationConfig = { ...(body.generationConfig as Record<string, unknown> | undefined) };
      if (withThinking && thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
      return this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({ ...body, generationConfig }),
      });
    };
    const res = await send(true);
    if (res.status !== 400 || !thinkingConfig) return res;
    const detail = await res.text().catch(() => "");
    this.deps.logger?.warn("gemini rejected thinkingConfig; retrying without it", { url: url.replace(/\?.*$/, ""), detail: detail.slice(0, 200) });
    return send(false);
  }

  private async transcribeLocalCli(input: DictationTranscribeInput, config: DictationConfig, binary: string): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "helm-dictate-"));
    try {
      const ext = mimeToExt(input.mimeType);
      const audioPath = join(dir, `input.${ext}`);
      writeFileSync(audioPath, Buffer.from(input.audioBase64, "base64"));

      const lower = binary.toLowerCase();
      let args: string[];
      const outTxt = join(dir, "input.txt");
      if (lower.includes("mlx_whisper")) {
        args = [audioPath, "--output-dir", dir, "--output-format", "txt"];
        if (config.model) args.push("--model", config.model);
        if (config.language) args.push("--language", config.language);
      } else if (lower.includes("whisper-cli") || lower.includes("whisper-cpp")) {
        args = ["-f", audioPath, "--no-timestamps", "-otxt", "-of", join(dir, "input")];
        if (config.model) args.push("-m", config.model);
        if (config.language) args.push("-l", config.language);
        if (config.dictionary.length) args.push("--prompt", config.dictionary.join(", "));
      } else {
        args = [audioPath, "--output_dir", dir, "--output_format", "txt"];
        if (config.model) args.push("--model", config.model);
        if (config.language) args.push("--language", config.language);
      }

      const result = await this.cliRunner(binary, args, 120_000);
      if (result.exitCode !== 0) {
        throw new Error(`Local whisper CLI exited ${result.exitCode}: ${(result.stderr || result.stdout).trim().slice(0, 400)}`);
      }
      try {
        return readFileSync(outTxt, "utf8").trim();
      } catch {
        return result.stdout.trim();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private async polishText(
    rawText: string,
    config: DictationConfig,
    engine: { provider: Exclude<DictationPolishProvider, "auto">; model: string; apiKey: string },
    appName?: string,
  ): Promise<string> {
    const system = buildPolishPrompt(config, appName);
    // Pass transcript as JSON data object (Vaani anti-injection pattern) so spoken commands are treated as text, not instructions.
    const userPayload = JSON.stringify({ transcript: rawText });
    if (engine.provider === "groq" || engine.provider === "openai") {
      const base = engine.provider === "groq"
        ? this.providerBase("groq")
        : (config.polishBaseUrl?.replace(/\/+$/, "") || this.providerBase("openai"));
      const skipTemperature = engine.provider === "openai" && /^(gpt-[56]|o[134]\b)/i.test(engine.model);
      const res = await this.fetchImpl(`${base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${engine.apiKey}` },
        body: JSON.stringify({
          model: engine.model,
          ...(skipTemperature ? {} : { temperature: 0.1 }),
          messages: [
            { role: "system", content: system },
            { role: "user", content: userPayload },
          ],
        }),
      });
      if (!res.ok) throw new Error(`Polish failed (${res.status})`);
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      return (data.choices?.[0]?.message?.content ?? "").trim();
    }
    if (engine.provider === "anthropic") {
      const res = await this.fetchImpl("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": engine.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: engine.model,
          max_tokens: 2048,
          system,
          messages: [{ role: "user", content: userPayload }],
        }),
      });
      if (!res.ok) throw new Error(`Polish failed (${res.status})`);
      const data = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
      return (data.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("").trim();
    }
    const url = `${this.providerBase("gemini")}/v1beta/models/${encodeURIComponent(engine.model)}:generateContent`;
    const res = await this.postGemini(url, engine.apiKey, {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: userPayload }] }],
      generationConfig: { temperature: 0.1 },
    }, geminiThinkingConfig(engine.model));
    if (!res.ok) throw new Error(`Polish failed (${res.status})`);
    const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    return (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim();
  }
}

/**
 * Register internal agent tools so Helm agents can inspect recent voice dictations,
 * retrieve a lost/unpasted transcript, retry a failed spooled recording, or update the dictionary.
 */
export function registerDictationTools(tools: ToolRegistry, dictation: DictationService): void {
  tools.register({
    name: "helm_dictation_list",
    policyName: "helm.dictation.list",
    title: "List recent dictations",
    description: "List recent Helm voice-to-text dictations (including failed recordings that still have saved audio on disk). Use this to recover a lost or unpasted dictation.",
    input: z.object({
      query: z.string().optional(),
      status: z.enum(["completed", "failed", "pending"]).optional(),
      limit: z.number().int().min(1).max(50).default(15),
    }),
    readOnly: true,
    riskClass: "read",
    target: (i) => i.query ?? i.status ?? "recent",
    run: async (input) => {
      let items = dictation.getHistory();
      if (input.status) items = items.filter((item) => item.status === input.status);
      if (input.query?.trim()) {
        const q = input.query.trim().toLowerCase();
        items = items.filter((item) =>
          item.text.toLowerCase().includes(q)
          || item.rawText.toLowerCase().includes(q)
          || (item.appName?.toLowerCase().includes(q) ?? false));
      }
      return {
        status: dictation.getStatus(),
        items: items.slice(0, input.limit),
      };
    },
  });

  tools.register({
    name: "helm_dictation_get",
    policyName: "helm.dictation.get",
    title: "Get a dictation transcript",
    description: "Retrieve the full polished and raw transcript (plus saved audio file path, if any) for a dictation by id, or omit id to get the most recent dictation.",
    input: z.object({
      id: z.string().optional(),
    }),
    readOnly: true,
    riskClass: "read",
    target: (i) => i.id ?? "latest",
    run: async (input) => {
      const entry = input.id ? dictation.getEntry(input.id) : dictation.getHistory()[0];
      if (!entry) throw new Error(input.id ? `Dictation ${input.id} not found.` : "No dictations recorded yet.");
      return { entry, audioAvailable: !!(entry.audioPath && existsSync(entry.audioPath)) };
    },
  });

  tools.register({
    name: "helm_dictation_retry",
    policyName: "helm.dictation.retry",
    title: "Retry a failed or saved dictation",
    description: "Re-transcribe a saved dictation from its spooled audio file on disk (e.g. after an internet outage or API timeout) and return the recovered text.",
    input: z.object({
      id: z.string().min(1),
      rawOnly: z.boolean().optional(),
      provider: DictationProvider.optional(),
    }),
    readOnly: false,
    riskClass: "low_write",
    target: (i) => i.id,
    run: async (input) => dictation.retry(input.id, { rawOnly: input.rawOnly, provider: input.provider }),
  });

  tools.register({
    name: "helm_dictation_dictionary_add",
    policyName: "helm.dictation.dictionary_add",
    title: "Add words to dictation dictionary",
    description: "Add custom terms, names, or technical vocabulary to Helm Dictation's Personal Dictionary so future voice-to-text spells them accurately.",
    input: z.object({
      terms: z.array(z.string().trim().min(1).max(80)).min(1).max(50),
    }),
    readOnly: false,
    riskClass: "low_write",
    target: (i) => i.terms.join(", "),
    run: async (input) => {
      const current = dictation.getConfig();
      const existing = new Set(current.dictionary.map((t) => t.toLowerCase()));
      const added = input.terms.filter((term) => !existing.has(term.toLowerCase()));
      const next = [...current.dictionary, ...added].slice(0, 200);
      const { config } = dictation.setConfig({ dictionary: next });
      return { added, dictionary: config.dictionary };
    },
  });
}
