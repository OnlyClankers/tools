import {
  getBase58Encoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type GetSignatureStatusesApi,
  type ReadonlyUint8Array,
  type Rpc,
  type Signature,
  type SolanaRpcApi,
} from '@solana/kit';
import type { ReadContext } from '../context.js';
import { SdkError, type ChainFailure } from '../errors.js';
import { unlessStopped } from '../stop.js';
import type { AccountInfo, Chain, LandedTransaction, SignatureStatus } from './chain.js';
import { withReadRetry } from './retry.js';
import { createRpc, namedRpcError } from './rpc.js';

/** The most accounts for which an RPC reports priority fees in one call. */
const PRIORITY_FEE_ACCOUNTS = 128;

/**
 * A `Chain` for a Solana RPC: its URL, or an RPC client of `@solana/kit` with your own headers and
 * limits. A URL gets a timeout of 8 seconds. A read that got no answer is tried again for up to
 * 25 seconds, so it can take 33. Sending is never repeated here.
 *
 * Take an RPC that keeps the history of transactions. That a transaction never landed rests on its word.
 */
export function createChain(rpc: string | Rpc<SolanaRpcApi>): Chain {
  return new RpcChain(rpc);
}

/** Throws if the RPC belongs to another network than the deployment. */
export async function assertCluster({ chain, deployment, signal }: ReadContext): Promise<void> {
  const genesisHash = await unlessStopped(signal, chain.genesisHash());
  if (genesisHash !== deployment.genesisHash) {
    throw new SdkError('WrongCluster', 'the RPC belongs to another network than the deployment', {
      expected: deployment.genesisHash,
      actual: genesisHash,
    });
  }
}

class RpcChain implements Chain {
  readonly #rpc: Rpc<SolanaRpcApi>;

  constructor(rpc: string | Rpc<SolanaRpcApi>) {
    this.#rpc = typeof rpc === 'string' ? createRpc(rpc) : rpc;
  }

