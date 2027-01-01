import {
  blockhash,
  decompileTransactionMessage,
  getBase58Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from '@solana/kit';
import {
  DEPLOYMENTS,
  type AccountInfo,
  type Chain,
  type ChainFailure,
  type Deployment,
  type LandedTransaction,
  type SignatureStatus,
} from '@onlyclankers/sdk';

export const BLOCKHASH = blockhash('2wV1Z9XK1r3vYqH8w9t5hQn6jP4sE7dFgUaBcMzLkNxR');

/**
 * What the network asks an account of this size to hold. No Solana network ever had this price, so a
 * price that is written down in the SDK fails the tests.
 */
export const rent = (bytes: number): bigint => (128n + BigInt(bytes)) * 5_000n;

/**
 * Solana in memory. It holds the accounts that a test puts in, remembers the transactions that it was
 * sent, and lets each of them land. A test replaces a method to make the network misbehave.
 */
export class FakeChain implements Chain {
  readonly accounts = new Map<Address, AccountInfo>();
  /** Whose program the accounts of a test belong to. */
  deployment: Deployment = DEPLOYMENTS.mainnet;
  /** The slot at which the accounts are read. */
  slot = 1_000n;
  /** The transactions as they arrived, one for each time that `send` was called. */
  readonly sent: ReadonlyUint8Array[] = [];
  /** Unset, as for an RPC that does not know the method. */
  recentPrioritizationFees?: Chain['recentPrioritizationFees'];
  readonly #landed = new Map<string, LandedTransaction>();

  put(
    address: Address,
    account: { readonly owner: Address; readonly data?: ReadonlyUint8Array; readonly lamports?: bigint },
  ): void {
    const { owner, data = new Uint8Array(), lamports = rent(data.length) } = account;
    this.accounts.set(address, { owner, data, lamports });
  }

  land(signature: string, transaction: Partial<LandedTransaction>): void {
    this.#landed.set(signature, {
      slot: 1_000n,
      failed: false,
      networkFeeLamports: 10_000n,
      innerInstructions: [],
      ...transaction,
    });
  }

  async genesisHash(): Promise<string> {
    return this.deployment.genesisHash;
  }

  async readAccounts(addresses: readonly Address[]): ReturnType<Chain['readAccounts']> {
    return { slot: this.slot, accounts: addresses.map((address) => this.accounts.get(address) ?? null) };
  }

  async balance(address: Address): Promise<bigint> {
    return this.accounts.get(address)?.lamports ?? 0n;
  }

  async rentExemptionLamports(space: number): Promise<bigint> {
    return rent(space);
  }

  async latestBlockhash() {
    return { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n, slot: 1_000n };
  }

  isBlockhashValid: Chain['isBlockhashValid'] = async (hash) => ({ valid: hash === BLOCKHASH, slot: 1_000n });

  async send(transactionBase64: string): Promise<string> {
    const bytes = getBase64Encoder().encode(transactionBase64);
    this.sent.push(bytes);
    return signatureOf(bytes);
  }

  signatureStatus: Chain['signatureStatus'] = async (signature) => {
    const landed = this.sent.some((bytes) => signatureOf(bytes) === signature);
    return { slot: 1_001n, status: landed ? status('finalized') : null };
  };

  async transaction(signature: string): Promise<LandedTransaction | null> {
    return this.#landed.get(signature) ?? null;
  }
}

/** Why a transaction failed: its instruction number 2, the first behind the budget, returned the error `customCode`. */
export const failure = (customCode: number, instructionIndex = 2): ChainFailure => ({
  customCode,
  networkError: null,
  instructionIndex,
});

/** The status of a transaction that landed in slot 1,000, or failed there with the program's error `customCode`. */
export const status = (
  confirmationStatus: SignatureStatus['confirmationStatus'],
  customCode?: number,
): SignatureStatus => ({
  slot: 1_000n,
  confirmationStatus,
  failure: customCode === undefined ? null : failure(customCode),
});

/** A transaction's signature: the first one, which is its fee payer's. */
export function signatureOf(bytes: ReadonlyUint8Array): string {
  const [first] = Object.values(getTransactionDecoder().decode(bytes).signatures);
  return getBase58Decoder().decode(first!);
}

/** The instruction of a program in the last transaction that the chain was sent. */
export function sentInstruction(chain: FakeChain, programAddress: Address): Required<Instruction> {
  const { messageBytes } = getTransactionDecoder().decode(chain.sent.at(-1)!);
  const compiled = getCompiledTransactionMessageDecoder().decode(messageBytes);
  const { instructions } = decompileTransactionMessage(compiled, { lastValidBlockHeight: 0n });
  return instructions.find((instruction) => instruction.programAddress === programAddress) as Required<Instruction>;
}
