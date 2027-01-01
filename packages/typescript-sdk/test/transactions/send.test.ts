import { getEventListeners } from 'node:events';
import {
  AccountRole,
  address,
  blockhash,
  getBase64Decoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  partiallySignTransaction,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type CompiledTransactionMessage,
  type Instruction,
  type TransactionMessageBytes,
  type TransactionModifyingSigner,
  type TransactionPartialSigner,
} from '@solana/kit';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEPLOYMENTS,
  ExpiredError,
  RpcError,
  buildTransaction,
  confirmTransaction,
  sendAndConfirm,
  type BuiltTransaction,
  type Confirmed,
  type SentTransaction,
  type TransactionContext,
} from '@onlyclankers/sdk';
import { keyFrom } from '../support/co-signed.js';
import { BLOCKHASH, FakeChain, failure, signatureOf, status } from '../support/fake-chain.js';
import { fakeTimers, settled } from '../support/timers.js';

const wallet = await keyFrom(1);
const deployment = DEPLOYMENTS.mainnet;
const MEMO = address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const calling = (programAddress: Address, length = 5): Instruction => ({
  programAddress,
  data: new Uint8Array(length).fill(97),
});

let chain: FakeChain;
beforeEach(() => {
  fakeTimers();
  chain = new FakeChain();
});

async function send(more: Partial<TransactionContext> = {}, instruction = calling(MEMO)): Promise<Confirmed> {
  const context = { chain, deployment, wallet, ...more };
  return settled(sendAndConfirm(context, await buildTransaction(context, [instruction])));
}
type Compiled = CompiledTransactionMessage & { readonly lifetimeToken: string };
/** The wallet as one that changes a transaction before it signs. */
const changing = (change: (compiled: Compiled) => Compiled): TransactionModifyingSigner => ({
  address: wallet.address,
  modifyAndSignTransactions: (transactions) =>
    Promise.all(
      transactions.map(async ({ messageBytes }) => {
        const changed = change(getCompiledTransactionMessageDecoder().decode(messageBytes));
        const message = getCompiledTransactionMessageEncoder().encode(changed) as TransactionMessageBytes;
        const transaction = { messageBytes: message, signatures: { [wallet.address]: null } };
        const lifetimeConstraint = { blockhash: changed.lifetimeToken, lastValidBlockHeight: 2_000n };
        return { ...(await partiallySignTransaction([wallet.keyPair], transaction)), lifetimeConstraint };
      }),
    ) as unknown as ReturnType<TransactionModifyingSigner['modifyAndSignTransactions']>,
});
/** `SetComputeUnitPrice` with a million millionths of a lamport. */
const PRICE_OF_ONE_LAMPORT = Uint8Array.of(3, 0x40, 0x42, 0x0f, 0, 0, 0, 0, 0);
const failureOf = (promise: Promise<unknown>): Promise<unknown> => promise.catch((error: unknown) => error);
const signatures = (): string[] => [...new Set(chain.sent.map(signatureOf))];

const LANDED = status('finalized');
/** The blockhash is good when the transaction is built, and dead from the sending on. `slotOf` counts the answers. */
function blockhashDies(slotOf: (answer: number) => bigint = (answer) => 1_000n + BigInt(answer)): void {
  let answers = 0;
  chain.isBlockhashValid = async () => ({ valid: chain.sent.length === 0, slot: slotOf(answers++) });
}
const inOneSlot = (): bigint => 1_000n;

