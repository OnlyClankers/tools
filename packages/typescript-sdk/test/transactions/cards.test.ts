import { createNoopSigner, type Address, type Instruction } from '@solana/kit';
import { beforeEach, expect, it } from 'vitest';
import {
  DEPLOYMENTS,
  SYSTEM_PROGRAM_ID,
  buildRedeemCard,
  cardCollectionPda,
  tokenAccountPda,
  type BuiltTransaction,
} from '@onlyclankers/sdk';
import { parsePublicRedeemCardNftInstruction } from '@onlyclankers/sdk/client';
import { putTokens } from '../support/accounts.js';
import { MINT, nft, wallet } from '../support/co-signed.js';
import { FakeChain, rent } from '../support/fake-chain.js';

const deployment = DEPLOYMENTS.mainnet;
/** What the network takes for the signature. A wallet that has no more pays no priority fee. */
const FEES = 5_000n;

let chain: FakeChain;
beforeEach(async () => {
  chain = new FakeChain();
  hold(10n ** 9n);
});
const hold = (lamports: bigint): void => chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports });

function build(holder = wallet.address): Promise<BuiltTransaction> {
  const context = { chain, deployment, wallet: createNoopSigner(holder), settings: { version: 1 } as const };
  return buildRedeemCard(context, { mint: MINT, asset: nft.address });
}
const redeem = async (holder?: Address) => (await build(holder)).message.instructions[0] as Required<Instruction>;

it('gives the card of a coin back to its collection, and the tokens to the holder', async () => {
  const { accounts } = parsePublicRedeemCardNftInstruction(await redeem());
  expect(accounts.holder.address).toBe(wallet.address);
  expect(accounts.asset.address).toBe(nft.address);
  expect(accounts.collection.address).toBe((await cardCollectionPda(deployment, MINT)).address);
  expect(accounts.holderTokenAccount.address).toBe(
    (await tokenAccountPda({ owner: wallet.address, mint: MINT })).address,
  );
});

it('pays for a token account if the holder has none', async () => {
  hold(FEES + rent(0) + rent(175) - 1n);
  await expect(redeem()).rejects.toMatchObject({ code: 'RentFloor' });
  hold(FEES + rent(0) + rent(175));
  await expect(redeem()).resolves.toBeDefined();
  // SOL that someone has sent to its address counts towards the rent.
  chain.put((await tokenAccountPda({ owner: wallet.address, mint: MINT })).address, {
    owner: SYSTEM_PROGRAM_ID,
    lamports: 1_000n,
  });
  hold(FEES + rent(0) + rent(175) - 1_000n);
  await expect(redeem()).resolves.toBeDefined();
  hold(FEES + rent(0) + rent(175) - 1_001n);
  await expect(redeem()).rejects.toMatchObject({ code: 'RentFloor' });
  await putTokens(chain, wallet.address, MINT, 0n);
  hold(FEES + rent(0));
  await expect(redeem()).resolves.toBeDefined();
});
