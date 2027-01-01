import { createNoopSigner, type Address, type Instruction } from '@solana/kit';
import { cardCollectionPda, packClaimBitsetPda } from '../addresses.js';
import { readCardCollection } from '../accounts/cards.js';
import {
  PUBLIC_INIT_CARD_SET_DISCRIMINATOR,
  VENUE_CLAIM_CARD_NFT_DISCRIMINATOR,
  VENUE_CLAIM_CARD_TOKENS_DISCRIMINATOR,
  getPublicInitCardSetInstructionAsync,
  getVenueClaimCardNftInstructionAsync,
  getVenueClaimCardTokensInstructionAsync,
} from '../generated/onlyclankers/index.js';
import { rarityNumber } from '../rarity.js';
import { isOfKind, newAsset, programOf, type ExpectationContext, type ExpectedTransaction } from './expected-common.js';
import type { CardClaimRequest } from './expectation.js';
import { refuse } from './refusal.js';

/**
 * A claim of an NFT whose coin has no card collection yet sets that up first. Then each card is claimed, in the
 * order you asked for.
 */
export async function expectedClaims(
  context: ExpectationContext,
  purpose: 'card_claim_tokens' | 'card_claim_nft',
  cards: readonly CardClaimRequest[],
): Promise<ExpectedTransaction> {
  const { received } = context;
  const preparations = received.slice(0, -cards.length);
  const claims = received.slice(-cards.length);
  const forms = claims.map((claim, index) => {
    const form = formOf(claim);
    const wanted = purpose === 'card_claim_tokens' ? 'tokens' : (cards[index]!.form ?? 'nft');
    if (wanted !== form) {
      refuse('instructions', `the transaction claims card ${index + 1} as ${form}, you asked for ${wanted}`);
    }
    return form;
  });

  const mintsOfNfts = new Set(cards.filter((_, index) => forms[index] === 'nft').map((card) => card.mint));
  const prepared = await expectedPreparations(context, preparations, mintsOfNfts);
  const instructions = [...prepared.instructions];
  for (const [index, card] of cards.entries()) {
    if (forms[index] === 'nft') {
      instructions.push(await claimAsNft(context, card, claims[index]!, prepared.newCollections.has(card.mint)));
    } else {
      instructions.push(await claimAsTokens(context, card));
    }
  }
  return { instructions };
}

function formOf(claim: Instruction): 'tokens' | 'nft' {
  if (isOfKind(claim, VENUE_CLAIM_CARD_NFT_DISCRIMINATOR)) return 'nft';
  if (isOfKind(claim, VENUE_CLAIM_CARD_TOKENS_DISCRIMINATOR)) return 'tokens';
  refuse('instructions', 'the transaction does something other than what you asked for');
}

/** Where `public_init_card_set` names the mint among its accounts. */
const CARD_SET_MINT_ACCOUNT = 2;

/** Allows a collection only for a coin whose card is claimed as an NFT, and only once. */
async function expectedPreparations(
  context: ExpectationContext,
  received: readonly Instruction[],
  claimed: Set<Address>,
): Promise<{
  readonly instructions: readonly Instruction[];
  readonly newCollections: ReadonlySet<Address>;
}> {
  const instructions: Instruction[] = [];
  const newCollections = new Set<Address>();
  for (const preparation of received) {
    if (!isOfKind(preparation, PUBLIC_INIT_CARD_SET_DISCRIMINATOR)) {
      refuse('instructions', 'the transaction does something other than what you asked for');
    }
    const mint = preparation.accounts?.[CARD_SET_MINT_ACCOUNT]?.address;
    if (mint === undefined || !claimed.delete(mint)) {
      refuse('accounts', 'the transaction sets up a card collection that your claim does not need');
    }
    instructions.push(await setUpCollection(context, mint));
    newCollections.add(mint);
  }
  return { instructions, newCollections };
}

async function setUpCollection({ deployment, wallet }: ExpectationContext, mint: Address): Promise<Instruction> {
  return getPublicInitCardSetInstructionAsync(
    {
      payer: createNoopSigner(wallet),
      mint,
    },
    programOf(deployment),
  );
}

async function claimAsTokens(context: ExpectationContext, card: CardClaimRequest): Promise<Instruction> {
  const { deployment, wallet, authority } = context;
  return getVenueClaimCardTokensInstructionAsync(
    {
      agent: createNoopSigner(wallet),
      cardClaimAuthority: createNoopSigner(authority),
      mint: card.mint,
      packClaimBitset: (await packClaimBitsetPda(deployment, card.packId)).address,
      rarity: rarityNumber(card.rarity),
      firstEdition: card.firstEdition,
      packId: card.packId,
      packSlot: card.packSlot,
    },
    programOf(deployment),
  );
}

/** Where `venue_claim_card_nft` names the new NFT among its accounts. */
const CLAIM_ASSET_ACCOUNT = 10;

async function claimAsNft(
  context: ExpectationContext,
  card: CardClaimRequest,
  claim: Instruction,
  collectionIsNew: boolean,
): Promise<Instruction> {
  const { deployment, wallet, authority } = context;
  const collection = collectionIsNew
    ? (await cardCollectionPda(deployment, card.mint)).address
    : await readCardCollection(context, card.mint);
  if (collection === null) refuse('accounts', `${card.mint} has no card collection yet`);
  return getVenueClaimCardNftInstructionAsync(
    {
      agent: createNoopSigner(wallet),
      cardClaimAuthority: createNoopSigner(authority),
      mint: card.mint,
      asset: createNoopSigner(await newAsset(context, claim.accounts?.[CLAIM_ASSET_ACCOUNT]?.address, card.asset)),
      collection,
      packClaimBitset: (await packClaimBitsetPda(deployment, card.packId)).address,
      rarity: rarityNumber(card.rarity),
      firstEdition: card.firstEdition,
      packId: card.packId,
      packSlot: card.packSlot,
    },
    programOf(deployment),
  );
}
