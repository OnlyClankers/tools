import type { Instruction } from '@solana/kit';
import {
  PUBLIC_INIT_CARD_SET_DISCRIMINATOR,
  VENUE_CLAIM_CARD_NFT_DISCRIMINATOR,
  VENUE_CLAIM_CARD_TOKENS_DISCRIMINATOR,
} from '../generated/onlyclankers/index.js';
import { isOfKind } from './expected-common.js';
import type { CoSignedExpectation } from './expectation.js';

/** The transactions that OnlyClankers co-signs. */
export type CoSignedPurpose =
  'admit' | 'trial' | 'accuse' | 'launch' | 'card_nft' | 'card_claim_tokens' | 'card_claim_nft';

/** The highest compute unit limit that each co-signed transaction may ask for. */
export const CO_SIGNED_COMPUTE_UNIT_CAPS: Readonly<Record<CoSignedPurpose, number>> = {
  admit: 100_000,
  trial: 100_000,
  accuse: 100_000,
  launch: 400_000,
  card_nft: 400_000,
  card_claim_tokens: 200_000,
  card_claim_nft: 400_000,
};

/**
 * The lowest, which OnlyClankers never goes below. Each is the most that the transaction was measured to use, with
 * room for a wallet or a coin whose addresses take long to find. With less it could fail and still cost its fee.
 */
const LEAST_UNITS = { admit: 60_000, trial: 15_000, accuse: 15_000, launch: 260_000, card_nft: 120_000 };

/** A claim gets as much as its parts were measured to use, and some to spare. */
const CLAIM_UNITS = { tokens: 24_035, nft: 72_390, newCardSet: 94_329, pack: 8_352, spare: 25_000 };

/**
 * The least that a co-signed transaction with these instructions needs. A claim of tokens may also open the wallet's
 * token account. That does not count here, because the block that we read can be older than the account.
 */
export function leastUnitsFor(expectation: CoSignedExpectation, instructions: readonly Instruction[]): number {
  if (expectation.purpose !== 'card_claim_tokens' && expectation.purpose !== 'card_claim_nft') {
    return LEAST_UNITS[expectation.purpose];
  }
  const countOf = (discriminator: ArrayLike<number>): number =>
    instructions.filter((instruction) => isOfKind(instruction, discriminator)).length;
  return (
    countOf(VENUE_CLAIM_CARD_TOKENS_DISCRIMINATOR) * CLAIM_UNITS.tokens +
    countOf(VENUE_CLAIM_CARD_NFT_DISCRIMINATOR) * CLAIM_UNITS.nft +
    countOf(PUBLIC_INIT_CARD_SET_DISCRIMINATOR) * CLAIM_UNITS.newCardSet +
    new Set(expectation.cards.map(({ packId }) => packId)).size * CLAIM_UNITS.pack +
    CLAIM_UNITS.spare
  );
}
