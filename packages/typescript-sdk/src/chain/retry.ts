import { NoAnswerError } from '../errors.js';

const MAX_ATTEMPTS = 5;
/** No attempt of a read starts later than this after the first one. */
const READ_BUDGET_MS = 25_000;
const FIRST_WAIT_MS = 200;

/**
 * Repeats a read that got no answer. Only for reads: a transaction that is sent again under a new
 * signature can land twice.
 */
export async function withReadRetry<T>(read: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + READ_BUDGET_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      // An answer that is an error stays one.
      if (!(error instanceof NoAnswerError) || attempt === MAX_ATTEMPTS) throw error;
      const wait = Math.max(FIRST_WAIT_MS * 2 ** (attempt - 1), (error.retryAfterSeconds ?? 0) * 1_000);
      if (Date.now() + wait > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}