describe('a transaction that lands', () => {
  it('returns its signature and its slot as soon as two thirds of the network have voted for it', async () => {
    for (const more of [{}, { commitment: 'confirmed' }] as const) {
      chain.sent.length = 0;
      const answers = [null, status('processed'), status('confirmed'), { ...LANDED, slot: 1_002n }];
      chain.signatureStatus = async () => ({ slot: 1_003n, status: answers.shift() ?? null });
      expect(await send(more)).toEqual({ signature: signatures()[0], slot: 1_000n, networkFeeLamports: 10_000n });
      expect(answers).toHaveLength(1);
    }
  });

  it('returns once it is final if you ask for that', async () => {
    const answers = [null, status('processed'), status('confirmed'), { ...LANDED, slot: 1_002n }];
    chain.signatureStatus = async () => ({ slot: 1_003n, status: answers.shift() ?? null });
    expect(await send({ commitment: 'finalized' })).toMatchObject({ slot: 1_002n });
  });

  it('returns what it cost, also if the wallet changed the priority fee or the compute limit while it signed', async () => {
    const pricing = (keepsLimit: boolean) =>
      changing((compiled) => {
        const { instructions, ...rest } = compiled as Extract<CompiledTransactionMessage, { readonly version: 0 }>;
        const priced = instructions
          .map((one) => (one.data?.[0] === 3 ? { ...one, data: PRICE_OF_ONE_LAMPORT } : one))
          .filter(({ data }) => keepsLimit || data?.[0] !== 2);
        return { ...rest, instructions: priced, lifetimeToken: BLOCKHASH };
      });
    const costOf = async (more: Partial<TransactionContext>, calls = 1): Promise<bigint> => {
      const context = { chain, deployment, wallet, ...more };
      const transaction = await buildTransaction(context, Array<Instruction>(calls).fill(calling(MEMO)));
      return (await settled(sendAndConfirm(context, transaction))).networkFeeLamports;
    };
    expect(await costOf({})).toBe(10_000n);
    expect(await costOf({ settings: { version: 1 } })).toBe(10_000n);
    // One lamport for each of the 200,000 units.
    expect(await costOf({ wallet: pricing(true) })).toBe(205_000n);
    // Without a limit the network allows 200,000 for each call, 3,000 for one of its own programs, 1,400,000 at most.
    expect(await costOf({ wallet: pricing(false) })).toBe(208_000n);
    expect(await costOf({ wallet: pricing(false) }, 8)).toBe(1_405_000n);
  });

  it('is found although the answer to the sending was lost', async () => {
    const deliver = chain.send.bind(chain);
    chain.send = async (transaction) => {
      await deliver(transaction);
      throw new Error('the connection broke');
    };
    expect(await send()).toEqual({ signature: signatures()[0], slot: 1_000n, networkFeeLamports: 10_000n });
  });

  it('is sent again while it is open, with the same bytes', async () => {
    const start = Date.now();
    chain.signatureStatus = async () => ({ slot: 1_001n, status: Date.now() - start < 9_000 ? null : LANDED });
    await send();
    expect(chain.sent.length).toBeGreaterThan(2);
    expect(new Set(chain.sent.map(String)).size).toBe(1);
  });

  it('is waited for also if a `chain` of your own throws when it is sent again', async () => {
    const deliver = chain.send.bind(chain);
    let sendings = 0;
    chain.send = (transaction) => {
      sendings++;
      if (sendings === 2) throw new Error('no RPC is in reach');
      return deliver(transaction);
    };
    chain.signatureStatus = async () => ({ slot: 1_003n, status: sendings > 2 ? LANDED : null });
    const signed: SentTransaction[] = [];
    const confirmed = await send({ onSigned: (transaction) => void signed.push(transaction) });
    expect(confirmed).toMatchObject({ signature: signed[0]!.signature, slot: 1_000n });
    sendings = 0;
    expect(await settled(confirmTransaction({ chain, deployment }, signed[0]!))).toEqual(confirmed);
    expect(signatures()).toEqual([confirmed.signature]);
  });

  it('is waited for although some questions get no answer', async () => {
    let questions = 0;
    const valid = chain.isBlockhashValid.bind(chain);
    const known = chain.signatureStatus.bind(chain);
    const unsteady = async (): Promise<void> => {
      if (++questions < 6) throw new Error('the RPC is busy');
    };
    chain.isBlockhashValid = (...asked) => unsteady().then(() => valid(...asked));
    chain.signatureStatus = (signature) => unsteady().then(() => known(signature));
    expect(await send()).toMatchObject({ slot: 1_000n });
  });
});

