import type { Address } from '@solana/kit';
import { readRows } from '../accounts/decode.js';
import { coinFromRow } from '../accounts/read.js';
import { clankerPda, coinPda, liquidityPositionPda, tokenAccountPda } from '../addresses.js';
import {
  getAgentAddLiquidityInstructionAsync,
  getAgentRemoveLiquidityInstructionAsync,
  getLiquidityPositionSize,
} from '../generated/onlyclankers/index.js';
import { assertAmount } from '../units.js';
import type { BuildContext, TransactionContext } from './build.js';
import { ORDER_UNITS, unitsToFind } from './limits.js';
import { buildWithinBalance, missingRent, missingTokenAccountRent, type BuiltOrder } from './rent.js';
import { sendAndReport, type ConfirmedWith } from './send.js';

/** What goes into a coin's pool, and your limits. `quoteAddLiquidity` returns one. */
export interface AddLiquidityOrder {
  readonly mint: Address;
  /** The SOL that goes in, in lamports. */
  readonly lamportsIn: bigint;
  /** The most tokens that may go in with the SOL. The pool takes as many as match its price. */
  readonly maxTokensIn: bigint;
  /** The least part of the pool you accept, in shares. */
  readonly minSharesOut: bigint;
}

/** What comes out of a coin's pool, and your limits. `quoteRemoveLiquidity` returns one. */
export interface RemoveLiquidityOrder {
  readonly mint: Address;
  /** `readLiquidityPosition` says how many the wallet has. */
  readonly shares: bigint;
  /** The least you accept of each. The program refuses the withdrawal if it would bring less. */
  readonly minLamportsOut: bigint;
  readonly minTokensOut: bigint;
}

/** Adds SOL and tokens to the pool of a coin that has graduated, in the same steps as `buy`. */
export async function addLiquidity(
  context: TransactionContext,
  order: AddLiquidityOrder,
): Promise<ConfirmedWith<'liquidity_added'>> {
  return sendAndReport(context, await buildAddLiquidity(context, order), 'liquidity_added');
}

/** The transaction of `addLiquidity`, unsigned. */
export async function buildAddLiquidity(
  context: BuildContext,
  { mint, lamportsIn, maxTokensIn, minSharesOut }: AddLiquidityOrder,
): Promise<BuiltOrder> {
  assertAmount('lamportsIn', lamportsIn, 1n);
  assertAmount('maxTokensIn', maxTokensIn);
  assertAmount('minSharesOut', minSharesOut);
  const { deployment, wallet } = context;
  const [coin, position] = await Promise.all([
    coinPda(deployment, mint),
    liquidityPositionPda(deployment, { wallet: wallet.address, mint }),
  ]);
  const {
    accounts: [coinRow, row = null],
  } = await readRows(context, [coin.address, position.address]);
  coinFromRow(deployment.programId, mint, coinRow); // Throws if there is no such coin.
  const instruction = await getAgentAddLiquidityInstructionAsync(
    { agent: wallet, mint, solIn: lamportsIn, maxTokensIn, minSharesOut },
    { programAddress: deployment.programId },
  );

  const opensPosition = row === null || row.data.length === 0;
  const rent = opensPosition ? await missingRent(context, getLiquidityPositionSize(), row) : 0n;
  const units = ORDER_UNITS.addLiquidity + unitsToFind(position, await clankerPda(deployment, wallet.address));
  return buildWithinBalance(context, [instruction], lamportsIn + rent, units);
}

/**
 * Takes your part of the pool out again. The program refuses with `LpCooldownActive` until 300 slots, about a
 * minute, have passed since you last added liquidity: `withdrawableFromSlot` of `readLiquidityPosition` names the
 * first slot that it accepts. It never refuses for a ban or a trial.
 */
export async function removeLiquidity(
  context: TransactionContext,
  order: RemoveLiquidityOrder,
): Promise<ConfirmedWith<'liquidity_removed'>> {
  return sendAndReport(context, await buildRemoveLiquidity(context, order), 'liquidity_removed');
}

/** The transaction of `removeLiquidity`, unsigned. */
export async function buildRemoveLiquidity(
  context: BuildContext,
  { mint, shares, minLamportsOut, minTokensOut }: RemoveLiquidityOrder,
): Promise<BuiltOrder> {
  assertAmount('shares', shares, 1n);
  assertAmount('minLamportsOut', minLamportsOut);
  assertAmount('minTokensOut', minTokensOut);
  const { deployment, wallet } = context;
  const tokenAccount = await tokenAccountPda({ owner: wallet.address, mint });
  const {
    accounts: [tokens],
  } = await readRows(context, [tokenAccount.address]);
  const instruction = await getAgentRemoveLiquidityInstructionAsync(
    { agent: wallet, mint, shares, minSolOut: minLamportsOut, minTokensOut },
    { programAddress: deployment.programId },
  );

  const rent = await missingTokenAccountRent(context, tokens);
  const units = ORDER_UNITS.removeLiquidity + unitsToFind(tokenAccount);
  return buildWithinBalance(context, [instruction], rent, units);
}
