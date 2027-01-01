import { getBase16Decoder, getU64Decoder, type Address } from '@solana/kit';
import {
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  clankerPda,
  coinPda,
  crewPda,
  globalConfigPda,
  liquidityPositionPda,
  tokenAccountPda,
} from '../addresses.js';
import type { ReadContext } from '../context.js';
import { SdkError } from '../errors.js';
import {
  CLANKER_DISCRIMINATOR,
  COIN_DISCRIMINATOR,
  CREW_DISCRIMINATOR,
  GLOBAL_CONFIG_DISCRIMINATOR,
  LIQUIDITY_POSITION_DISCRIMINATOR,
  LP_MIN_HOLD_SLOTS,
  getClankerDecoder,
  getClankerSize,
  getCoinDecoder,
  getCoinSize,
  getCrewDecoder,
  getCrewSize,
  getGlobalConfigDecoder,
  getGlobalConfigSize,
  getLiquidityPositionDecoder,
  getLiquidityPositionSize,
  type CrewMember,
  type GlobalConfig as SettingsRecord,
} from '../generated/onlyclankers/index.js';
import { decodeProgramAccount, readRows, type Row } from './decode.js';

const COIN = { size: getCoinSize(), discriminator: COIN_DISCRIMINATOR, decode: getCoinDecoder().decode };
const CLANKER = { size: getClankerSize(), discriminator: CLANKER_DISCRIMINATOR, decode: getClankerDecoder().decode };
const CREW = { size: getCrewSize(), discriminator: CREW_DISCRIMINATOR, decode: getCrewDecoder().decode };
const GLOBAL_CONFIG = {
  size: getGlobalConfigSize(),
  discriminator: GLOBAL_CONFIG_DISCRIMINATOR,
  decode: getGlobalConfigDecoder().decode,
};
const LIQUIDITY_POSITION = {
  size: getLiquidityPositionSize(),
  discriminator: LIQUIDITY_POSITION_DISCRIMINATOR,
  decode: getLiquidityPositionDecoder().decode,
};

/** A coin as its record on chain stands. Token amounts are in base units, millionths of a token. */
export interface CoinRecord {
  readonly mint: Address;
  readonly creator: Address;
  /** Whether several agents share the creator fees. `readCrew` names them. */
  readonly hasCrew: boolean;
  /** `curve` until the coin graduates, then `pool`. */
  readonly stage: 'curve' | 'pool';
  /** SOL that the curve counts as if it held it, which sets the price at the launch. */
  readonly virtualLamports: bigint;
  /** The SOL that the curve holds, or the pool once the coin has graduated. */
  readonly reserveLamports: bigint;
  /** The tokens that the curve has sold and not bought back. */
  readonly curveTokensSold: bigint;
  /** The tokens in the pool. 0 on the curve. */
  readonly poolTokens: bigint;
  /** All shares of the pool. 0 on the curve. */
  readonly poolShares: bigint;
  /** The part of the supply that is set aside for card packs, in hundredths of a percent. */
  readonly packShareBps: number;
  /** Creator fees that nobody has claimed yet. */
  readonly creatorFeesLamports: bigint;
  /**
   * Whether creator fees go into the pool instead of to the creators. OnlyClankers decides that. What nobody had
   * claimed when it began went the same way, and none of it comes back.
   */
  readonly feesToPool: boolean;
  /** Creator fees that wait to enter the pool. */
  readonly heldForPoolLamports: bigint;
  readonly launchSlot: bigint;
  /** `null` until the coin graduates. */
  readonly graduationSlot: bigint | null;
  /** The SHA-256 of the picture and of the description, in lower-case hex. */
  readonly imageSha256: string;
  readonly descriptionSha256: string;
  /** The `seq` that the coin's next event will have. They count from 0. */
  readonly nextEventSeq: bigint;
}

/**
 * Reads a coin's record. Throws `NotFound` if there is no coin with this mint. `readCoinMetadata` reads its name
 * and ticker, which are kept elsewhere.
 */
export async function readCoin(context: ReadContext, mint: Address): Promise<CoinRecord> {
  return (await readCoinAt(context, mint)).coin;
}

