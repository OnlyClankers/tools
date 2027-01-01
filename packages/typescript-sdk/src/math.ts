import { U64_MAX } from './units.js';

// The program's arithmetic, step by step, with the names of the crate `oc-math`. Fees round up, and what a
// trader receives rounds down, so an amount that is one off here would be a trade that the program refuses.

const BPS = 10_000n;
/** The fee on every trade, 1%, and the parts of it that the platform and the liquidity providers get. */
const FEE_BPS = 100n;
const CURVE_PLATFORM_BPS = 60n;
const POOL_PLATFORM_BPS = 32n;
const POOL_LP_BPS = 20n;
/** A launch fee comes on top. All fees together start at 99% and fall evenly to 1% in this many slots. */
const LAUNCH_FEE_START_BPS = 9_900n;
const LAUNCH_FEE_SLOTS = 300n;
const FULL_RATE = BPS * LAUNCH_FEE_SLOTS;

const TOTAL_SUPPLY = 1_000_000_000_000_000n;
const CURVE_SHARE_BPS = 7_931n;
const VIRTUAL_TOKEN_PAD = 73_000_000_000_000n;
/** Shares of every pool that belong to nobody, so that it can never be emptied. */
const LOCKED_SHARES = 1_000_000_000_000n;

/** What trades change in a coin's record. */
export interface CoinState {
  readonly inPool: boolean;
  readonly virtualSol0: bigint;
  readonly packShareBps: number;
  readonly curveSold: bigint;
  readonly solReserve: bigint;
  readonly poolTokens: bigint;
  readonly lpSharesTotal: bigint;
  /** Creator fees that wait to enter the pool. */
  readonly heldForPool: bigint;
  /** Whether creator fees go to the pool. */
  readonly feesToPool: boolean;
}

/** What the price of a coin depends on. */
type Priced = Pick<CoinState, 'inPool' | 'virtualSol0' | 'packShareBps' | 'curveSold' | 'solReserve' | 'poolTokens'>;

/** Why the program would refuse a trade. */
export type Refusal = 'ZeroOutput' | 'InsufficientReserve' | 'DevBuyExceedsCurve' | 'InvariantViolated';

export type Quoted<T> = { readonly ok: true; readonly quote: T } | { readonly ok: false; readonly refusal: Refusal };

interface BuyResult {
  readonly tokensOut: bigint;
  /** All fees. */
  readonly fee: bigint;
  /** The part of `fee` that is the launch fee. */
  readonly launchFee: bigint;
  readonly after: Priced;
}

interface SellResult {
  readonly solOut: bigint;
  /** All fees in SOL. */
  readonly fee: bigint;
  readonly launchFee: bigint;
  /** The tokens that a sale into the pool leaves there as a fee. */
  readonly tokenFee: bigint;
  readonly after: Priced;
}

const refused = (refusal: Refusal) => ({ ok: false, refusal }) as const;
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

interface LaunchParams {
  readonly curveTokens: bigint;
  readonly poolTokens: bigint;
  readonly virtualTokens0: bigint;
}

/** Divides the supply. The packs' tokens come off first, the curve gets 79.31% of the rest and the pool what is left. */
function launchParams(packShareBps: number): LaunchParams {
  const share = BigInt(packShareBps);
  const remaining = TOTAL_SUPPLY - (TOTAL_SUPPLY * share) / BPS;
  const curveTokens = (remaining * CURVE_SHARE_BPS) / BPS;
  return {
    curveTokens,
    poolTokens: remaining - curveTokens,
    virtualTokens0: remaining + (VIRTUAL_TOKEN_PAD * (BPS - share)) / BPS,
  };
}

/** A coin at the moment of its launch. */
export function launchedCoin(virtualSol0: bigint, packShareBps: number): CoinState {
  return {
    inPool: false,
    virtualSol0,
    packShareBps,
    curveSold: 0n,
    solReserve: 0n,
    poolTokens: 0n,
    lpSharesTotal: 0n,
    heldForPool: 0n,
    feesToPool: false,
  };
}

/** All fees at this age, as a part of `FULL_RATE`. `null` is the creator's first purchase, which pays no launch fee. */
function feeRate(slotAge: bigint | null): bigint {
  const age = slotAge === null ? LAUNCH_FEE_SLOTS : min(slotAge, LAUNCH_FEE_SLOTS);
  return LAUNCH_FEE_START_BPS * (LAUNCH_FEE_SLOTS - age) + FEE_BPS * age;
}