  genesisHash(): Promise<string> {
    return this.#read(
      'getGenesisHash',
      () => this.#rpc.getGenesisHash().send(),
      (hash) => textIn(hash),
    );
  }

  readAccounts(
    addresses: readonly Address[],
  ): Promise<{ readonly slot: bigint; readonly accounts: readonly (AccountInfo | null)[] }> {
    return this.#read(
      'getMultipleAccounts',
      () => this.#rpc.getMultipleAccounts(addresses, { commitment: 'confirmed', encoding: 'base64' }).send(),
      ({ context, value }) => {
        // One row too few, and every account after it would get its neighbor's data.
        if (value.length !== addresses.length) {
          throw new BadAnswer(`${value.length} rows for ${addresses.length} accounts`);
        }
        return { slot: numberIn(context.slot), accounts: value.map(accountFromRow) };
      },
    );
  }

  balance(account: Address): Promise<bigint> {
    return this.#read(
      'getBalance',
      () => this.#rpc.getBalance(account, { commitment: 'confirmed' }).send(),
      ({ value }) => numberIn(value),
    );
  }

  rentExemptionLamports(space: number): Promise<bigint> {
    return this.#read(
      'getMinimumBalanceForRentExemption',
      () => this.#rpc.getMinimumBalanceForRentExemption(BigInt(space), { commitment: 'confirmed' }).send(),
      (lamports) => numberIn(lamports),
    );
  }

  latestBlockhash(): ReturnType<Chain['latestBlockhash']> {
    return this.#read(
      'getLatestBlockhash',
      () => this.#rpc.getLatestBlockhash({ commitment: 'confirmed' }).send(),
      ({ context, value: { blockhash, lastValidBlockHeight } }) => ({
        blockhash: textIn(blockhash),
        lastValidBlockHeight: numberIn(lastValidBlockHeight),
        slot: numberIn(context.slot),
      }),
    );
  }

  isBlockhashValid(
    blockhash: Blockhash,
    commitment: 'confirmed' | 'finalized',
  ): Promise<{ readonly valid: boolean; readonly slot: bigint }> {
    return this.#read(
      'isBlockhashValid',
      () => this.#rpc.isBlockhashValid(blockhash, { commitment }).send(),
      ({ context, value }) => {
        if (typeof value !== 'boolean') throw new BadAnswer('neither yes nor no');
        return { valid: value, slot: numberIn(context.slot) };
      },
    );
  }

  async send(transactionBase64: string): Promise<string> {
    let signature: string;
    try {
      signature = await this.#rpc
        .sendTransaction(transactionBase64 as Base64EncodedWireTransaction, {
          encoding: 'base64',
          // An RPC that is a moment behind would hold back what the chain takes.
          skipPreflight: true,
        })
        .send();
    } catch (error) {
      throw namedRpcError(error, 'sendTransaction');
    }
    return taken('sendTransaction', signature, textIn);
  }

  signatureStatus(
    signature: string,
    searchHistory = false,
    commitment: 'confirmed' | 'finalized' = 'finalized',
  ): Promise<{ readonly slot: bigint; readonly status: SignatureStatus | null }> {
    // Kit has no type for the commitment yet, and an RPC on Agave before 4.4 ignores it.
    const config = { searchTransactionHistory: searchHistory, ...(searchHistory && { commitment }) };
    return this.#read(
      'getSignatureStatuses',
      () => this.#rpc.getSignatureStatuses([signature as Signature], config).send(),
      ({ context, value: [status] }) => {
        // Taken for "never seen", an empty answer would get the transaction sent a second time.
        if (status === undefined) throw new BadAnswer('nothing about the transaction');
        return { slot: numberIn(context.slot), status: signatureStatusFrom(status) };
      },
    );
  }

  transaction(signature: string): Promise<LandedTransaction | null> {
    return this.#read(
      'getTransaction',
      () =>
        this.#rpc
          .getTransaction(signature as Signature, {
            commitment: 'confirmed',
            encoding: 'base64',
            maxSupportedTransactionVersion: 1,
          })
          .send(),
      (landed) => {
        if (landed === null) return null;
        const { meta, slot, transaction } = landed;
        if (meta === null) throw new BadAnswer('a transaction without its result');
        if (!meta.innerInstructions) throw new BadAnswer('a transaction without its inner instructions');

        const { messageBytes } = getTransactionDecoder().decode(bytesIn(transaction));
        const { staticAccounts } = getCompiledTransactionMessageDecoder().decode(messageBytes);
        const { writable = [], readonly: readable = [] } = meta.loadedAddresses ?? {};
        // A text would be spread into its letters.
        if (![writable, readable].every(Array.isArray)) throw new BadAnswer('no list of accounts where one belongs');
        const accounts = [...staticAccounts, ...[...writable, ...readable].map((account) => textIn(account))];
        const accountAt = (index: number | bigint): Address => {
          const account = accounts[Number(index)];
          if (account === undefined) throw new BadAnswer('an instruction with an unknown account');
          return account;
        };
        return {
          slot: numberIn(slot),
          failed: failureFrom(meta.err) !== null,
          networkFeeLamports: numberIn(meta.fee),
          innerInstructions: meta.innerInstructions.flatMap(({ instructions }) =>
            instructions.map((instruction) => ({
              programAddress: accountAt(instruction.programIdIndex),
              accounts: instruction.accounts.map(accountAt),
              data: getBase58Encoder().encode(instruction.data),
            })),
          ),
        };
      },
    );
  }

  recentPrioritizationFees(accounts: readonly Address[]): Promise<readonly bigint[]> {
    return this.#read(
      'getRecentPrioritizationFees',
      () => this.#rpc.getRecentPrioritizationFees(accounts.slice(0, PRIORITY_FEE_ACCOUNTS)).send(),
      (fees) => fees.map(({ prioritizationFee }) => numberIn(prioritizationFee)),
    );
  }

  /** Asks the RPC, and has `take` make of the answer what the SDK needs. */
  async #read<Answer, T>(method: string, ask: () => Promise<Answer>, take: (answer: Answer) => T): Promise<T> {
    const answer = await withReadRetry(async () => {
      try {
        return await ask();
      } catch (error) {
        throw namedRpcError(error, method);
      }
    });
    return taken(method, answer, take);
  }
}