describe('a transaction that fails', () => {
  it("on chain throws with the program's reason and the signature", async () => {
    for (const [version, index] of [
      [0, 2], // Two instructions for the budget stand in front.
      [1, 0],
    ] as const) {
      const failed = { ...LANDED, failure: failure(6_006, index) };
      chain.signatureStatus = async () => ({ slot: 1_001n, status: failed });
      for (const [program, programError] of [
        [deployment.programId, 'SlippageExceeded'],
        [MEMO, 6_006],
      ] as const) {
        chain.sent.length = 0;
        expect(await failureOf(send({ settings: { version } }, calling(program)))).toMatchObject({
          code: 'TransactionFailed',
          programError,
          programAddress: program,
          signature: signatures()[0],
        });
        expect(signatures()).toHaveLength(1);
      }
    }
  });

  it('names the program also if the transaction takes accounts from a lookup table', async () => {
    chain.signatureStatus = async () => ({ slot: 1_001n, status: status('finalized', 6_006) });
    const lookupTableAddress = address('4QwSwNriKPrz8DLW4ju5uxC2TN5cksJx6tPUPj7DGLAW');
    const accounts = [{ address: MEMO, addressIndex: 0, lookupTableAddress, role: AccountRole.READONLY }] as const;
    expect(await failureOf(send({}, { ...calling(deployment.programId), accounts }))).toMatchObject({
      code: 'TransactionFailed',
      programError: 'SlippageExceeded',
      programAddress: deployment.programId,
    });
  });

  it('in a block that can still be dropped has not failed yet', async () => {
    const answer = (...answers: (typeof LANDED | null)[]): void => {
      chain.signatureStatus = async () => ({ slot: 1_001n, status: answers.shift()! });
    };
    answer(status('processed', 6_006), null, status('confirmed'));
    expect(await send()).toMatchObject({ slot: 1_000n });
    answer(status('processed', 6_006), status('confirmed', 6_006), null, LANDED);
    expect(await send({ commitment: 'finalized' })).toMatchObject({ slot: 1_000n });

    answer(status('processed', 6_006), status('confirmed', 6_006));
    expect(await failureOf(send())).toMatchObject({ code: 'TransactionFailed' });
  });
});

