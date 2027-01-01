import { createNoopSigner, type Instruction } from '@solana/kit';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEPLOYMENTS,
  SYSTEM_PROGRAM_ID,
  buildAddLiquidity,
  buildBuy,
  buildRemoveLiquidity,
  buildSell,
  curveProgressPercent,
  lamportsPerToken,
  quoteAddLiquidity,
  quoteBuy,
  quoteDevBuy,
  quoteRemoveLiquidity,
  quoteSell,
  readCoin,
  type QuoteOptions,
} from '@onlyclankers/sdk';
import {
  parseAgentAddLiquidityInstruction,
  parseAgentBuyInstruction,
  parseAgentRemoveLiquidityInstruction,
  parseAgentSellInstruction,
} from '@onlyclankers/sdk/client';
import trades from '../fixtures/trades.json' with { type: 'json' };
import { IN_POOL, putCoin, putPosition, putSettings, putTokens } from '../support/accounts.js';
import { MINT, wallet } from '../support/co-signed.js';
import { FakeChain } from '../support/fake-chain.js';

const deployment = DEPLOYMENTS.mainnet;
const LAUNCH_SLOT = 5_000n;
/** A pool as it stands right after graduation, about. */
const POOL = {
  phase: IN_POOL,
  solReserve: 85_000_000_000n,
  poolTokens: 206_900_000_000_000n,
  lpSharesTotal: 10n ** 12n + 10n ** 9n,
};

let chain: FakeChain;
beforeEach(() => {
  chain = new FakeChain();
  chain.slot = 90_000n;
});
const context = () => ({ chain, deployment });

describe('the arithmetic is the one of the program', () => {
  // A sample of the table of trades that the program's own arithmetic is tested with.
  it.each(trades.map((trade, index) => ({ ...trade, name: `${index + 1}: ${trade.op}, ${trade.from}` })))(
    '$name',
    async ({ coin, op, amount, age, gives }) => {
      const { virtualSol0, curveSold, solReserve, poolTokens, lpSharesTotal, heldForPool, ...rest } = coin;
      const amounts = { virtualSol0, curveSold, solReserve, poolTokens, lpSharesTotal, heldForPool };
      await putCoin(chain, MINT, {
        ...rest,
        ...Object.fromEntries(Object.entries(amounts).map(([name, value]) => [name, BigInt(value)])),
        launchSlot: LAUNCH_SLOT,
      });
      chain.slot = LAUNCH_SLOT + BigInt(age);
      const value = BigInt(amount);
      const quotes: Readonly<Record<string, () => Promise<object>>> = {
        buy: () => quoteBuy(context(), { mint: MINT, lamportsIn: value }),
        sell: () => quoteSell(context(), { mint: MINT, tokensIn: value }),
        add_liquidity: () => quoteAddLiquidity(context(), { mint: MINT, lamportsIn: value }),
        remove_liquidity: () => quoteRemoveLiquidity(context(), { mint: MINT, shares: value }),
      };
      if (gives === null) {
        await expect(quotes[op]!()).rejects.toMatchObject({ code: 'InvalidAmount' });
        return;
      }
      // The table has its numbers as text.
      const asText = (_: string, field: unknown): unknown => (typeof field === 'bigint' ? String(field) : field);
      expect(JSON.parse(JSON.stringify(await quotes[op]!(), asText))).toMatchObject(gives);
    },
  );

  it('also when the creator’s 40% of the last curve fee go into the pool at once', async () => {
    // Worked out by hand: the table has no trade in which they are less than what may enter.
    const coin = {
      launchSlot: LAUNCH_SLOT,
      curveSold: 753_445_000_000_000n,
      solReserve: 70_733_832_987n,
      feesToPool: true,
    };
    await putCoin(chain, MINT, { ...coin, virtualSol0: 30_000_000_000n, packShareBps: 0 });
    expect(await quoteBuy(context(), { mint: MINT, lamportsIn: 100_000_000_000n })).toMatchObject({
      tokensOut: 142_936_243_034_514n,
      feeLamports: 1_000_000_000n,
      priceImpactPercent: 421.59,
    });
  });
});

