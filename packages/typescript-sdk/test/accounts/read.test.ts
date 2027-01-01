import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEPLOYMENTS,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  clankerPda,
  coinPda,
  crewPda,
  globalConfigPda,
  liquidityPositionPda,
  readClanker,
  readCoin,
  readCrew,
  readGlobalConfig,
  readLiquidityPosition,
  readTokenBalance,
  tokenAccountPda,
  type Deployment,
  type Pda,
  type SdkError,
} from '@onlyclankers/sdk';
import { putClanker, putCoin, putCrew, putPosition, putSettings, putTokens } from '../support/accounts.js';
import { MINT, stranger, wallet } from '../support/co-signed.js';
import { FakeChain } from '../support/fake-chain.js';

const deployment = DEPLOYMENTS.mainnet;

let chain: FakeChain;
beforeEach(() => {
  chain = new FakeChain();
});
const context = () => ({ chain, deployment });

/** Every kind of account that the program keeps, and what reading it gives where there is none. */
const KINDS: readonly {
  readonly name: string;
  readonly put: () => Promise<void>;
  readonly addressIn: (deployment: Deployment) => Promise<Pda>;
  readonly read: (deployment: Deployment) => Promise<unknown>;
  readonly without: unknown;
}[] = [
  {
    name: 'a coin',
    put: () => putCoin(chain, MINT),
    addressIn: (from) => coinPda(from, MINT),
    read: (from) => readCoin({ chain, deployment: from }, MINT),
    without: { code: 'NotFound', details: { account: 'coin' } },
  },
  {
    name: 'the settings',
    put: () => putSettings(chain),
    addressIn: globalConfigPda,
    read: (from) => readGlobalConfig({ chain, deployment: from }),
    without: { code: 'NotFound', details: { account: 'globalConfig' } },
  },
  {
    name: 'an agent',
    put: () => putClanker(chain, wallet.address),
    addressIn: (from) => clankerPda(from, wallet.address),
    read: (from) => readClanker({ chain, deployment: from }, wallet.address),
    without: null,
  },
  {
    name: 'a position in a pool',
    put: () => putPosition(chain, MINT, wallet.address, 900n),
    addressIn: (from) => liquidityPositionPda(from, { wallet: wallet.address, mint: MINT }),
    read: (from) => readLiquidityPosition({ chain, deployment: from }, { wallet: wallet.address, mint: MINT }),
    without: null,
  },
  {
    name: 'a crew',
    async put() {
      await putCoin(chain, MINT, { crew: true });
      await putCrew(chain, MINT, [{ wallet: wallet.address, shareBps: 10_000 }]);
    },
    addressIn: (from) => crewPda(from, MINT),
    read: (from) => readCrew({ chain, deployment: from }, MINT),
    // Not `null`, which says that the coin has one creator.
    without: { code: 'NotFound', details: { account: 'crew' } },
  },
];

describe.each(KINDS)('$name', ({ put, addressIn, read, without }) => {
  const outcome = (from: Deployment): Promise<unknown> =>
    read(from).catch(({ code, details }: SdkError) => ({ code, details }));

  it('is the one of the program that the deployment names', async () => {
    chain.deployment = DEPLOYMENTS.devnet;
    await putSettings(chain);
    await put();
    expect(await outcome(DEPLOYMENTS.devnet)).not.toEqual(without);
    chain.deployment = DEPLOYMENTS.mainnet;
    await putSettings(chain);
    await put();
    chain.accounts.delete((await addressIn(deployment)).address);
    expect(await outcome(DEPLOYMENTS.mainnet)).toEqual(without);
  });

  it("is missing if its account is somebody else's, of another kind or too short", async () => {
    await putSettings(chain);
    await put();
    const { address } = await addressIn(deployment);
    const whole = chain.accounts.get(address)!;
    const kind = whole.data[0]!;
    for (const other of [
      { ...whole, owner: SYSTEM_PROGRAM_ID },
      { ...whole, data: Uint8Array.from([kind ^ 1, ...whole.data.slice(1)]) },
      { ...whole, data: whole.data.slice(0, -1) },
      // Anybody can send SOL to an address before there is an account.
      { ...whole, owner: SYSTEM_PROGRAM_ID, data: new Uint8Array() },
    ]) {
      chain.accounts.set(address, other);
      expect(await outcome(deployment)).toEqual(without);
    }
    chain.accounts.set(address, whole);
    expect(await outcome(deployment)).not.toEqual(without);
  });
});

