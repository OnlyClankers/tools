import { AccountRole, type Address } from '@solana/kit';
import { readCoin, readCrew } from '../accounts/read.js';
import { coinPda, crewPda } from '../addresses.js';
import { getPublicClaimCreatorFeesInstructionAsync } from '../generated/onlyclankers/index.js';
import type { BuildContext, TransactionContext } from './build.js';
import { ORDER_UNITS } from './limits.js';
import { buildWithinBalance, type BuiltOrder } from './rent.js';
import { sendAndReport, type ConfirmedWith } from './send.js';

/**
 * Pays out the creator fees that wait in a coin, `creatorFeesLamports` of `readCoin`. Any wallet can pay for the
 * transaction, and the money always goes to the creators. For a coin with a crew, every member gets their share. A
 * member whose wallet cannot take the money stays owed it, and `event` says how much. What the coin's account needs
 * for its own rent stays owed too. If nobody can be paid, this fails with `NothingToPay`.
 *
 * Fees are yours only once they are paid out. OnlyClankers can take a coin's creator fees away from its creators and
 * put them into its pool, those that wait included. `feesToPool` of `readCoin` says so, and then there is nothing to
 * pay any more.
 */
export async function claimCreatorFees(
  context: TransactionContext,
  order: { readonly mint: Address },
): Promise<ConfirmedWith<'creator_fees_claimed' | 'crew_fees_claimed'>> {
  return sendAndReport(
    context,
    await buildClaimCreatorFees(context, order),
    'creator_fees_claimed',
    'crew_fees_claimed',
  );
}

/** The transaction of `claimCreatorFees`, unsigned. */
export async function buildClaimCreatorFees(
  context: BuildContext,
  { mint }: { readonly mint: Address },
): Promise<BuiltOrder> {
  const { deployment } = context;
  const coin = await readCoin(context, mint);
  const crew = coin.hasCrew ? await readCrew(context, mint) : null;

  const instruction = await getPublicClaimCreatorFeesInstructionAsync(
    {
      coin: (await coinPda(deployment, mint)).address,
      creator: coin.creator,
      ...(crew === null ? {} : { crew: (await crewPda(deployment, mint)).address }),
    },
    { programAddress: deployment.programId },
  );
  // For a crew, the program expects every member's wallet after its own accounts, in the record's order.
  const members = (crew ?? []).map(({ wallet }) => ({ address: wallet, role: AccountRole.WRITABLE }));
  const accounts = [...instruction.accounts, ...members];

  // The payout is not counted: the network takes the fee before it arrives.
  const units = crew === null ? ORDER_UNITS.claimCreatorFees : ORDER_UNITS.claimCrewFees;
  return buildWithinBalance(context, [{ ...instruction, accounts }], 0n, units);
}