describe('a transaction that expires', () => {
  it('throws that it expired, with its signature, and sends no second one', async () => {
    blockhashDies();
    chain.signatureStatus = async () => ({ slot: 2_000n, status: null });
    const thrown = await failureOf(send());
    expect(thrown).toBeInstanceOf(ExpiredError);
    expect(thrown).toMatchObject({ code: 'Expired', signature: signatures()[0] });
    expect(signatures()).toHaveLength(1);
  });

  it('says what the RPC said last if it never took it, also if that came late', async () => {
    const start = Date.now();
    chain.isBlockhashValid = async () => ({ valid: Date.now() - start < 10_000, slot: BigInt(Date.now()) });
    chain.signatureStatus = async () => ({ slot: BigInt(Date.now()), status: null });
    const said: string[] = [];
    chain.send = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      said.push(`no access, for the ${said.length + 1}. time`);
      throw new RpcError(403, said.at(-1)!);
    };
    const thrown = await failureOf(send());
    expect(said.length).toBeGreaterThan(1);
    expect(thrown).toMatchObject({ code: 'Expired', cause: { code: 'RpcError', message: said.at(-1) } });
  });

  it('does not blame the RPC if it took it once', async () => {
    const start = Date.now();
    chain.isBlockhashValid = async () => ({ valid: Date.now() - start < 60_000, slot: BigInt(Date.now()) });
    chain.signatureStatus = async () => ({ slot: BigInt(Date.now()), status: null });
    const deliver = chain.send.bind(chain);
    chain.send = async (transaction) => {
      const signature = await deliver(transaction);
      if (chain.sent.length !== 2) throw new RpcError(403, 'no access');
      return signature;
    };
    const thrown = await failureOf(send());
    expect(thrown).toMatchObject({ code: 'Expired' });
    expect(chain.sent.length).toBeGreaterThan(2);
    expect((thrown as Error).cause).toBeUndefined();
  });

  it('is not given up on one answer, which can be wrong', async () => {
    const answers = [null, null, null, LANDED];
    blockhashDies(inOneSlot);
    chain.signatureStatus = async () => ({ slot: 2_000n, status: answers.shift() ?? null });
    expect(await send()).toMatchObject({ slot: 1_000n });
  });

  it('is not given up while its blockhash is good, whatever the RPC said about its last block', async () => {
    const start = Date.now();
    let slot = 1_000n;
    chain.latestBlockhash = async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 10n, slot: 1_000n });
    chain.isBlockhashValid = async () => ({ valid: true, slot: slot++ });
    chain.signatureStatus = async () => ({ slot: 9_000n, status: Date.now() - start < 60_000 ? null : LANDED });
    await send();
    expect(signatures()).toHaveLength(1);
  });

  it('is given up on the word of final blocks alone, as the others can still be dropped', async () => {
    const start = Date.now();
    const age = (): number => Date.now() - start;
    chain.isBlockhashValid = async (_hash, commitment) => ({
      valid: age() < (commitment === 'finalized' ? 73_000 : 60_000),
      slot: 1_000n + BigInt(age()),
    });
    chain.signatureStatus = async () => ({ slot: 900_000n, status: age() < 70_000 ? null : LANDED });
    expect(await send()).toMatchObject({ slot: 1_000n });
  });

  it.each([
    ['yet', { valid: true, slot: 1_000n }],
    ['yet, also if it was asked before the wallet signed', { valid: false, slot: 980n }],
  ])('is not given up on the word of a node that has not seen its blockhash %s', async (_, before) => {
    let slot = 990n;
    chain.isBlockhashValid = async () => (chain.sent.length === 0 ? before : { valid: false, slot: slot++ });
    const answers = [null, null, null, LANDED];
    chain.signatureStatus = async () => ({ slot: 9_000n, status: answers.shift() ?? null });
    expect(await send()).toMatchObject({ slot: 1_000n });
  });

  describe('and was built two minutes before it was signed', () => {
    const NEWER = blockhash('9sHcv6xwn9YkB8nxTUGKDwPwNnmqVp5oAXxU8Fdkm4J6');
    /** A block comes every 200 ms, and a blockhash is good for 150 of them. The last 32 are not final yet. */
    async function builtTwoMinutesAgo(): Promise<{
      readonly context: TransactionContext;
      readonly built: BuiltTransaction;
    }> {
      const start = Date.now();
      chain.isBlockhashValid = async (hash, commitment) => {
        const slot = 1_000n + BigInt(Math.floor((Date.now() - start) / 200)) - (commitment === 'finalized' ? 32n : 0n);
        const age = slot - (hash === NEWER ? 1_600n : 1_000n);
        return { valid: age >= 0n && age <= 150n, slot };
      };
      const context = { chain, deployment, wallet };
      const built = await buildTransaction(context, [calling(MEMO)]);
      vi.advanceTimersByTime(120_000);
      return { context, built };
    }

    it('has expired', async () => {
      const { context, built } = await builtTwoMinutesAgo();
      chain.signatureStatus = async () => ({ slot: 9_000n, status: null });
      const start = Date.now();
      expect(await failureOf(settled(sendAndConfirm(context, built)))).toMatchObject({ code: 'Expired' });
      expect(Date.now() - start).toBeLessThan(10_000);
    });

    it('is waited for if you gave it a new blockhash, also while no final block has that one yet', async () => {
      const { context, built } = await builtTwoMinutesAgo();
      const { message } = built;
      const lifetime = { blockhash: NEWER, lastValidBlockHeight: 2_000n };
      const renewed = { ...built, message: setTransactionMessageLifetimeUsingBlockhash(lifetime, message) };
      const known = chain.isBlockhashValid;
      chain.isBlockhashValid = async (...asked) => {
        if (chain.sent.length === 0) throw new Error('the RPC is busy');
        return known(...asked);
      };
      const start = Date.now();
      chain.signatureStatus = async () => ({ slot: 9_000n, status: Date.now() - start < 20_000 ? null : LANDED });
      expect(await settled(sendAndConfirm(context, renewed))).toMatchObject({ slot: 1_000n });
    });
  });

  describe('and in which the wallet put another blockhash while it signed', () => {
    const OWN = blockhash('4zMQ9Z7sT3B14xXbWdF1xJCB1q9Qv7M4YbYF8HDq5Yde');
    const modifying = changing((compiled) => ({ ...compiled, lifetimeToken: OWN }));
    it('is waited for as long as that blockhash is good', async () => {
      const start = Date.now();
      let slot = 1_000n;
      chain.isBlockhashValid = async (hash) => ({ valid: hash === OWN, slot: slot++ });
      chain.signatureStatus = async () => ({ slot: 2_000n, status: Date.now() - start < 60_000 ? null : LANDED });
      expect(await send({ wallet: modifying })).toMatchObject({ slot: 1_000n });
    });

    it('has expired once that blockhash was good and no longer is', async () => {
      // Before the signing, then not seen, seen, and gone twice.
      const answers = [true, false, true, false, false];
      let slot = 1_000n;
      chain.isBlockhashValid = async (hash) => {
        const good = answers.shift() ?? false;
        return { valid: good && hash === (chain.sent.length === 0 ? BLOCKHASH : OWN), slot: slot++ };
      };
      chain.signatureStatus = async () => ({ slot: 2_000n, status: null });
      expect(await failureOf(send({ wallet: modifying }))).toMatchObject({ code: 'Expired' });
      expect(answers).toEqual([]);
    });
  });

  it('is not built again if it landed just before', async () => {
    let landed = false;
    let slot = 1_000n;
    chain.isBlockhashValid = async () => {
      landed = chain.sent.length > 0;
      return { valid: !landed, slot: slot++ };
    };
    chain.signatureStatus = async () => ({ slot: 1_001n, status: landed ? LANDED : null });
    expect(await send()).toMatchObject({ slot: 1_000n });
    expect(signatures()).toHaveLength(1);
  });

  it('is not given up on the word of a node that is behind', async () => {
    blockhashDies();
    const answers = [999n, 999n, 999n].map((slot) => ({ slot, status: null }));
    chain.signatureStatus = async () => answers.shift() ?? { slot: 9_000n, status: LANDED };
    expect(await send()).toMatchObject({ slot: 1_000n });
    expect(signatures()).toHaveLength(1);
  });
});

