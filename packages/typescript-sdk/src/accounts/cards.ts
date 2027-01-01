import { getAddressDecoder, type Address, type ReadonlyUint8Array } from '@solana/kit';
import { MPL_CORE_PROGRAM_ID, cardSetPda } from '../addresses.js';
import type { ReadContext } from '../context.js';
import { SdkError } from '../errors.js';
import { CARD_SET_DISCRIMINATOR, getCardSetDecoder, getCardSetSize } from '../generated/onlyclankers/index.js';
import { decodeProgramAccount, readRows } from './decode.js';

const CARD_SET = {
  size: getCardSetSize(),
  discriminator: CARD_SET_DISCRIMINATOR,
  decode: getCardSetDecoder().decode,
};

const ASSET_V1 = 1;
const COLLECTION_AUTHORITY = 2;

/** The collection that holds a coin's card NFTs, or `null` if it has not been set up. */
export async function readCardCollection(context: ReadContext, mint: Address): Promise<Address | null> {
  const { deployment } = context;
  const {
    accounts: [row],
  } = await readRows(context, [(await cardSetPda(deployment, mint)).address]);
  return decodeProgramAccount(CARD_SET, deployment.programId, row)?.collection ?? null;
}

/**
 * Reads who holds a card NFT of a coin, and which collection it belongs to. Refuses an NFT that is none of this
 * coin's. A card NFT is an asset of Metaplex Core, so any wallet or explorer that knows those lists the ones that a
 * wallet holds.
 */
export async function readCard(
  context: ReadContext,
  { mint, asset }: { readonly mint: Address; readonly asset: Address },
): Promise<{ readonly owner: Address; readonly collection: Address }> {
  const collection = await readCardCollection(context, mint);
  const {
    accounts: [row = null],
  } = await readRows(context, [asset]);
  if (row === null) throw new SdkError('NotFound', `the card NFT ${asset} does not exist`, { account: 'card' });
  const card = row.owner === MPL_CORE_PROGRAM_ID ? decodeCard(row.data) : null;
  if (card === null || card.collection !== collection) {
    throw new SdkError('AccountMismatch', `${asset} is not a card NFT of the coin ${mint}`);
  }
  return card;
}

/**
 * A card NFT is a Metaplex Core asset. Its account begins with the kind of account, 1 byte, the owner, 32 bytes,
 * what may change the asset, 1 byte, and that one's address. `null` if it is no asset, or one without a collection.
 */
function decodeCard(data: ReadonlyUint8Array): { readonly owner: Address; readonly collection: Address } | null {
  if (data.length < 66 || data[0] !== ASSET_V1 || data[33] !== COLLECTION_AUTHORITY) return null;
  const addresses = getAddressDecoder();
  return { owner: addresses.decode(data, 1), collection: addresses.decode(data, 34) };
}
