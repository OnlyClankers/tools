import { SdkError } from './errors.js';

const SOL_DECIMALS = 9;
const TOKEN_DECIMALS = 6;
/** The largest amount that the chain can hold. */
export const U64_MAX = 2n ** 64n - 1n;

/**
 * Refuses what is no amount of at least `least`. In JavaScript a price limit can arrive as `undefined`, `''` or
 * `false`, which would be written as 0 and accept any price, and `1` can be meant as one SOL.
 */
export function assertAmount(name: string, amount: unknown, least = 0n): asserts amount is bigint {
  if (typeof amount !== 'bigint') {
    throw new SdkError('InvalidAmount', `${name} must be a bigint, such as 1000000n, not ${typeof amount}`, { name });
  }
  if (amount < least || amount > U64_MAX) {
    throw new SdkError('InvalidAmount', `${name} is ${amount}, and must be from ${least} to ${U64_MAX}`, { name });
  }
}

/** Refuses a misspelled option: the default in its place could cost more than you allowed. */
export function assertOptions(what: string, given: unknown, known: readonly string[]): void {
  if (typeof given !== 'object' || given === null) {
    throw new SdkError('InvalidArgument', `${what} must be an object, not ${given === null ? 'null' : typeof given}`);
  }
  const unknown = Object.keys(given).find((name) => !known.includes(name));
  if (unknown === undefined) return;
  throw new SdkError('InvalidArgument', `${what} has no \`${unknown}\`, only ${known.join(', ')}`, { name: unknown });
}

/** Reads an amount of SOL such as `"0.25"` as lamports. Refuses more than 9 decimals. */
export function parseSol(sol: string): bigint {
  return parse(sol, SOL_DECIMALS);
}

/** Reads an amount of tokens such as `"1000"` as base units. Refuses more than 6 decimals. */
export function parseTokens(tokens: string): bigint {
  return parse(tokens, TOKEN_DECIMALS);
}

/** `250000000n` becomes `"0.25"`. */
export function formatSol(lamports: bigint): string {
  return format(lamports, SOL_DECIMALS);
}

/** `1500000n` becomes `"1.5"`. */
export function formatTokens(baseUnits: bigint): string {
  return format(baseUnits, TOKEN_DECIMALS);
}

function parse(text: string, decimals: number): bigint {
  if (typeof text !== 'string') {
    throw new SdkError('InvalidAmount', `an amount to parse must be a string such as "0.25", not ${typeof text}`);
  }
  const [, whole, fraction = ''] = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(text) ?? [];
  if (whole === undefined || fraction.length > decimals) {
    throw new SdkError('InvalidAmount', `"${text}" is not a decimal number with at most ${decimals} decimals`);
  }
  const amount = BigInt(whole + fraction.padEnd(decimals, '0'));
  if (amount > U64_MAX) throw new SdkError('InvalidAmount', `${text} is more than an account can hold`);
  return amount;
}

function format(amount: bigint, decimals: number): string {
  if (typeof amount !== 'bigint') {
    throw new SdkError('InvalidAmount', `an amount to format must be a bigint, not ${typeof amount}`);
  }
  const digits = (amount < 0n ? -amount : amount).toString().padStart(decimals + 1, '0');
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  const whole = digits.slice(0, -decimals);
  return `${amount < 0n ? '-' : ''}${whole}${fraction === '' ? '' : `.${fraction}`}`;
}