interface Charged {
  /** All fees. */
  readonly total: bigint;
  /** The trade fee, without the launch fee. */
  readonly fee: bigint;
  readonly net: bigint;
}

function charge(gross: bigint, slotAge: bigint | null): Charged {
  const total = ceilDiv(gross * feeRate(slotAge), FULL_RATE);
  return { total, fee: ceilDiv(gross * FEE_BPS, BPS), net: gross - total };
}

/** The smallest amount that leaves `net` after all fees. */
const grossForNet = (net: bigint, slotAge: bigint | null): bigint =>
  ceilDiv(net * FULL_RATE, FULL_RATE - feeRate(slotAge));

const NOTHING: Charged = { total: 0n, fee: 0n, net: 0n };

/** What a purchase brings. `slotAge` is the number of slots since the launch. */
export function quoteBuy(coin: CoinState, solIn: bigint, slotAge: bigint | null): Quoted<BuyResult> {
  const launch = launchParams(coin.packShareBps);
  let curve = NOTHING;
  let curveTokens = 0n;
  /** What goes into the pool: all of it after graduation, and what is left of the purchase that empties the curve. */
  let poolGross = coin.inPool ? solIn : 0n;
  let { solReserve, poolTokens } = coin;
  let graduates = false;

  if (!coin.inPool) {
    const virtualTokens = launch.virtualTokens0 - coin.curveSold;
    const virtualSol = coin.virtualSol0 + coin.solReserve;
    const remaining = launch.curveTokens - coin.curveSold;
    curve = charge(solIn, slotAge);
    curveTokens = (virtualTokens * curve.net) / (virtualSol + curve.net);
    if (curveTokens >= remaining) {
      const gross = grossForNet(ceilDiv(virtualSol * remaining, virtualTokens - remaining), slotAge);
      graduates = true;
      curveTokens = remaining;
      curve = charge(gross, slotAge);
      poolGross = solIn - gross;
      if (poolGross > 0n && slotAge === null) return refused('DevBuyExceedsCurve');
      poolTokens = launch.poolTokens;
    }
    solReserve += curve.net;
  }

  const pool = poolGross > 0n ? charge(poolGross, slotAge) : NOTHING;
  const fromPool = poolGross > 0n ? (poolTokens * pool.net) / (solReserve + pool.net) : 0n;
  const tokensOut = curveTokens + fromPool;
  if (tokensOut === 0n) return refused('ZeroOutput');

  if (poolGross > 0n) {
    const heldFromCurve = coin.feesToPool ? curve.fee - (curve.fee * CURVE_PLATFORM_BPS) / FEE_BPS : 0n;
    const platformFee = (pool.fee * POOL_PLATFORM_BPS) / FEE_BPS;
    const providersFee = (pool.fee * POOL_LP_BPS) / FEE_BPS;
    const creatorFee = pool.fee - platformFee - providersFee;
    // Creator fees that wait enter the pool a little with every purchase.
    const enters = min(coin.heldForPool + heldFromCurve, platformFee / 2n);
    solReserve += pool.net + providersFee + (coin.feesToPool ? creatorFee : 0n) + enters;
    poolTokens -= fromPool;
  }
  const fee = curve.total + pool.total;
  return {
    ok: true,
    quote: {
      tokensOut,
      fee,
      launchFee: fee - curve.fee - pool.fee,
      after: {
        ...coin,
        inPool: coin.inPool || graduates,
        curveSold: coin.curveSold + curveTokens,
        solReserve,
        poolTokens,
      },
    },
  };
}

/** What a sale brings. */
export function quoteSell(coin: CoinState, tokensIn: bigint, slotAge: bigint): Quoted<SellResult> {
  return coin.inPool ? sellToPool(coin, tokensIn, slotAge) : sellToCurve(coin, tokensIn, slotAge);
}

function sellToCurve(coin: CoinState, tokensIn: bigint, slotAge: bigint): Quoted<SellResult> {
  if (tokensIn > coin.curveSold) return refused('InsufficientReserve');
  const virtualTokens = launchParams(coin.packShareBps).virtualTokens0 - coin.curveSold;
  const gross = ((coin.virtualSol0 + coin.solReserve) * tokensIn) / (virtualTokens + tokensIn);
  if (gross > coin.solReserve) return refused('InvariantViolated');
  const { total, fee, net: solOut } = charge(gross, slotAge);
  if (solOut === 0n) return refused('ZeroOutput');
  const after = { ...coin, curveSold: coin.curveSold - tokensIn, solReserve: coin.solReserve - gross };
  return { ok: true, quote: { solOut, fee: total, launchFee: total - fee, tokenFee: 0n, after } };
}

