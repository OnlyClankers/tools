import type { Address, Blockhash, Commitment, ReadonlyUint8Array } from '@solana/kit';
import type { ChainFailure } from '../errors.js';

/**
 * What the SDK reads from Solana and sends to it. `createChain` gives you one for an RPC. Write your
 * own to use another transport, or a fake one in tests.
 *
 * State is read as of the newest confirmed block, which the network has voted for. Whether a
 * transaction can still land is decided on finalized blocks only, which can never be rolled back.
 */
export interface Chain {
  /** The hash of the network's first block, which tells mainnet and devnet apart. */
  genesisHash(): Promise<string>;
  /** Reads up to 100 accounts, all at one slot, and says at which. A missing account is `null`. */
  readAccounts(
    addresses: readonly Address[],
  ): Promise<{ readonly slot: bigint; readonly accounts: readonly (AccountInfo | null)[] }>;
  /** The lamports that an account holds, 0 if it does not exist. */
  balance(account: Address): Promise<bigint>;
  /** The least balance an account of this size must hold. */
  rentExemptionLamports(space: number): Promise<bigint>;
  /**
   * A blockhash for a new transaction, the last block it can land in, and the slot of the answer. The slot must come from
   * the same answer of the same node: the SDK takes the blockhash for known from there on.
   */
  latestBlockhash(): Promise<{
    readonly blockhash: Blockhash;
    readonly lastValidBlockHeight: bigint;
    readonly slot: bigint;
  }>;
  /**
   * Whether the network still takes transactions with this blockhash, as of the block in this slot. Both must come
   * from one answer of one node: the SDK uses them to prove that a transaction has expired.
   */
  isBlockhashValid(
    blockhash: Blockhash,
    commitment: 'confirmed' | 'finalized',
  ): Promise<{ readonly valid: boolean; readonly slot: bigint }>;
  /** Hands a signed transaction to the network and returns its signature. It has not landed yet. */
  send(transactionBase64: string): Promise<string>;
  /**
   * What the node knows about a transaction, and the slot it answered at. `status` is `null` if it knows
   * nothing. Without `searchHistory` it looks at recent transactions only. With it, it looks only at blocks that have
   * reached `commitment`, or at final ones if you leave that out.
   * Throw if the history cannot be searched: once a transaction has expired, `null` means that it never landed.
   */
  signatureStatus(
    signature: string,
    searchHistory?: boolean,
    commitment?: 'confirmed' | 'finalized',
  ): Promise<{ readonly slot: bigint; readonly status: SignatureStatus | null }>;
  /** A transaction that landed, or `null`. */
  transaction(signature: string): Promise<LandedTransaction | null>;
  /**
   * For each recent block, the lowest fee that landed on these accounts, in millionths of a lamport for each
   * compute unit.
   */
  recentPrioritizationFees?(accounts: readonly Address[]): Promise<readonly bigint[]>;
}

/** An account as it stands on chain. */
export interface AccountInfo {
  readonly owner: Address;
  readonly data: ReadonlyUint8Array;
  readonly lamports: bigint;
}

/** What became of a transaction. */
export interface SignatureStatus {
  readonly slot: bigint;
  readonly confirmationStatus: Commitment | null;
  /** Why it failed, or `null` if it succeeded. */
  readonly failure: ChainFailure | null;
}

/** A transaction in a block, whether it succeeded or failed there. */
export interface LandedTransaction {
  readonly slot: bigint;
  readonly failed: boolean;
  /** What the network took for the signatures and as priority fee. */
  readonly networkFeeLamports: bigint;
  /** The instructions that programs called themselves. Events are among them. */
  readonly innerInstructions: readonly {
    readonly programAddress: Address;
    readonly accounts: readonly Address[];
    readonly data: ReadonlyUint8Array;
  }[];
}
