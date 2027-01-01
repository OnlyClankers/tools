import {
  assertIsTransactionMessageWithinSizeLimit,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageComputeUnitPrice,
  signTransactionMessageWithSigners,
  type Blockhash,
  type CompiledTransactionMessage,
  type Instruction,
} from '@solana/kit';
import type { Chain, SignatureStatus } from '../chain/chain.js';
import { landedTransaction } from '../chain/landed.js';
import type { ReadContext } from '../context.js';
import {
  ExpiredError,
  SdkError,
  TransactionFailedError,
  UnconfirmedError,
  type ChainFailure,
  type SentTransaction,
} from '../errors.js';
import { eventsIn } from '../events.js';
import type { ProgramEvents } from '../generated/events.js';
import { pause, unlessStopped, within } from '../stop.js';
import type { BuiltTransaction, TransactionContext } from './build.js';
import { defaultUnits } from './limits.js';
import { BASE_FEE_LAMPORTS, lamportsFor } from './priority-fee.js';

const POLL_INTERVAL_MS = 1_000;
/**
 * Most transactions land within seconds, and one that has not landed has expired after half a minute. The rest of
 * the time is for an RPC that is behind or out of reach.
 */
const CONFIRM_TIMEOUT_MS = 300_000;
/** The signed bytes go out again on every second poll, in case the first ones were lost. They can land only once. */
const RESEND_EVERY = 2;
/** The longest wait for an answer that a transaction can do without. */
const SPARE_ANSWER_TIMEOUT_MS = 1_000;
/** The same for what a transaction did, once it has landed. */
const EVENT_TIMEOUT_MS = 10_000;

/** A transaction that landed and succeeded, as surely as `commitment` asks for. */
export interface Confirmed {
  readonly signature: string;
  readonly slot: bigint;
  /**
   * What the network took: 5,000 lamports for each signature, and the priority fee. The limit of 50,000,000 lamports
   * is for the priority fee alone. The fee of a trade is not in it: a quote has that one, as `feeLamports`.
   */
  readonly networkFeeLamports: bigint;
}

/** The same with what the program reported about it. */
export interface ConfirmedWith<Kind extends keyof ProgramEvents> extends Confirmed {
  /** What happened, with the amounts. `null` if the RPC could not show it: the transaction landed all the same. */
  readonly event: ProgramEvents[Kind] | null;
}

/**
 * Signs and sends a transaction, and waits until it is confirmed, or final if `commitment` says so. That
 * usually takes seconds. It gives up five minutes after the sending. It never sends a second transaction: throws
 * `ExpiredError` once it is proven that this one can no longer land, `UnconfirmedError` if nobody could say, and
 * `TransactionFailedError` if it landed and failed, which costs its fee.
 */
export async function sendAndConfirm(context: TransactionContext, transaction: BuiltTransaction): Promise<Confirmed> {
  const { chain, signal } = context;
  const { message, builtWith } = transaction;
  const { blockhash } = message.lifetimeConstraint;
  try {
    assertIsTransactionMessageWithinSizeLimit(message);
  } catch (cause) {
    throw new SdkError('TooLarge', 'the transaction is larger than the network allows', {}, { cause });
  }
  // Asked before the wallet signs and awaited after it, so that the question holds nothing back.
  const asked = chain.isBlockhashValid(blockhash, 'confirmed').catch(() => undefined);
  const signed = await unlessStopped(
    signal,
    signTransactionMessageWithSigners(message, signal === undefined ? {} : { abortSignal: signal }),
  );
  const seen = await within(SPARE_ANSWER_TIMEOUT_MS, asked, signal);
  // A wallet may put in another blockhash while it signs, and then the transaction lives longer.
  const { lifetimeToken: lifetime } = getCompiledTransactionMessageDecoder().decode(signed.messageBytes);
  let seenAt = lifetime === blockhash && seen?.valid === true ? seen.slot : undefined;
  // If the wallet signs too late, nobody sees the blockhash valid any more, but it was when the RPC named it. That slot
  // says nothing about a blockhash that was put in later: a node that has not heard of that one would seem to say that it
  // has expired.
  if (lifetime === builtWith.blockhash) seenAt ??= builtWith.slot;
  return broadcast(context, {
    signature: getSignatureFromTransaction(signed),
    blockhash: lifetime,
    transactionBase64: getBase64EncodedWireTransaction(signed),
    blockhashSeenAtSlot: seenAt?.toString() ?? null,
  });
}

