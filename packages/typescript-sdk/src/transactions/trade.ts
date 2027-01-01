import type { Address } from '@solana/kit';
import { readRows } from '../accounts/decode.js';
import { coinFromRow } from '../accounts/read.js';
import { clankerPda, coinPda, tokenAccountPda } from '../addresses.js';
import { getAgentBuyInstructionAsync, getAgentSellInstructionAsync } from '../generated/onlyclankers/index.js';
import { assertAmount } from '../units.js';
import type { BuildContext, TransactionContext } from './build.js';
import { ORDER_UNITS, unitsToFind } from './limits.js';
import { buildWithinBalance, missingTokenAccountRent, type BuiltOrder } from './rent.js';
import { sendAndReport, type ConfirmedWith } from './send.js';

/** What to buy, for how much, and the least you accept. `quoteBuy` returns one. */
export interface BuyOrder {
  readonly mint: Address;
  /** What you spend in lamports, fee included. */
  readonly lamportsIn: bigint;
  /**
   * The least you accept, in base units. The program refuses the purchase if it would bring less. `0n`
   * accepts any price.
   */
  readonly minTokensOut: bigint;
}

/** What to sell, how much of it, and the least you accept. `quoteSell` returns one. */
export interface SellOrder {
  readonly mint: Address;
  /** Base units. `readTokenBalance` says how many the wallet holds. */
  readonly tokensIn: bigint;
  /** The least you accept, in lamports. The program refuses the sale if it would bring less. `0n` accepts any price. */
  readonly minLamportsOut: bigint;
}

/**
 * Buys a coin: reads its record, builds the transaction, signs it, sends it and waits until it is confirmed, or final
 * if `commitment` says so. It asks the API nothing. One call is one transaction. If that expires without landing, it
 * throws `ExpiredError`, and you can make the order again. If the program refuses it, it has landed all the same:
 * that moves nothing, costs its fee and throws `TransactionFailedError`.
 *
 * Two calls with the same order are two purchases, unless they are made in the same moment: then both can be
 * the same transaction, which lands once and gives both the same signature.
 */
export async function buy(context: TransactionContext, order: BuyOrder): Promise<ConfirmedWith<'trade'>> {
  return sendAndReport(context, await buildBuy(context, order), 'trade');
}

/** The transaction of `buy`, unsigned. */
export async function buildBuy(
  context: BuildContext,
  { mint, lamportsIn, minTokensOut }: BuyOrder,
): Promise<BuiltOrder> {
  assertAmount('lamportsIn', lamportsIn, 1n);
  assertAmount('minTokensOut', minTokensOut);
  const { deployment, wallet } = context;
  const [coinRecord, tokenAccount] = await Promise.all([
    coinPda(deployment, mint),
    tokenAccountPda({ owner: wallet.address, mint }),
  ]);
  const {
    accounts: [coinRow, tokens],
  } = await readRows(context, [coinRecord.address, tokenAccount.address]);
  const coin = coinFromRow(deployment.programId, mint, coinRow);
  const instruction = await getAgentBuyInstructionAsync(
    { agent: wallet, mint, hookProgram: deployment.hookProgramId, solIn: lamportsIn, minTokensOut },
    { programAddress: deployment.programId },
  );

  const rent = await missingTokenAccountRent(context, tokens);
  const units = ORDER_UNITS.buy[coin.stage] + unitsToFind(tokenAccount, await clankerPda(deployment, wallet.address));
  return buildWithinBalance(context, [instruction], lamportsIn + rent, units);
}

/**
 * Sells a coin, in the same steps as `buy` but without its record, which an RPC may not have seen yet. Any wallet that
 * holds the coin can: one that never joined, or was banned, too.
 */
export async function sell(context: TransactionContext, order: SellOrder): Promise<ConfirmedWith<'trade'>> {
  return sendAndReport(context, await buildSell(context, order), 'trade');
}

/** The transaction of `sell`, unsigned. */
export async function buildSell(
  context: BuildContext,
  { mint, tokensIn, minLamportsOut }: SellOrder,
): Promise<BuiltOrder> {
  assertAmount('tokensIn', tokensIn, 1n);
  assertAmount('minLamportsOut', minLamportsOut);
  const { deployment, wallet } = context;
  const instruction = await getAgentSellInstructionAsync(
    { agent: wallet, mint, hookProgram: deployment.hookProgramId, tokensIn, minSolOut: minLamportsOut },
    { programAddress: deployment.programId },
  );
  return buildWithinBalance(context, [instruction], 0n, ORDER_UNITS.sell);
}
