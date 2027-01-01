import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash,
  type Instruction,
  type TransactionMessage,
  type TransactionMessageWithBlockhashLifetime,
  type TransactionMessageWithFeePayerSigner,
  type TransactionModifyingSigner,
  type TransactionPartialSigner,
} from '@solana/kit';
import type { ReadContext } from '../context.js';
import { SdkError, type SentTransaction } from '../errors.js';
import { unlessStopped } from '../stop.js';
import { assertOptions } from '../units.js';
import { MAX_COMPUTE_UNITS, MAX_LOADED_ACCOUNTS_DATA, UNITS_PER_INSTRUCTION } from './limits.js';
import {
  currentPriorityFee,
  lamportsFor,
  resolveSettings,
  unitPriceFor,
  writableAccounts,
  type TransactionSettings,
} from './priority-fee.js';

/** A wallet that signs by itself, like the key pairs of `@solana/kit`, or one that may change a transaction first. */
export type Wallet = TransactionPartialSigner | TransactionModifyingSigner;

/** What building a transaction needs: where it goes, who signs and pays, and what it may cost. */
export interface BuildContext extends ReadContext {
  readonly wallet: Wallet;
  readonly settings?: Partial<TransactionSettings> | undefined;
}

/** What sending one needs on top. */
export interface TransactionContext extends BuildContext {
  /**
   * When the call returns. `confirmed`, the default, is when the network has voted for its block. `finalized` is when
   * that block can never be rolled back, on mainnet usually less than a second later.
   */
  readonly commitment?: 'confirmed' | 'finalized' | undefined;
  /**
   * Gets the signed transaction before it leaves. Save it, and after a crash `confirmTransaction` says what became
   * of it. If this function throws, nothing is sent. What you saved need not have been sent.
   */
  readonly onSigned?: ((transaction: SentTransaction) => void | Promise<void>) | undefined;
  /**
   * Ends the call at once. Before the transaction is sent, the call throws the signal's reason and nothing is
   * sent. After that it can still land, and `UnconfirmedError` holds it.
   */
  readonly signal?: AbortSignal | undefined;
}

/**
 * A transaction that nobody has signed yet. The network takes it for about half a minute after it was built: sign and send
 * it by then, or build a new one. One that is sent later ends in an `ExpiredError`.
 */
export interface BuiltTransaction {
  readonly message: TransactionMessage & TransactionMessageWithFeePayerSigner & TransactionMessageWithBlockhashLifetime;
  /** The blockhash that it was built with, and a slot in which the network took it. */
  readonly builtWith: { readonly blockhash: Blockhash; readonly slot: bigint };
  readonly computeUnitLimit: number;
  readonly priorityFeeLamports: bigint;
}

/** What your own instructions may use. */
export interface TransactionLimits {
  /**
   * The most compute units that the transaction may use, a whole number up to 1,400,000. It fails if it needs more, and
   * the priority fee counts all of them. 200,000 for each instruction if you leave it out.
   */
  readonly computeUnitLimit?: number | undefined;
}

/** Adds the compute limit, the priority fee and a blockhash to your instructions. Send the result with `sendAndConfirm`. */
export async function buildTransaction(
  context: BuildContext,
  instructions: readonly Instruction[],
  limits: TransactionLimits = {},
): Promise<BuiltTransaction> {
  if (instructions.length === 0) throw new SdkError('InvalidArgument', 'a transaction needs at least one instruction');
  assertOptions('the limits of a transaction', limits, ['computeUnitLimit']);
  const { computeUnitLimit = Math.min(UNITS_PER_INSTRUCTION * instructions.length, MAX_COMPUTE_UNITS) } = limits;
  if (!(Number.isInteger(computeUnitLimit) && computeUnitLimit > 0 && computeUnitLimit <= MAX_COMPUTE_UNITS)) {
    throw new SdkError('InvalidArgument', `\`computeUnitLimit\` must be a whole number from 1 to ${MAX_COMPUTE_UNITS}`);
  }
  const { chain, wallet, signal } = context;
  const settings = resolveSettings(context.settings);
  const fee = await currentPriorityFee(context, writableAccounts(instructions), computeUnitLimit, settings);
  const unitPrice = unitPriceFor(fee, computeUnitLimit);
  // Read last, because a blockhash is good for about half a minute only.
  const { slot, ...lifetime } = await unlessStopped(signal, chain.latestBlockhash());
  return {
    message: pipe(
      emptyMessage(settings.version, { computeUnitLimit, unitPrice, fee }),
      (message) => setTransactionMessageFeePayerSigner(wallet, message),
      (message) => setTransactionMessageLifetimeUsingBlockhash(lifetime, message),
      (message) => appendTransactionMessageInstructions(instructions, message),
    ),
    builtWith: { blockhash: lifetime.blockhash, slot },
    computeUnitLimit,
    // Version 0 pays a whole price for each unit. Above a million units that can come to a lamport less.
    priorityFeeLamports: settings.version === 1 ? fee : lamportsFor(unitPrice, computeUnitLimit),
  };
}

interface Budget {
  readonly computeUnitLimit: number;
  readonly unitPrice: bigint;
  readonly fee: bigint;
}

/**
 * Version 1 carries its limits and its whole fee in a field of its own, version 0 its limit and a price for each unit as
 * two instructions in front of the others.
 */
function emptyMessage(version: 0 | 1, { computeUnitLimit, unitPrice, fee }: Budget): TransactionMessage {
  if (version === 1) {
    const config = {
      computeUnitLimit,
      priorityFeeLamports: fee,
      loadedAccountsDataSizeLimit: MAX_LOADED_ACCOUNTS_DATA,
    };
    return setTransactionMessageConfig(config, createTransactionMessage({ version }));
  }
  const limited = setTransactionMessageComputeUnitLimit(computeUnitLimit, createTransactionMessage({ version }));
  return setTransactionMessageComputeUnitPrice(unitPrice, limited);
}
