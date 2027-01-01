import {
  AccountRole,
  address,
  blockhash,
  createNoopSigner,
  getBase58Decoder,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageComputeUnitPrice,
  getTransactionMessageLoadedAccountsDataSizeLimit,
  getTransactionMessagePriorityFeeLamports,
  type Address,
  type Instruction,
} from '@solana/kit';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
  DEPLOYMENTS,
  SYSTEM_PROGRAM_ID,
  buildBuy,
  buildTransaction,
  type BuiltTransaction,
  type TransactionLimits,
  type TransactionSettings,
} from '@onlyclankers/sdk';
import { putCoin } from '../support/accounts.js';
import { MINT, stranger, wallet } from '../support/co-signed.js';
import { FakeChain, rent } from '../support/fake-chain.js';

const instruction: Instruction = {
  programAddress: address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
  accounts: [
    { address: stranger.address, role: AccountRole.WRITABLE },
    { address: MINT, role: AccountRole.READONLY },
  ],
  data: Uint8Array.of(1, 2, 3),
};

let chain: FakeChain;
beforeEach(() => {
  chain = new FakeChain();
});

const context = (settings: Partial<TransactionSettings> = {}) => ({
  chain,
  deployment: DEPLOYMENTS.mainnet,
  wallet: createNoopSigner(wallet.address),
  settings,
});
const build = (settings?: Partial<TransactionSettings>, limits?: TransactionLimits): Promise<BuiltTransaction> =>
  buildTransaction(context(settings), [instruction], limits);

describe('the compute unit limit', () => {
  it('is 200,000 for each instruction and 1,400,000 at most, in both versions', async () => {
    for (const version of [0, 1] as const) {
      for (const [count, limit] of [
        [1, 200_000],
        [7, 1_400_000],
        [8, 1_400_000],
      ] as const) {
        const { message, computeUnitLimit } = await buildTransaction(
          context({ version }),
          Array.from({ length: count }, () => instruction),
        );
        expect(computeUnitLimit).toBe(limit);
        expect(getTransactionMessageComputeUnitLimit(message)).toBe(limit);
      }
    }
  });

  it('is the one that you name, if the network takes it', async () => {
    for (const computeUnitLimit of [1, 75_002, 1_400_000]) {
      const { message } = await build({}, { computeUnitLimit });
      expect(getTransactionMessageComputeUnitLimit(message)).toBe(computeUnitLimit);
    }
    for (const computeUnitLimit of [0, 0.5, 1_400_001, Number.NaN, '5' as never]) {
      await expect(build({}, { computeUnitLimit })).rejects.toMatchObject({ code: 'InvalidArgument' });
    }
    await expect(build({}, { computeUnits: 5 } as object)).rejects.toMatchObject({ code: 'InvalidArgument' });
  });
});

describe('the priority fee', () => {
  const market = (...fees: readonly bigint[]) => {
    const asked: (readonly Address[])[] = [];
    chain.recentPrioritizationFees = async (accounts) => {
      asked.push(accounts);
      return fees;
    };
    return asked;
  };

  it('is the least that you set, on a calm network or one that does not say what others pay', async () => {
    expect((await build({ version: 1 })).priorityFeeLamports).toBe(5_000n);
    chain.recentPrioritizationFees = () => Promise.reject(new Error('the RPC is busy'));
    expect((await build({ version: 1 })).priorityFeeLamports).toBe(5_000n);
  });

  it('is what three quarters of the others did not exceed on the accounts that are written to', async () => {
    const asked = market(900_000n, 400_000n, 100_000n, 200_000n);
    // 75,000 units at 400,000 millionths of a lamport.
    expect((await build({}, { computeUnitLimit: 75_000 })).priorityFeeLamports).toBe(30_000n);
    expect(asked).toEqual([[stranger.address]]);
  });

  it('never goes above your maximum, which is 0.005 SOL if you set none', async () => {
    market(10n ** 12n);
    expect((await build({ version: 1 })).priorityFeeLamports).toBe(5_000_000n);
    expect((await build({ version: 1, maxPriorityFeeLamports: 40_000n })).priorityFeeLamports).toBe(40_000n);
  });

  it('is yours without waiting for what others pay, if your least and your most are the same', async () => {
    chain.recentPrioritizationFees = () => new Promise(() => undefined);
    const settings = { minPriorityFeeLamports: 40_000n, maxPriorityFeeLamports: 40_000n };
    expect((await build(settings)).priorityFeeLamports).toBe(40_000n);
  });

  it('is at most 0.05 SOL, however much more you allow or ask for', async () => {
    market(10n ** 12n);
    for (const version of [0, 1] as const) {
      for (const minPriorityFeeLamports of [0n, 100_000_000n]) {
        const settings = { version, minPriorityFeeLamports, maxPriorityFeeLamports: 100_000_000n };
        expect((await build(settings)).priorityFeeLamports).toBe(50_000_000n);
      }
    }
  });

  it('stands in the transaction itself in version 1', async () => {
    // No whole price for each of so many units comes to this fee.
    const settings = { version: 1, minPriorityFeeLamports: 6_791n } as const;
    const { message, priorityFeeLamports } = await build(settings, { computeUnitLimit: 1_400_000 });
    if (message.version !== 1) throw new Error('not version 1');
    expect(getTransactionMessagePriorityFeeLamports(message)).toBe(6_791n);
    expect(priorityFeeLamports).toBe(6_791n);
  });

  it('is a price for each unit in version 0, which comes to what you set, or to one lamport less', async () => {
    for (const computeUnitLimit of [75_000, 1_400_000]) {
      for (const lamports of [0n, 1n, 4_999n, 5_001n, 777_777n]) {
        const settings = { minPriorityFeeLamports: lamports };
        const { message, priorityFeeLamports } = await build(settings, { computeUnitLimit });
        if (message.version !== 0) throw new Error('not version 0');
        const price = getTransactionMessageComputeUnitPrice(message) ?? 0n;
        const paid = (price * BigInt(computeUnitLimit) + 999_999n) / 1_000_000n;
        expect(priorityFeeLamports).toBe(paid);
        expect([0n, 1n]).toContain(lamports - paid);
      }
    }
  });
});

