import type { Address, Instruction } from '@solana/kit';
import { readRows } from '../accounts/decode.js';
import type { GlobalConfig } from '../accounts/read.js';
import { bytesEqual } from '../bytes.js';
import type { ReadContext } from '../context.js';
import type { Deployment } from '../deployments.js';
import { refuse } from './refusal.js';

/** What the transaction should be: built here, from your request, with the program's own client. */
export interface ExpectedTransaction {
  readonly instructions: readonly Instruction[];
  /** The mint of the coin that a launch creates. */
  readonly mint?: Address;
  /** The NFT that a card lock creates. */
  readonly asset?: Address;
  /** What a trial ends with. */
  readonly verdict?: Verdict;
}

/** `cleared`: the accusation did not count. `caught`: it did, and the agent may go on. */
export type Verdict = 'cleared' | 'caught';

export interface ExpectationContext extends ReadContext {
  readonly wallet: Address;
  readonly authority: Address;
  readonly config: GlobalConfig;
  /**
   * The instructions of the received transaction. A few values are OnlyClankers' to choose: a launch's
   * salt, a trial's verdict, a new NFT's address. They are taken from here and checked one by one.
   * Everything else that is wrong shows when the two are compared.
   */
  readonly received: readonly Instruction[];
}

/** The first eight bytes say which of the program's instructions it is. */
export function isOfKind(instruction: Instruction | undefined, discriminator: ArrayLike<number>): boolean {
  return instruction?.data !== undefined && bytesEqual(instruction.data.subarray(0, 8), Uint8Array.from(discriminator));
}

/** The address of an NFT that OnlyClankers creates in this transaction: it must not exist yet. */
export async function newAsset(
  context: ExpectationContext,
  asset: Address | undefined,
  named: Address | undefined,
): Promise<Address> {
  if (asset === undefined) refuse('accounts', 'the transaction names no NFT');
  if (named !== undefined && named !== asset) {
    refuse('accounts', `the transaction creates the NFT ${asset}, not ${named}`);
  }
  const {
    accounts: [existing],
  } = await readRows(context, [asset]);
  if (existing !== null) refuse('accounts', `the NFT ${asset} already exists`);
  return asset;
}

export const programOf = (deployment: Deployment): { readonly programAddress: Address } => ({
  programAddress: deployment.programId,
});
