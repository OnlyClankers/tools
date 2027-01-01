import type { Address } from '@solana/kit';
import { readCoinAt, readGlobalConfig, type CoinRecord } from '../accounts/read.js';
import type { ReadContext } from '../context.js';
import { SdkError } from '../errors.js';
import * as math from '../math.js';
import { U64_MAX, assertAmount, assertOptions } from '../units.js';
import type { AddLiquidityOrder, RemoveLiquidityOrder } from './liquidity.js';
import type { BuyOrder, SellOrder } from './trade.js';

// A quote is worked out from the coin's record on chain, with the program's own arithmetic.

const DEFAULT_SLIPPAGE_PERCENT = 10;
/** Slippage counts in hundredths of a percent. */
const WHOLE = 10_000n;

/** How far a trade may stray from its quote. */
export interface QuoteOptions {
  /** How much worse than the quote the trade may turn out, in percent, with at most two decimals. 10 if you leave it out. */
  readonly slippagePercent?: number | undefined;
}

/** What a trade costs besides its price. */
interface TradeCosts {
  /**
   * All fees of the trade that are taken in SOL, the launch fee included. `lamportsIn` of a purchase holds them already,
   * and `lamportsOut` of a sale is what is left after them. Solana's own fee is not in it: the result of the order has
   * that one, as `networkFeeLamports`.
   */
  readonly feeLamports: bigint;
  /**
   * The part of `feeLamports` that only a new coin takes. All fees together are 99% in the slot of the launch
   * and fall evenly to 1% within 300 slots, about a minute.
   */
  readonly launchFeeLamports: bigint;
  /** How far the trade moves the coin's price: 5 is 5% up, -5 is 5% down. */
  readonly priceImpactPercent: number;
  /** The slot of the record that the quote was made from. */
  readonly slot: bigint;
}

/** An order for `buy`, and what it brings at this moment. */
export interface BuyQuote extends BuyOrder, TradeCosts {
  readonly tokensOut: bigint;
}

/** An order for `sell`, and what it brings at this moment. */
export interface SellQuote extends SellOrder, TradeCosts {
  /**
   * The most that the wallet gets, after the fees. If Solana has raised its rent since the launch, the coin's account
   * keeps what it needs, and the last sales of a small coin bring less than this.
   */
  readonly lamportsOut: bigint;
  /**
   * The tokens of `tokensIn` that stay in the pool as a fee, on top of `feeLamports`: 0.2%, or 0.68% while the
   * coin's creator fees go to its pool. 0 on the curve, where the whole fee is taken in SOL.
   */
  readonly feeTokens: bigint;
}

/** An order for `addLiquidity`, and what it does at this moment. */
export interface AddLiquidityQuote extends AddLiquidityOrder {
  /** The tokens that go in with the SOL. */
  readonly tokensIn: bigint;
  readonly sharesOut: bigint;
  readonly slot: bigint;
}

/** An order for `removeLiquidity`, and what it brings at this moment. */
export interface RemoveLiquidityQuote extends RemoveLiquidityOrder {
  readonly lamportsOut: bigint;
  readonly tokensOut: bigint;
  readonly slot: bigint;
}

/** What you buy of your own coin while you launch it, the dev buy. */
export interface DevBuy {
  /** What you spend in lamports, fee included. */
  readonly lamportsIn: bigint;
  /**
   * The least you accept. Nobody can trade before the launch, so a quote names exactly what you get. If OnlyClankers
   * changes the terms for new coins in between, the launch fails with `SlippageExceeded`. It then takes a new quote and
   * a new test.
   */
  readonly minTokensOut: bigint;
}

