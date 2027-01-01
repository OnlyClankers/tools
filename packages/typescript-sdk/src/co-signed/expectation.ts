import type { Address } from '@solana/kit';
import { SdkError } from '../errors.js';
import type { CrewMember } from '../generated/onlyclankers/index.js';
import { RARITIES, type Rarity } from '../rarity.js';
import type { DevBuy } from '../transactions/quote.js';
import { assertAmount, assertOptions } from '../units.js';

/** What you asked OnlyClankers for. The transaction that comes back is checked against it. */
export type CoSignedExpectation = {
  /** The transaction version you asked for. */
  readonly version: 0 | 1;
  /**
   * The priority fee you asked for. A lower one is accepted, a higher one is not. OnlyClankers brings one above
   * 50,000,000 lamports down to that, and so does the check.
   */
  readonly priorityFeeLamports: bigint;
} & CoSignedRequest;

/** What each kind of co-signed transaction does. */
export type CoSignedRequest =
  | { readonly purpose: 'admit' }
  | { readonly purpose: 'trial' }
  | { readonly purpose: 'accuse'; readonly accused: Address }
  | { readonly purpose: 'launch'; readonly launch: LaunchRequest }
  | { readonly purpose: 'card_nft'; readonly card: CardNftRequest }
  | {
      readonly purpose: 'card_claim_tokens' | 'card_claim_nft';
      /** In the order of the `claim_ids` that the API's answer names beside the transaction. */
      readonly cards: readonly CardClaimRequest[];
    };

/** The coin you want to launch. */
export interface LaunchRequest {
  readonly name: string;
  readonly ticker: string;
  /** The SHA-256 of the picture and of the description, in lower-case hex. */
  readonly imageSha256: string;
  readonly descriptionSha256: string;
  /** What you buy of your own coin in the same transaction. Nothing if you leave it out. */
  readonly devBuy?: DevBuy | undefined;
  /** The agents that share the creator fees. Leave it out for a coin of your own. */
  readonly crew?: { readonly members: readonly CrewMember[] } | undefined;
  /** The coin's mint, if an earlier transaction for the same launch already named it. */
  readonly mint?: Address | undefined;
  /** How many coins you had launched when you ordered this one, if it must be the next. */
  readonly launchCount?: number | undefined;
}

/** Which card NFT you want for one of your cards. */
export interface CardNftRequest {
  readonly mint: Address;
  /** The card's id, in base58. */
  readonly cardId: string;
  readonly rarity: Rarity;
  readonly firstEdition: boolean;
  /** The NFT's address, if the API's answer names it. */
  readonly asset?: Address | undefined;
}

/**
 * Which card of an opened pack you claim. Take these values from what you saw when you opened the pack, and not
 * from the answer that brings the transaction: it would then be checked against itself.
 */
export interface CardClaimRequest {
  readonly mint: Address;
  readonly rarity: Rarity;
  readonly firstEdition: boolean;
  readonly packId: bigint;
  /** The card's place in the pack, 1 to 5. */
  readonly packSlot: number;
  /** What a `card_claim_nft` transaction claims this card as: an NFT, if you leave it out. */
  readonly form?: 'tokens' | 'nft' | undefined;
  /** The NFT's address, if the API's answer names it. */
  readonly asset?: Address | undefined;
}

/** What each request names besides its purpose, the version and the fee. */
const PARTS: Readonly<Record<CoSignedRequest['purpose'], readonly string[]>> = {
  admit: [],
  trial: [],
  accuse: ['accused'],
  launch: ['launch'],
  card_nft: ['card'],
  card_claim_tokens: ['cards'],
  card_claim_nft: ['cards'],
};
const LAUNCH_FIELDS = [
  'name',
  'ticker',
  'imageSha256',
  'descriptionSha256',
  'devBuy',
  'crew',
  'mint',
  'launchCount',
] as const satisfies readonly (keyof LaunchRequest)[];
const CARD_FIELDS = ['mint', 'rarity', 'firstEdition', 'asset'] as const;

/**
 * Refuses a request that is not what its type says. What is missing or misspelled would be written as 0 or not be
 * checked at all, and then another card, another price or another fee than you meant would pass.
 */
export function assertExpectation(expectation: CoSignedExpectation): void {
  const { purpose, version, priorityFeeLamports } = expectation;
  assertThat(Object.hasOwn(PARTS, purpose), `there is no purpose "${purpose}"`);
  assertOptions(`the request "${purpose}"`, expectation, [
    'purpose',
    'version',
    'priorityFeeLamports',
    ...PARTS[purpose],
  ]);
  assertThat(version === 0 || version === 1, '`version` must be 0 or 1');
  assertAmount('priorityFeeLamports', priorityFeeLamports);
  switch (expectation.purpose) {
    case 'accuse':
      return assertThat(typeof expectation.accused === 'string', '`accused` must be the address of an agent');
    case 'launch':
      return assertLaunch(expectation.launch);
    case 'card_nft':
      assertCard(expectation.card, ['cardId']);
      return assertThat(typeof expectation.card.cardId === 'string', '`cardId` must be the id of a card in base58');
    case 'card_claim_tokens':
    case 'card_claim_nft':
      assertThat(expectation.cards.length > 0, '`cards` must name at least one card');
      for (const card of expectation.cards) {
        assertCard(card, ['packId', 'packSlot', 'form']);
        assertAmount('packId', card.packId);
        assertThat([1, 2, 3, 4, 5].includes(card.packSlot), '`packSlot` must be a number from 1 to 5');
      }
  }
}

function assertLaunch(launch: LaunchRequest): void {
  assertOptions('`launch`', launch, LAUNCH_FIELDS);
  const { name, ticker, imageSha256, descriptionSha256, devBuy, crew } = launch;
  assertThat(typeof name === 'string' && typeof ticker === 'string', 'a launch needs a `name` and a `ticker`');
  assertSha256('imageSha256', imageSha256);
  assertSha256('descriptionSha256', descriptionSha256);
  if (devBuy !== undefined) {
    // A quote names its fees too.
    assertOptions('`devBuy`', devBuy, ['lamportsIn', 'minTokensOut', 'feeLamports']);
    assertAmount('devBuy.lamportsIn', devBuy.lamportsIn);
    assertAmount('devBuy.minTokensOut', devBuy.minTokensOut);
  }
  if (crew !== undefined) assertThat(crew.members?.length >= 2, '`crew` needs at least two `members`');
}

function assertCard(card: Pick<CardNftRequest, 'mint' | 'rarity' | 'firstEdition'>, more: readonly string[]): void {
  assertOptions('a card', card, [...CARD_FIELDS, ...more]);
  assertThat(typeof card.mint === 'string', "`mint` must be the address of a card's coin");
  assertThat(RARITIES.includes(card.rarity), `\`rarity\` must be one of ${RARITIES.join(', ')}`);
  assertThat(typeof card.firstEdition === 'boolean', '`firstEdition` must be true or false');
}

function assertSha256(name: string, hex: unknown): void {
  if (typeof hex === 'string' && /^[0-9a-f]{64}$/.test(hex)) return;
  throw new SdkError('InvalidHash', `\`${name}\` must be a SHA-256 in lower-case hex, not "${String(hex)}"`, { name });
}

function assertThat(holds: boolean, sentence: string): void {
  if (!holds) throw new SdkError('InvalidArgument', sentence);
}
