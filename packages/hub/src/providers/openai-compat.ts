import { askForUsage, assertMetered } from "./paths";
import {
  cloneSanitizedHeaders,
  normalizeBodyBytes,
  type BodyInput,
  type HeadersInput,
  type UpstreamForwardPlan,
} from "./types";

export interface OpenAiCompatConfig {
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  models?: string[];
}

export interface OpenAiCompatForwardRequestParams {
  path: string;
  search?: string;
  method: string;
  incomingHeaders?: HeadersInput;
  bodyBytes?: BodyInput;
  config: OpenAiCompatConfig;
}

/**
 * Join a configured OpenAI-compatible `baseUrl` with an incoming request `path` and optional `search`,
 * avoiding duplicate `/v1/v1` segments when both baseUrl and incoming path include `/v1`.
 */
export function joinOpenAiCompatUrl(baseUrl: string, path: string, search?: string): string {
  const trimmedBase = baseUrl.trim();
  if (!trimmedBase) throw new Error("OpenAI-compatible provider baseUrl is required");

  const parsed = new URL(trimmedBase);
  const basePath = parsed.pathname.replace(/\/+$/, "");
  let incomingPath = path.startsWith("/") ? path : `/${path}`;

  // Avoid `/v1/v1/...` duplication when baseUrl already ends with `/v1` and incoming path begins with `/v1`.
  if (/\/v1$/i.test(basePath) && /^\/v1(?:\/|$)/i.test(incomingPath)) {
    incomingPath = incomingPath.slice(3);
  }

  const joinedPath = `${basePath}${incomingPath === "/" && basePath ? "" : incomingPath}` || "/";
  parsed.pathname = joinedPath;

  if (search) {
    const incomingParams = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    incomingParams.delete("key");
    for (const [k, v] of incomingParams.entries()) {
      parsed.searchParams.append(k, v);
    }
  }

  return parsed.toString();
}

/**
 * Build an upstream request for any OpenAI-compatible API endpoint (OpenAI, OpenRouter,
 * Groq, Together, Fireworks, local vLLM/Ollama, etc.).
 */
export function buildOpenAiCompatForwardRequest(params: OpenAiCompatForwardRequestParams): UpstreamForwardPlan {
  const url = joinOpenAiCompatUrl(params.config.baseUrl, params.path, params.search);
  const method = params.method.toUpperCase();
  const path = `/v1${`/${params.path}`.replace(/^\/+/, "/").replace(/^\/v1(?=\/)/, "").replace(/\/+$/, "")}`;
  assertMetered("openai", method, path, params.bodyBytes);

  const headers = cloneSanitizedHeaders(params.incomingHeaders);
  if (params.config.apiKey?.trim()) {
    headers.set("authorization", `Bearer ${params.config.apiKey.trim()}`);
  }
  if (params.config.headers) {
    for (const [key, value] of Object.entries(params.config.headers)) {
      if (key.trim()) headers.set(key, value);
    }
  }

  if (method === "GET" || method === "HEAD") return { url, method, headers, body: null };
  const { body, hideUsage } = askForUsage(method, path, normalizeBodyBytes(params.bodyBytes));
  return { url, method, headers, body, hideUsage };
}
