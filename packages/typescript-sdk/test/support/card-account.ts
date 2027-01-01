import { address, getAddressEncoder, getBase16Encoder, type Address } from '@solana/kit';
import fixture from '../fixtures/mpl-core.json' with { type: 'json' };

const { account_hex, owner, update_authority } = fixture.sample_asset;

/** The account of a card NFT that Metaplex's own program wrote. */
export const REAL_CARD = {
  data: Uint8Array.from(getBase16Encoder().encode(account_hex)),
  owner: address(owner),
  collection: address(update_authority),
  /** The address at which Metaplex's program runs on mainnet and devnet. */
  program: address(fixture.meta.mpl_core_program),
};

/** The same account with another owner and another collection. */
export function cardAccount(owner: Address, collection: Address): Uint8Array {
  const data = REAL_CARD.data.slice();
  data.set(getAddressEncoder().encode(owner), 1);
  data.set(getAddressEncoder().encode(collection), 34);
  return data;
}
