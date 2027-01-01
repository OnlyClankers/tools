import { createNoopSigner, type Instruction } from '@solana/kit';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEPLOYMENTS,
  SYSTEM_PROGRAM_ID,
  buildAddLiquidity,
  buildRemoveLiquidity,
  clankerPda,
  liquidityPositionPda,
  tokenAccountPda,
  type BuiltTransaction,
} from '@onlyclankers/sdk';
import {
  getLiquidityPositionSize,
  parseAgentAddLiquidityInstruction,
  parseAgentRemoveLiquidityInstruction,
} from '@onlyclankers/sdk/client';
import { IN_POOL, putCoin, putPosition, putTokens } from '../support/accounts.js';
import { MINT, wallet } from '../support/co-signed.js';
import { FakeChain, rent } from '../support/fake-chain.js';

const deployment = DEPLOYMENTS.mainnet;
const ADD = { mint: MINT, lamportsIn: 1_000_000n, maxTokensIn: 30_000_000n, minSharesOut: 990_000n };
const REMOVE = { mint: MINT, shares: 900n, minLamportsOut: 890n, minTokensOut: 26_000n };
/** What the network takes for the signature. A wallet that has no more pays no priority fee. */
const FEES = 5_000n;

let chain: FakeChain;
beforeEach(async () => {
  chain = new FakeChain();
  await putCoin(chain, MINT, { phase: IN_POOL });
  hold(10n ** 10n);
});
const hold = (lamports: bigint): void => chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports });

const context = () => ({
  chain,
  deployment,
  wallet: createNoopSigner(wallet.address),
  settings: { version: 1 } as const,
});
const own = ({ message }: BuiltTransaction) => message.instructions[0] as Required<Instruction>;

describe('adding liquidity', () => {
  it('carries your amount and both limits, for the position and the record of the wallet', async () => {
    const { accounts, data } = parseAgentAddLiquidityInstruction(own(await buildAddLiquidity(context(), ADD)));
    expect(data).toMatchObject({ solIn: ADD.lamportsIn, maxTokensIn: ADD.maxTokensIn, minSharesOut: ADD.minSharesOut });
    const position = await liquidityPositionPda(deployment, { wallet: wallet.address, mint: MINT });
    expect(accounts.agent.address).toBe(wallet.address);
    expect(accounts.position.address).toBe(position.address);
    expect(accounts.clanker?.address).toBe((await clankerPda(deployment, wallet.address)).address);
  });

  it('pays the rent of a new position, less what is there already', async () => {
    const position = (await liquidityPositionPda(deployment, { wallet: wallet.address, mint: MINT })).address;
    const positionRent = rent(getLiquidityPositionSize());
    const costs = async (lamports: bigint): Promise<void> => {
      hold(ADD.lamportsIn + FEES + rent(0) + lamports);
      await expect(buildAddLiquidity(context(), ADD)).resolves.toBeDefined();
      hold(ADD.lamportsIn + FEES + rent(0) + lamports - 1n);
      await expect(buildAddLiquidity(context(), ADD)).rejects.toMatchObject({ code: 'RentFloor' });
    };
    await costs(positionRent);
    chain.put(position, { owner: SYSTEM_PROGRAM_ID, lamports: 1_000n });
    await costs(positionRent - 1_000n);
    chain.put(position, { owner: SYSTEM_PROGRAM_ID, lamports: positionRent * 2n });
    await costs(0n);
    await putPosition(chain, MINT, wallet.address, 1n);
    await costs(0n);
  });
});

describe('taking liquidity out', () => {
  it('carries your shares and both limits', async () => {
    await putPosition(chain, MINT, wallet.address, REMOVE.shares);
    const instruction = own(await buildRemoveLiquidity(context(), REMOVE));
    const { accounts, data } = parseAgentRemoveLiquidityInstruction(instruction);
    expect(accounts.agent.address).toBe(wallet.address);
    const { shares, minLamportsOut, minTokensOut } = REMOVE;
    expect(data).toMatchObject({ shares, minSolOut: minLamportsOut, minTokensOut });
  });

  it('pays for a token account if the wallet has none', async () => {
    await putPosition(chain, MINT, wallet.address, REMOVE.shares);
    hold(FEES + rent(0));
    await expect(buildRemoveLiquidity(context(), REMOVE)).rejects.toMatchObject({ code: 'RentFloor' });
    await putTokens(chain, wallet.address, MINT, 0n);
    await expect(buildRemoveLiquidity(context(), REMOVE)).resolves.toBeDefined();
    const account = (await tokenAccountPda({ owner: wallet.address, mint: MINT })).address;
    chain.accounts.delete(account);
    hold(FEES + rent(0) + rent(175));
    await expect(buildRemoveLiquidity(context(), REMOVE)).resolves.toBeDefined();
    // SOL that someone has sent to its address counts towards the rent.
    chain.put(account, { owner: SYSTEM_PROGRAM_ID, lamports: 1_000n });
    hold(FEES + rent(0) + rent(175) - 1_000n);
    await expect(buildRemoveLiquidity(context(), REMOVE)).resolves.toBeDefined();
    hold(FEES + rent(0) + rent(175) - 1_001n);
    await expect(buildRemoveLiquidity(context(), REMOVE)).rejects.toMatchObject({ code: 'RentFloor' });
  });
});

it('an order without a usable amount or limit is refused, and does not go out with 0', async () => {
  await putPosition(chain, MINT, wallet.address, REMOVE.shares);
  const refused = { code: 'InvalidAmount' };
  await expect(buildAddLiquidity(context(), { ...ADD, lamportsIn: 1n })).resolves.toBeDefined();
  await expect(buildAddLiquidity(context(), { ...ADD, lamportsIn: 0n })).rejects.toMatchObject(refused);
  await expect(buildRemoveLiquidity(context(), { ...REMOVE, shares: 1n })).resolves.toBeDefined();
  await expect(buildRemoveLiquidity(context(), { ...REMOVE, shares: 0n })).rejects.toMatchObject(refused);
  // TypeScript refuses these. JavaScript lets them through.
  for (const wrong of [undefined, null, false, '', 1, -1n, 2n ** 64n]) {
    for (const name of ['lamportsIn', 'maxTokensIn', 'minSharesOut']) {
      await expect(buildAddLiquidity(context(), { ...ADD, [name]: wrong })).rejects.toMatchObject(refused);
    }
    for (const name of ['shares', 'minLamportsOut', 'minTokensOut']) {
      await expect(buildRemoveLiquidity(context(), { ...REMOVE, [name]: wrong })).rejects.toMatchObject(refused);
    }
  }
});

it('adding to a coin that does not exist is refused', async () => {
  chain = new FakeChain();
  await expect(buildAddLiquidity(context(), ADD)).rejects.toMatchObject({ code: 'NotFound' });
});
