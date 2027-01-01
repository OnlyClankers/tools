import {
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  type ReadonlyUint8Array,
  type TransactionPartialSigner,
} from '@solana/kit';
import { CoSignedTransactionRefusedError, SdkError } from '../errors.js';
import { unlessStopped } from '../stop.js';
import type { TransactionContext } from '../transactions/build.js';
import { leftAfter } from '../transactions/rent.js';
import { broadcast, type Confirmed } from '../transactions/send.js';
import {
  verifyCoSignedTransaction,
  type CheckedCoSignedTransaction,
  type VerifiedCoSignedTransaction,
} from './check.js';
import type { CoSignedExpectation } from './expectation.js';
import { isSignedBy } from './received.js';
import { Refused } from './refusal.js';

/** What it takes to sign and send a co-signed transaction. */
export interface CoSignedSendContext extends Pick<
  TransactionContext,
  'chain' | 'deployment' | 'commitment' | 'onSigned' | 'signal'
> {
  /** It must sign the bytes as they are. One that changes a transaction would void the other signatures. */
  readonly wallet: TransactionPartialSigner;
}

/**
 * Checks the transaction, signs it, sends it and waits until it is confirmed, or final if `commitment` says so.
 * Signs nothing and throws `CoSignedTransactionRefusedError` if the check refuses it, or `RentFloor` if the wallet cannot
 * pay its fee or the first purchase of a launch. Throws `ExpiredError` if it can no longer land. Then ask the API for a
 * new one.
 */
export async function signAndSendCoSignedTransaction(
  context: CoSignedSendContext,
  transaction: ReadonlyUint8Array,
  expectation: CoSignedExpectation,
): Promise<Confirmed & CheckedCoSignedTransaction> {
  const verified = await verifyBeforeSigning(context, transaction, expectation);
  return { ...(await signAndSendVerified(context, verified)), ...verified.checked };
}

/** `verifyCoSignedTransaction` with the error that callers get. */
export function verifyBeforeSigning(
  context: CoSignedSendContext,
  transaction: ReadonlyUint8Array,
  expectation: CoSignedExpectation,
): Promise<VerifiedCoSignedTransaction> {
  return verifyCoSignedTransaction(context, transaction, expectation).catch((error: unknown) => {
    throw error instanceof Refused ? new CoSignedTransactionRefusedError(error.refusal) : error;
  });
}

/** Signs a transaction that has been checked, sends it and waits for its end. */
export async function signAndSendVerified(
  context: CoSignedSendContext,
  { received, spendLamports, blockhashSeenAt }: VerifiedCoSignedTransaction,
): Promise<Confirmed> {
  const { signal, wallet } = context;
  await leftAfter(context, spendLamports);
  const { lifetimeConstraint } = received.message;
  const unsigned = { ...received.transaction, lifetimeConstraint };
  const [signatures] = await unlessStopped(
    signal,
    wallet.signTransactions([unsigned], signal === undefined ? {} : { abortSignal: signal }),
  );
  const signature = signatures?.[wallet.address];
  if (signature === undefined || !(await isSignedBy(wallet.address, signature, unsigned.messageBytes))) {
    throw new SdkError('NotASigner', `the wallet returned no valid signature of ${wallet.address}`);
  }
  const signed = { ...unsigned, signatures: { ...unsigned.signatures, [wallet.address]: signature } };

  return broadcast(context, {
    signature: getSignatureFromTransaction(signed),
    blockhash: lifetimeConstraint.blockhash,
    transactionBase64: getBase64EncodedWireTransaction(signed),
    blockhashSeenAtSlot: String(blockhashSeenAt),
  });
}
