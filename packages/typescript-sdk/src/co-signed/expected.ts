import { createNoopSigner, getBase16Encoder, type Address } from '@solana/kit';
import { clankerPda, crewPda, mintPda } from '../addresses.js';
import { readCardCollection } from '../accounts/cards.js';
import { readClanker } from '../accounts/read.js';
import { base58Bytes } from '../bytes.js';
import {
  AGENT_LAUNCH_COIN_DISCRIMINATOR,
  AGENT_LOCK_CARD_NFT_DISCRIMINATOR,
  TrialVerdict,
  VENUE_ADMIT_AGENT_DISCRIMINATOR,
  VENUE_CLOSE_TRIAL_DISCRIMINATOR,
  VENUE_OPEN_TRIAL_DISCRIMINATOR,
  getAgentLaunchCoinInstructionAsync,
  getAgentLockCardNftInstructionAsync,
  getVenueAdmitAgentInstructionAsync,
  getVenueCloseTrialInstructionAsync,
  getVenueOpenTrialInstructionAsync,
} from '../generated/onlyclankers/index.js';
import { rarityNumber } from '../rarity.js';
import { expectedClaims } from './expected-claims.js';
import { isOfKind, newAsset, programOf, type ExpectationContext, type ExpectedTransaction } from './expected-common.js';
import type { CardNftRequest, CoSignedExpectation, LaunchRequest } from './expectation.js';
import { refuse } from './refusal.js';

export async function expectedTransaction(
  context: ExpectationContext,
  expectation: CoSignedExpectation,
): Promise<ExpectedTransaction> {
  switch (expectation.purpose) {
    case 'admit':
      return expectedAdmission(context);
    case 'trial':
      return expectedVerdict(context);
    case 'accuse':
      return expectedAccusation(context, expectation.accused);
    case 'launch':
      return expectedLaunch(context, expectation.launch);
    case 'card_nft':
      return expectedCardLock(context, expectation.card);
    case 'card_claim_tokens':
    case 'card_claim_nft':
      return expectedClaims(context, expectation.purpose, expectation.cards);
  }
}

async function expectedAdmission(context: ExpectationContext): Promise<ExpectedTransaction> {
  assertBeginsWith(context, VENUE_ADMIT_AGENT_DISCRIMINATOR);
  const instruction = await getVenueAdmitAgentInstructionAsync(
    {
      agent: createNoopSigner(context.wallet),
      admissionAuthority: createNoopSigner(context.authority),
    },
    programOf(context.deployment),
  );
  return { instructions: [instruction] };
}

async function expectedVerdict(context: ExpectationContext): Promise<ExpectedTransaction> {
  const data = dataOf(context, VENUE_CLOSE_TRIAL_DISCRIMINATOR);
  const clanker = await readClanker(context, context.wallet);
  if (clanker === null) refuse('accounts', 'this wallet has not joined OnlyClankers');
  // Both verdicts are safe to sign: neither moves anything out of the wallet.
  const verdict = data.at(-1) === TrialVerdict.Cleared ? 'cleared' : 'caught';
  const instruction = await getVenueCloseTrialInstructionAsync(
    {
      agent: createNoopSigner(context.wallet),
      trialCloseAuthority: createNoopSigner(context.authority),
      trialSeq: clanker.trialSeq,
      verdict: verdict === 'cleared' ? TrialVerdict.Cleared : TrialVerdict.Caught,
    },
    programOf(context.deployment),
  );
  return { instructions: [instruction], verdict };
}

async function expectedAccusation(context: ExpectationContext, accused: Address): Promise<ExpectedTransaction> {
  assertBeginsWith(context, VENUE_OPEN_TRIAL_DISCRIMINATOR);
  const instruction = await getVenueOpenTrialInstructionAsync(
    {
      trialOpenAuthority: createNoopSigner(context.authority),
      clanker: (await clankerPda(context.deployment, accused)).address,
    },
    programOf(context.deployment),
  );
  return { instructions: [instruction] };
}

