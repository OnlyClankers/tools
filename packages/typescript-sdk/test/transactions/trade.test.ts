import { AccountRole, createNoopSigner, isWritableRole, type Address, type Instruction } from '@solana/kit';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEPLOYMENTS,
  SYSTEM_PROGRAM_ID,
  buildBuy,
  buildSell,
  clankerPda,
  coinPda,
  packVaultPda,
  tokenAccountPda,
  type BuiltTransaction,
  type Deployment,
} from '@onlyclankers/sdk';
import {
  getAgentBuyInstructionDataDecoder,
  getAgentSellInstructionDataDecoder,
  parseAgentBuyInstruction,
  parseAgentSellInstruction,
} from '@onlyclankers/sdk/client';
import { IN_POOL, ON_CURVE, putClanker, putCoin, putTokens } from '../support/accounts.js';
import { MINT, wallet } from '../support/co-signed.js';
import { FakeChain, rent } from '../support/fake-chain.js';

const deployment = DEPLOYMENTS.mainnet;
const { programId, hookProgramId } = deployment;

let chain: FakeChain;
beforeEach(() => {
  chain = new FakeChain();
  chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports: 10n ** 10n });
});

const context = (at: Deployment = deployment) => ({ chain, deployment: at, wallet: createNoopSigner(wallet.address) });
const BUY = { mint: MINT, lamportsIn: 1_000_000n, minTokensOut: 34_000_000n };
const SELL = { mint: MINT, tokensIn: 5_000_000n, minLamportsOut: 140_000n };
/** The program's own instruction, which is the last one. */
const own = ({ message }: BuiltTransaction) => message.instructions.at(-1) as Required<Instruction>;
const named = (accounts: Readonly<Record<string, { readonly address: Address } | undefined>>) =>
  Object.fromEntries(Object.entries(accounts).map(([name, meta]) => [name, meta?.address]));

describe.each([
  ['on the curve', ON_CURVE],
  ['in the pool', IN_POOL],
])('%s', (_, phase) => {
  beforeEach(async () => {
    await putCoin(chain, MINT, { phase });
    await putClanker(chain, wallet.address);
  });

  it('a purchase carries your amount and your limit', async () => {
    const instruction = own(await buildBuy(context(), BUY));
    expect(instruction.programAddress).toBe(programId);
    const { solIn, minTokensOut } = getAgentBuyInstructionDataDecoder().decode(instruction.data);
    expect({ solIn, minTokensOut }).toEqual({ solIn: BUY.lamportsIn, minTokensOut: BUY.minTokensOut });
  });

  it('a sale carries your amount and your limit', async () => {
    await putTokens(chain, wallet.address, MINT, SELL.tokensIn);
    const instruction = own(await buildSell(context(), SELL));
    const { tokensIn, minSolOut } = getAgentSellInstructionDataDecoder().decode(instruction.data);
    expect({ tokensIn, minSolOut }).toEqual({ tokensIn: SELL.tokensIn, minSolOut: SELL.minLamportsOut });
  });

  it('a trade names the accounts of the coin and the wallet', async () => {
    await putTokens(chain, wallet.address, MINT, SELL.tokensIn);
    const coin = (await coinPda(deployment, MINT)).address;
    const expected = {
      agent: wallet.address,
      mint: MINT,
      coin,
      coinTokenAccount: (await tokenAccountPda({ owner: coin, mint: MINT })).address,
      agentTokenAccount: (await tokenAccountPda({ owner: wallet.address, mint: MINT })).address,
      hookProgram: hookProgramId,
    };
    const bought = parseAgentBuyInstruction(own(await buildBuy(context(), BUY)));
    const sold = parseAgentSellInstruction(own(await buildSell(context(), SELL)));
    // Also in the pool: the coin can graduate before the trade lands, or have done so just before.
    const clanker = (await clankerPda(deployment, wallet.address)).address;
    expect(named(bought.accounts)).toMatchObject({ ...expected, clanker });
    expect(named(sold.accounts)).toMatchObject(expected);
  });
});

