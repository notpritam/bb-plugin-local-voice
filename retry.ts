// Try again with a growing pause between attempts, but only for failures that
// another attempt can fix.

export interface RetryOptions {
  /** Pause before each further attempt; its length is how many retries there are. */
  delaysMs: readonly number[];
  retryable: (error: unknown) => boolean;
  signal: AbortSignal;
  onRetry?: (error: unknown, attempt: number) => void;
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export async function withRetry<T>(work: () => Promise<T>, o: RetryOptions): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      const delay = o.delaysMs[attempt];
      if (delay === undefined || o.signal.aborted || !o.retryable(error)) throw error;
      o.onRetry?.(error, attempt + 1);
      await sleep(delay, o.signal);
      if (o.signal.aborted) throw error;
    }
  }
}
