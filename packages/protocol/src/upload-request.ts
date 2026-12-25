/** The part of the browser's (and React Native's) `XMLHttpRequest` used here; this package builds without DOM types. */
interface ProgressRequest {
  upload: { onprogress: (() => void) | null };
  onprogress: (() => void) | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  readonly status: number;
  readonly responseText: string;
  getResponseHeader(name: string): string | null;
  setRequestHeader(name: string, value: string): void;
  open(method: string, url: string): void;
  send(body: unknown): void;
  abort(): void;
}
declare const XMLHttpRequest: new () => ProgressRequest;

/** A smaller body is on its way within a few seconds on any usable link, so plain `fetch` will do. */
export const LARGE_BODY_BYTES = 64 * 1024;

/**
 * Longest an upload may take while it keeps moving: `silenceMs` (which also covers the wait for the answer) plus the
 * time to send it at 64 kbit/s. What ends a dead one is the silence limit of the caller.
 */
export const uploadLimitMs = (bytes: number, silenceMs: number): number => silenceMs + bytes / 8;

/**
 * `fetch` for a large request body: calls `onProgress` whenever part of it was sent or part of the answer arrived.
 * `fetch` itself reports nothing until the answer starts, so a slow upload looks the same as a dead one.
 */
export function uploadRequest(
  url: string,
  init: { method?: string; headers?: ConstructorParameters<typeof Headers>[0]; body?: unknown; signal?: AbortSignal | null },
  onProgress: () => void,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const { signal } = init;
    const xhr = new XMLHttpRequest();
    const settle = (finish: () => void) => {
      signal?.removeEventListener("abort", abort);
      finish();
    };
    const abort = () => settle(() => {
      reject(signal?.reason instanceof Error ? signal.reason : new Error("The upload was canceled."));
      xhr.abort();
    });
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    xhr.open(init.method ?? "POST", url);
    new Headers(init.headers).forEach((value, name) => xhr.setRequestHeader(name, value));
    xhr.upload.onprogress = xhr.onprogress = onProgress;
    xhr.onload = () => settle(() => resolve(new Response(xhr.responseText || null, {
      status: xhr.status, headers: { "content-type": xhr.getResponseHeader("content-type") ?? "" },
    })));
    xhr.onerror = () => settle(() => reject(new TypeError("Network request failed")));
    xhr.send(init.body);
  });
}
