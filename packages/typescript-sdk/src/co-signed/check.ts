import {
  appendTransactionMessageInstructions,
  compileTransactionMessage,
  createTransactionMessage,
  decompileTransactionMessage,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from '@solana/kit';
import { COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID } from '../addresses.js';
import { readGlobalConfig, type GlobalConfig } from '../accounts/read.js';
import { bytesEqual } from '../bytes.js';
import type { Chain } from '../chain/chain.js';
import type { ReadContext } from '../context.js';
import { unlessStopped } from '../stop.js';
import { MAX_LOADED_ACCOUNTS_DATA } from '../transactions/limits.js';
import { BASE_FEE_LAMPORTS, cappedPriorityFee, lamportsFor } from '../transactions/priority-fee.js';
import { assertExpectation, type CoSignedExpectation } from './expectation.js';
import { expectedTransaction } from './expected.js';
import type { ExpectedTransaction, Verdict } from './expected-common.js';
import { CO_SIGNED_COMPUTE_UNIT_CAPS, leastUnitsFor, type CoSignedPurpose } from './limits.js';
import { assertCoSigned, decodeReceived, type ReceivedTransaction } from './received.js';
import { Refused, refuse, type CoSignedRefusal } from './refusal.js';

/** What it takes to check a co-signed transaction. */
export interface CoSignedCheckContext extends ReadContext {
  /** The wallet that is going to sign. Nothing is signed here, so its address is enough. */
  readonly wallet: { readonly address: Address };
}

/** What a transaction does that passed the check. */
export interface CheckedCoSignedTransaction {
  /** The signature fee and the priority fee together. */
  readonly networkFeeLamports: bigint;
  /** The mint of the coin that a launch creates. */
  readonly mint?: Address;
  /** The NFT that a card lock creates. */
  readonly asset?: Address;
  /** What a trial ends with: `cleared`, or `caught` if the test was passed too late. */
  readonly verdict?: Verdict;
}

/** Whether a co-signed transaction is safe to sign, and if not, why. */
export type CoSignedCheckResult =
  ({ readonly ok: true } & CheckedCoSignedTransaction) | { readonly ok: false; readonly refusal: CoSignedRefusal };

/** The key in the program's settings that must have signed each transaction. */
const AUTHORITIES = {
  admit: 'admissionAuthority',
  trial: 'trialCloseAuthority',
  accuse: 'trialOpenAuthority',
  launch: 'launchAuthority',
  card_nft: 'cardLockAuthority',
  card_claim_tokens: 'cardClaimAuthority',
  card_claim_nft: 'cardClaimAuthority',
} as const satisfies Record<CoSignedPurpose, keyof GlobalConfig>;

/**
 * Decides whether a transaction that OnlyClankers built and co-signed is safe to sign.
 *
 * It is safe only if it holds exactly the instructions this SDK builds from your request, is signed by
 * the key in the program's settings on chain, and has no higher fee than you agreed to. The rent of the accounts
 * that it creates comes on top. Nothing the API says is trusted.
 *
 * Throws if the RPC does not answer. A transaction that could not be checked is not safe either.
 */
export async function checkCoSignedTransaction(
  context: CoSignedCheckContext,
  transaction: ReadonlyUint8Array,
  expectation: CoSignedExpectation,
): Promise<CoSignedCheckResult> {
  try {
    const { checked } = await verifyCoSignedTransaction(context, transaction, expectation);
    return { ok: true, ...checked };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, refusal: error.refusal };
    throw error;
  }
}

export interface VerifiedCoSignedTransaction {
  readonly received: ReceivedTransaction;
  readonly checked: CheckedCoSignedTransaction;
  /** What it takes from the wallet at least: its fee and the first purchase of a launch. */
  readonly spendLamports: bigint;
  /** A slot in which the network knew the transaction's blockhash. */
  readonly blockhashSeenAt: bigint;
}

/** The same as `checkCoSignedTransaction`, but throws `Refused` and also returns the transaction itself. */
export async function verifyCoSignedTransaction(
  context: CoSignedCheckContext,
  bytes: ReadonlyUint8Array,
  expectation: CoSignedExpectation,
): Promise<VerifiedCoSignedTransaction> {
  assertExpectation(expectation);
  return unlessStopped(context.signal, verify(context, bytes, expectation));
}