/** What `take` makes of the answer to `method`. */
function taken<Answer, T>(method: string, answer: Answer, take: (answer: Answer) => T): T {
  try {
    return take(answer);
  } catch (error) {
    if (error instanceof BadAnswer) throw new SdkError('BadResponse', `${method} answered ${error.message}`);
    // An answer in another form than the RPC's own fails wherever it is first used.
    throw new SdkError('BadResponse', `${method} answered what cannot be read`, {}, { cause: error });
  }
}

/** What is wrong with an answer. `taken` says of which method. */
class BadAnswer extends Error {}

/**
 * Refuses an answer without its number. JavaScript goes on with a text or with nothing: it would join a text to
 * the limits that an amount is added to, and take a slot that is missing for one that has not come yet.
 */
function numberIn(value: unknown): bigint {
  if (typeof value !== 'bigint' || value < 0n) throw new BadAnswer('no number where one belongs');
  return value;
}

/** The same for a text, such as an address or a hash. */
function textIn<Text extends string>(value: Text): Text {
  if (typeof value !== 'string' || value === '') throw new BadAnswer('no text where one belongs');
  return value;
}

/** Bytes as the SDK asks for them. An account without data has an empty text here. */
function bytesIn(value: EncodedBytes): ReadonlyUint8Array {
  if (!Array.isArray(value) || value[1] !== 'base64') throw new BadAnswer('no bytes in base64 where some belong');
  return getBase64Encoder().encode(value[0]);
}

type EncodedBytes = readonly [string, 'base64'];

interface AccountRow {
  readonly owner: Address;
  readonly data: EncodedBytes;
  readonly lamports: bigint;
}

function accountFromRow(row: AccountRow | null): AccountInfo | null {
  if (row === null) return null;
  const { owner, data, lamports } = row;
  return { owner: textIn(owner), data: bytesIn(data), lamports: numberIn(lamports) };
}

type StatusRow = ReturnType<GetSignatureStatusesApi['getSignatureStatuses']>['value'][number];

function signatureStatusFrom(row: StatusRow): SignatureStatus | null {
  if (row === null) return null;
  const { slot, confirmationStatus, err } = row;
  return { slot: numberIn(slot), confirmationStatus, failure: failureFrom(err) };
}

/**
 * Reads why a transaction failed, or `null` if it did not. The reason is a word such as
 * `"MaxLoadedAccountsDataSizeExceeded"`, or an object around it: `{ InstructionError: [2, { Custom: 6004 }] }` or
 * `{ InstructionError: [0, "InvalidArgument"] }`.
 */
function failureFrom(error: unknown): ChainFailure | null {
  if (error === null) return null;
  // Without this field a transaction has neither failed nor landed.
  if (error === undefined) throw new BadAnswer('not whether the transaction failed');
  const { InstructionError: instruction } = error as { readonly InstructionError?: unknown };
  const [index, innermost] = Array.isArray(instruction) ? (instruction as unknown[]) : [null, error];
  const instructionIndex = typeof index === 'bigint' || typeof index === 'number' ? Number(index) : null;
  const { Custom: code } = (innermost ?? {}) as { readonly Custom?: unknown };
  if (typeof code === 'bigint' || typeof code === 'number') {
    return { customCode: Number(code), networkError: null, instructionIndex };
  }
  const word = typeof innermost === 'string' ? innermost : Object.keys(Object(innermost) as object)[0];
  return { customCode: null, networkError: word ?? null, instructionIndex };
}