function sellToPool(coin: CoinState, tokensIn: bigint, slotAge: bigint): Quoted<SellResult> {
  // The part of the fee that stays in the pool is taken in tokens, before the swap.
  const tokenFeeBps = coin.feesToPool ? FEE_BPS - POOL_PLATFORM_BPS : POOL_LP_BPS;
  const tokenFee = ceilDiv(tokensIn * tokenFeeBps, BPS);
  const swapped = tokensIn - tokenFee;
  const gross = (coin.solReserve * swapped) / (coin.poolTokens + swapped);
  const fee = ceilDiv(gross * (FEE_BPS - tokenFeeBps), BPS);
  // While the launch fee runs, the rate counts for all tokens, and `gross` comes from those without their part.
  const charged = slotAge < LAUNCH_FEE_SLOTS ? BPS - tokenFeeBps : BPS;
  const total = ceilDiv(gross * (feeRate(slotAge) - tokenFeeBps * LAUNCH_FEE_SLOTS), charged * LAUNCH_FEE_SLOTS);
  const solOut = gross - total;
  if (solOut <= 0n) return refused('ZeroOutput');
  const after = {
    ...coin,
    solReserve: coin.solReserve - gross,
    poolTokens: coin.poolTokens + tokensIn,
  };
  return { ok: true, quote: { solOut, fee: total, launchFee: total - fee, tokenFee, after } };
}

/** What a deposit of SOL takes in tokens and gives in shares. The coin must be in its pool. */
export function quoteAddLiquidity(
  coin: CoinState,
  solIn: bigint,
): Quoted<{ readonly tokensIn: bigint; readonly shares: bigint }> {
  const tokensIn = ceilDiv(solIn * coin.poolTokens, coin.solReserve);
  const shares = (solIn * coin.lpSharesTotal) / coin.solReserve;
  if (shares === 0n) return refused('ZeroOutput');
  if (coin.poolTokens + tokensIn > U64_MAX || coin.lpSharesTotal + shares > U64_MAX) {
    return refused('InvariantViolated');
  }
  return { ok: true, quote: { tokensIn, shares } };
}

/** What shares are worth. The coin must be in its pool. */
export function quoteRemoveLiquidity(
  coin: CoinState,
  shares: bigint,
): Quoted<{ readonly solOut: bigint; readonly tokensOut: bigint }> {
  if (shares > coin.lpSharesTotal - LOCKED_SHARES) return refused('InvariantViolated');
  return {
    ok: true,
    quote: {
      solOut: (shares * coin.solReserve) / coin.lpSharesTotal,
      tokensOut: (shares * coin.poolTokens) / coin.lpSharesTotal,
    },
  };
}

/** How far a trade moves the price of the next token, in percent, with two decimals. */
export function priceImpactPercent(before: Priced, after: Priced): number {
  const [sol, tokens] = priceOf(before);
  const [solAfter, tokensAfter] = priceOf(after);
  const then = sol * tokensAfter;
  return Number(((solAfter * tokens - then) * BPS) / then) / 100;
}

/** The price of the next token, as SOL over tokens. */
function priceOf(coin: Priced): readonly [bigint, bigint] {
  if (coin.inPool) return [coin.solReserve, coin.poolTokens];
  const { virtualTokens0 } = launchParams(coin.packShareBps);
  return [coin.virtualSol0 + coin.solReserve, virtualTokens0 - coin.curveSold];
}

/** Lamports for one whole token. */
export function lamportsPerToken(coin: CoinState): number {
  const [sol, tokens] = priceOf(coin);
  return (Number(sol) / Number(tokens)) * 1_000_000;
}

/** How much of the SOL that empties the curve it already holds, in percent, with two decimals. */
export function curveProgressPercent(coin: CoinState): number | null {
  if (coin.inPool) return null;
  const [sol, tokens] = priceOf(coin);
  const remaining = launchParams(coin.packShareBps).curveTokens - coin.curveSold;
  const missing = ceilDiv(sol * remaining, tokens - remaining);
  return Number((coin.solReserve * BPS) / (coin.solReserve + missing)) / 100;
}
