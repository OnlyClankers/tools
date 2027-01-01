import { isWritableRole, type Address, type Instruction } from '@solana/kit';
import type { ReadContext } from '../context.js';
import { SdkError } from '../errors.js';
import { within } from '../stop.js';
import { U64_MAX, assertOptions } from '../units.js';

/** The fee the network takes for each signature. */
export const BASE_FEE_LAMPORTS = 5_000n;

/** The highest priority fee of any transaction, 0.05 SOL. */
const MAX_PRIORITY_FEE_LAMPORTS = 50_000_000n;

/** What others pay is no reason to hold back a trade, so an answer that takes longer goes unused. */
const FEES_TIMEOUT_MS = 2_000;

/** The priority fee that a transaction gets if you ask for this one: a higher one is brought down. */
export function cappedPriorityFee(asked: bigint): bigint {
  return asked < MAX_PRIORITY_FEE_LAMPORTS ? asked : MAX_PRIORITY_FEE_LAMPORTS;
}

/** How transactions are built and what they may cost. What you leave out is in `DEFAULT_SETTINGS`. */
export interface TransactionSettings {
  /**
   * The transaction's format. Version 0 is what every wallet and RPC knows. Version 1 has room for more: the launch of
   * a crew of nine or ten takes it by itself. Limits and fees are the same in both.
   */
  readonly version: 0 | 1;
  /**
   * The least priority fee. The SDK pays more if recent transactions on the same accounts did and the RPC says so
   * within two seconds, and less only for an order that the wallet could not pay otherwise.
   */
  readonly minPriorityFeeLamports: bigint;
  /** The priority fee never goes above this, nor above 50,000,000 lamports, whatever you set. */
  readonly maxPriorityFeeLamports: bigint;
}

/** Version 0, 5,000 to 5,000,000 lamports of priority fee. */
export const DEFAULT_SETTINGS: TransactionSettings = {
  version: 0,
  minPriorityFeeLamports: 5_000n,
  maxPriorityFeeLamports: 5_000_000n,
};

/**
 * The settings with the defaults for those that are missing or `undefined`, and with no fee above what any transaction
 * may pay. Refuses a value that cannot work.
 */
export function resolveSettings(own: Partial<TransactionSettings> = {}): TransactionSettings {
  assertOptions('`settings`', own, Object.keys(DEFAULT_SETTINGS));
  const set = Object.fromEntries(Object.entries(own).filter(([, value]) => value !== undefined));
  const settings = { ...DEFAULT_SETTINGS, ...set };
  // A lower maximum also holds for the fee that you left out.
  if (!('minPriorityFeeLamports' in set) && settings.maxPriorityFeeLamports < settings.minPriorityFeeLamports) {
    settings.minPriorityFeeLamports = settings.maxPriorityFeeLamports;
  }
  const { version, minPriorityFeeLamports, maxPriorityFeeLamports } = settings;
  const isFee = (fee: unknown): boolean => typeof fee === 'bigint' && fee >= 0n && fee <= U64_MAX;
  const mustBe = (setting: keyof TransactionSettings, range: string): SdkError =>
    new SdkError('ConfigError', `the setting \`${setting}\` must be ${range}`, { setting });
  if (version !== 0 && version !== 1) throw mustBe('version', '0 or 1');
  if (!isFee(maxPriorityFeeLamports)) throw mustBe('maxPriorityFeeLamports', 'a bigint of lamports');
  if (!isFee(minPriorityFeeLamports) || minPriorityFeeLamports > maxPriorityFeeLamports) {
    throw mustBe('minPriorityFeeLamports', 'a bigint of lamports, at most `maxPriorityFeeLamports`');
  }
  return {
    version,
    minPriorityFeeLamports: cappedPriorityFee(minPriorityFeeLamports),
    maxPriorityFeeLamports: cappedPriorityFee(maxPriorityFeeLamports),
  };
}

/**
 * The priority fee that was enough to land on these accounts in three quarters of the recent blocks, within
 * the limits of the settings. The least one if the RPC does not say soon what others pay.
 */
export async function currentPriorityFee(
  { chain, signal }: Pick<ReadContext, 'chain' | 'signal'>,
  accounts: readonly Address[],
  computeUnitLimit: number,
  { minPriorityFeeLamports, maxPriorityFeeLamports }: TransactionSettings,
): Promise<bigint> {
  if (minPriorityFeeLamports === maxPriorityFeeLamports) return maxPriorityFeeLamports;
  const asked = chain.recentPrioritizationFees?.(accounts);
  const fees = (asked && (await within(FEES_TIMEOUT_MS, asked, signal))) ?? [];
  const usual = lamportsFor(percentile75(fees), computeUnitLimit);
  const fee = usual > minPriorityFeeLamports ? usual : minPriorityFeeLamports;
  return fee < maxPriorityFeeLamports ? fee : maxPriorityFeeLamports;
}

/** What a price in millionths of a lamport for each unit comes to, rounded up. */
export function lamportsFor(unitPrice: bigint, computeUnitLimit: number): bigint {
  return (unitPrice * BigInt(computeUnitLimit) + 999_999n) / 1_000_000n;
}

/** The highest price for each unit that comes to no more than this fee. */
export function unitPriceFor(lamports: bigint, computeUnitLimit: number): bigint {
  return (lamports * 1_000_000n) / BigInt(computeUnitLimit);
}

function percentile75(fees: readonly bigint[]): bigint {
  const sorted = [...fees].sort((a, b) => Number(a - b));
  return sorted[Math.ceil(sorted.length * 0.75) - 1] ?? 0n;
}

/** The accounts that the instructions write to. Fees compete for these. */
export function writableAccounts(instructions: readonly Instruction[]): readonly Address[] {
  const writable = instructions.flatMap(({ accounts = [] }) => accounts.filter(({ role }) => isWritableRole(role)));
  return [...new Set(writable.map(({ address }) => address))];
}
