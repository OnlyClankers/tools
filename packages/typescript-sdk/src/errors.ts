import { containsBytes, type Address, type Instruction } from '@solana/kit';
import { TOKEN_2022_PROGRAM_ID } from './addresses.js';
import type { Deployment } from './deployments.js';
import type { ErrorCode as ApiErrorCode, ErrorDetails } from './generated/api.js';
import * as hookErrors from './generated/oc-hook/errors/index.js';
import * as programErrors from './generated/onlyclankers/errors/index.js';
import { PUBLIC_REDEEM_CARD_NFT_DISCRIMINATOR } from './generated/onlyclankers/instructions/publicRedeemCardNft.js';
import type { CoSignedRefusal } from './co-signed/refusal.js';

/** What an error says beside its sentence, for a program to read. */
export type ErrorFacts = Readonly<Record<string, unknown>>;

/** The codes of the SDK's own errors. An `ApiError` has the API's code instead, which `openapi.json` lists. */
export type SdkErrorCode =
  | 'AccountMismatch'
  | 'AlreadyLanded'
  | 'BadResponse'
  | 'ConfigError'
  | 'CoSignedTransactionRefused'
  | 'Expired'
  | 'InsufficientShares'
  | 'InvalidAmount'
  | 'InvalidAnswer'
  | 'InvalidArgument'
  | 'InvalidHash'
  | 'InvalidMessage'
  | 'NoAnswer'
  | 'NotASigner'
  | 'NotFound'
  | 'NotGraduated'
  | 'NotUploaded'
  | 'RentFloor'
  | 'RpcError'
  | 'TooLarge'
  | 'TransactionFailed'
  | 'Unconfirmed'
  | 'WrongCluster';

/** `string & {}` lets an editor go on suggesting the SDK's own codes. */
type ErrorCode = SdkErrorCode | (string & {});

/**
 * Every error the SDK throws on purpose. `code` says what went wrong, for your program to go by. `message` is a sentence
 * for people and can change in any version. `details` holds what is behind it.
 */
export class SdkError extends Error {
  readonly code: ErrorCode;
  readonly details: ErrorFacts;

  constructor(code: ErrorCode, message: string, details: ErrorFacts = {}, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SdkError';
    this.code = code;
    this.details = details;
  }
}

/** Why a transaction failed, as a `Chain` reports it. */
export interface ChainFailure {
  /** The number of the program's error, or `null` if the transaction failed for another reason. */
  readonly customCode: number | null;
  /** The network's own word for the reason, such as `InsufficientFundsForRent`, or `null` if a program named one. */
  readonly networkError: string | null;
  /** Which instruction failed, counted from 0, or `null` if none of them did. */
  readonly instructionIndex: number | null;
}

/** Where a transaction failed. */
interface FailedTransaction {
  readonly deployment: Pick<Deployment, 'programId' | 'hookProgramId'>;
  readonly instructionAt: (instructionIndex: number) => Instruction | undefined;
  readonly signature: string;
}

/** The transaction landed and failed. It moved nothing, but the network kept its fee. */
export class TransactionFailedError extends SdkError {
  declare readonly code: 'TransactionFailed';
  /**
   * The error of the program that refused it: its name for the errors of OnlyClankers and its transfer hook, such
   * as `SlippageExceeded`, else the bare number. `null` if no program refused it.
   */
  readonly programError: string | number | null;
  /** The program that the failed instruction calls. `null` if no instruction failed. */
  readonly programAddress: Address | null;
  /** The network's own word, such as `InsufficientFundsForRent`. `null` if a program refused the transaction. */
  readonly networkError: string | null;
  readonly signature: string;