/**
 * Says what became of a transaction that was signed before: `onSigned` gave it to you, or an `UnconfirmedError` did.
 * It sends the same bytes again and waits like the call that made them, and it ends in the same ways. They can land
 * only once, however often they are sent. If you stop it, even before it has begun, you get an `UnconfirmedError`: the
 * transaction may have been sent long ago.
 */
export async function confirmTransaction(
  context: ReadContext & Pick<TransactionContext, 'commitment'>,
  transaction: SentTransaction,
): Promise<Confirmed> {
  const { signature, blockhash, blockhashSeenAtSlot } = transaction;
  const isSlot = blockhashSeenAtSlot === null || /^\d+$/.test(blockhashSeenAtSlot);
  const signed = isSlot ? decodeSigned(transaction.transactionBase64) : null;
  if (signed?.signature !== signature || signed.blockhash !== blockhash) {
    throw new SdkError('InvalidArgument', '`transaction` is not one that `onSigned` or an `UnconfirmedError` gave you');
  }
  return sendAndWait(context, transaction);
}

/** Takes the signature, the blockhash, the fee and the instructions out of signed bytes. `null` if they are none. */
function decodeSigned(transactionBase64: string): {
  readonly signature: string;
  readonly blockhash: string;
  readonly networkFeeLamports: bigint;
  readonly instructionAt: (index: number) => Instruction | undefined;
} | null {
  try {
    const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(transactionBase64));
    const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    return {
      signature: getSignatureFromTransaction(transaction),
      blockhash: compiled.lifetimeToken,
      networkFeeLamports: feeOf(compiled),
      instructionAt(index) {
        const [program, data] =
          compiled.version === 1
            ? [
                compiled.instructionHeaders[index]?.programAccountIndex,
                compiled.instructionPayloads[index]?.instructionData,
              ]
            : [compiled.instructions[index]?.programAddressIndex, compiled.instructions[index]?.data];
        return program === undefined ? undefined : { programAddress: compiled.staticAccounts[program]!, data };
      },
    };
  } catch {
    return null;
  }
}

/** What the network takes for a transaction. The wallet may have changed the fee while it signed. */
function feeOf(compiled: CompiledTransactionMessage): bigint {
  const signatures = BigInt(compiled.header.numSignerAccounts) * BASE_FEE_LAMPORTS;
  if (compiled.version === 1) {
    // The priority fee is the only one of these values with 64 bits.
    const priorityFee = compiled.configValues.find(({ kind }) => kind === 'u64');
    return signatures + BigInt(priorityFee?.value ?? 0);
  }
  const { staticAccounts, version } = compiled;
  const instructions = compiled.instructions.map(({ programAddressIndex, data }) => ({
    programAddress: staticAccounts[programAddressIndex]!,
    data,
  }));
  const units = getTransactionMessageComputeUnitLimit({ version, instructions }) ?? defaultUnits(instructions);
  const price = getTransactionMessageComputeUnitPrice({ version, instructions }) ?? 0n;
  return signatures + lamportsFor(price, units);
}

/** `sendAndConfirm`, and then reads back which of these events the transaction caused. */
export async function sendAndReport<Kind extends keyof ProgramEvents>(
  context: TransactionContext,
  transaction: BuiltTransaction,
  ...kinds: readonly Kind[]
): Promise<ConfirmedWith<Kind>> {
  const confirmed = await sendAndConfirm(context, transaction);
  // Nothing that goes wrong from here on may look like a failed transaction.
  const reading = landedTransaction(context, confirmed.signature).then((landed) =>
    landed === null ? [] : eventsIn(context.deployment, landed),
  );
  const events = await within(EVENT_TIMEOUT_MS, reading, context.signal).catch(() => undefined);
  const found = events?.find(({ kind }) => (kinds as readonly string[]).includes(kind));
  return { ...confirmed, event: (found as ProgramEvents[Kind] | undefined) ?? null };
}