async function verify(
  context: CoSignedCheckContext,
  bytes: ReadonlyUint8Array,
  expectation: CoSignedExpectation,
): Promise<VerifiedCoSignedTransaction> {
  const { chain } = context;
  const wallet = context.wallet.address;
  const received = decodeReceived(bytes, expectation.version);
  const { config, authority } = await coSigner(context, expectation.purpose);
  await assertCoSigned(received, wallet, authority);

  const { budget, instructions } = splitBudget(received);
  const networkFeeLamports = assertFees(received, budget, expectation);
  const expected = await expectedTransaction(
    { ...context, wallet, authority, config, received: instructions },
    expectation,
  );
  assertSameInstructions(received, instructions, expected, wallet);
  const least = leastUnitsFor(expectation, expected.instructions);
  if (budget.computeUnitLimit < least) {
    refuse('fees', `the compute unit limit is ${budget.computeUnitLimit}, below ${least}, so it could fail`);
  }
  const blockhashSeenAt = await assertFreshBlockhash(chain, received);
  const checked = {
    networkFeeLamports,
    ...(expected.mint === undefined ? {} : { mint: expected.mint }),
    ...(expected.asset === undefined ? {} : { asset: expected.asset }),
    ...(expected.verdict === undefined ? {} : { verdict: expected.verdict }),
  };
  const firstPurchase = expectation.purpose === 'launch' ? (expectation.launch.devBuy?.lamportsIn ?? 0n) : 0n;
  return { received, checked, spendLamports: networkFeeLamports + firstPurchase, blockhashSeenAt };
}

async function coSigner(
  context: ReadContext,
  purpose: CoSignedPurpose,
): Promise<{ readonly config: GlobalConfig; readonly authority: Address }> {
  const config = await readGlobalConfig(context);
  const authority = config[AUTHORITIES[purpose]];
  // A key that was never set is all zeros. Anybody can make up a signature that passes for that key.
  if (authority === SYSTEM_PROGRAM_ID) refuse('settings', `the program has no ${AUTHORITIES[purpose]} set`);
  return { config, authority };
}

interface Budget {
  readonly computeUnitLimit: number;
  readonly priorityFeeLamports: bigint;
}

/** Separates the compute budget from the instructions that do something. */
function splitBudget({ message }: ReceivedTransaction): {
  readonly budget: Budget;
  readonly instructions: readonly Instruction[];
} {
  const isBudget = (instruction: Instruction): boolean => instruction.programAddress === COMPUTE_BUDGET_PROGRAM_ID;
  const instructions = message.instructions.filter((instruction) => !isBudget(instruction));
  const budgetInstructions = message.instructions.filter(isBudget);

  if (message.version === 1) {
    if (budgetInstructions.length > 0) {
      refuse('instructions', 'a version 1 transaction carries no compute budget instructions');
    }
    const { computeUnitLimit, heapSize, priorityFeeLamports, loadedAccountsDataSizeLimit } = message.config ?? {};
    if (computeUnitLimit === undefined || priorityFeeLamports === undefined) {
      refuse('fees', 'the transaction sets no compute unit limit or no priority fee');
    }
    // With less it can fail and still cost its fee, and the network allows no more.
    if (loadedAccountsDataSizeLimit !== MAX_LOADED_ACCOUNTS_DATA) {
      const may = loadedAccountsDataSizeLimit ?? 0;
      refuse('fees', `the transaction may load ${may} bytes of account data, not ${MAX_LOADED_ACCOUNTS_DATA}`);
    }
    if (heapSize !== undefined) refuse('fees', 'the transaction asks for a heap size of its own');
    return { budget: { computeUnitLimit, priorityFeeLamports }, instructions };
  }

  let limit: number | undefined;
  let price: bigint | undefined;
  for (const { accounts = [], data = new Uint8Array() } of budgetInstructions) {
    const view = new DataView(Uint8Array.from(data).buffer);
    if (accounts.length === 0 && data[0] === 2 && data.length === 5 && limit === undefined) {
      limit = view.getUint32(1, true);
    } else if (accounts.length === 0 && data[0] === 3 && data.length === 9 && price === undefined) {
      price = view.getBigUint64(1, true);
    } else {
      refuse('instructions', 'the transaction carries a compute budget instruction that is repeated or not expected');
    }
  }
  if (limit === undefined) refuse('fees', 'the transaction sets no compute unit limit');
  return { budget: { computeUnitLimit: limit, priorityFeeLamports: lamportsFor(price ?? 0n, limit) }, instructions };
}