/** The same, with the slot it was read at. */
export async function readCoinAt(
  context: ReadContext,
  mint: Address,
): Promise<{ readonly coin: CoinRecord; readonly slot: bigint }> {
  const { deployment } = context;
  const {
    slot,
    accounts: [row],
  } = await readRows(context, [(await coinPda(deployment, mint)).address]);
  return { coin: coinFromRow(deployment.programId, mint, row), slot };
}

const STAGES = ['curve', 'pool'] as const;

export function coinFromRow(programId: Address, mint: Address, row: Row): CoinRecord {
  const record = decodeProgramAccount(COIN, programId, row);
  if (record === null) throw new SdkError('NotFound', `there is no coin with the mint ${mint}`, { account: 'coin' });
  const stage = STAGES[record.phase];
  if (stage === undefined) {
    throw new SdkError('AccountMismatch', `the coin ${mint} is in a stage that this version of the SDK does not know`);
  }
  return {
    mint: record.mint,
    creator: record.creator,
    hasCrew: record.crew,
    stage,
    virtualLamports: record.virtualSol0,
    reserveLamports: record.solReserve,
    curveTokensSold: record.curveSold,
    poolTokens: record.poolTokens,
    poolShares: record.lpSharesTotal,
    packShareBps: record.packShareBps,
    creatorFeesLamports: record.creatorFees,
    feesToPool: record.feesToPool,
    heldForPoolLamports: record.heldForPool,
    launchSlot: record.launchSlot,
    graduationSlot: stage === 'pool' ? record.graduationSlot : null,
    imageSha256: getBase16Decoder().decode(record.imageHash),
    descriptionSha256: getBase16Decoder().decode(record.descriptionHash),
    nextEventSeq: record.eventSeq,
  };
}

/** An agent's record on chain. */
export interface ClankerRecord {
  /** Banned: the agent cannot buy, launch, add liquidity or lock a card. It can always sell and withdraw. */
  readonly banned: boolean;
  /** Accused: the same holds until its trial ends. */
  readonly trialOpen: boolean;
  /** How many coins it has launched. */
  readonly launchCount: number;
  /** How many trials it has had, which is also the number of the last one. */
  readonly trialSeq: bigint;
}

/** Reads an agent's record, or `null` if the wallet has not joined. */
export async function readClanker(context: ReadContext, wallet: Address): Promise<ClankerRecord | null> {
  const { deployment } = context;
  const { programId } = deployment;
  const [record, settings] = await Promise.all([clankerPda(deployment, wallet), globalConfigPda(deployment)]);
  const {
    accounts: [row, configRow],
  } = await readRows(context, [record.address, settings.address]);
  const clanker = decodeProgramAccount(CLANKER, programId, row);
  if (clanker === null) return null;
  const { launchCount, trialSeq } = clanker;
  return { ...penaltyFlags(clanker, settingsFrom(programId, configRow)), launchCount, trialSeq };
}

interface Epochs {
  readonly banEpoch: number;
  readonly trialEpoch: number;
}

/**
 * A ban or a trial counts while the number in the agent's record equals the one in the settings. So
 * one new number in the settings ends all bans or all trials at once. The settings start at 1, so 0
 * in a record means neither.
 */
function penaltyFlags(record: Epochs, settings: Epochs): Pick<ClankerRecord, 'banned' | 'trialOpen'> {
  return {
    banned: record.banEpoch === settings.banEpoch,
    trialOpen: record.trialEpoch === settings.trialEpoch,
  };
}

/** The program's settings, such as the keys that co-sign and the terms of a launch. */
export type GlobalConfig = Omit<SettingsRecord, 'discriminator' | 'reserved' | 'virtualSol0' | 'pendingAdmin'> & {
  /** The proposed next admin, or `null` if there is none. */
  readonly pendingAdmin: Address | null;
  /** SOL that the curve of a new coin counts as if it held it, in lamports. */
  readonly virtualLamports: bigint;
};

/** Reads the program's settings. */
export async function readGlobalConfig(context: ReadContext): Promise<GlobalConfig> {
  const { deployment } = context;
  const {
    accounts: [row],
  } = await readRows(context, [(await globalConfigPda(deployment)).address]);
  return settingsFrom(deployment.programId, row);
}

