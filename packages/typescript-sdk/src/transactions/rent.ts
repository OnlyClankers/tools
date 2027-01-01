import type { Instruction } from '@solana/kit';
import type { Row } from '../accounts/decode.js';
import { tokenBalanceOf } from '../accounts/read.js';
import type { ReadContext } from '../context.js';
import { SdkError } from '../errors.js';
import { unlessStopped } from '../stop.js';
import { buildTransaction, type BuildContext, type BuiltTransaction } from './build.js';
import { BASE_FEE_LAMPORTS, resolveSettings } from './priority-fee.js';

// Token-2022 stores 165 bytes, one byte for the kind of account, and then each extension with a header
// of 4 bytes.
const EXTENDED_ACCOUNT_SIZE = 165 + 1;
const IMMUTABLE_OWNER_SIZE = 4;
const TRANSFER_HOOK_ACCOUNT_SIZE = 4 + 1;

/** The size of a wallet's token account for a coin. */
const HOOKED_TOKEN_ACCOUNT_SIZE = EXTENDED_ACCOUNT_SIZE + IMMUTABLE_OWNER_SIZE + TRANSFER_HOOK_ACCOUNT_SIZE;

/**
 * What the wallet still has to pay for a new account of this size. Anyone can send SOL to an address
 * before its account exists, and that SOL counts towards the rent.
 */
export async function missingRent({ chain, signal }: ReadContext, bytes: number, row: Row): Promise<bigint> {
  const missing = (await unlessStopped(signal, chain.rentExemptionLamports(bytes))) - (row?.lamports ?? 0n);
  return missing > 0n ? missing : 0n;
}

/** The same for the wallet's token account of a coin: 0 if it has one. */
export async function missingTokenAccountRent(context: ReadContext, row: Row): Promise<bigint> {
  return tokenBalanceOf(row) === null ? missingRent(context, HOOKED_TOKEN_ACCOUNT_SIZE, row) : 0n;
}

/** The unsigned transaction of an order. */
export interface BuiltOrder extends BuiltTransaction {
  /** The most it takes from the wallet: what you pay in, the rent of new accounts and all fees of the network. */
  readonly maxSpendLamports: bigint;
}

/**
 * What the wallet has left above the least that an account must hold, once `spend` is paid. Throws if it would keep less
 * than that least: the network refuses that too, without saying why, unless the wallet ends at 0.
 */
export async function leftAfter(
  { chain, wallet, signal }: Pick<BuildContext, 'chain' | 'wallet' | 'signal'>,
  spend: bigint,
): Promise<bigint> {
  const [balance, least] = await unlessStopped(
    signal,
    Promise.all([chain.balance(wallet.address), chain.rentExemptionLamports(0)]),
  );
  const left = balance - least - spend;
  if (left >= 0n) return left;
  throw new SdkError('RentFloor', `the wallet would keep less than the ${least} lamports an account must hold`, {
    balanceLamports: String(balance),
    spendLamports: String(spend),
    minimumLamports: String(least),
  });
}

/**
 * Builds a transaction that takes `lamports` out of the wallet on top of its fees. What the wallet lacks goes off the
 * priority fee. Refuses the order if the wallet cannot pay it even without one.
 */
export async function buildWithinBalance(
  context: BuildContext,
  instructions: readonly Instruction[],
  lamports: bigint,
  computeUnitLimit: number,
): Promise<BuiltOrder> {
  const settings = resolveSettings(context.settings);
  const spend = lamports + BASE_FEE_LAMPORTS;
  const left = await leftAfter(context, spend);
  const atMost = (fee: bigint): bigint => (fee < left ? fee : left);
  const affordable = {
    ...settings,
    minPriorityFeeLamports: atMost(settings.minPriorityFeeLamports),
    maxPriorityFeeLamports: atMost(settings.maxPriorityFeeLamports),
  };
  const transaction = await buildTransaction({ ...context, settings: affordable }, instructions, { computeUnitLimit });
  return { ...transaction, maxSpendLamports: spend + transaction.priorityFeeLamports };
}