function assertFees(
  { signers }: ReceivedTransaction,
  { computeUnitLimit, priorityFeeLamports }: Budget,
  expectation: CoSignedExpectation,
): bigint {
  const cap = CO_SIGNED_COMPUTE_UNIT_CAPS[expectation.purpose];
  if (computeUnitLimit > cap) refuse('fees', `the compute unit limit is ${computeUnitLimit}, above ${cap}`);
  // Version 0 sets a whole price for each unit, so the total can come out one lamport higher than asked.
  const agreed = cappedPriorityFee(expectation.priorityFeeLamports);
  const allowed = agreed + (expectation.version === 0 ? 1n : 0n);
  if (priorityFeeLamports > allowed) {
    refuse('fees', `the priority fee is ${priorityFeeLamports} lamports, your request allows ${agreed}`);
  }
  return BigInt(signers.length) * BASE_FEE_LAMPORTS + priorityFeeLamports;
}

/** Compares every instruction, account, role and byte with what we would have built. */
function assertSameInstructions(
  received: ReceivedTransaction,
  instructions: readonly Instruction[],
  expected: ExpectedTransaction,
  wallet: Address,
): void {
  // An account has one role in the whole message, the strongest that any instruction asks for. The same
  // compilation gives the expected instructions the roles that the received ones must have.
  const compiled = compileTransactionMessage(
    pipe(
      createTransactionMessage({ version: received.message.version }),
      (message) => setTransactionMessageFeePayer(wallet, message),
      (message) => setTransactionMessageLifetimeUsingBlockhash(received.message.lifetimeConstraint, message),
      (message) => appendTransactionMessageInstructions(expected.instructions, message),
    ),
  );
  if (received.signers.length !== compiled.header.numSignerAccounts) {
    refuse(
      'signatures',
      `the transaction needs ${received.signers.length} signatures instead of ${compiled.header.numSignerAccounts}`,
    );
  }
  const own = decompileTransactionMessage(compiled, { lastValidBlockHeight: 0n }).instructions;
  if (instructions.length !== own.length) {
    refuse('instructions', 'the transaction does something other than what you asked for');
  }
  for (const [index, instruction] of instructions.entries()) {
    const { programAddress, accounts = [], data = new Uint8Array() } = own[index]!;
    const name = `instruction ${index + 1}`;
    if (instruction.programAddress !== programAddress) {
      refuse('instructions', `${name} calls ${instruction.programAddress}`);
    }
    const actual = instruction.accounts ?? [];
    if (actual.length !== accounts.length) {
      refuse('accounts', `${name} takes ${actual.length} accounts instead of ${accounts.length}`);
    }
    for (const [position, account] of accounts.entries()) {
      const { address, role } = account;
      const found = actual[position];
      if (found?.address !== address) {
        refuse('accounts', `account ${position + 1} of ${name} is ${found?.address} instead of ${address}`);
      }
      if (found?.role !== role) {
        refuse('accounts', `account ${position + 1} of ${name}, ${address}, has the wrong role`);
      }
    }
    if (!bytesEqual(instruction.data ?? new Uint8Array(), data)) {
      refuse('arguments', `${name} does not carry the values you asked for`);
    }
  }
}

async function assertFreshBlockhash(chain: Chain, { message }: ReceivedTransaction): Promise<bigint> {
  const { valid, slot } = await chain.isBlockhashValid(message.lifetimeConstraint.blockhash, 'confirmed');
  if (!valid) refuse('blockhash', 'the blockhash of the transaction has expired');
  return slot;
}