/** Hands over a transaction that was just signed, sends it and waits for its end. */
export async function broadcast(
  context: Omit<TransactionContext, 'wallet' | 'settings'>,
  transaction: SentTransaction,
): Promise<Confirmed> {
  const { signal, onSigned } = context;
  signal?.throwIfAborted();
  await onSigned?.(transaction);
  signal?.throwIfAborted();
  return sendAndWait(context, transaction);
}

/** From here on the network may have the transaction, so every stop is an `UnconfirmedError`. */
async function sendAndWait(
  { chain, deployment, commitment = 'confirmed', signal }: ReadContext & Pick<TransactionContext, 'commitment'>,
  transaction: SentTransaction,
): Promise<Confirmed> {
  const { signature, blockhash, transactionBase64, blockhashSeenAtSlot } = transaction;
  const signed = decodeSigned(transactionBase64);
  if (signed === null) throw new Error('a signed transaction can always be read');
  if (signal?.aborted === true) throw new UnconfirmedError(transaction);

  const expiry = new BlockhashExpiry(
    chain,
    blockhash as Blockhash,
    blockhashSeenAtSlot === null ? undefined : BigInt(blockhashSeenAtSlot),
    signal,
  );
  // Why the RPC has not taken the transaction. Once it has, a later refusal is only about the repetition.
  let refused: ErrorOptions | undefined;
  let taken = false;
  const unconfirmed = (): UnconfirmedError =>
    new UnconfirmedError({ ...transaction, blockhashSeenAtSlot: expiry.seenAt?.toString() ?? null }, refused);
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  const wait = async <T>(work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(unconfirmed()), Math.max(0, deadline - Date.now()));
    });
    try {
      return await unlessStopped(signal, Promise.race([work, late]));
    } catch {
      // The time is up, or you stopped it. The work itself never fails.
      throw unconfirmed();
    } finally {
      clearTimeout(timer);
    }
  };
  // Whatever happens to the answer, the network may have the transaction. Only its status counts. A `Chain` of your own
  // may also throw before it returns a promise, and inside an `async` function that is a refusal like any other.
  const send = (): Promise<unknown> => {
    const sending = (async () => chain.send(transactionBase64))().then(
      () => {
        taken = true;
        refused = undefined;
      },
      (cause: unknown) => {
        if (!taken) refused = { cause };
      },
    );
    return wait(within(SPARE_ANSWER_TIMEOUT_MS, sending, signal));
  };
  await send();

  let expiredAt: bigint | undefined;
  for (let poll = 1; ; poll++) {
    if (poll % RESEND_EVERY === 0) await send();
    const end = await wait(endOf(chain, signature, expiry, commitment).catch(() => undefined));
    if (end?.kind === 'landed') return { signature, slot: end.slot, networkFeeLamports: signed.networkFeeLamports };
    if (end?.kind === 'failed') {
      throw new TransactionFailedError(end.failure, { deployment, instructionAt: signed.instructionAt, signature });
    }
    if (end?.kind === 'expired') {
      // "It never landed" gets a trade made again, so one wrong answer must not be enough.
      if (expiredAt !== undefined && end.slot > expiredAt) throw new ExpiredError(signature, refused);
      expiredAt ??= end.slot;
    }
    // Ends the loop too, when the time is up.
    await wait(pause(POLL_INTERVAL_MS, signal));
  }
}

/** How long the network may take to show a transaction that somebody else says has landed. */
const LANDED_TIMEOUT_MS = 30_000;

/** The slot in which a transaction landed and succeeded, or `null` if the network does not say so. */
export async function landedSlot(
  { chain, commitment = 'confirmed', signal }: Pick<TransactionContext, 'chain' | 'commitment' | 'signal'>,
  signature: string,
): Promise<bigint | null> {
  const deadline = Date.now() + LANDED_TIMEOUT_MS;
  for (;;) {
    const answer = await unlessStopped(
      signal,
      (async () => chain.signatureStatus(signature, true, commitment))().catch(() => null),
    );
    const end = answer && endFrom(answer, STILL_OPEN, commitment);
    if (end?.kind === 'landed') return end.slot;
    if (end?.kind === 'failed' || Date.now() > deadline) return null;
    await pause(POLL_INTERVAL_MS, signal);
  }
}

