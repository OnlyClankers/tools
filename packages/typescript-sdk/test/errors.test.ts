import { describe, expect, it } from 'vitest';
import {
  AlreadyLandedError,
  ApiError,
  CoSignedTransactionRefusedError,
  DEPLOYMENTS,
  ExpiredError,
  MPL_CORE_PROGRAM_ID,
  NoAnswerError,
  RpcError,
  SdkError,
  TOKEN_2022_PROGRAM_ID,
  TransactionFailedError,
  UnconfirmedError,
  type ChainFailure,
} from '@onlyclankers/sdk';
import { nobody } from './support/co-signed.js';

const deployment = DEPLOYMENTS.mainnet;
const { programId, hookProgramId } = deployment;

describe('a failed transaction', () => {
  /** It fails in the instruction number 1, and calls `program` there. */
  const failed = (failure: Partial<ChainFailure>, program = programId) =>
    new TransactionFailedError(
      { customCode: null, networkError: null, instructionIndex: 1, ...failure },
      { deployment, instructionAt: (index) => ({ programAddress: index === 1 ? program : nobody }), signature: 'S' },
    );

  it.each([
    [6_000, programId, 'Unauthorized'],
    [6_004, programId, 'ZeroAmount'],
    [6_006, programId, 'SlippageExceeded'],
    [6_013, programId, 'Banned'],
    [6_043, programId, 'PackCapExceeded'],
    // The transfer hook's own, which come up through every program that moves a coin.
    [7_001, programId, 'CurveClosed'],
    [7_001, TOKEN_2022_PROGRAM_ID, 'CurveClosed'],
    [7_000, hookProgramId, 'NotTransferring'],
    // OnlyClankers has no error with this number.
    [17, TOKEN_2022_PROGRAM_ID, 17],
    // Every program of this kind counts its own errors from 6000.
    [6_000, MPL_CORE_PROGRAM_ID, 6_000],
  ])('with the error %s of %s names it %s', (customCode, program, programError) => {
    const error = failed({ customCode }, program);
    const facts = { programError, programAddress: program, networkError: null, signature: 'S' };
    expect(error).toMatchObject({ code: 'TransactionFailed', ...facts });
    expect(error.details).toEqual({ ...facts, customCode, instructionIndex: 1 });
  });

  it('says in a sentence where it failed and what the error means', () => {
    for (const [error, sentence] of [
      [failed({ customCode: 6_013 }), /^the transaction S landed and failed with Banned: [A-Z].+\.$/],
      [failed({ customCode: 6_006 }, nobody), new RegExp(` with error 6006 of the program ${nobody}$`)],
      [
        failed({ networkError: 'InsufficientFundsForRent', instructionIndex: null }),
        / An account would keep less SOL .+\.$/,
      ],
      [failed({ networkError: 'ProgramError', instructionIndex: null }), / with ProgramError$/],
      [failed({}), /failed, and the network gave no reason$/],
    ] as const) {
      expect(error.message).toMatch(sentence);
    }
  });

  it('names no program if none of its instructions failed', () => {
    const error = failed({ networkError: 'InsufficientFundsForRent', instructionIndex: null });
    expect(error).toMatchObject({ programError: null, programAddress: null, networkError: 'InsufficientFundsForRent' });
  });
});

it('every error is an SdkError with its own name, a code, and what is behind it', () => {
  const transaction = { signature: 'S', blockhash: 'B', transactionBase64: 'AQ==', blockhashSeenAtSlot: '7' };
  const nothing = { customCode: null, networkError: null, instructionIndex: null };
  const errors = [
    new SdkError('NotFound', 'no such coin'),
    new TransactionFailedError(nothing, { deployment, instructionAt: () => undefined, signature: 'S' }),
    new UnconfirmedError(transaction),
    new ExpiredError('S'),
    new AlreadyLandedError('S', 'M'),
    new CoSignedTransactionRefusedError({ check: 'fees', reason: 'too much' }),
    new NoAnswerError('nobody is there', 7),
    new RpcError(-32_005, 'behind'),
    new ApiError(404, 'NotFound', 'no such coin', { mint: 'mint' }),
  ];
  for (const error of errors) expect(error).toBeInstanceOf(SdkError);
  expect(errors.map(({ name, code, details }) => [name, code, details])).toEqual([
    ['SdkError', 'NotFound', {}],
    [
      'TransactionFailedError',
      'TransactionFailed',
      { programError: null, programAddress: null, signature: 'S', ...nothing },
    ],
    ['UnconfirmedError', 'Unconfirmed', { signature: 'S' }],
    ['ExpiredError', 'Expired', { signature: 'S' }],
    ['AlreadyLandedError', 'AlreadyLanded', { signature: 'S', mint: 'M' }],
    ['CoSignedTransactionRefusedError', 'CoSignedTransactionRefused', { check: 'fees' }],
    ['NoAnswerError', 'NoAnswer', { retryAfterSeconds: 7 }],
    ['RpcError', 'RpcError', { rpcCode: -32_005 }],
    ['ApiError', 'NotFound', { mint: 'mint' }],
  ]);
  expect(errors[2]).toMatchObject({ signature: 'S', transaction });
});
