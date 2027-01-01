/**
 * Waits for `work`, but no longer than the caller wants: an abort ends the wait at once, with the signal's
 * reason. The work itself may go on, so nothing that must not happen after a stop belongs in it.
 */
export async function unlessStopped<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (signal === undefined) return work;
  let stop: (() => void) | undefined;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) resolve();
  });
  try {
    const done = work.then((value) => ({ value }));
    const first = await Promise.race([done, stopped]);
    signal.throwIfAborted();
    // Only an abort settles `stopped`, and that has just thrown.
    return (first as { readonly value: T }).value;
  } finally {
    signal.removeEventListener('abort', stop!);
  }
}

/** Waits this long, or until the caller stops it. */
export async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await unlessStopped(signal, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Waits this long for an answer that the caller can do without. `undefined` if it comes later or never, or if the work
 * fails. The work itself goes on.
 */
export async function within<T>(ms: number, work: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await unlessStopped(signal, Promise.race([work.catch(() => undefined), late]));
  } finally {
    clearTimeout(timer);
  }
}
