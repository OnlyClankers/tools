import {
  getTransactionDecoder,
  verifySignature,
  type SignatureBytes,
  type TransactionPartialSigner,
} from '@solana/kit';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  NoAnswerError,
  SYSTEM_PROGRAM_ID,
  confirmTransaction,
  signAndSendCoSignedTransaction,
  type CoSignedExpectation,
  type CoSignedSendContext,
  type SentTransaction,
} from '@onlyclankers/sdk';
import { LAUNCH, admission, coSigned, coSignedChain, deployment, keys, launch, wallet } from '../support/co-signed.js';
import { BLOCKHASH, rent, signatureOf, status, type FakeChain } from '../support/fake-chain.js';
import { fakeTimers, settled } from '../support/timers.js';

const ADMIT: CoSignedExpectation = { purpose: 'admit', version: 0, priorityFeeLamports: 5_000n };

let chain: FakeChain;
beforeEach(async () => {
  fakeTimers();
  chain = await coSignedChain();
});

const send = async (
  more: Partial<Pick<CoSignedSendContext, 'wallet' | 'onSigned' | 'signal'>> = {},
  priorityFeeLamports = 5_000n,
) => {
  const transaction = await coSigned([await admission()], { priorityFeeLamports });
  return settled(signAndSendCoSignedTransaction({ chain, deployment, wallet, ...more }, transaction, ADMIT));
};

it('signs what was checked, sends it and returns once it has landed', async () => {
  const saved: SentTransaction[] = [];
  const result = await send({ onSigned: (transaction) => void saved.push(transaction) });
  expect(chain.sent).toHaveLength(1);
  expect(result).toEqual({ signature: signatureOf(chain.sent[0]!), slot: 1_000n, networkFeeLamports: 15_000n });

  const { messageBytes, signatures } = getTransactionDecoder().decode(chain.sent[0]!);
  for (const signer of [wallet, keys.admission]) {
    const signature = signatures[signer.address] as SignatureBytes;
    expect(await verifySignature(signer.keyPair.publicKey, signature, messageBytes)).toBe(true);
  }
  // After a restart it is found with the same fee, which two signatures make higher.
  expect(await settled(confirmTransaction({ chain, deployment }, saved[0]!))).toEqual(result);
});

it('signs nothing if the check refuses', async () => {
  const signTransactions = vi.fn();
  await expect(send({ wallet: { address: wallet.address, signTransactions } }, 5_002n)).rejects.toMatchObject({
    code: 'CoSignedTransactionRefused',
    refusal: { check: 'fees' },
  });
  expect(signTransactions).not.toHaveBeenCalled();
  expect(chain.sent).toEqual([]);
});

it('signs nothing if the wallet cannot pay the fee and keep what an account must hold, to the lamport', async () => {
  const hold = (lamports: bigint): void => chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports });
  const signTransactions = vi.fn();
  hold(rent(0) + 14_999n);
  await expect(send({ wallet: { address: wallet.address, signTransactions } })).rejects.toMatchObject({
    code: 'RentFloor',
    details: {
      balanceLamports: String(rent(0) + 14_999n),
      spendLamports: '15000',
      minimumLamports: String(rent(0)),
    },
  });
  expect(signTransactions).not.toHaveBeenCalled();
  expect(chain.sent).toEqual([]);
  hold(rent(0) + 15_000n);
  expect(await send()).toMatchObject({ slot: 1_000n });
});

it('signs no launch whose first purchase the wallet cannot pay, to the lamport', async () => {
  const transaction = await coSigned([await launch()]);
  const signTransactions = vi.fn(wallet.signTransactions);
  const launching = (lamports: bigint) => {
    chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports });
    const context = { chain, deployment, wallet: { address: wallet.address, signTransactions } };
    const expectation = { ...ADMIT, purpose: 'launch', launch: LAUNCH } as const;
    return settled(signAndSendCoSignedTransaction(context, transaction, expectation));
  };
  const enough = rent(0) + LAUNCH.devBuy.lamportsIn + 15_000n;
  await expect(launching(enough - 1n)).rejects.toMatchObject({ code: 'RentFloor' });
  expect(signTransactions).not.toHaveBeenCalled();
  expect(await launching(enough)).toMatchObject({ slot: 1_000n });
});

it('signs nothing if the RPC does not answer, and does not call the transaction unsafe', async () => {
  chain.readAccounts = () => Promise.reject(new NoAnswerError('the RPC is down'));
  const signTransactions = vi.fn();
  await expect(send({ wallet: { address: wallet.address, signTransactions } })).rejects.toBeInstanceOf(NoAnswerError);
  expect(signTransactions).not.toHaveBeenCalled();
});

