import { z } from "zod";
import { Timestamp } from "./common";

/** Synced setting key for Helm Dictation (Wispr Flow alternative) configuration. */
export const DICTATION_SETTING_KEY = "workspace.dictation";
/** Setting key storing recent dictation transcripts so a recording is never lost. */
export const DICTATION_HISTORY_SETTING_KEY = "workspace.dictation.history";

export const DictationProvider = z.enum(["auto", "sarvam", "groq", "openai", "gemini", "local-http", "local-cli"]);
export type DictationProvider = z.infer<typeof DictationProvider>;

export const DictationEngine = z.enum(["sarvam", "groq", "openai", "gemini", "local-http", "local-cli"]);
export type DictationEngine = z.infer<typeof DictationEngine>;

export const DictationPolishProvider = z.enum(["auto", "groq", "openai", "gemini", "anthropic"]);
export type DictationPolishProvider = z.infer<typeof DictationPolishProvider>;

export const DictationSnippet = z.object({
  trigger: z.string().trim().min(1).max(120),
  replacement: z.string().trim().min(1).max(2000),
});
export type DictationSnippet = z.infer<typeof DictationSnippet>;

export const DictationConfig = z.object({
  enabled: z.boolean().default(true),
  /** Global Electron accelerator (e.g. `Alt+Space`, `CommandOrControl+Shift+D`). */
  shortcut: z.string().trim().min(1).max(60).default("Alt+Space"),
  provider: DictationProvider.default("auto"),
  /** Optional transcription model override (e.g. `whisper-large-v3-turbo`, `gpt-4o-mini-transcribe`, `gemini-2.5-flash`). */
  model: z.string().trim().min(1).max(120).optional(),
  /** Base URL for a local OpenAI-compatible transcription server (e.g. `http://127.0.0.1:8080/v1`). */
  baseUrl: z.url().optional(),
  /** Optional explicit path to local `whisper-cli`, `whisper-cpp`, or `mlx_whisper`. */
  localCliPath: z.string().trim().min(1).max(300).optional(),
  /** Optional ISO-639-1 or BCP-47 language hint (e.g. `en-IN`, `en`, `hi-IN`); omit to auto-detect (Sarvam defaults to `en-IN`). */
  language: z.string().trim().min(2).max(16).optional(),
  /** Stream live audio while speaking on providers that support real-time WebSocket STT (e.g. Sarvam AI). */
  streaming: z.boolean().default(true),
  /** Clean filler words, resolve self-corrections, and format punctuation/casing like Wispr Flow. */
  polish: z.boolean().default(true),
  polishProvider: DictationPolishProvider.default("auto"),
  polishModel: z.string().trim().min(1).max(120).optional(),
  /** Custom vocabulary (names, repos, product terms) preserved during transcription and polish. */
  dictionary: z.array(z.string().trim().min(1).max(80)).max(200).default([]),
  /** Voice phrase replacements applied automatically (e.g. `"my calendar link"` -> URL). */
  snippets: z.array(DictationSnippet).max(100).default([]),
  /** Automatically paste dictated text into the active app cursor (else copy to clipboard only). */
  autoPaste: z.boolean().default(true),
  /** Restore the previous clipboard contents after auto-pasting into another OS app. */
  restoreClipboard: z.boolean().default(true),
});
export type DictationConfig = z.infer<typeof DictationConfig>;

export const DictationConfigPatch = z.object({
  enabled: z.boolean().optional(),
  shortcut: z.string().trim().min(1).max(60).optional(),
  provider: DictationProvider.optional(),
  model: z.string().trim().min(1).max(120).nullish(),
  baseUrl: z.url().nullish(),
  localCliPath: z.string().trim().min(1).max(300).nullish(),
  language: z.string().trim().min(2).max(16).nullish(),
  streaming: z.boolean().optional(),
  polish: z.boolean().optional(),
  polishProvider: DictationPolishProvider.optional(),
  polishModel: z.string().trim().min(1).max(120).nullish(),
  dictionary: z.array(z.string().trim().min(1).max(80)).max(200).optional(),
  snippets: z.array(DictationSnippet).max(100).optional(),
  autoPaste: z.boolean().optional(),
  restoreClipboard: z.boolean().optional(),
});
export type DictationConfigPatch = z.infer<typeof DictationConfigPatch>;