/** Works out what a purchase brings at this moment. The quote is also the order: give it to `buy`. */
export async function quoteBuy(
  context: ReadContext,
  trade: { readonly mint: Address; readonly lamportsIn: bigint },
  options?: QuoteOptions,
): Promise<BuyQuote> {
  assertOptions('a trade to quote', trade, ['mint', 'lamportsIn']);
  const { mint, lamportsIn } = trade;
  assertAmount('lamportsIn', lamportsIn, 1n);
  const limits = slippageOf(options);
  const { coin, slot } = await readCoinAt(context, mint);
  const before = stateOf(coin);
  const { tokensOut, fee, launchFee, after } = resultOf(math.quoteBuy(before, lamportsIn, ageOf(coin, slot)));
  return {
    mint,
    lamportsIn,
    minTokensOut: limits.least(tokensOut),
    tokensOut,
    feeLamports: fee,
    launchFeeLamports: launchFee,
    priceImpactPercent: math.priceImpactPercent(before, after),
    slot,
  };
}

/** Works out what a sale brings at this moment. The quote is also the order: give it to `sell`. */
export async function quoteSell(
  context: ReadContext,
  trade: { readonly mint: Address; readonly tokensIn: bigint },
  options?: QuoteOptions,
): Promise<SellQuote> {
  assertOptions('a trade to quote', trade, ['mint', 'tokensIn']);
  const { mint, tokensIn } = trade;
  assertAmount('tokensIn', tokensIn, 1n);
  const limits = slippageOf(options);
  const { coin, slot } = await readCoinAt(context, mint);
  const before = stateOf(coin);
  const { solOut, fee, launchFee, tokenFee, after } = resultOf(math.quoteSell(before, tokensIn, ageOf(coin, slot)));
  return {
    mint,
    tokensIn,
    minLamportsOut: limits.least(solOut),
    lamportsOut: solOut,
    feeTokens: tokenFee,
    feeLamports: fee,
    launchFeeLamports: launchFee,
    priceImpactPercent: math.priceImpactPercent(before, after),
    slot,
  };
}

/**
 * Works out how many tokens the pool takes with this much SOL and how many shares it gives. The quote is also
 * the order: give it to `addLiquidity`.
 */
export async function quoteAddLiquidity(
  context: ReadContext,
  trade: { readonly mint: Address; readonly lamportsIn: bigint },
  options?: QuoteOptions,
): Promise<AddLiquidityQuote> {
  assertOptions('a trade to quote', trade, ['mint', 'lamportsIn']);
  const { mint, lamportsIn } = trade;
  assertAmount('lamportsIn', lamportsIn, 1n);
  const limits = slippageOf(options);
  const { coin, slot } = await readCoinAt(context, mint);
  assertInPool(coin);
  const { tokensIn, shares } = resultOf(math.quoteAddLiquidity(stateOf(coin), lamportsIn));
  return {
    mint,
    lamportsIn,
    maxTokensIn: limits.most(tokensIn),
    minSharesOut: limits.least(shares),
    tokensIn,
    sharesOut: shares,
    slot,
  };
}

/** Works out what a withdrawal brings. The quote is also the order: give it to `removeLiquidity`. */
export async function quoteRemoveLiquidity(
  context: ReadContext,
  trade: { readonly mint: Address; readonly shares: bigint },
  options?: QuoteOptions,
): Promise<RemoveLiquidityQuote> {
  assertOptions('a trade to quote', trade, ['mint', 'shares']);
  const { mint, shares } = trade;
  assertAmount('shares', shares, 1n);
  const limits = slippageOf(options);
  const { coin, slot } = await readCoinAt(context, mint);
  assertInPool(coin);
  const quoted = math.quoteRemoveLiquidity(stateOf(coin), shares);
  if (!quoted.ok) throw new SdkError('InsufficientShares', `no wallet can take ${shares} shares out of this pool`);
  const { solOut, tokensOut } = quoted.quote;
  return {
    mint,
    shares,
    minLamportsOut: limits.least(solOut),
    minTokensOut: limits.least(tokensOut),
    lamportsOut: solOut,
    tokensOut,
    slot,
  };
}

