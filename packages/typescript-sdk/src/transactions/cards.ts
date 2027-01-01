import type { Address } from '@solana/kit';
import { readRows } from '../accounts/decode.js';
import { tokenAccountPda } from '../addresses.js';
import { getPublicRedeemCardNftInstructionAsync } from '../generated/onlyclankers/index.js';
import type { BuildContext, TransactionContext } from './build.js';
import { ORDER_UNITS, unitsToFind } from './limits.js';
import { buildWithinBalance, missingTokenAccountRent, type BuiltOrder } from './rent.js';
import { sendAndReport, type ConfirmedWith } from './send.js';

/** The card NFT to turn back into tokens. */
export interface RedeemCardOrder {
  readonly mint: Address;
  /** The address of the NFT. */
  readonly asset: Address;
}

/** Gives a card NFT back and gets the tokens that were locked for it. */
export async function redeemCard(
  context: TransactionContext,
  order: RedeemCardOrder,
): Promise<ConfirmedWith<'card_nft_redeemed'>> {
  return sendAndReport(context, await buildRedeemCard(context, order), 'card_nft_redeemed');
}

/**
 * The transaction of `redeemCard`, unsigned. If Solana has raised its rent since the NFT was made, the transaction also
 * takes the difference from the wallet, which `maxSpendLamports` leaves out, and pays it back at once.
 */
export async function buildRedeemCard(context: BuildContext, { mint, asset }: RedeemCardOrder): Promise<BuiltOrder> {
  const { deployment, wallet } = context;
  const holderTokenAccount = await tokenAccountPda({ owner: wallet.address, mint });
  const {
    accounts: [tokens],
  } = await readRows(context, [holderTokenAccount.address]);
  const instruction = await getPublicRedeemCardNftInstructionAsync(
    { holder: wallet, mint, asset },
    { programAddress: deployment.programId },
  );

  const rent = await missingTokenAccountRent(context, tokens);
  const units = ORDER_UNITS.redeemCard + unitsToFind(holderTokenAccount);
  return buildWithinBalance(context, [instruction], rent, units);
}