describe('a purchase', () => {
  it('may graduate the coin, so it writes to the mint and to the pack vault', async () => {
    await putCoin(chain, MINT, { packShareBps: 1_000 });
    const written = own(await buildBuy(context(), BUY))
      .accounts.filter(({ role }) => isWritableRole(role))
      .map(({ address }) => address);
    expect(written).toEqual(expect.arrayContaining([MINT, (await packVaultPda(deployment, MINT)).address]));
  });

  it('goes on if a stranger has sent SOL to the address of the token account', async () => {
    await putCoin(chain, MINT);
    chain.put((await tokenAccountPda({ owner: wallet.address, mint: MINT })).address, {
      owner: SYSTEM_PROGRAM_ID,
      lamports: rent(0),
    });
    await expect(buildBuy(context(), BUY)).resolves.toBeDefined();
  });

  it('pays the rent of a new token account, less what is there already', async () => {
    await putCoin(chain, MINT);
    const costs = async (lamports: bigint): Promise<void> => {
      chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports: BUY.lamportsIn + 5_000n + rent(0) + lamports });
      await expect(buildBuy(context(), BUY)).resolves.toBeDefined();
      chain.put(wallet.address, {
        owner: SYSTEM_PROGRAM_ID,
        lamports: BUY.lamportsIn + 5_000n + rent(0) + lamports - 1n,
      });
      await expect(buildBuy(context(), BUY)).rejects.toMatchObject({ code: 'RentFloor' });
    };
    await costs(rent(175));
    const account = (await tokenAccountPda({ owner: wallet.address, mint: MINT })).address;
    chain.put(account, { owner: SYSTEM_PROGRAM_ID, lamports: 1_000n });
    await costs(rent(175) - 1_000n);
    chain.put(account, { owner: SYSTEM_PROGRAM_ID, lamports: rent(175) * 2n });
    await costs(0n);
    await putTokens(chain, wallet.address, MINT, 0n);
    await costs(0n);
  });
});

it('a trade without a usable amount or limit is refused, and does not go out with 0', async () => {
  await putCoin(chain, MINT);
  await putTokens(chain, wallet.address, MINT, SELL.tokensIn);
  const refused = { code: 'InvalidAmount' };
  // TypeScript refuses these. JavaScript lets them through.
  for (const wrong of [undefined, null, false, '', '5', 1, 0.5, Number.NaN, -1n, 2n ** 64n]) {
    const amount = wrong as never;
    await expect(buildBuy(context(), { ...BUY, minTokensOut: amount })).rejects.toMatchObject(refused);
    await expect(buildBuy(context(), { ...BUY, lamportsIn: amount })).rejects.toMatchObject(refused);
    await expect(buildSell(context(), { ...SELL, minLamportsOut: amount })).rejects.toMatchObject(refused);
    await expect(buildSell(context(), { ...SELL, tokensIn: amount })).rejects.toMatchObject(refused);
  }
  // The error names the field.
  const named = (name: string) => ({ ...refused, details: { name } });
  await expect(buildBuy(context(), { ...BUY, lamportsIn: 0n })).rejects.toMatchObject(named('lamportsIn'));
  await expect(buildBuy(context(), { ...BUY, lamportsIn: 1 as never })).rejects.toMatchObject(named('lamportsIn'));
  await expect(buildSell(context(), { ...SELL, tokensIn: 0n })).rejects.toMatchObject(named('tokensIn'));
  await expect(buildSell(context(), { ...SELL, tokensIn: 1n })).resolves.toBeDefined();
  await expect(buildSell(context(), { ...SELL, minLamportsOut: 2n ** 64n - 1n })).resolves.toBeDefined();
  // Whoever writes 0 themselves accepts any price.
  await expect(buildSell(context(), { ...SELL, minLamportsOut: 0n })).resolves.toBeDefined();
});

it('a trade of an unknown coin is refused', async () => {
  await expect(buildBuy(context(), BUY)).rejects.toMatchObject({ code: 'NotFound' });
});

it('every address follows the programs of the deployment', async () => {
  const devnet = DEPLOYMENTS.devnet;
  const coin = (await coinPda(devnet, MINT)).address;
  await putCoin(chain, MINT);
  chain.put(coin, { ...chain.accounts.get((await coinPda(deployment, MINT)).address)!, owner: devnet.programId });
  const instruction = own(await buildBuy(context(devnet), BUY));
  expect(instruction.programAddress).toBe(devnet.programId);
  const addresses = instruction.accounts.map(({ address }) => address);
  expect(addresses).toEqual(expect.arrayContaining([coin, devnet.programId, devnet.hookProgramId]));
  expect(addresses).not.toContain(programId);
  expect(addresses).not.toContain(hookProgramId);
  expect(instruction.accounts.some(({ role }) => role === AccountRole.WRITABLE_SIGNER)).toBe(true);
});

it('a sale needs no more SOL than the fee for its signature', async () => {
  await putCoin(chain, MINT);
  await putTokens(chain, wallet.address, MINT, SELL.tokensIn);
  chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports: rent(0) + 5_000n });
  await expect(buildSell(context(), SELL)).resolves.toBeDefined();
  chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports: rent(0) + 4_999n });
  await expect(buildSell(context(), SELL)).rejects.toMatchObject({ code: 'RentFloor' });
});