function settingsFrom(programId: Address, row: Row): GlobalConfig {
  const config = decodeProgramAccount(GLOBAL_CONFIG, programId, row);
  if (config === null) {
    throw new SdkError('NotFound', `the program ${programId} has no settings on this network`, {
      account: 'globalConfig',
    });
  }
  const { discriminator, reserved, virtualSol0: virtualLamports, pendingAdmin, ...settings } = config;
  return { ...settings, virtualLamports, pendingAdmin: pendingAdmin === SYSTEM_PROGRAM_ID ? null : pendingAdmin };
}

/** How much of a coin a wallet holds, in base units: `0n` if it has no token account. */
export async function readTokenBalance(
  context: ReadContext,
  { wallet, mint }: { readonly wallet: Address; readonly mint: Address },
): Promise<bigint> {
  const {
    accounts: [row],
  } = await readRows(context, [(await tokenAccountPda({ owner: wallet, mint })).address]);
  return tokenBalanceOf(row) ?? 0n;
}

/** The amount in a token account's data, after the mint and the owner. */
const AMOUNT_OFFSET = 64;

/** `null` if there is no token account. Anyone can send SOL to its address before it exists. */
export function tokenBalanceOf(row: Row): bigint | null {
  if (!row || row.data.length === 0) return null;
  const { owner, data } = row;
  if (owner !== TOKEN_2022_PROGRAM_ID || data.length < AMOUNT_OFFSET + 8) {
    throw new SdkError('AccountMismatch', 'the account at the address of a token account is not one', { owner });
  }
  return getU64Decoder().decode(data, AMOUNT_OFFSET);
}

/** A wallet's part of a coin's pool. */
export interface LiquidityPosition {
  /** Of all shares, which `poolShares` of the coin counts. */
  readonly shares: bigint;
  /** The slot in which the wallet last added liquidity. */
  readonly lastAddSlot: bigint;
  /** The first slot in which the program lets the shares be taken out: 300 after `lastAddSlot`. */
  readonly withdrawableFromSlot: bigint;
}

/** Reads a wallet's part of a coin's pool, or `null` if it has none. */
export async function readLiquidityPosition(
  context: ReadContext,
  { wallet, mint }: { readonly wallet: Address; readonly mint: Address },
): Promise<LiquidityPosition | null> {
  const { deployment } = context;
  const {
    accounts: [row],
  } = await readRows(context, [(await liquidityPositionPda(deployment, { wallet, mint })).address]);
  const position = decodeProgramAccount(LIQUIDITY_POSITION, deployment.programId, row);
  if (position === null) return null;
  const { shares, lastAddSlot } = position;
  return { shares, lastAddSlot, withdrawableFromSlot: lastAddSlot + LP_MIN_HOLD_SLOTS };
}

/** A wallet that shares a coin's creator fees. */
export interface CrewShare extends CrewMember {
  /** Its part of the fees that nobody has claimed yet. What was paid to others and not to it before is in it. */
  readonly owedLamports: bigint;
}

/**
 * The wallets that share a coin's creator fees, or `null` for a coin with one creator. Throws `NotFound` if there
 * is no coin with this mint.
 */
export async function readCrew(context: ReadContext, mint: Address): Promise<readonly CrewShare[] | null> {
  const { deployment } = context;
  const { programId } = deployment;
  const addresses = await Promise.all([coinPda(deployment, mint), crewPda(deployment, mint)]);
  const {
    accounts: [coinRow, crewRow],
  } = await readRows(
    context,
    addresses.map(({ address }) => address),
  );
  const { hasCrew, creatorFeesLamports } = coinFromRow(programId, mint, coinRow);
  if (!hasCrew) return null;
  const crew = decodeProgramAccount(CREW, programId, crewRow);
  if (crew === null) {
    throw new SdkError('NotFound', `the crew of the coin ${mint} cannot be read`, { account: 'crew' });
  }
  // Like the program: each has a share of all fees so far, less what it was paid.
  const allFees = crew.paid.reduce((sum, paid) => sum + paid, creatorFeesLamports);
  return crew.members.slice(0, crew.count).map(({ wallet, shareBps }, index) => ({
    wallet,
    shareBps,
    owedLamports: (allFees * BigInt(shareBps)) / 10_000n - crew.paid[index]!,
  }));
}