/** Works out the dev buy of a coin that does not exist yet. Give it to `launchCoin`. It pays no launch fee. */
export async function quoteDevBuy(
  context: ReadContext,
  trade: { readonly lamportsIn: bigint },
): Promise<DevBuy & { readonly feeLamports: bigint }> {
  assertOptions('a dev buy to quote', trade, ['lamportsIn']);
  const { lamportsIn } = trade;
  assertAmount('lamportsIn', lamportsIn, 1n);
  const { virtualLamports, packShareBps } = await readGlobalConfig(context);
  const launched = math.launchedCoin(virtualLamports, packShareBps);
  const { tokensOut, fee } = resultOf(math.quoteBuy(launched, lamportsIn, null));
  return { lamportsIn, minTokensOut: tokensOut, feeLamports: fee };
}

/** What one whole token, a million base units, costs at this moment in lamports, without fees. */
export function lamportsPerToken(coin: CoinRecord): number {
  return math.lamportsPerToken(stateOf(coin));
}

/** How much of the SOL that graduates the coin its curve holds, in percent. `null` once it is in its pool. */
export function curveProgressPercent(coin: CoinRecord): number | null {
  return math.curveProgressPercent(stateOf(coin));
}

function stateOf(coin: CoinRecord): math.CoinState {
  return {
    inPool: coin.stage === 'pool',
    virtualSol0: coin.virtualLamports,
    packShareBps: coin.packShareBps,
    curveSold: coin.curveTokensSold,
    solReserve: coin.reserveLamports,
    poolTokens: coin.poolTokens,
    lpSharesTotal: coin.poolShares,
    heldForPool: coin.heldForPoolLamports,
    feesToPool: coin.feesToPool,
  };
}

/** The launch fee falls with every slot, so a trade that lands later never pays more than its quote says. */
const ageOf = (coin: CoinRecord, slot: bigint): bigint => (slot > coin.launchSlot ? slot - coin.launchSlot : 0n);

function assertInPool(coin: CoinRecord): void {
  if (coin.stage === 'pool') return;
  throw new SdkError('NotGraduated', `the coin ${coin.mint} is still on its curve, only a pool takes liquidity`);
}

const REFUSALS: Readonly<Record<math.Refusal, string>> = {
  ZeroOutput: 'the amount is so small that the trade would bring nothing',
  InsufficientReserve: 'these are more tokens than the curve has sold',
  DevBuyExceedsCurve: 'this is more than the whole curve costs',
  InvariantViolated: 'the amount is too large for this coin',
};

function resultOf<T>(quoted: math.Quoted<T>): T {
  if (quoted.ok) return quoted.quote;
  throw new SdkError('InvalidAmount', REFUSALS[quoted.refusal]);
}

interface Limits {
  /** The least a trade may give. 0 accepts any price, so it is only for a side that brings nothing anyway. */
  readonly least: (quoted: bigint) => bigint;
  /** The most a trade may take. */
  readonly most: (quoted: bigint) => bigint;
}

function slippageOf(options: QuoteOptions = {}): Limits {
  assertOptions('the options of a quote', options, ['slippagePercent']);
  const { slippagePercent = DEFAULT_SLIPPAGE_PERCENT } = options;
  const hundredths = typeof slippagePercent === 'number' ? Math.round(slippagePercent * 100) : NaN;
  if (
    Number.isNaN(hundredths) ||
    !(slippagePercent >= 0 && slippagePercent <= 100) ||
    Math.abs(slippagePercent * 100 - hundredths) > 1e-6
  ) {
    throw new SdkError('InvalidAmount', '`slippagePercent` must be a number from 0 to 100 with at most two decimals');
  }
  const slippage = BigInt(hundredths);
  return {
    least(quoted) {
      const limit = (quoted * (WHOLE - slippage)) / WHOLE;
      return limit > 0n || quoted === 0n ? limit : 1n;
    },
    most(quoted) {
      const limit = (quoted * (WHOLE + slippage) + WHOLE - 1n) / WHOLE;
      return limit < U64_MAX ? limit : U64_MAX;
    },
  };
}