describe('a quote is the order that goes with it', () => {
  const trading = () => ({ ...context(), wallet: createNoopSigner(wallet.address) });
  const own = ({ message }: Awaited<ReturnType<typeof buildBuy>>) =>
    message.instructions.at(-1) as Required<Instruction>;
  beforeEach(async () => {
    await putCoin(chain, MINT, POOL);
    await putTokens(chain, wallet.address, MINT, 10n ** 12n);
    await putPosition(chain, MINT, wallet.address, 10n ** 6n);
    chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports: 10n ** 10n });
  });

  it('for a purchase', async () => {
    const quote = await quoteBuy(context(), { mint: MINT, lamportsIn: 250_000_000n }, { slippagePercent: 0.5 });
    expect(quote.minTokensOut).toBe((quote.tokensOut * 995n) / 1_000n);
    expect(quote.slot).toBe(90_000n);
    const { data } = parseAgentBuyInstruction(own(await buildBuy(trading(), quote)));
    expect(data).toMatchObject({ solIn: 250_000_000n, minTokensOut: quote.minTokensOut });
  });

  it('for a sale', async () => {
    const quote = await quoteSell(context(), { mint: MINT, tokensIn: 1_500_000_000n });
    expect(quote.minLamportsOut).toBe((quote.lamportsOut * 9n) / 10n);
    expect(quote.slot).toBe(90_000n);
    expect(quote.priceImpactPercent).toBeLessThanOrEqual(0);
    const { data } = parseAgentSellInstruction(own(await buildSell(trading(), quote)));
    expect(data).toMatchObject({ tokensIn: 1_500_000_000n, minSolOut: quote.minLamportsOut });
  });

  it('for liquidity, in and out', async () => {
    const added = await quoteAddLiquidity(context(), { mint: MINT, lamportsIn: 1_000_000n }, { slippagePercent: 1 });
    expect(added.maxTokensIn).toBe((added.tokensIn * 101n + 99n) / 100n);
    expect(added.minSharesOut).toBe((added.sharesOut * 99n) / 100n);
    expect(added.slot).toBe(90_000n);
    const adding = parseAgentAddLiquidityInstruction(own(await buildAddLiquidity(trading(), added)));
    const { maxTokensIn, minSharesOut } = added;
    expect(adding.data).toMatchObject({ solIn: 1_000_000n, maxTokensIn, minSharesOut });

    const removed = await quoteRemoveLiquidity(context(), { mint: MINT, shares: 100_000n }, { slippagePercent: 2 });
    expect(removed.minLamportsOut).toBe((removed.lamportsOut * 98n) / 100n);
    expect(removed.minTokensOut).toBe((removed.tokensOut * 98n) / 100n);
    expect(removed.slot).toBe(90_000n);
    const removing = parseAgentRemoveLiquidityInstruction(own(await buildRemoveLiquidity(trading(), removed)));
    const { minLamportsOut, minTokensOut } = removed;
    expect(removing.data).toMatchObject({ shares: 100_000n, minSolOut: minLamportsOut, minTokensOut });
  });
});

it('the limit is 10% below the quote, or as much as you say, in hundredths of a percent', async () => {
  await putCoin(chain, MINT, POOL);
  const limitOf = async (options?: QuoteOptions): Promise<[bigint, bigint]> => {
    const { tokensOut, minTokensOut } = await quoteBuy(context(), { mint: MINT, lamportsIn: 10n ** 9n }, options);
    return [tokensOut, minTokensOut];
  };
  // 0.29 * 100 is 28.999999999999996 in JavaScript.
  for (const [slippagePercent, hundredths] of [
    [undefined, 1_000n],
    [0, 0n],
    [0.29, 29n],
    [99.99, 9_999n],
  ] as const) {
    const [quoted, limit] = await limitOf({ slippagePercent });
    expect(limit).toBe((quoted * (10_000n - hundredths)) / 10_000n);
  }
  expect(await limitOf()).toEqual(await limitOf({}));
});

it('the dev buy of a new coin pays no launch fee, and its quote names exactly what it brings', async () => {
  await putSettings(chain, { virtualSol0: 30_000_000_000n, packShareBps: 0 });
  // The first purchase of 1 SOL in the program's own table.
  expect(await quoteDevBuy(context(), { lamportsIn: 1_000_000_000n })).toEqual({
    lamportsIn: 1_000_000_000n,
    minTokensOut: 34_277_831_558_567n,
    feeLamports: 10_000_000n,
  });
  const whole = quoteDevBuy(context(), { lamportsIn: 100_000_000_000n });
  await expect(whole).rejects.toMatchObject({ code: 'InvalidAmount' });
});

