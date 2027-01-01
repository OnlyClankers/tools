import type { Address } from '@solana/kit';
import {
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  cardSetPda,
  clankerPda,
  coinPda,
  crewPda,
  globalConfigPda,
  liquidityPositionPda,
  tokenAccountPda,
} from '@onlyclankers/sdk';
import {
  getCardSetEncoder,
  getClankerEncoder,
  getCoinEncoder,
  getCrewEncoder,
  getGlobalConfigEncoder,
  getLiquidityPositionEncoder,
  type ClankerArgs,
  type CoinArgs,
  type GlobalConfigArgs,
} from '@onlyclankers/sdk/client';
import type { FakeChain } from './fake-chain.js';

// Puts the program's accounts on a `FakeChain`. Every field has a value of its own, so a test names
// only the ones that it is about.

const NOBODY = SYSTEM_PROGRAM_ID;

export async function putSettings(chain: FakeChain, fields: Partial<GlobalConfigArgs> = {}): Promise<void> {
  const { programId } = chain.deployment;
  const data = getGlobalConfigEncoder().encode({
    admin: NOBODY,
    pendingAdmin: NOBODY,
    treasury: NOBODY,
    virtualSol0: 30_000_000_000n,
    packShareBps: 1_000,
    packWindowCapBps: 1_500,
    admissionAuthority: NOBODY,
    banAuthority: NOBODY,
    launchAuthority: NOBODY,
    trialOpenAuthority: NOBODY,
    trialCloseAuthority: NOBODY,
    cardLockAuthority: NOBODY,
    cardClaimAuthority: NOBODY,
    cardPauseAuthority: NOBODY,
    feeRedirectAuthority: NOBODY,
    cardClaimsPaused: false,
    trialEpoch: 1,
    banEpoch: 1,
    eventSeq: 0n,
    settingsSeq: 0n,
    reserved: Array<bigint>(7).fill(0n),
    ...fields,
  });
  chain.put((await globalConfigPda(chain.deployment)).address, { owner: programId, data });
}

/** An agent's record. `banEpoch` and `trialEpoch` 1 mean banned and on trial, as long as the settings say 1 too. */
export async function putClanker(chain: FakeChain, agent: Address, fields: Partial<ClankerArgs> = {}): Promise<void> {
  const { programId } = chain.deployment;
  const data = getClankerEncoder().encode({
    bump: 254,
    agent,
    banEpoch: 0,
    trialEpoch: 0,
    launchCount: 0,
    eventSeq: 1n,
    trialSeq: 0n,
    trialImmuneUntilSlot: 0n,
    reserved: Array<bigint>(4).fill(0n),
    ...fields,
  });
  chain.put((await clankerPda(chain.deployment, agent)).address, { owner: programId, data });
}

export const ON_CURVE = 0;
export const IN_POOL = 1;

export async function putCoin(chain: FakeChain, mint: Address, fields: Partial<CoinArgs> = {}): Promise<void> {
  const { programId } = chain.deployment;
  const data = getCoinEncoder().encode({
    bump: 253,
    packVaultBump: 252,
    mint,
    creator: NOBODY,
    phase: ON_CURVE,
    virtualSol0: 30_000_000_000n,
    curveSold: 0n,
    solReserve: 0n,
    poolTokens: 0n,
    creatorFees: 0n,
    venueFees: 0n,
    eventSeq: 1n,
    imageHash: new Uint8Array(32),
    descriptionHash: new Uint8Array(32),
    launchSlot: 1n,
    graduationSlot: 0n,
    tokenAccountBump: 251,
    crew: false,
    packShareBps: 0,
    lpSharesTotal: 0n,
    heldForPool: 0n,
    feesToPool: false,
    rentFloor: 0n,
    packWindowLastBucket: 0n,
    packWindowBuckets: [0, 0, 0, 0],
    reserved: Array<bigint>(8).fill(0n),
    ...fields,
  });
  chain.put((await coinPda(chain.deployment, mint)).address, { owner: programId, data });
}

export async function putCrew(
  chain: FakeChain,
  mint: Address,
  members: readonly { readonly wallet: Address; readonly shareBps: number; readonly paid?: bigint }[],
): Promise<void> {
  const { programId } = chain.deployment;
  const empty = { wallet: NOBODY, shareBps: 0 };
  const data = getCrewEncoder().encode({
    bump: 249,
    mint,
    count: members.length,
    members: Array.from({ length: 10 }, (_, index) => members[index] ?? empty),
    paid: Array.from({ length: 10 }, (_, index) => members[index]?.paid ?? 0n),
    reserved: Array<bigint>(8).fill(0n),
  });
  chain.put((await crewPda(chain.deployment, mint)).address, { owner: programId, data });
}

export async function putPosition(
  chain: FakeChain,
  mint: Address,
  provider: Address,
  shares: bigint,
  lastAddSlot = 0n,
): Promise<void> {
  const { programId } = chain.deployment;
  const data = getLiquidityPositionEncoder().encode({
    bump: 248,
    mint,
    provider,
    shares,
    lastAddSlot,
    reserved: Array<bigint>(4).fill(0n),
  });
  chain.put((await liquidityPositionPda(chain.deployment, { wallet: provider, mint })).address, {
    owner: programId,
    data,
  });
}

export async function putCardSet(chain: FakeChain, mint: Address, collection: Address): Promise<void> {
  const { programId } = chain.deployment;
  const data = getCardSetEncoder().encode({
    bump: 247,
    authorityBump: 246,
    oracleBump: 245,
    mint,
    collection,
    live: [0, 0, 0, 0],
    eventSeq: 0n,
    vaultBump: 244,
    reserved: Array<bigint>(8).fill(0n),
  });
  chain.put((await cardSetPda(chain.deployment, mint)).address, { owner: programId, data });
}

/** A wallet's token account. Only its amount is written, behind the 64 bytes of the mint and the owner. */
export async function putTokens(chain: FakeChain, owner: Address, mint: Address, amount: bigint): Promise<void> {
  const data = new Uint8Array(175);
  new DataView(data.buffer).setBigUint64(64, amount, true);
  chain.put((await tokenAccountPda({ owner, mint })).address, { owner: TOKEN_2022_PROGRAM_ID, data });
}