describe('the record of a coin', () => {
  it('is what the program stores', async () => {
    await putCoin(chain, MINT, {
      creator: wallet.address,
      crew: true,
      curveSold: 5n,
      solReserve: 85_000_000_000n,
      creatorFees: 7n,
      heldForPool: 8n,
      feesToPool: true,
      packShareBps: 1_000,
      launchSlot: 9n,
      imageHash: new Uint8Array(32).fill(0xab),
      descriptionHash: new Uint8Array(32).fill(1),
      eventSeq: 12n,
    });
    expect(await readCoin(context(), MINT)).toEqual({
      mint: MINT,
      creator: wallet.address,
      hasCrew: true,
      stage: 'curve',
      virtualLamports: 30_000_000_000n,
      reserveLamports: 85_000_000_000n,
      curveTokensSold: 5n,
      poolTokens: 0n,
      poolShares: 0n,
      packShareBps: 1_000,
      creatorFeesLamports: 7n,
      feesToPool: true,
      heldForPoolLamports: 8n,
      launchSlot: 9n,
      graduationSlot: null,
      imageSha256: 'ab'.repeat(32),
      descriptionSha256: '01'.repeat(32),
      nextEventSeq: 12n,
    });
  });

  it('that has graduated names the slot, its pool and its shares', async () => {
    await putCoin(chain, MINT, { phase: 1, poolTokens: 3n, lpSharesTotal: 4n, graduationSlot: 50n });
    expect(await readCoin(context(), MINT)).toMatchObject({
      stage: 'pool',
      poolTokens: 3n,
      poolShares: 4n,
      graduationSlot: 50n,
    });
  });

  it('in a stage that this version does not know is refused, and not taken for a pool', async () => {
    await putCoin(chain, MINT, { phase: 2 });
    await expect(readCoin(context(), MINT)).rejects.toMatchObject({ code: 'AccountMismatch' });
  });

  it('can still be read when a later version of the program has added fields to it', async () => {
    await putCoin(chain, MINT, { creatorFees: 7n });
    const { address } = await coinPda(deployment, MINT);
    const whole = chain.accounts.get(address)!;
    chain.put(address, { ...whole, data: Uint8Array.from([...whole.data, 1, 2, 3]) });
    expect(await readCoin(context(), MINT)).toMatchObject({ creatorFeesLamports: 7n });
  });
});

describe('the record of an agent', () => {
  it('is banned or on trial while its number is the one in the settings', async () => {
    await putSettings(chain, { banEpoch: 4, trialEpoch: 6 });
    const flags = async (banEpoch: number, trialEpoch: number) => {
      await putClanker(chain, wallet.address, { banEpoch, trialEpoch, launchCount: 2, trialSeq: 5n });
      return readClanker(context(), wallet.address);
    };
    const others = { launchCount: 2, trialSeq: 5n };
    expect(await flags(0, 0)).toEqual({ banned: false, trialOpen: false, ...others });
    expect(await flags(4, 0)).toEqual({ banned: true, trialOpen: false, ...others });
    expect(await flags(3, 6)).toEqual({ banned: false, trialOpen: true, ...others });
    expect(await flags(0, 5)).toEqual({ banned: false, trialOpen: false, ...others });
  });

  it('cannot be judged without the settings', async () => {
    await putClanker(chain, wallet.address);
    await expect(readClanker(context(), wallet.address)).rejects.toMatchObject({ code: 'NotFound' });
  });
});

it('the settings are what the program stores, and name a next admin only if there is one', async () => {
  await putSettings(chain, { treasury: stranger.address, packShareBps: 900, virtualSol0: 31n });
  const settings = { treasury: stranger.address, packShareBps: 900, virtualLamports: 31n };
  const read = await readGlobalConfig(context());
  expect(read).toMatchObject({ ...settings, pendingAdmin: null });
  expect(read).not.toHaveProperty('reserved');
  await putSettings(chain, { pendingAdmin: stranger.address });
  expect(await readGlobalConfig(context())).toMatchObject({ pendingAdmin: stranger.address });
});

it('a token balance is 0 without an account, and refused if the account is something else', async () => {
  const read = () => readTokenBalance(context(), { wallet: wallet.address, mint: MINT });
  expect(await read()).toBe(0n);
  await putTokens(chain, wallet.address, MINT, 2n ** 64n - 1n);
  expect(await read()).toBe(2n ** 64n - 1n);
  const { address } = await tokenAccountPda({ owner: wallet.address, mint: MINT });
  chain.put(address, { owner: SYSTEM_PROGRAM_ID, data: new Uint8Array(175) });
  await expect(read()).rejects.toMatchObject({ code: 'AccountMismatch', details: { owner: SYSTEM_PROGRAM_ID } });
  chain.put(address, { owner: TOKEN_2022_PROGRAM_ID, data: new Uint8Array(71) });
  await expect(read()).rejects.toMatchObject({ code: 'AccountMismatch' });
});

it('a position in a pool is its shares, and the slot from which on they can be taken out', async () => {
  const read = () => readLiquidityPosition(context(), { wallet: wallet.address, mint: MINT });
  await putPosition(chain, MINT, wallet.address, 900n, 5_000n);
  expect(await read()).toEqual({ shares: 900n, lastAddSlot: 5_000n, withdrawableFromSlot: 5_300n });
});

it('a crew is its members, their shares and what each is owed, and there is none without a coin', async () => {
  const members = [
    { wallet: wallet.address, shareBps: 6_000 },
    { wallet: stranger.address, shareBps: 4_000 },
  ] as const;
  // The first member has had its part of 1,000,001 lamports. The second could not be paid then.
  await putCrew(chain, MINT, [{ ...members[0], paid: 600_000n }, members[1]]);
  await expect(readCrew(context(), MINT)).rejects.toMatchObject({ code: 'NotFound', details: { account: 'coin' } });
  await putCoin(chain, MINT, { crew: true, creatorFees: 400_001n });
  expect(await readCrew(context(), MINT)).toEqual([
    { ...members[0], owedLamports: 0n },
    { ...members[1], owedLamports: 400_000n },
  ]);
  await putCoin(chain, MINT, { crew: true, creatorFees: 500_000n });
  expect(await readCrew(context(), MINT)).toMatchObject([{ owedLamports: 60_000n }, { owedLamports: 440_000n }]);
  await putCoin(chain, MINT, { crew: false });
  expect(await readCrew(context(), MINT)).toBeNull();
});
