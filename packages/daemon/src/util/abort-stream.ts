/**
 * Wrap a `ReadableStream<Uint8Array>` so aborting `signal` immediately cancels the underlying
 * reader and errors the wrapped stream, even while blocked waiting for the next chunk.
 */
export function abortableReadableStream(
  source: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  onDone?: () => void,
): ReadableStream<Uint8Array> {
  if (!signal) {
    if (!onDone) return source;
    const reader = source.getReader();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      onDone();
    };
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            finish();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (err) {
          finish();
          controller.error(err);
        }
      },
      async cancel(reason) {
        finish();
        await reader.cancel(reason).catch(() => undefined);
      },
    });
  }

  const reader = source.getReader();
  let finished = false;
  let onAbortRef: (() => void) | undefined;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (onAbortRef) {
      signal.removeEventListener("abort", onAbortRef);
      onAbortRef = undefined;
    }
    onDone?.();
  };
  const abortError = () =>
    signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "Request aborted"));

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const fail = () => {
        if (finished) return;
        const err = abortError();
        finish();
        void reader.cancel(err).catch(() => undefined);
        try {
          controller.error(err);
        } catch {
          // stream already closed or errored
        }
      };
      if (signal.aborted) {
        fail();
        return;
      }
      onAbortRef = fail;
      signal.addEventListener("abort", fail, { once: true });
    },
    async pull(controller) {
      if (finished) return;
      if (signal.aborted) {
        const err = abortError();
        finish();
        void reader.cancel(err).catch(() => undefined);
        controller.error(err);
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (finished) return;
        if (signal.aborted) {
          const err = abortError();
          finish();
          void reader.cancel(err).catch(() => undefined);
          controller.error(err);
          return;
        }
        if (done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        if (finished) return;
        finish();
        controller.error(err);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

/** Race a promise against an `AbortSignal`, rejecting immediately when `signal` aborts. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "Request aborted")));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "Request aborted")));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}
