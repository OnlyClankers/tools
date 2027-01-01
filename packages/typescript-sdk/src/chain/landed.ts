import { pause, unlessStopped } from '../stop.js';
import type { Chain, LandedTransaction } from './chain.js';

/** How long an RPC may take to show a transaction after it has said that it landed. */
const SHOWN_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 1_000;

/** A transaction that has landed, with what it did. `null` if the RPC doesn't show it. */
export async function landedTransaction(
  { chain, signal }: { readonly chain: Chain; readonly signal?: AbortSignal | undefined },
  signature: string,
): Promise<LandedTransaction | null> {
  const deadline = Date.now() + SHOWN_TIMEOUT_MS;
  for (;;) {
    const transaction = await unlessStopped(signal, chain.transaction(signature));
    if (transaction !== null || Date.now() >= deadline) return transaction;
    await pause(POLL_INTERVAL_MS, signal);
  }
}
