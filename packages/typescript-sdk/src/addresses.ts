import {
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  getU32Encoder,
  getU64Encoder,
  type Address,
  type ProgramDerivedAddress,
} from '@solana/kit';
import type { Deployment } from './deployments.js';
import {
  findCardAuthorityPda,
  findCardCollectionPda,
  findCardOraclePda,
  findCardSetPda,
  findClankerPda,
  findCoinPda,
  findCrewPda,
  findGlobalConfigPda,
  findLiquidityPositionPda,
  findPackClaimBitsetPda,
  findPackVaultPda,
} from './generated/onlyclankers/index.js';

/** The token program of every OnlyClankers coin. */
export const TOKEN_2022_PROGRAM_ID: Address = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
/** The program that opens a wallet's token accounts. */
export const ASSOCIATED_TOKEN_PROGRAM_ID: Address = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
/** Solana's own program, which owns every wallet. */
export const SYSTEM_PROGRAM_ID: Address = address('11111111111111111111111111111111');
export const COMPUTE_BUDGET_PROGRAM_ID: Address = address('ComputeBudget111111111111111111111111111111');
/** Metaplex Core, which holds the card NFTs. */
export const MPL_CORE_PROGRAM_ID: Address = address('CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d');

/** An address that a program derives, and the bump it was found with. */
export interface Pda {
  readonly address: Address;
  readonly bump: number;
}

/** The program's settings. `readGlobalConfig` reads them. */
export function globalConfigPda({ programId }: Deployment): Promise<Pda> {
  return cached(`global_config ${programId}`, () => findGlobalConfigPda({ programAddress: programId }));
}

/** An agent's record. It exists from the agent's admission on, and `readClanker` reads it. */
export function clankerPda({ programId }: Deployment, wallet: Address): Promise<Pda> {
  return cached(`clanker ${programId} ${wallet}`, () =>
    findClankerPda({ agent: wallet }, { programAddress: programId }),
  );
}

/** The mint of an agent's next launch, after `launchCount` earlier ones. Only a salt whose mint ends in CLKR can launch. */
export function mintPda(
  { programId }: Deployment,
  { wallet, launchCount, salt }: { readonly wallet: Address; readonly launchCount: number; readonly salt: bigint },
): Promise<Pda> {
  return derive(programId, [
    'mint',
    getAddressEncoder().encode(wallet),
    getU32Encoder().encode(launchCount),
    getU64Encoder().encode(salt),
  ]).then(toPda);
}

/** A coin's record. `readCoin` reads it. */
export function coinPda({ programId }: Deployment, mint: Address): Promise<Pda> {
  return cached(`coin ${programId} ${mint}`, () => findCoinPda({ mint }, { programAddress: programId }));
}

/** The agents that share a coin's creator fee. Exists only for a coin with a crew, and `readCrew` reads it. */
export function crewPda({ programId }: Deployment, mint: Address): Promise<Pda> {
  return cached(`crew ${programId} ${mint}`, () => findCrewPda({ mint }, { programAddress: programId }));
}

/** A wallet's share of a coin's pool. `readLiquidityPosition` reads it. */
export function liquidityPositionPda(
  { programId }: Deployment,
  { wallet, mint }: { readonly wallet: Address; readonly mint: Address },
): Promise<Pda> {
  return cached(`liquidity ${programId} ${mint} ${wallet}`, () =>
    findLiquidityPositionPda({ mint, agent: wallet }, { programAddress: programId }),
  );
}

/** Holds the tokens that a coin's cards are worth. Exists only for a coin with a pack share. */
export function packVaultPda({ programId }: Deployment, mint: Address): Promise<Pda> {
  return cached(`pack_vault ${programId} ${mint}`, () => findPackVaultPda({ mint }, { programAddress: programId }));
}

/** The record of the cards already claimed. Each holds every 16th pack of a page of 4,096 packs. */
export function packClaimBitsetPda({ programId }: Deployment, packId: bigint): Promise<Pda> {
  // Neighboring packs lie in different records, so that their claims do not wait for each other.
  const shard = Number(packId % 16n);
  const page = packId / 4_096n;
  return cached(`pack_claim ${programId} ${shard} ${page}`, () =>
    findPackClaimBitsetPda({ shard, page }, { programAddress: programId }),
  );
}

/**
 * The record of a coin's card NFTs. Somebody has to make it before the first one, with `public_init_card_set`. Only a
 * claim of an NFT from a pack does that by itself.
 */
export function cardSetPda({ programId }: Deployment, mint: Address): Promise<Pda> {
  return cached(`card_set ${programId} ${mint}`, () => findCardSetPda({ mint }, { programAddress: programId }));
}

/** The Metaplex Core collection of a coin's card NFTs. */
export function cardCollectionPda({ programId }: Deployment, mint: Address): Promise<Pda> {
  return cached(`collection ${programId} ${mint}`, () =>
    findCardCollectionPda({ mint }, { programAddress: programId }),
  );
}

/** Signs for the program when it makes or burns a card NFT. */
export function cardAuthorityPda({ programId }: Deployment): Promise<Pda> {
  return cached(`card_authority ${programId}`, () => findCardAuthorityPda({ programAddress: programId }));
}

/** Tells Metaplex Core whether a coin's card NFTs may move. */
export function cardOraclePda({ programId }: Deployment, mint: Address): Promise<Pda> {
  return cached(`card_oracle ${programId} ${mint}`, () => findCardOraclePda({ mint }, { programAddress: programId }));
}

/** Signs the calls in which the program reports its events. */
export function eventAuthorityPda({ programId }: Deployment): Promise<Pda> {
  return cached(`event_authority ${programId}`, () => derive(programId, ['__event_authority']));
}

/** The associated token account of a Token-2022 mint. Every OnlyClankers coin is one. */
export function tokenAccountPda({ owner, mint }: { readonly owner: Address; readonly mint: Address }): Promise<Pda> {
  const encoder = getAddressEncoder();
  return cached(`token_account ${owner} ${mint}`, () =>
    derive(ASSOCIATED_TOKEN_PROGRAM_ID, [
      encoder.encode(owner),
      encoder.encode(TOKEN_2022_PROGRAM_ID),
      encoder.encode(mint),
    ]),
  );
}

type Seeds = Parameters<typeof getProgramDerivedAddress>[0]['seeds'];

function derive(programId: Address, seeds: Seeds): Promise<ProgramDerivedAddress> {
  return getProgramDerivedAddress({ programAddress: programId, seeds });
}

function toPda([pdaAddress, bump]: ProgramDerivedAddress): Pda {
  return Object.freeze({ address: pdaAddress, bump: Number(bump) });
}

/**
 * Deriving an address takes several hashes, and one trade needs the same addresses a few times. The
 * address used longest ago makes room when the cache is full, at about 4 MB.
 */
const CACHE_SIZE = 10_000;
const cache = new Map<string, Promise<Pda>>();

function cached(key: string, find: () => Promise<ProgramDerivedAddress>): Promise<Pda> {
  const known = cache.get(key);
  const pda = known ?? find().then(toPda);
  cache.delete(key);
  cache.set(key, pda);
  if (known === undefined) {
    const oldest = cache.keys().next().value;
    if (cache.size > CACHE_SIZE && oldest !== undefined) cache.delete(oldest);
    // A failure, such as a missing crypto module, is not an answer to keep.
    pda.catch(() => cache.delete(key));
  }
  return pda;
}