/** Whether a transaction can still land. The answer is only good from this slot on. */
interface Expiry {
  readonly expired: boolean;
  readonly slot: bigint;
}

/** As long as nobody has said otherwise. */
const STILL_OPEN: Expiry = { expired: false, slot: 0n };

/**
 * Asks whether a transaction can still land. It has expired once the network has said that its blockhash is valid, and
 * then that it no longer is. The block height that an RPC names as the last one for a blockhash is not enough: if that is
 * wrong, a trade is made twice.
 */
class BlockhashExpiry {
  readonly #chain: Chain;
  readonly #blockhash: Blockhash;
  readonly #signal: AbortSignal | undefined;
  /** A slot in which the blockhash was valid. */
  seenAt: bigint | undefined;
  /** The question that is still open. */
  #asked: Promise<Expiry> | undefined;

  constructor(chain: Chain, blockhash: Blockhash, seenAt?: bigint, signal?: AbortSignal) {
    this.#chain = chain;
    this.#blockhash = blockhash;
    this.seenAt = seenAt;
    this.#signal = signal;
  }

  /**
   * An answer that takes long must not keep the caller from looking whether the transaction has landed. It counts the
   * next time.
   */
  async ask(): Promise<Expiry> {
    this.#asked ??= this.#read().catch(() => STILL_OPEN);
    const answer = await within(SPARE_ANSWER_TIMEOUT_MS, this.#asked, this.#signal);
    if (answer === undefined) return STILL_OPEN;
    this.#asked = undefined;
    return answer;
  }

  async #read(): Promise<Expiry> {
    if (this.seenAt === undefined) {
      const { valid, slot } = await this.#chain.isBlockhashValid(this.#blockhash, 'confirmed');
      if (valid) this.seenAt = slot;
      return { expired: false, slot };
    }
    const { valid, slot } = await this.#chain.isBlockhashValid(this.#blockhash, 'finalized');
    // A node that has not reached that slot calls the blockhash invalid because it does not know it yet.
    return { expired: !valid && slot >= this.seenAt, slot };
  }
}

/** What became of a transaction. */
type End =
  | { readonly kind: 'landed'; readonly slot: bigint }
  | { readonly kind: 'failed'; readonly failure: ChainFailure }
  | { readonly kind: 'expired'; readonly slot: bigint };

/** Asks for the end of a transaction. `undefined` while it is open. */
async function endOf(
  chain: Chain,
  signature: string,
  expiry: BlockhashExpiry,
  commitment: 'confirmed' | 'finalized',
): Promise<End | undefined> {
  // First whether it can still land, then whether it did. The other way round, a transaction that lands
  // between the two questions would look lost.
  const answered = await expiry.ask();
  if (!answered.expired) {
    const end = endFrom(await chain.signatureStatus(signature), answered, commitment);
    // It may have landed long ago if its blockhash was never valid when somebody looked, or if the RPC does not say.
    if (end !== undefined || (expiry.seenAt !== undefined && answered !== STILL_OPEN)) return end;
  }
  // A node forgets what landed more than about a minute ago. It is then only in the node's history.
  return endFrom(await chain.signatureStatus(signature, true), answered, commitment);
}

/** The end that a status says, if it was read after `expiry`. */
function endFrom(
  { slot: readAt, status }: { readonly slot: bigint; readonly status: SignatureStatus | null },
  { expired, slot }: Expiry,
  commitment: 'confirmed' | 'finalized',
): End | undefined {
  if (status === null) {
    // A node that is behind has not seen all the blocks in which the transaction could be.
    return expired && readAt >= slot ? { kind: 'expired', slot } : undefined;
  }
  // A block that can still be dropped takes a failure with it too, and the transaction can then succeed in another.
  const { confirmationStatus: reached, failure } = status;
  if (reached !== 'finalized' && (reached !== 'confirmed' || commitment === 'finalized')) return undefined;
  return failure === null ? { kind: 'landed', slot: status.slot } : { kind: 'failed', failure };
}