it('can be stopped while it checks and while the wallet asks its owner, which is told so', async () => {
  const never = new Promise<never>(() => undefined);
  const stop = new AbortController();
  let told: unknown;
  const asking: TransactionPartialSigner = {
    address: wallet.address,
    signTransactions(_transactions, { abortSignal } = {}) {
      abortSignal?.addEventListener('abort', () => void (told = abortSignal.reason));
      stop.abort(new Error('enough'));
      return never;
    },
  };
  await expect(send({ wallet: asking, signal: stop.signal })).rejects.toThrow('enough');
  expect(told).toMatchObject({ message: 'enough' });

  for (const read of ['balance', 'isBlockhashValid', 'readAccounts'] as const) {
    const early = new AbortController();
    chain[read] = () => {
      early.abort(new Error('enough'));
      return never;
    };
    await expect(send({ signal: early.signal }), read).rejects.toThrow('enough');
  }
  expect(chain.sent).toEqual([]);
});

it('sends nothing if the wallet returns no valid signature', async () => {
  for (const signed of [[], [{}], [{ [wallet.address]: new Uint8Array(64).fill(1) as SignatureBytes }]]) {
    const liar = { address: wallet.address, signTransactions: async () => signed };
    await expect(send({ wallet: liar })).rejects.toMatchObject({ code: 'NotASigner' });
  }
  expect(chain.sent).toEqual([]);
});

it('hands you what you need to go on with it before it sends, and sends nothing if you throw', async () => {
  const seen: [SentTransaction, number][] = [];
  const { signature } = await send({ onSigned: (given) => void seen.push([given, chain.sent.length]) });
  const transactionBase64 = Buffer.from(chain.sent[0]!).toString('base64');
  expect(seen).toEqual([[{ signature, blockhash: BLOCKHASH, transactionBase64, blockhashSeenAtSlot: '1000' }, 0]]);
  const refuse = (): never => {
    throw new Error('the disk is full');
  };
  await expect(send({ onSigned: refuse })).rejects.toThrow('the disk is full');
  expect(chain.sent).toHaveLength(1);
});

it('finds the transaction although the answer to the sending was lost', async () => {
  const deliver = chain.send.bind(chain);
  chain.send = async (transaction) => {
    await deliver(transaction);
    throw new Error('the connection broke');
  };
  expect(await send()).toMatchObject({ slot: 1_000n });
});

it('throws with the signature if the transaction failed on chain, or if nobody can say what became of it', async () => {
  let signature = '';
  const onSigned = (given: SentTransaction) => void ({ signature } = given);
  chain.signatureStatus = async () => ({ slot: 1_001n, status: status('finalized', 6_006) });
  const failed = await send({ onSigned }).catch((error: unknown) => error);
  expect(failed).toMatchObject({ code: 'TransactionFailed', programError: 'SlippageExceeded', signature });
  chain.signatureStatus = () => Promise.reject(new Error('the RPC is down'));
  const unknown = await send({ onSigned }).catch((error: unknown) => error);
  expect(unknown).toMatchObject({ code: 'Unconfirmed', signature });
});

it('does not call a transaction expired if the node has not seen its blockhash yet', async () => {
  const known = chain.isBlockhashValid.bind(chain);
  const land = chain.signatureStatus.bind(chain);
  let polls = 0;
  let behind = 990n;
  chain.isBlockhashValid = async (hash, commitment) =>
    chain.sent.length === 0 ? known(hash, commitment) : { valid: false, slot: behind++ };
  chain.signatureStatus = async (signature) => (++polls <= 3 ? { slot: 1_001n, status: null } : land(signature));
  expect(await send()).toMatchObject({ slot: 1_000n });
});

it('throws if the transaction expired, and only once a node that is not behind says so', async () => {
  const known = chain.isBlockhashValid.bind(chain);
  let slot = 1_000n;
  let polls = 0;
  chain.isBlockhashValid = async (hash, commitment) =>
    chain.sent.length === 0 ? known(hash, commitment) : { valid: false, slot: slot++ };
  // The first three answers come from a node that has not seen the last blocks.
  chain.signatureStatus = async () => ({ slot: ++polls <= 3 ? 999n : 9_000n, status: null });
  await expect(send()).rejects.toMatchObject({ code: 'Expired' });
  // Those three don't count, and of the others one could be wrong: it takes two, at different slots.
  expect(polls).toBeGreaterThanOrEqual(5);
});