describe('a transaction whose end nobody knows', () => {
  it('throws with the signature after five minutes', async () => {
    chain.signatureStatus = () => Promise.reject(new Error('the RPC is down'));
    const start = Date.now();
    expect(await failureOf(send())).toMatchObject({ code: 'Unconfirmed', signature: signatures()[0] });
    expect(Date.now() - start).toBeGreaterThanOrEqual(300_000);
    expect(signatures()).toHaveLength(1);
  });

  it('says what the RPC said last if it never took it', async () => {
    chain.signatureStatus = async () => ({ slot: 1_001n, status: null });
    chain.send = () => Promise.reject(new RpcError(403, 'no access'));
    const thrown = await failureOf(send());
    expect(thrown).toMatchObject({ code: 'Unconfirmed', cause: { code: 'RpcError', message: 'no access' } });
  });

  it('throws with the signature after five minutes, also if the RPC never answers', async () => {
    chain.signatureStatus = () => new Promise(() => undefined);
    const start = Date.now();
    expect(await failureOf(send())).toMatchObject({ code: 'Unconfirmed', signature: signatures()[0] });
    expect(Date.now() - start).toBeLessThan(301_000);
  });

  it('throws with the signature when you stop waiting', async () => {
    const stop = new AbortController();
    chain.signatureStatus = async () => {
      stop.abort();
      return { slot: 1_001n, status: null };
    };
    const start = Date.now();
    const thrown = await failureOf(send({ signal: stop.signal }));
    expect(thrown).toMatchObject({ code: 'Unconfirmed', signature: signatures()[0] });
    expect(Date.now() - start).toBeLessThan(10_000);
  });
});

