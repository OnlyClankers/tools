import { createNoopSigner, isWritableRole, type Address, type Instruction } from '@solana/kit';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEPLOYMENTS, SYSTEM_PROGRAM_ID, buildClaimCreatorFees, coinPda, crewPda } from '@onlyclankers/sdk';
import { putCoin, putCrew } from '../support/accounts.js';
import { MINT, accused as second, nobody, stranger, wallet } from '../support/co-signed.js';
import { FakeChain, rent } from '../support/fake-chain.js';

const deployment = DEPLOYMENTS.mainnet;
/** What the network takes for the signature. A wallet that has no more pays no priority fee. */
const FEES = 5_000n;

let chain: FakeChain;
beforeEach(() => {
  chain = new FakeChain();
});
const hold = (lamports: bigint): void => chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports });

async function claim(): Promise<Required<Instruction>> {
  const signer = createNoopSigner(wallet.address);
  const context = { chain, deployment, wallet: signer, settings: { version: 1 } as const };
  const { message } = await buildClaimCreatorFees(context, { mint: MINT });
  return message.instructions[0] as Required<Instruction>;
}

describe('the creator', () => {
  it('is paid, whoever sends the transaction', async () => {
    hold(10n ** 9n);
    await putCoin(chain, MINT, { creator: wallet.address, creatorFees: 1n });
    const coin = (await coinPda(deployment, MINT)).address;
    // The program's own address stands for the crew that the coin doesn't have.
    const paid = async () => (await claim()).accounts.slice(0, 3).map(({ address }) => address);
    expect(await paid()).toEqual([coin, wallet.address, deployment.programId]);
    await putCoin(chain, MINT, { creator: stranger.address, creatorFees: 1n });
    expect(await paid()).toEqual([coin, stranger.address, deployment.programId]);
  });

  it('must be able to pay the fees before the payout arrives', async () => {
    await putCoin(chain, MINT, { creator: wallet.address, creatorFees: 10n ** 9n });
    hold(FEES + rent(0));
    await expect(claim()).resolves.toBeDefined();
    hold(FEES + rent(0) - 1n);
    await expect(claim()).rejects.toMatchObject({ code: 'RentFloor' });
  });
});

describe('a crew', () => {
  const members = [
    { wallet: second.address, shareBps: 5_000 },
    { wallet: nobody, shareBps: 3_000 },
    { wallet: stranger.address, shareBps: 2_000 },
  ];
  beforeEach(() => putCoin(chain, MINT, { creator: second.address, creatorFees: 10n ** 9n, crew: true }));

  it('is paid, whoever sends the transaction: its record is named, and every wallet follows in its order', async () => {
    hold(10n ** 9n);
    await putCrew(chain, MINT, members);
    const { accounts } = await claim();
    const crew = (await crewPda(deployment, MINT)).address;
    const paid = [accounts[2]!, ...accounts.slice(-3)];
    expect(paid.map(({ address }) => address)).toEqual([crew, ...members.map((member): Address => member.wallet)]);
    expect(paid.every(({ role }) => isWritableRole(role))).toBe(true);
  });

  it('is not paid if its record cannot be read', async () => {
    hold(10n ** 9n);
    await expect(claim()).rejects.toMatchObject({ code: 'NotFound' });
  });
});
