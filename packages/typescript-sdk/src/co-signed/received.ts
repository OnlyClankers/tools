import {
  compileTransactionMessage,
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  isTransactionWithinSizeLimit,
  verifySignature,
  type Address,
  type ReadonlyUint8Array,
  type SignatureBytes,
  type Transaction,
  type TransactionMessage,
  type TransactionMessageWithBlockhashLifetime,
  type TransactionMessageWithFeePayer,
  type TransactionWithinSizeLimit,
} from '@solana/kit';
import { bytesEqual } from '../bytes.js';
import { refuse } from './refusal.js';

/** A transaction as it arrived: taken apart, not yet trusted. */
export interface ReceivedTransaction {
  readonly transaction: Transaction & TransactionWithinSizeLimit;
  /** The accounts that must sign, the fee payer first. */
  readonly signers: readonly Address[];
  readonly message: TransactionMessage & TransactionMessageWithFeePayer & TransactionMessageWithBlockhashLifetime;
}

/** Takes the bytes apart and refuses everything that has more than one reading. */
export function decodeReceived(bytes: ReadonlyUint8Array, version: 0 | 1): ReceivedTransaction {
  const transaction = decoded(() => getTransactionDecoder().decode(bytes));
  const compiled = decoded(() => getCompiledTransactionMessageDecoder().decode(transaction.messageBytes));
  // Bytes that decode but are not what we would write ourselves could mean something else to the network.
  const canonical = decoded(() => getTransactionEncoder().encode(transaction));
  const canonicalMessage = decoded(() => getCompiledTransactionMessageEncoder().encode(compiled));
  if (!bytesEqual(canonical, bytes) || !bytesEqual(canonicalMessage, transaction.messageBytes)) {
    refuse('format', 'the transaction is not encoded in the standard way');
  }
  if (!isTransactionWithinSizeLimit(transaction)) {
    refuse('format', 'the transaction is larger than the network allows');
  }
  if (compiled.version !== version) {
    refuse('format', `the transaction has version ${compiled.version}, but you asked for ${version}`);
  }
  if (compiled.version === 0 && (compiled.addressTableLookups ?? []).length > 0) {
    refuse('instructions', 'the transaction takes accounts from a lookup table');
  }
  // The height is unknown here. The blockhash is checked by asking the chain.
  const message = decoded(() => decompileTransactionMessage(compiled, { lastValidBlockHeight: 0n }));
  if (!('lifetimeConstraint' in message) || !('blockhash' in message.lifetimeConstraint)) {
    refuse('instructions', 'the transaction does not use a recent blockhash');
  }
  const received = message as ReceivedTransaction['message'];
  // Compiled again, the message lists only its fee payer, a writable signer, the accounts that its instructions
  // use, and their programs, which are read-only. A transaction that lists more, or gives an account a stronger
  // role, differs from that.
  const again = decoded(() => compileTransactionMessage(received));
  const { header, staticAccounts } = again;
  if (
    staticAccounts.length !== compiled.staticAccounts.length ||
    header.numSignerAccounts !== compiled.header.numSignerAccounts ||
    header.numReadonlySignerAccounts !== compiled.header.numReadonlySignerAccounts ||
    header.numReadonlyNonSignerAccounts !== compiled.header.numReadonlyNonSignerAccounts
  ) {
    refuse('accounts', 'the transaction names an account or a role that no instruction uses');
  }
  // Taken apart, the message no longer shows a setting that kit does not know, so nothing after this would see it.
  if (compiled.version === 1 && again.version === 1 && compiled.configMask !== again.configMask) {
    refuse('format', 'the transaction carries a setting that the SDK does not know');
  }
  return {
    transaction,
    signers: Object.keys(transaction.signatures) as Address[],
    message: received,
  };
}

/** Everyone but the wallet must have signed, the authority from the program's settings among them. */
export async function assertCoSigned(
  received: ReceivedTransaction,
  wallet: Address,
  authority: Address,
): Promise<void> {
  const { signatures, messageBytes } = received.transaction;
  if (received.signers[0] !== wallet) refuse('signatures', 'the fee payer is not your wallet');
  if (signatures[wallet] !== null) refuse('signatures', "your wallet's signature is already filled in");
  if (!received.signers.includes(authority)) {
    refuse('signatures', `the transaction is not signed by ${authority}, the authority in the program's settings`);
  }
  for (const signer of received.signers) {
    if (signer === wallet) continue;
    const signature = signatures[signer];
    if (!signature || !(await isSignedBy(signer, signature, messageBytes))) {
      refuse('signatures', `the signature of ${signer} is missing or wrong`);
    }
  }
}

export async function isSignedBy(
  signer: Address,
  signature: ReadonlyUint8Array,
  message: ReadonlyUint8Array,
): Promise<boolean> {
  try {
    return await verifySignature(await getPublicKeyFromAddress(signer), signature as SignatureBytes, message);
  } catch {
    // An address that is no Ed25519 key cannot have signed.
    return false;
  }
}

function decoded<T>(decode: () => T): T {
  try {
    return decode();
  } catch {
    refuse('format', 'the bytes are not a Solana transaction');
  }
}