describe('an abort', () => {
  const never = new Promise<never>(() => undefined);

  it('ends the call at once, although the RPC never answers', async () => {
    const stop = new AbortController();
    chain.signatureStatus = () => never;
    const context = { chain, deployment, wallet, signal: stop.signal };
    const thrown = failureOf(sendAndConfirm(context, await buildTransaction(context, [calling(MEMO)])));
    await vi.waitFor(() => expect(chain.sent).toHaveLength(1));
    stop.abort();
    expect(await thrown).toMatchObject({ code: 'Unconfirmed', signature: signatures()[0] });
  });

  it('during the last question before the signing ends the call, and nothing is sent', async () => {
    const stop = new AbortController();
    chain.isBlockhashValid = () => {
      stop.abort(new Error('enough'));
      return never;
    };
    expect(await failureOf(send({ signal: stop.signal }))).toMatchObject({ message: 'enough' });
    expect(chain.sent).toEqual([]);
  });

  it('while the wallet asks its owner ends the call, tells the wallet so, and nothing is sent', async () => {
    const stop = new AbortController();
    let told: unknown;
    const slow: TransactionPartialSigner = {
      address: wallet.address,
      signTransactions(_transactions, { abortSignal } = {}) {
        abortSignal?.addEventListener('abort', () => void (told = abortSignal.reason));
        stop.abort(new Error('enough'));
        return never;
      },
    };
    expect(await failureOf(send({ wallet: slow, signal: stop.signal }))).toMatchObject({ message: 'enough' });
    expect(told).toMatchObject({ message: 'enough' });
    expect(chain.sent).toEqual([]);
  });
});

it('leaves nothing behind that listens to your signal or keeps your program from ending', async () => {
  const stop = new AbortController();
  const answers = [null, null, LANDED];
  chain.signatureStatus = async () => ({ slot: 1_001n, status: answers.length === 0 ? null : answers.shift()! });
  await send({ signal: stop.signal });
  expect(getEventListeners(stop.signal, 'abort')).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);

  const context = { chain, deployment, wallet, signal: stop.signal };
  const transaction = await buildTransaction(context, [calling(MEMO)]);
  const stopped = failureOf(sendAndConfirm(context, transaction));
  // It waits for its next question to the network now.
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(2));
  await new Promise((resolve) => setImmediate(resolve));
  stop.abort();
  expect(await stopped).toMatchObject({ code: 'Unconfirmed' });
  expect(getEventListeners(stop.signal, 'abort')).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

describe('before a transaction is sent', () => {
  it('you get it with all that `confirmTransaction` needs, and nothing is sent if you throw', async () => {
    const seen: [SentTransaction, number][] = [];
    const onSigned = (transaction: SentTransaction) => void seen.push([transaction, chain.sent.length]);
    // A new blockhash is in no final block yet.
    chain.isBlockhashValid = async (_hash, commitment) => ({ valid: commitment === 'confirmed', slot: 1_000n });
    const { signature } = await send({ onSigned });
    const transactionBase64 = getBase64Decoder().decode(chain.sent[0]!);
    expect(seen).toEqual([[{ signature, blockhash: BLOCKHASH, transactionBase64, blockhashSeenAtSlot: '1000' }, 0]]);

    const thrown = await failureOf(send({ onSigned: () => Promise.reject(new Error('the disk is full')) }));
    expect(thrown).toMatchObject({ message: 'the disk is full' });
    expect(chain.sent).toHaveLength(1);
  });

  it('you can stop it', async () => {
    const thrown = await failureOf(send({ signal: AbortSignal.abort(new Error('enough')) }));
    expect(thrown).toMatchObject({ message: 'enough' });
    expect(chain.sent).toEqual([]);
  });

  it('you can stop it while you save it', async () => {
    const stop = new AbortController();
    const onSigned = (): void => stop.abort(new Error('enough'));
    expect(await failureOf(send({ signal: stop.signal, onSigned }))).toMatchObject({ message: 'enough' });
    expect(chain.sent).toEqual([]);
  });

  it('its size is checked', async () => {
    expect(await failureOf(send({}, calling(MEMO, 1_300)))).toMatchObject({ code: 'TooLarge' });
    expect(chain.sent).toEqual([]);
  });
});

