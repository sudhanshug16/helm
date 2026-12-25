export interface DownloadLimits {
  /** Longest wait for an answer or for the next piece. */
  silenceMs: number;
  /** Longest the whole download may take, however steadily it moves. */
  maxMs: number;
  /** Pause before the first new attempt after a break; later ones wait longer. */
  retryMs: number;
}

/** 180 MB in three hours is about 140 kbit/s. */
export const RELEASE_DOWNLOAD: DownloadLimits = { silenceMs: 60_000, maxMs: 3 * 60 * 60_000, retryMs: 5_000 };
/** New attempts in a row that may bring nothing. */
const MAX_FAILURES = 3;

/**
 * The bytes of a file, in order and each once. When the connection breaks, the rest is asked for with `Range`. Nothing
 * is kept between calls, and the bytes are not verified: whoever uses the file must check its hash.
 *
 * `request` must reject for anything but a successful answer. `onSize` gets the length when the server tells it.
 */
export async function* downloadBytes(
  request: (headers: Record<string, string>, signal: AbortSignal) => Promise<Response>,
  limits: DownloadLimits,
  onSize: (bytes?: number) => void = () => {},
): AsyncGenerator<Uint8Array, void, undefined> {
  let received = 0;
  let size = 0;
  let etag: string | null = null;
  let failures = 0;
  let expired = false;
  let attempt = new AbortController();
  const whole = setTimeout(() => {
    expired = true;
    attempt.abort(new Error("The download took too long."));
  }, limits.maxMs);
  try {
    for (;;) {
      attempt = new AbortController();
      const { signal } = attempt;
      let silence: ReturnType<typeof setTimeout> | undefined;
      const moved = () => {
        clearTimeout(silence);
        silence = setTimeout((current) => current.abort(new Error("The download stopped arriving.")), limits.silenceMs, attempt);
      };
      moved();
      try {
        const response = await request(received ? { range: `bytes=${received}-` } : {}, signal);
        if (!response.body) throw new Error("The download is empty.");
        if (!received) {
          size = response.headers.has("content-encoding") ? 0 : Number(response.headers.get("content-length")) || 0;
          etag = response.headers.get("etag");
          onSize(size || undefined);
        } else if (response.status !== 206 || response.headers.get("content-range") !== `bytes ${received}-${size - 1}/${size}` || response.headers.get("etag") !== etag) {
          throw new Error("The file changed during the download, or the server cannot continue one.");
        }
        const reader = response.body.getReader();
        for (;;) {
          moved();
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          failures = 0;
          yield value;
        }
        if (received < size) throw new Error("The download ended early.");
        return;
      } catch (error) {
        const reason = signal.aborted && signal.reason instanceof Error ? signal.reason : error;
        // Only a file of known length can be continued. One that never started fails at once, like any request.
        if (expired || !received || !size || ++failures > MAX_FAILURES) throw reason;
      } finally {
        clearTimeout(silence);
        attempt.abort();
      }
      await new Promise((resolve) => setTimeout(resolve, failures * limits.retryMs));
      if (expired) throw new Error("The download took too long.");
    }
  } finally {
    clearTimeout(whole);
  }
}