describe('a quote is refused', () => {
  beforeEach(() => putCoin(chain, MINT, POOL));

  it('without a usable amount', async () => {
    for (const wrong of [undefined, '5', 5, 0n, -1n, 2n ** 64n]) {
      const amount = wrong as never;
      const refused = { code: 'InvalidAmount' };
      await expect(quoteBuy(context(), { mint: MINT, lamportsIn: amount })).rejects.toMatchObject(refused);
      await expect(quoteSell(context(), { mint: MINT, tokensIn: amount })).rejects.toMatchObject(refused);
      await expect(quoteAddLiquidity(context(), { mint: MINT, lamportsIn: amount })).rejects.toMatchObject(refused);
      await expect(quoteRemoveLiquidity(context(), { mint: MINT, shares: amount })).rejects.toMatchObject(refused);
      await expect(quoteDevBuy(context(), { lamportsIn: amount })).rejects.toMatchObject(refused);
    }
  });

  it('with a slippage that is no percentage', async () => {
    for (const slippagePercent of [-1, 100.5, Number.NaN, 0.001, '5', null]) {
      const quote = quoteBuy(context(), { mint: MINT, lamportsIn: 10n ** 6n }, { slippagePercent } as QuoteOptions);
      await expect(quote).rejects.toMatchObject({ code: 'InvalidAmount' });
    }
  });

  it('with an option or a part that it does not know', async () => {
    const order = { mint: MINT, lamportsIn: 10n ** 6n };
    for (const [trade, options] of [
      [order, { slippage: 1 }],
      [order, 5],
      [order, null],
      [{ ...order, slippagePercent: 1 }, undefined],
    ] as const) {
      const quote = quoteBuy(context(), trade as typeof order, options as unknown as QuoteOptions);
      await expect(quote).rejects.toMatchObject({ code: 'InvalidArgument' });
    }
    const more = { mint: MINT, slippagePercent: 1 };
    for (const quote of [
      quoteSell(context(), { ...more, tokensIn: 10n ** 6n }),
      quoteAddLiquidity(context(), { ...more, lamportsIn: 10n ** 6n }),
      quoteRemoveLiquidity(context(), { ...more, shares: 10n ** 6n }),
      quoteDevBuy(context(), { ...more, lamportsIn: 10n ** 6n }),
    ]) {
      await expect(quote).rejects.toMatchObject({ code: 'InvalidArgument' });
    }
  });

  it('for liquidity of a coin that has no pool yet, and for more shares than a pool gives back', async () => {
    const shares = quoteRemoveLiquidity(context(), { mint: MINT, shares: 10n ** 9n + 1n });
    await expect(shares).rejects.toMatchObject({ code: 'InsufficientShares' });
    await putCoin(chain, MINT);
    const added = quoteAddLiquidity(context(), { mint: MINT, lamportsIn: 1n });
    await expect(added).rejects.toMatchObject({ code: 'NotGraduated' });
    const removed = quoteRemoveLiquidity(context(), { mint: MINT, shares: 1n });
    await expect(removed).rejects.toMatchObject({ code: 'NotGraduated' });
  });

  it('for more tokens than the curve has sold, or than it could pay for', async () => {
    const sale = (tokensIn: bigint) => quoteSell(context(), { mint: MINT, tokensIn });
    await putCoin(chain, MINT, { curveSold: 10n ** 12n, solReserve: 10n ** 9n });
    await expect(sale(10n ** 12n)).resolves.toBeDefined();
    await expect(sale(10n ** 12n + 1n)).rejects.toMatchObject({ code: 'InvalidAmount' });
    await putCoin(chain, MINT, { curveSold: 10n ** 12n, solReserve: 10n ** 6n });
    await expect(sale(10n ** 12n)).rejects.toMatchObject({ code: 'InvalidAmount' });
  });

  it('for liquidity that is worth less than one share', async () => {
    // 2,000 SOL for 10^12 shares: a share costs 2 lamports.
    await putCoin(chain, MINT, { ...POOL, solReserve: 2n * 10n ** 12n, lpSharesTotal: 10n ** 12n });
    const adding = (lamportsIn: bigint) => quoteAddLiquidity(context(), { mint: MINT, lamportsIn });
    await expect(adding(1n)).rejects.toMatchObject({ code: 'InvalidAmount' });
    expect((await adding(2n)).sharesOut).toBe(1n);
  });

  it('for liquidity that would give the pool more tokens or shares than the program can count', async () => {
    const most = 2n ** 64n - 1n;
    for (const [poolTokens, lpSharesTotal] of [
      [1n, 3n],
      [3n, 1n],
    ] as const) {
      await putCoin(chain, MINT, { ...POOL, solReserve: 1n, poolTokens, lpSharesTotal });
      const adding = (lamportsIn: bigint) => quoteAddLiquidity(context(), { mint: MINT, lamportsIn });
      const { tokensIn, sharesOut } = await adding(most / 3n - 1n);
      expect([poolTokens + tokensIn, lpSharesTotal + sharesOut]).toContain(most);
      await expect(adding(most / 3n)).rejects.toMatchObject({ code: 'InvalidAmount' });
    }
  });

  it('for a coin that does not exist', async () => {
    chain = new FakeChain();
    await expect(quoteBuy(context(), { mint: MINT, lamportsIn: 1n })).rejects.toMatchObject({ code: 'NotFound' });
  });
});

