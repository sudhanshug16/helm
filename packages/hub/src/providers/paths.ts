import { decodeBodyToText, isRecord, type BodyInput } from "./types";

/**
 * What people may ask of an account they share: requests that are answered, and metered, at once. Everything a vendor
 * keeps for later (batches, files, stored or background responses) belongs to the account and not to the person, so
 * anybody could read or delete what somebody else made there, and the work in it would never be counted.
 */
const ID = "\\w[\\w.@-]*";
const METERED = {
  anthropic: `POST /v1/messages(/count_tokens)?|GET /v1/models(/${ID})?`,
  openai: `POST /v1/(responses(/compact)?|chat/completions|completions|embeddings|images/generations|audio/(transcriptions|translations))|GET /v1/models(/[\\w.:@-]+)?`,
  // The upload is for long dictations: its answer names the file, and nobody can list them here.
  gemini: `POST /v1(beta)?/models/${ID}:(generateContent|streamGenerateContent|countTokens|embedContent|batchEmbedContents)|GET /v1(beta)?/models(/${ID})?|POST /upload/v1beta/files`,
  openrouter: "POST /v1/(chat/completions|completions|responses|messages|embeddings)|GET /v1/models",
  groq: `POST /v1/(chat/completions|audio/(transcriptions|translations))|GET /v1/models(/${ID})?`,
  // Long dictations are jobs. Only somebody who knows a job's random id can ask for it.
  sarvam: `POST /speech-to-text(/job/v1(/(upload-files|download-files|${ID}/start))?)?|GET /speech-to-text/job/v1/${ID}/status`,
};
export type MeteredVendor = keyof typeof METERED;

/**
 * What dictation asks of a vendor, and nothing else: `/proxy/dictation` is not a second way to its models. Turning speech
 * into text is open to everybody who may dictate. `model` is a general model (it polishes the text, or listens with a
 * prompt of its own), so it follows the same account and budget rules as `/proxy/llm`.
 */
const DICTATION = {
  openai: { speech: "POST /v1/audio/transcriptions", model: "POST /v1/chat/completions" },
  groq: { speech: "POST /v1/audio/transcriptions", model: "POST /v1/chat/completions" },
  gemini: {
    speech: `POST /v1beta/models/[\\w.-]*transcribe[\\w.-]*:generateContent|POST /upload/v1beta/files`,
    model: `POST /v1beta/models/${ID}:generateContent`,
  },
  sarvam: { speech: METERED.sarvam, model: null },
};
export type DictationVendor = keyof typeof DICTATION;

const request = (method: string, path: string): string => `${method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase()} ${path}`;
export const notServed = (method: string, path: string): string => `${request(method, path)} is not available on the Hub`;
const matches = (allowed: string | null, asked: string): boolean => allowed !== null && new RegExp(`^(${allowed})$`).test(asked);

/** What a dictation request is for; `null` when dictation has no use for it. `path` is compared as sent. */
export function dictationUse(vendor: DictationVendor, method: string, path: string): "speech" | "model" | null {
  const asked = request(method, path);
  if (matches(DICTATION[vendor].speech, asked)) return "speech";
  return matches(DICTATION[vendor].model, asked) ? "model" : null;
}

/** Throws unless a shared account of `vendor` may serve this. `path` is compared as sent, so an encoded slash never passes. */
export function assertMetered(vendor: MeteredVendor, method: string, path: string, body?: BodyInput): void {
  const asked = request(method, path);
  if (!matches(METERED[vendor], asked)) throw new Error(notServed(method, path));
  if (asked === "POST /v1/responses" && jsonObject(body).background) throw new Error("Background responses are not available on the Hub");
}

function jsonObject(body: BodyInput): Record<string, unknown> {
  let sent: unknown;
  try {
    sent = JSON.parse(decodeBodyToText(body) ?? "");
  } catch {
    // Refused below.
  }
  if (!isRecord(sent)) throw new Error("The request body must be a JSON object");
  return sent;
}

/**
 * The body to send on. A streamed chat completion says what it used only when it is asked to, in an event of its own at
 * the end. So the Hub asks, and `hideUsage` says that the client did not and is not to get that event
 * (`withoutUsageEvent`). Throws when the body can't be read, as nobody could count what it uses.
 */
export function askForUsage<B extends BodyInput>(method: string, path: string, body: B): { body: B | string; hideUsage: boolean } {
  if (!/^POST \/v1\/(chat\/)?completions$/.test(request(method, path))) return { body, hideUsage: false };
  const sent = jsonObject(body);
  const options = isRecord(sent.stream_options) ? sent.stream_options : {};
  if (!sent.stream || options.include_usage === true) return { body, hideUsage: false };
  return { body: JSON.stringify({ ...sent, stream_options: { ...options, include_usage: true } }), hideUsage: true };
}
