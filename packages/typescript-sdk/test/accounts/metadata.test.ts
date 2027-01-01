import { address, getBase16Encoder } from '@solana/kit';
import { beforeEach, expect, it } from 'vitest';
import {
  DEPLOYMENTS,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  readCoinMetadata,
  type CoinMetadata,
} from '@onlyclankers/sdk';
import fixture from '../fixtures/mint.json' with { type: 'json' };
import { putCoin } from '../support/accounts.js';
import { stranger } from '../support/co-signed.js';
import { FakeChain } from '../support/fake-chain.js';

const mint = address(fixture.mint);
const MINTS = fixture.coins.map(({ account_hex, name, ticker }) => ({
  data: Uint8Array.from(getBase16Encoder().encode(account_hex)),
  metadata: { name, ticker, uri: fixture.uri },
}));
const [{ data: whole }] = MINTS as [(typeof MINTS)[number]];

let chain: FakeChain;
beforeEach(async () => {
  chain = new FakeChain();
  await putCoin(chain, mint);
});
const putMint = (data: Uint8Array, owner = TOKEN_2022_PROGRAM_ID): void => chain.put(mint, { owner, data });
const read = (): Promise<CoinMetadata> => readCoinMetadata({ chain, deployment: DEPLOYMENTS.mainnet }, mint);

it('reads what a coin is called from its mint, every character as it is on chain', async () => {
  for (const { data, metadata } of MINTS) {
    putMint(data);
    expect(await read()).toEqual(metadata);
  }
});

it('reads no name of a mint that is no coin, which anyone can make', async () => {
  chain = new FakeChain();
  putMint(whole);
  await expect(read()).rejects.toMatchObject({ code: 'NotFound', details: { account: 'coin' } });
});

/** Where the metadata begins: its kind, its length, who may change it, and the mint that it is about. */
const METADATA_AT = 302;
it.each<[string, Uint8Array, typeof SYSTEM_PROGRAM_ID?]>([
  ["is not the token program's", whole, SYSTEM_PROGRAM_ID],
  ['has no extensions', whole.slice(0, 82)],
  ['ends before its metadata', whole.slice(0, METADATA_AT)],
  ['ends inside its metadata', whole.slice(0, -1)],
  ['ends inside the length of an extension', whole.slice(0, METADATA_AT + 3)],
  ['ends behind the length of an extension', whole.slice(0, METADATA_AT + 4)],
  [
    'has metadata that ends before its texts',
    whole
      .slice(0, METADATA_AT + 4 + 40)
      .with(METADATA_AT + 2, 40)
      .with(METADATA_AT + 3, 0),
  ],
  ['has its texts behind the end of its metadata', whole.with(METADATA_AT + 2, 64).with(METADATA_AT + 3, 0)],
  ['has a name that is longer than its metadata', whole.with(METADATA_AT + 4 + 64 + 1, 1)],
])('refuses a mint that %s', async (_, data, owner) => {
  putMint(data, owner);
  await expect(read()).rejects.toMatchObject({ code: 'AccountMismatch' });
});

it('refuses a coin whose mint is missing', async () => {
  chain.put(stranger.address, { owner: TOKEN_2022_PROGRAM_ID, data: whole });
  await expect(read()).rejects.toMatchObject({ code: 'AccountMismatch' });
});
