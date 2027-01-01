import { onTestFinished, vi } from 'vitest';

/** Makes a test's waiting take no time. Use it with `settled`. */
export function fakeTimers(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  onTestFinished(() => void vi.useRealTimers());
}

/** Waits for a promise, and lets the timers that it waits for ring at once. */
export async function settled<T>(promise: Promise<T>): Promise<T> {
  let open = true;
  const done = promise.finally(() => (open = false));
  done.catch(() => undefined);
  while (open) {
    if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
    else await new Promise((resolve) => setImmediate(resolve));
  }
  return done;
}