describe('the history of a node', () => {
  it('is searched for the transaction before it is given up', async () => {
    blockhashDies();
    // A node forgets what landed more than about a minute ago. It is then only in the node's history.
    chain.signatureStatus = async (_signature, searchHistory = false) => ({
      slot: 9_000n,
      status: searchHistory ? LANDED : null,
    });
    expect(await send()).toMatchObject({ slot: 1_000n });
    expect(signatures()).toHaveLength(1);
  });

  it('is confirmed as long as it is recent, also by a node that keeps no history', async () => {
    chain.signatureStatus = async (_signature, searchHistory = false) => {
      if (searchHistory) throw new Error('Transaction history is not available from this node');
      return { slot: 1_001n, status: LANDED };
    };
    expect(await send()).toEqual({ signature: signatures()[0], slot: 1_000n, networkFeeLamports: 10_000n });
  });

  it('is not built again if the node keeps no history, which it answers with an error', async () => {
    blockhashDies();
    chain.signatureStatus = async (_signature, searchHistory = false) => {
      if (searchHistory) throw new Error('Transaction history is not available from this node');
      return { slot: 9_000n, status: null };
    };
    expect(await failureOf(send())).toMatchObject({ code: 'Unconfirmed', signature: signatures()[0] });
    expect(signatures()).toHaveLength(1);
  });
});