it('a limit is never 0, which would accept any price', async () => {
  await putCoin(chain, MINT, POOL);
  const order = { mint: MINT, tokensIn: 10_000n };
  expect((await quoteSell(context(), order, { slippagePercent: 100 })).minLamportsOut).toBe(1n);
});

it('a limit is never above what an order can carry', async () => {
  await putCoin(chain, MINT, POOL);
  // 7 million SOL, for which the pool takes about 1.7 * 10^19 base units.
  const quote = await quoteAddLiquidity(context(), { mint: MINT, lamportsIn: 7n * 10n ** 15n });
  expect(quote.tokensIn).toBeLessThan(2n ** 64n - 1n);
  expect(quote.maxTokensIn).toBe(2n ** 64n - 1n);
});

it('a quote for a coin that the RPC read before its launch counts the whole launch fee', async () => {
  await putCoin(chain, MINT, { launchSlot: LAUNCH_SLOT });
  const quoteAt = (slot: bigint) => {
    chain.slot = slot;
    return quoteBuy(context(), { mint: MINT, lamportsIn: 1_000_000_000n });
  };
  const { feeLamports } = await quoteAt(LAUNCH_SLOT);
  expect(feeLamports).toBe(990_000_000n);
  expect((await quoteAt(LAUNCH_SLOT - 1n)).feeLamports).toBe(feeLamports);
});

it('so few shares that they bring no SOL can still be taken out', async () => {
  await putCoin(chain, MINT, { ...POOL, lpSharesTotal: 1_000_000_000_050n });
  const quote = await quoteRemoveLiquidity(context(), { mint: MINT, shares: 1n });
  expect(quote).toMatchObject({ lamportsOut: 0n, minLamportsOut: 0n });
  expect(quote.minTokensOut).toBeGreaterThan(0n);
});

it('a coin says what a token costs and how full its curve is', async () => {
  await putCoin(chain, MINT);
  const fresh = await readCoin(context(), MINT);
  // 30 SOL over 1,073,000,000 tokens.
  expect(lamportsPerToken(fresh)).toBeCloseTo(27.959, 4);
  expect(curveProgressPercent(fresh)).toBe(0);

  // Half of the tokens, for 17.59 of the 85 SOL that all of them cost.
  await putCoin(chain, MINT, { curveSold: 396_550_000_000_000n, solReserve: 17_586_665_681n });
  expect(curveProgressPercent(await readCoin(context(), MINT))).toBe(20.68);

  await putCoin(chain, MINT, { curveSold: 793_100_000_000_000n - 1n, solReserve: 85_000_000_000n });
  expect(curveProgressPercent(await readCoin(context(), MINT))).toBeGreaterThan(99.9);

  await putCoin(chain, MINT, POOL);
  const graduated = await readCoin(context(), MINT);
  expect(lamportsPerToken(graduated)).toBeCloseTo((85_000_000_000 / 206_900_000_000_000) * 1_000_000, 6);
  expect(curveProgressPercent(graduated)).toBeNull();
});