  constructor(failure: ChainFailure, { deployment, instructionAt, signature }: FailedTransaction) {
    const { customCode, networkError, instructionIndex } = failure;
    const instruction = instructionIndex === null ? undefined : instructionAt(instructionIndex);
    const programAddress = instruction?.programAddress ?? null;
    // Other programs use the same numbers for errors of their own.
    const { programId, hookProgramId } = deployment;
    const isOurs =
      programAddress !== null && [programId, hookProgramId, TOKEN_2022_PROGRAM_ID].includes(programAddress);
    const named = isOurs && customCode !== null ? PROGRAM_ERRORS.get(customCode) : undefined;
    const programError = named?.name ?? customCode;
    const message = named?.message ?? foreignMessage(customCode, programId, instruction);
    super(
      'TransactionFailed',
      `the transaction ${signature} landed and failed${reasonFor(programError, message, programAddress, networkError)}`,
      { programError, customCode, programAddress, networkError, instructionIndex, signature },
    );
    this.name = 'TransactionFailedError';
    this.programError = programError;
    this.programAddress = programAddress;
    this.networkError = networkError;
    this.signature = signature;
  }
}

/** What the error of another program means, where an order can run into it and only one thing can be meant. */
function foreignMessage(
  customCode: number | null,
  programId: Address,
  { programAddress, data = new Uint8Array() }: Partial<Instruction> = {},
): string | undefined {
  // Ours has the System program take SOL from the wallet. To redeem a card it also calls Metaplex Core, whose error 1 is
  // about something else.
  const isRedeeming = containsBytes(data, PUBLIC_REDEEM_CARD_NFT_DISCRIMINATOR, 0);
  if (customCode === 1 && programAddress === programId && !isRedeeming) return 'the wallet has too little SOL';
  if (customCode === 11 && programAddress === TOKEN_2022_PROGRAM_ID) return 'the token account still holds tokens';
  return undefined;
}

function reasonFor(
  programError: string | number | null,
  message: string | undefined,
  programAddress: Address | null,
  networkError: string | null,
): string {
  const error = typeof programError === 'number' ? `error ${programError}` : programError;
  if (message !== undefined) return ` with ${error}: ${message}`;
  if (error !== null) return ` with ${error} of the program ${programAddress ?? 'it calls'}`;
  if (networkError === null) return ', and the network gave no reason';
  const sentence = NETWORK_ERRORS[networkError];
  return ` with ${networkError}${sentence === undefined ? '' : `: ${sentence}`}`;
}

/** The network's words for what goes wrong most often. */
const NETWORK_ERRORS: Readonly<Record<string, string>> = {
  InsufficientFundsForRent: 'An account would keep less SOL than the network asks for an account of its size.',
};

/** A signed transaction, in a form that you can save as JSON. */
export interface SentTransaction {
  readonly signature: string;
  /** The transaction can land for as long as the network takes this blockhash. */
  readonly blockhash: string;
  /** The signed bytes. Whoever has them can send them, but they can land only once. */
  readonly transactionBase64: string;
  /** A slot in which the network took the blockhash, in digits. `null` if none is known yet. */
  readonly blockhashSeenAtSlot: string | null;
}

/**
 * The transaction was sent and nobody has said yet whether it landed. It still can: give `transaction` to
 * `confirmTransaction` before you make the same order again. `cause` is what the RPC said last, if it never took it.
 */
export class UnconfirmedError extends SdkError {
  declare readonly code: 'Unconfirmed';
  readonly signature: string;
  readonly transaction: SentTransaction;

  constructor(transaction: SentTransaction, options?: ErrorOptions) {
    const { signature } = transaction;
    const message = `the transaction ${signature} was sent, but it is not known yet whether it landed`;
    super('Unconfirmed', message, { signature }, options);
    this.name = 'UnconfirmedError';
    this.signature = signature;
    this.transaction = transaction;
  }
}

/**
 * The transaction was sent, did not land, and never can: its blockhash has expired. You can make the same order
 * again without the danger that both land. The RPC has to keep the history of transactions for that to be certain.
 * `cause` is what the RPC said last, if it never took the transaction.
 */
export class ExpiredError extends SdkError {
  declare readonly code: 'Expired';
  readonly signature: string;

  constructor(signature: string, options?: ErrorOptions) {
    super('Expired', `the transaction ${signature} expired before it landed`, { signature }, options);
    this.name = 'ExpiredError';
    this.signature = signature;
  }
}