it('may load as much account data as the network lets it, which version 1 has to name', async () => {
  const { message } = await build({ version: 1 });
  expect(getTransactionMessageLoadedAccountsDataSizeLimit(message)).toBe(64 * 1_024 * 1_024);
});

describe('a wallet with too little for the whole priority fee', () => {
  const order = { mint: MINT, lamportsIn: 1_000_000n, minTokensOut: 1n };
  /** The order without a priority fee, and the least that an account must hold. */
  const spend = order.lamportsIn + rent(175) + 5_000n;
  const needed = spend + rent(0);
  const hold = (lamports: bigint): void => chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports });
  beforeEach(() => putCoin(chain, MINT));

  it('pays what it can, down to nothing, whatever you set and whatever others pay', async () => {
    chain.recentPrioritizationFees = async () => [10n ** 12n];
    for (const version of [0, 1] as const) {
      for (const settings of [{ version }, { version, minPriorityFeeLamports: 1_000_000n }]) {
        for (const left of [0n, 1_234n, 4_999n]) {
          hold(needed + left);
          const { priorityFeeLamports, maxSpendLamports } = await buildBuy(context(settings), order);
          // Version 0 can come out a lamport lower.
          expect([left, version === 0 ? left - 1n : left]).toContain(priorityFeeLamports);
          expect(maxSpendLamports).toBe(spend + priorityFeeLamports);
        }
      }
    }
  });

  it('is refused if it would keep less than an account must hold even without one, to the lamport', async () => {
    hold(needed - 1n);
    await expect(buildBuy(context(), order)).rejects.toMatchObject({
      code: 'RentFloor',
      details: {
        balanceLamports: String(needed - 1n),
        spendLamports: String(spend),
        minimumLamports: String(rent(0)),
      },
    });
  });
});

it('says how much an order can take from the wallet, fees and rent included', async () => {
  chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports: 10n ** 10n });
  await putCoin(chain, MINT);
  const order = { mint: MINT, lamportsIn: 1_000_000n, minTokensOut: 1n };
  const { maxSpendLamports } = await buildBuy(context({ version: 1 }), order);
  expect(maxSpendLamports).toBe(1_000_000n + rent(175) + 10_000n);
});

it('takes its blockhash last, because it is good for about half a minute only', async () => {
  let asked = 0;
  const newest = () => blockhash(getBase58Decoder().decode(new Uint8Array(32).fill(asked)));
  chain.recentPrioritizationFees = async () => (asked++, []);
  chain.latestBlockhash = async () => ({ blockhash: newest(), lastValidBlockHeight: 1_000n, slot: 1_000n });
  const { message } = await build();
  expect(asked).toBe(1);
  expect(message.lifetimeConstraint.blockhash).toBe(newest());
});

it('can be stopped at every question to the chain', async () => {
  const questions = [
    'readAccounts',
    'rentExemptionLamports',
    'balance',
    'recentPrioritizationFees',
    'latestBlockhash',
  ] as const;
  for (const question of questions) {
    chain = new FakeChain();
    chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports: 10n ** 10n });
    await putCoin(chain, MINT);
    const stop = new AbortController();
    chain[question] = () => {
      stop.abort(new Error('enough'));
      return new Promise<never>(() => undefined);
    };
    const order = { mint: MINT, lamportsIn: 1n, minTokensOut: 1n };
    await expect(buildBuy({ ...context(), signal: stop.signal }, order), question).rejects.toThrow('enough');
  }
});

it('needs an instruction, or it would only cost its fee', async () => {
  await expect(buildTransaction(context(), [], { computeUnitLimit: 1_000 })).rejects.toMatchObject({
    code: 'InvalidArgument',
  });
});

describe('settings', () => {
  it('that are undefined are the defaults', async () => {
    const parts = ({ message, ...rest }: BuiltTransaction) => ({ ...rest, ...message, feePayer: null });
    const defaults = parts(await build(DEFAULT_SETTINGS));
    expect(defaults.version).toBe(0);
    expect(parts(await build({ version: undefined, minPriorityFeeLamports: undefined }))).toEqual(defaults);
    const without = { ...context(), settings: undefined };
    expect(parts(await buildTransaction(without, [instruction]))).toEqual(defaults);
  });

  it('with only a lower maximum pay at most that', async () => {
    expect((await build({ version: 1, maxPriorityFeeLamports: 1_000n })).priorityFeeLamports).toBe(1_000n);
  });

  it('refuse a name that they do not know', async () => {
    const misspelled = build({ maxPriorityFee: 1_000n } as object);
    await expect(misspelled).rejects.toMatchObject({ code: 'InvalidArgument', details: { name: 'maxPriorityFee' } });
  });

  it.each([
    ['version', 2],
    ['minPriorityFeeLamports', 5_000],
    ['minPriorityFeeLamports', 6_000_000n],
    ['maxPriorityFeeLamports', -1n],
    ['maxPriorityFeeLamports', 2n ** 64n],
  ])('refuse %s: %s', async (setting, value) => {
    await expect(build({ [setting]: value })).rejects.toMatchObject({ code: 'ConfigError', details: { setting } });
  });
});