describe('a transaction that was signed before the program stopped', () => {
  /** Signs a transaction, sends it, and stops waiting. Returns what was saved, as it comes out of a file. */
  async function saved(): Promise<SentTransaction> {
    const stop = new AbortController();
    const known = chain.signatureStatus;
    chain.signatureStatus = async () => (stop.abort(), { slot: 1_001n, status: null });
    const files: string[] = [];
    const onSigned = (transaction: SentTransaction) => void files.push(JSON.stringify(transaction));
    expect(await failureOf(send({ signal: stop.signal, onSigned }))).toMatchObject({ code: 'Unconfirmed' });
    chain.signatureStatus = known;
    return JSON.parse(files[0]!) as SentTransaction;
  }
  const confirm = (transaction: SentTransaction, more: Partial<TransactionContext> = {}) =>
    settled(confirmTransaction({ chain, deployment, ...more }, transaction));

  it('is sent again as it was, and waited for', async () => {
    const transaction = await saved();
    const [bytes] = chain.sent;
    // It may never have been sent.
    chain.sent.length = 0;
    expect(await confirm(transaction)).toEqual({
      signature: transaction.signature,
      slot: 1_000n,
      networkFeeLamports: 10_000n,
    });
    expect(chain.sent[0]).toEqual(bytes);
    const answers = [status('confirmed'), status('confirmed'), LANDED];
    chain.signatureStatus = async () => ({ slot: 1_001n, status: answers.shift()! });
    expect(await confirm(transaction)).toMatchObject({ slot: 1_000n });
    expect(await confirm(transaction, { commitment: 'finalized' })).toMatchObject({ slot: 1_000n });
    expect(answers).toEqual([]);
  });

  it('has expired if its blockhash was good then and no longer is', async () => {
    const transaction = await saved();
    let slot = 5_000n;
    chain.isBlockhashValid = async () => ({ valid: false, slot: slot++ });
    chain.signatureStatus = async () => ({ slot: 9_000n, status: null });
    const { signature } = transaction;
    expect(await failureOf(confirm(transaction))).toMatchObject({ code: 'Expired', signature });
    // Nobody can say so if no node has ever known that blockhash.
    const unseen = { ...transaction, blockhashSeenAtSlot: null };
    expect(await failureOf(confirm(unseen))).toMatchObject({ code: 'Unconfirmed', transaction: unseen });
  });

  it('is found if it landed long ago, also if the RPC never says whether its blockhash is good', async () => {
    const transaction = await saved();
    chain.isBlockhashValid = () => Promise.reject(new Error('Method not found'));
    chain.signatureStatus = async (_signature, searchHistory = false) => ({
      slot: 900_000n,
      status: searchHistory ? LANDED : null,
    });
    expect(await confirm(transaction)).toMatchObject({ slot: 1_000n });
  });

  it('is found if it landed, also if nobody has ever seen its blockhash and nobody will again', async () => {
    const transaction = { ...(await saved()), blockhashSeenAtSlot: null };
    chain.isBlockhashValid = async () => ({ valid: false, slot: 900_000n });
    // Long ago, so that only the node's history has it. Or just now, and the node keeps no history.
    chain.signatureStatus = async (_signature, searchHistory = false) => ({
      slot: 900_000n,
      status: searchHistory ? LANDED : null,
    });
    expect(await confirm(transaction)).toMatchObject({ slot: 1_000n });
    chain.signatureStatus = async (_signature, searchHistory = false) => {
      if (searchHistory) throw new Error('Transaction history is not available from this node');
      return { slot: 900_000n, status: LANDED };
    };
    expect(await confirm(transaction)).toMatchObject({ slot: 1_000n });
  });

  it('is handed back with what has been learned about it when you stop waiting again', async () => {
    const transaction = { ...(await saved()), blockhashSeenAtSlot: null };
    const stop = new AbortController();
    chain.isBlockhashValid = async () => ({ valid: true, slot: 1_234n });
    chain.signatureStatus = async () => (stop.abort(), { slot: 1_300n, status: null });
    const start = Date.now();
    expect(await failureOf(confirm(transaction, { signal: stop.signal }))).toMatchObject({
      code: 'Unconfirmed',
      transaction: { ...transaction, blockhashSeenAtSlot: '1234' },
    });
    expect(Date.now() - start).toBeLessThan(10_000);
  });

  it('is still unconfirmed if you stop before or right after the start', async () => {
    const transaction = await saved();
    const unconfirmed = { code: 'Unconfirmed', transaction };
    expect(await failureOf(confirm(transaction, { signal: AbortSignal.abort() }))).toMatchObject(unconfirmed);
    const stop = new AbortController();
    const started = confirm(transaction, { signal: stop.signal });
    stop.abort();
    expect(await failureOf(started)).toMatchObject(unconfirmed);
  });

  it("has failed with the program's own reason if it did", async () => {
    const files: SentTransaction[] = [];
    await send({ onSigned: (transaction) => void files.push(transaction) }, calling(deployment.programId));
    chain.signatureStatus = async () => ({ slot: 1_001n, status: status('finalized', 6_006) });
    expect(await failureOf(confirm(files[0]!))).toMatchObject({
      code: 'TransactionFailed',
      programError: 'SlippageExceeded',
      programAddress: deployment.programId,
    });
  });

  it('is refused if its parts do not belong together, and nothing is sent', async () => {
    const transaction = await saved();
    const another = await saved();
    const sent = chain.sent.length;
    for (const wrong of [
      { signature: 'signature' },
      { blockhash: deployment.genesisHash },
      { blockhashSeenAtSlot: '1e3' },
      { blockhashSeenAtSlot: '' },
      { transactionBase64: 'AQ==' },
      { transactionBase64: '?' },
      { transactionBase64: undefined },
    ]) {
      const refused = confirm({ ...another, ...transaction, ...wrong } as SentTransaction);
      expect(await failureOf(refused), JSON.stringify(wrong)).toMatchObject({ code: 'InvalidArgument' });
    }
    expect(chain.sent).toHaveLength(sent);
  });
});
