import { AccountRole, type Address, type Instruction } from '@solana/kit';
import { TOKEN_2022_PROGRAM_ID, tokenAccountPda } from '../addresses.js';
import type { BuildContext, TransactionContext } from './build.js';
import { ORDER_UNITS } from './limits.js';
import { buildWithinBalance, type BuiltOrder } from './rent.js';
import { sendAndConfirm, type Confirmed } from './send.js';

/** The number of `CloseAccount` in the token program. */
const CLOSE_ACCOUNT = 9;

/**
 * Closes the wallet's empty token account of a coin and gets its rent back. The first purchase of a coin opens such
 * an account, and it stays when everything is sold. The token program refuses to close one that still holds tokens.
 * Buying the coin again opens a new one.
 */
export async function closeTokenAccount(
  context: TransactionContext,
  order: { readonly mint: Address },
): Promise<Confirmed> {
  return sendAndConfirm(context, await buildCloseTokenAccount(context, order));
}

/** The transaction of `closeTokenAccount`, unsigned. */
export async function buildCloseTokenAccount(
  context: BuildContext,
  { mint }: { readonly mint: Address },
): Promise<BuiltOrder> {
  const { wallet } = context;
  const { address: tokenAccount } = await tokenAccountPda({ owner: wallet.address, mint });
  const instruction: Instruction = {
    programAddress: TOKEN_2022_PROGRAM_ID,
    // The account, who gets its rent, and its owner.
    accounts: [
      { address: tokenAccount, role: AccountRole.WRITABLE },
      { address: wallet.address, role: AccountRole.WRITABLE },
      { address: wallet.address, role: AccountRole.READONLY_SIGNER },
    ],
    data: Uint8Array.of(CLOSE_ACCOUNT),
  };
  return buildWithinBalance(context, [instruction], 0n, ORDER_UNITS.closeTokenAccount);
}