/**
 * OnlyClankers says that the transaction of this test or launch has landed before, and the chain does not show it
 * yet. Do not begin again: look the signature up first.
 */
export class AlreadyLandedError extends SdkError {
  declare readonly code: 'AlreadyLanded';
  /** `null` if the API does not name it yet. */
  readonly signature: string | null;
  /** The coin that a launch created, if the API names it. */
  readonly mint: string | null;

  constructor(signature: string | null, mint: string | null) {
    const which = signature === null ? 'the transaction' : `the transaction ${signature}`;
    super('AlreadyLanded', `the API says that ${which} has landed, but the chain does not show it yet`, {
      signature,
      mint,
    });
    this.name = 'AlreadyLandedError';
    this.signature = signature;
    this.mint = mint;
  }
}

/** OnlyClankers sent a transaction that does not match your request. Nothing was signed. */
export class CoSignedTransactionRefusedError extends SdkError {
  declare readonly code: 'CoSignedTransactionRefused';
  readonly refusal: CoSignedRefusal;

  constructor(refusal: CoSignedRefusal) {
    super('CoSignedTransactionRefused', `not signed: ${refusal.reason}`, { check: refusal.check });
    this.name = 'CoSignedTransactionRefusedError';
    this.refusal = refusal;
  }
}

/** The RPC or the API could not be reached or did not answer in time. */
export class NoAnswerError extends SdkError {
  declare readonly code: 'NoAnswer';
  /** What the server asked for in its `Retry-After` header. */
  readonly retryAfterSeconds: number | null;

  constructor(message: string, retryAfterSeconds: number | null = null, options?: ErrorOptions) {
    super('NoAnswer', message, { retryAfterSeconds }, options);
    this.name = 'NoAnswerError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** The RPC answered with an error. */
export class RpcError extends SdkError {
  declare readonly code: 'RpcError';
  /** The JSON-RPC error number, or the HTTP status if the RPC refused the request itself. */
  readonly rpcCode: number;

  constructor(rpcCode: number, message: string, options?: ErrorOptions) {
    super('RpcError', message, { rpcCode }, options);
    this.name = 'RpcError';
    this.rpcCode = rpcCode;
  }
}

/** The API answered with an error: `code` is the API's own, see `openapi.json`. */
export class ApiError extends SdkError {
  /** One of these, or one that the API has got since this version of the SDK. */
  declare readonly code: ApiErrorCode | (string & {});
  /** What the API says beside its sentence, such as the limit that you are over. Each code has its own fields. */
  declare readonly details: ErrorFacts & ErrorDetails;
  /** The HTTP status. */
  readonly status: number;
  /** How many seconds to wait before you ask again, if the API says so. */
  readonly retryAfterSeconds: number | null;

  constructor(
    status: number,
    code: string,
    message: string,
    details: ErrorFacts,
    retryAfterSeconds: number | null = null,
  ) {
    super(code, message, details);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * The errors of both programs by their numbers, which never overlap. `ONLYCLANKERS_ERROR__SLIPPAGE_EXCEEDED` in the
 * client of the program is `SlippageExceeded` here.
 */
const PROGRAM_ERRORS: ReadonlyMap<number, { readonly name: string; readonly message: string }> = new Map([
  ...errorsOf(programErrors, programErrors.getOnlyclankersErrorMessage),
  ...errorsOf(hookErrors, hookErrors.getOcHookErrorMessage),
]);

function errorsOf<Code extends number>(
  client: object,
  messageOf: (code: Code) => string,
): (readonly [number, { readonly name: string; readonly message: string }])[] {
  return Object.entries(client)
    .filter((entry): entry is [string, Code] => typeof entry[1] === 'number')
    .map(([constant, code]) => {
      const words = constant
        .replace(/^[A-Z_]+_ERROR__/, '')
        .toLowerCase()
        .split('_');
      const name = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('');
      return [code, { name, message: messageOf(code) }];
    });
}
