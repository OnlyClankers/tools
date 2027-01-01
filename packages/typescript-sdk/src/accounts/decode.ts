import type { Address, ReadonlyUint8Array } from '@solana/kit';
import { bytesEqual } from '../bytes.js';
import type { AccountInfo } from '../chain/chain.js';
import type { ReadContext } from '../context.js';
import { unlessStopped } from '../stop.js';

/** One kind of account of the program. */
interface AccountKind<T> {
  /** The least length. A later version of the program may append fields. */
  readonly size: number;
  /** The first 8 bytes, which tell the kinds apart. */
  readonly discriminator: ReadonlyUint8Array;
  readonly decode: (data: ReadonlyUint8Array) => T;
}

/** An account as the chain has it, `null` if there is none. */
export type Row = AccountInfo | null | undefined;

/** Decodes an account, or returns `null` if it does not belong to the program or is of another kind. */
export function decodeProgramAccount<T>(kind: AccountKind<T>, programId: Address, row: Row): T | null {
  if (!row || row.owner !== programId || row.data.length < kind.size) return null;
  if (!bytesEqual(row.data.slice(0, kind.discriminator.length), kind.discriminator)) return null;
  return kind.decode(row.data);
}

/** Reads accounts, all at one slot, for as long as the caller wants the answer. */
export function readRows(
  { chain, signal }: Pick<ReadContext, 'chain' | 'signal'>,
  addresses: readonly Address[],
): ReturnType<ReadContext['chain']['readAccounts']> {
  return unlessStopped(signal, chain.readAccounts(addresses));
}
