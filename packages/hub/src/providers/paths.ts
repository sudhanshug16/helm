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

/** Throws unless a shared account of `vendor` may serve this. `path` is compared as sent, so an encoded slash never passes. */
export function assertMetered(vendor: MeteredVendor, method: string, path: string, body?: BodyInput): void {
  const verb = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  if (!new RegExp(`^(${METERED[vendor]})$`).test(`${verb} ${path}`)) throw new Error(`${verb} ${path} is not available on the Hub`);
  if (path !== "/v1/responses" || verb !== "POST") return;
  let request: unknown;
  try {
    request = JSON.parse(decodeBodyToText(body) ?? "");
  } catch {
    // Refused below.
  }
  if (!isRecord(request)) throw new Error("The request body must be a JSON object");
  if (request.background) throw new Error("Background responses are not available on the Hub");
}