export const DictationProviderStatus = z.object({
  id: DictationEngine,
  label: z.string(),
  available: z.boolean(),
  detail: z.string(),
  /** Write-only secret key name in Helm's Secrets Vault (for 1-click inline setup on the Dictation page). */
  secretName: z.string().optional(),
  /** True when this engine supports live WebSocket audio streaming for low-latency dictation. */
  supportsStreaming: z.boolean().optional(),
});
export type DictationProviderStatus = z.infer<typeof DictationProviderStatus>;

export const DictationStatus = z.object({
  ready: z.boolean(),
  activeProvider: DictationEngine.optional(),
  providers: z.array(DictationProviderStatus),
  polishAvailable: z.boolean(),
  polishDetail: z.string(),
});
export type DictationStatus = z.infer<typeof DictationStatus>;

export const DictationEntryStatus = z.enum(["completed", "failed", "pending"]);
export type DictationEntryStatus = z.infer<typeof DictationEntryStatus>;

export const DictationHistoryEntry = z.object({
  id: z.string().min(1),
  status: DictationEntryStatus.default("completed"),
  rawText: z.string(),
  text: z.string(),
  provider: z.string(),
  polished: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  appName: z.string().max(120).optional(),
  /** Saved local audio file path so failed or raw recordings can always be recovered or re-transcribed. */
  audioPath: z.string().optional(),
  mimeType: z.string().optional(),
  error: z.string().optional(),
  createdAt: Timestamp,
});
export type DictationHistoryEntry = z.infer<typeof DictationHistoryEntry>;

export const DictationTranscribeInput = z.object({
  /** Optional existing entry id (e.g. retrying a locally-spooled recording). */
  entryId: z.string().min(1).max(64).optional(),
  audioBase64: z.string().min(1).max(26_000_000),
  mimeType: z.string().trim().min(1).max(100).default("audio/webm"),
  durationMs: z.number().int().nonnegative().default(0),
  appName: z.string().trim().min(1).max(120).optional(),
  /** Optional client-side spool path (recorded in history for reference). */
  audioPath: z.string().max(500).optional(),
  provider: DictationProvider.optional(),
  rawOnly: z.boolean().optional(),
});
export type DictationTranscribeInput = z.infer<typeof DictationTranscribeInput>;

export const DictationTranscribeResult = z.object({
  entry: DictationHistoryEntry,
  text: z.string(),
  rawText: z.string(),
  provider: z.string(),
  polished: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
});
export type DictationTranscribeResult = z.infer<typeof DictationTranscribeResult>;

/** Apply a partial dictation config patch (`null` clears optional overrides). */
export function mergeDictationConfig(current: DictationConfig, patch: DictationConfigPatch): DictationConfig {
  const clearable = <T>(next: T | null | undefined, prev: T | undefined) => (next === null ? undefined : next !== undefined ? next : prev);
  return DictationConfig.parse({
    ...current,
    ...(patch.enabled !== undefined && { enabled: patch.enabled }),
    ...(patch.shortcut !== undefined && { shortcut: patch.shortcut }),
    ...(patch.provider !== undefined && { provider: patch.provider }),
    model: clearable(patch.model, current.model),
    baseUrl: clearable(patch.baseUrl, current.baseUrl),
    localCliPath: clearable(patch.localCliPath, current.localCliPath),
    language: clearable(patch.language, current.language),
    ...(patch.streaming !== undefined && { streaming: patch.streaming }),
    ...(patch.polish !== undefined && { polish: patch.polish }),
    ...(patch.polishProvider !== undefined && { polishProvider: patch.polishProvider }),
    polishModel: clearable(patch.polishModel, current.polishModel),
    ...(patch.dictionary !== undefined && { dictionary: patch.dictionary }),
    ...(patch.snippets !== undefined && { snippets: patch.snippets }),
    ...(patch.autoPaste !== undefined && { autoPaste: patch.autoPaste }),
    ...(patch.restoreClipboard !== undefined && { restoreClipboard: patch.restoreClipboard }),
  });
}