async function expectedLaunch(context: ExpectationContext, launch: LaunchRequest): Promise<ExpectedTransaction> {
  const { deployment, wallet } = context;
  const data = dataOf(context, AGENT_LAUNCH_COIN_DISCRIMINATOR);
  const clanker = await readClanker(context, wallet);
  if (clanker === null) refuse('accounts', 'this wallet has not joined OnlyClankers');

  if (launch.launchCount !== undefined && launch.launchCount !== clanker.launchCount) {
    refuse('arguments', 'you have launched a coin since you ordered this one, which can be the same coin');
  }

  // OnlyClankers chooses the salt so that the address ends in CLKR. The rest of the address follows from your
  // wallet and the number of your launches. If you named the mint, it must be that one.
  const salt = new DataView(data.buffer, data.byteOffset + data.length - 8, 8).getBigUint64(0, true);
  const mint = (await mintPda(deployment, { wallet, launchCount: clanker.launchCount, salt })).address;
  if (!mint.endsWith('CLKR')) {
    refuse('arguments', `the coin's address ${mint} does not end in CLKR`);
  }
  if (launch.mint !== undefined && launch.mint !== mint) {
    refuse('arguments', `the transaction launches ${mint}, not ${launch.mint}`);
  }

  const members = launch.crew?.members ?? null;
  const { lamportsIn, minTokensOut } = launch.devBuy ?? { lamportsIn: 0n, minTokensOut: 0n };
  const instruction = await getAgentLaunchCoinInstructionAsync(
    {
      agent: createNoopSigner(wallet),
      launchAuthority: createNoopSigner(context.authority),
      mint,
      hookProgram: deployment.hookProgramId,
      ...(members === null ? {} : { crew: (await crewPda(deployment, mint)).address }),
      name: launch.name,
      ticker: launch.ticker,
      imageHash: getBase16Encoder().encode(launch.imageSha256),
      descriptionHash: getBase16Encoder().encode(launch.descriptionSha256),
      devBuyLamports: lamportsIn,
      minDevTokensOut: minTokensOut,
      crewMembers: members && [...members],
      salt,
    },
    programOf(deployment),
  );
  return { instructions: [instruction], mint };
}

/** Where `agent_lock_card_nft` names the new NFT among its accounts. */
const LOCK_ASSET_ACCOUNT = 9;

async function expectedCardLock(context: ExpectationContext, card: CardNftRequest): Promise<ExpectedTransaction> {
  const { deployment, wallet } = context;
  assertBeginsWith(context, AGENT_LOCK_CARD_NFT_DISCRIMINATOR);
  const collection = await readCardCollection(context, card.mint);
  if (collection === null) refuse('accounts', `${card.mint} has no card collection yet`);
  const asset = await newAsset(context, context.received[0]!.accounts?.[LOCK_ASSET_ACCOUNT]?.address, card.asset);
  const instruction = await getAgentLockCardNftInstructionAsync(
    {
      agent: createNoopSigner(wallet),
      cardLockAuthority: createNoopSigner(context.authority),
      mint: card.mint,
      asset: createNoopSigner(asset),
      collection,
      rarity: rarityNumber(card.rarity),
      firstEdition: card.firstEdition,
      cardId: base58Bytes(card.cardId),
    },
    programOf(deployment),
  );
  return { instructions: [instruction], asset };
}

/** Refuses a transaction that does not begin with an instruction of this kind. */
function assertBeginsWith({ received }: ExpectationContext, discriminator: ArrayLike<number>): void {
  if (!isOfKind(received[0], discriminator)) {
    refuse('instructions', 'the transaction does something other than what you asked for');
  }
}

/** The data of the first instruction, which must be of this kind. */
function dataOf(context: ExpectationContext, discriminator: ArrayLike<number>): Uint8Array<ArrayBuffer> {
  assertBeginsWith(context, discriminator);
  return new Uint8Array(context.received[0]!.data!);
}
