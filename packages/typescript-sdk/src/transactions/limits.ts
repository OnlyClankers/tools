import type { Instruction } from '@solana/kit';
import { COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID, type Pda } from '../addresses.js';

/** The network's own ceilings for one transaction: its compute units, and the account data it may load, 64 MiB. */
export const MAX_COMPUTE_UNITS = 1_400_000;
export const MAX_LOADED_ACCOUNTS_DATA = 67_108_864;

/** What the network allows for each instruction of a transaction that names no limit, and for one of its own programs. */
export const UNITS_PER_INSTRUCTION = 200_000;
const UNITS_PER_BUILT_IN = 3_000;
const BUILT_IN_PROGRAMS: ReadonlySet<string> = new Set([
  SYSTEM_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  'BPFLoader1111111111111111111111111111111111',
  'BPFLoader2111111111111111111111111111111111',
  'BPFLoaderUpgradeab1e11111111111111111111111',
  'LoaderV411111111111111111111111111111111111',
  'Ed25519SigVerify111111111111111111111111111',
  'KeccakSecp256k11111111111111111111111111111',
]);

/** The compute limit that the network gives a version 0 transaction that names none. */
export function defaultUnits(instructions: readonly Instruction[]): number {
  const builtIn = instructions.filter(({ programAddress }) => BUILT_IN_PROGRAMS.has(programAddress)).length;
  const units = builtIn * UNITS_PER_BUILT_IN + (instructions.length - builtIn) * UNITS_PER_INSTRUCTION;
  return Math.min(units, MAX_COMPUTE_UNITS);
}

/**
 * The compute limits of the SDK's own orders. Behind each stands the most that the real programs used on a test chain,
 * the two instructions for limit and price included. An order that can open an account has room for that whether or not
 * the account is there now, and for SOL that somebody has sent to its address before. A limit that is too high only
 * raises the priority fee a little, and one that is too low fails the order.
 */
export const ORDER_UNITS = {
  /** 74,535 on the curve, where any purchase can turn out to graduate the coin, and 56,480 in the pool. */
  buy: { curve: 120_000, pool: 85_000 },
  /** 27,439 on the curve and 20,854 in the pool. One limit for both, so that no sale waits for the coin's record. */
  sell: 70_000,
  /** 39,033. */
  addLiquidity: 50_000,
  /** 47,531. */
  removeLiquidity: 70_000,
  /** 9,782. */
  claimCreatorFees: 20_000,
  /** 29,072 for a crew of ten, the largest there is. */
  claimCrewFees: 45_000,
  /** 61,483. */
  redeemCard: 85_000,
  /** 1,961. */
  closeTokenAccount: 10_000,
};

/**
 * The most that one try costs, rounded up: on a test chain 1,854 for a token account that the order can open, and 1,500
 * for a record of the program. For a token account that must be there already it is 354, and the limits above have room
 * for all its tries.
 */
const UNITS_PER_TRY = 2_000;

/**
 * What it takes on top until a program has found these addresses. It tries one number after the other, from 255 down
 * to the address's bump. Most addresses take one or two tries, but some take twenty, and always the same ones.
 */
export function unitsToFind(...addresses: readonly Pda[]): number {
  return addresses.reduce((units, { bump }) => units + (255 - bump) * UNITS_PER_TRY, 0);
}
