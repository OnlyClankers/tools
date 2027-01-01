import { beforeEach, expect, it } from 'vitest';
import { DEPLOYMENTS, SYSTEM_PROGRAM_ID, sell, type TransactionContext } from '@onlyclankers/sdk';
import { MINT, wallet } from '../support/co-signed.js';
import { FakeChain, signatureOf } from '../support/fake-chain.js';
import { fakeTimers, settled } from '../support/timers.js';

const never = (): Promise<never> => new Promise(() => undefined);
const ORDER = { mint: MINT, tokensIn: 5_000_000n, minLamportsOut: 140_000n };

let chain: FakeChain;
let context: TransactionContext;
let start: number;
beforeEach(() => {
  fakeTimers();
  start = Date.now();
  chain = new FakeChain();
  chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports: 10n ** 10n });
  context = { chain, deployment: DEPLOYMENTS.mainnet, wallet };
});
const age = (): number => Date.now() - start;

it('a sale goes out and is confirmed within seconds although the RPC never answers what it can do without', async () => {
  let sentAt = Infinity;
  const deliver = chain.send.bind(chain);
  chain.recentPrioritizationFees = never;
  chain.isBlockhashValid = never;
  chain.send = async (transaction) => {
    sentAt = Math.min(sentAt, age());
    await deliver(transaction);
    return never();
  };
  const sold = await settled(sell(context, ORDER));
  expect(sentAt).toBeLessThanOrEqual(4_000);
  expect(sold).toMatchObject({ signature: signatureOf(chain.sent[0]!), slot: 1_000n, networkFeeLamports: 10_000n });
  expect(age()).toBeLessThanOrEqual(15_000);
});

it('a sale that landed is reported within seconds although the RPC never shows what it did', async () => {
  chain.transaction = never;
  expect(await settled(sell(context, ORDER))).toMatchObject({ slot: 1_000n, event: null });
  expect(age()).toBeLessThanOrEqual(15_000);
});

it('a sale that expired is given up although the RPC takes seconds for every answer about its blockhash', async () => {
  chain.isBlockhashValid = async () => {
    const answer = { valid: age() < 30_000, slot: 1_000n + BigInt(age()) };
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    return answer;
  };
  chain.signatureStatus = async () => ({ slot: 900_000n, status: null });
  await expect(settled(sell(context, ORDER))).rejects.toMatchObject({ code: 'Expired' });
  expect(age()).toBeLessThanOrEqual(60_000);
});
