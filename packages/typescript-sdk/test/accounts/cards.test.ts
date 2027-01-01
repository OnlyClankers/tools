import type { Address } from '@solana/kit';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEPLOYMENTS,
  MPL_CORE_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  cardSetPda,
  readCard,
  readCardCollection,
} from '@onlyclankers/sdk';
import { putCardSet } from '../support/accounts.js';
import { REAL_CARD, cardAccount } from '../support/card-account.js';
import { COLLECTION, MINT, nft, stranger, wallet } from '../support/co-signed.js';
import { FakeChain } from '../support/fake-chain.js';

const deployment = DEPLOYMENTS.mainnet;
let chain: FakeChain;
beforeEach(async () => {
  chain = new FakeChain();
  await putCardSet(chain, MINT, COLLECTION);
});
const putAsset = (data: Uint8Array, owner: Address = MPL_CORE_PROGRAM_ID): void =>
  chain.put(nft.address, { owner, data });
const read = () => readCard({ chain, deployment }, { mint: MINT, asset: nft.address });

describe('a card NFT', () => {
  it('names its holder and its collection, as Metaplex wrote them', async () => {
    const { data, owner, collection, program } = REAL_CARD;
    await putCardSet(chain, MINT, collection);
    putAsset(data, program);
    expect(await read()).toEqual({ owner, collection });
  });

  it('is refused if the coin has another collection, or none', async () => {
    putAsset(cardAccount(wallet.address, stranger.address));
    await expect(read()).rejects.toMatchObject({ code: 'AccountMismatch' });
    putAsset(cardAccount(wallet.address, COLLECTION));
    expect(await read()).toMatchObject({ owner: wallet.address });
    chain.accounts.delete((await cardSetPda(deployment, MINT)).address);
    await expect(read()).rejects.toMatchObject({ code: 'AccountMismatch' });
  });

  it("is refused if its account is not Metaplex's, and does not exist without one", async () => {
    putAsset(cardAccount(wallet.address, COLLECTION), SYSTEM_PROGRAM_ID);
    await expect(read()).rejects.toMatchObject({ code: 'AccountMismatch' });
    chain.accounts.delete(nft.address);
    await expect(read()).rejects.toMatchObject({ code: 'NotFound', details: { account: 'card' } });
  });

  const card = cardAccount(wallet.address, COLLECTION);
  it.each([
    ['one that was burned, which leaves one byte', Uint8Array.of(0)],
    ['another kind of account', card.with(0, 5)],
    ['an NFT without a collection', card.with(33, 0)],
    ['an NFT that the address of the collection may change, but that is not in it', card.with(33, 1)],
    ['an account that ends too early', card.slice(0, 65)],
  ])('is not %s', async (_what, data) => {
    putAsset(data);
    await expect(read()).rejects.toMatchObject({ code: 'AccountMismatch' });
  });
});

it('a coin has a collection of cards once the program has set one up, and only by its own record', async () => {
  const collection = () => readCardCollection({ chain, deployment }, MINT);
  expect(await collection()).toBe(COLLECTION);
  const { address } = await cardSetPda(deployment, MINT);
  const whole = chain.accounts.get(address)!;
  for (const other of [
    { ...whole, owner: SYSTEM_PROGRAM_ID },
    { ...whole, data: whole.data.map((byte, index) => (index === 0 ? byte ^ 1 : byte)) },
    { ...whole, data: whole.data.slice(0, -1) },
  ]) {
    chain.accounts.set(address, other);
    expect(await collection()).toBeNull();
  }
  chain.accounts.delete(address);
  expect(await collection()).toBeNull();
});
