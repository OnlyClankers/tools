import { inspect } from 'node:util';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  appendTransactionMessageInstruction,
  blockhash,
  compileTransaction,
  createDefaultRpcTransport,
  createNoopSigner,
  createSolanaRpc,
  createSolanaRpcFromTransport,
  createTransactionMessage,
  SOLANA_ERROR__INVALID_NONCE,
  SOLANA_ERROR__JSON_RPC__INVALID_PARAMS,
  SolanaError,
  getAddressDecoder,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  isSolanaError,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type RpcTransport,
} from '@solana/kit';
import { DEPLOYMENTS, SYSTEM_PROGRAM_ID, assertCluster, createChain, createRpc, type Chain } from '@onlyclankers/sdk';
import { startServer } from '../support/json-server.js';
import { fakeTimers, settled } from '../support/timers.js';

interface RpcCall {
  readonly method: string;
  readonly params: readonly unknown[];
}

/** An RPC that answers each call with what `answer` returns. A `Response` is sent as it is. */
async function rpc(
  answer: (call: RpcCall, count: number) => unknown,
): Promise<{ chain: Chain; url: string; calls: RpcCall[] }> {
  const calls: RpcCall[] = [];
  const url = await startServer((_request, body, response) => {
    const call = JSON.parse(body) as RpcCall & { readonly id: unknown };
    calls.push(call);
    const reply = answer(call, calls.length);
    if (reply instanceof Silence) return;
    if (reply instanceof HttpReply) {
      if (reply.status === 0) response.destroy();
      else response.writeHead(reply.status, reply.headers).end(reply.body);
      return;
    }
    const rest = reply instanceof Refusal ? { error: { code: reply.code, message: reply.message } } : { result: reply };
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, ...rest }));
  });
  return { chain: createChain(url), url, calls };
}

class HttpReply {
  constructor(
    readonly status: number,
    readonly headers: Record<string, string> = {},
    readonly body = '',
  ) {}
}

class Refusal {
  constructor(
    readonly code: number,
    readonly message: string,
  ) {}
}

class Silence {}

const at = (slot: number, value: unknown): unknown => ({ context: { slot }, value });
const account = (lamports: number, data = ''): unknown => ({
  owner: SYSTEM_PROGRAM_ID,
  lamports,
  data: [data, 'base64'],
  executable: false,
  rentEpoch: 0,
  space: 0,
});
const wallets = (count: number): Address[] =>
  Array.from({ length: count }, (_, index) => getAddressDecoder().decode(new Uint8Array(32).fill(index + 1)));

const messageOf = (version: 0 | 1) =>
  pipe(
    createTransactionMessage({ version }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(wallets(1)[0]!), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: blockhash(getBase58Decoder().decode(new Uint8Array(32).fill(9))), lastValidBlockHeight: 1n },
        m,
      ),
    (m) => appendTransactionMessageInstruction({ programAddress: SYSTEM_PROGRAM_ID, data: Uint8Array.of(1) }, m),
  );
const message = messageOf(0);

describe('reading accounts', () => {
  it('tells a missing account from an empty one', async () => {
    const { chain } = await rpc(() => at(7, [account(5, 'AQID'), null]));
    expect(await chain.readAccounts(wallets(2))).toEqual({
      slot: 7n,
      accounts: [{ owner: SYSTEM_PROGRAM_ID, lamports: 5n, data: Uint8Array.of(1, 2, 3) }, null],
    });
  });

  it('refuses an answer with a row too few, which would give accounts the data of others', async () => {
    const { chain } = await rpc(() => at(1, [account(1)]));
    await expect(chain.readAccounts(wallets(2))).rejects.toMatchObject({ code: 'BadResponse' });
  });

  it('refuses a rent that is no amount, which would lift the limits it is added to', async () => {
    for (const answer of [null, '1515000', 1_515_000.5, {}]) {
      const { chain } = await rpc(() => answer);
      await expect(chain.rentExemptionLamports(175)).rejects.toMatchObject({ code: 'BadResponse' });
    }
    const { chain, calls } = await rpc(() => 1_515_000);
    expect(await chain.rentExemptionLamports(175)).toBe(1_515_000n);
    expect(calls[0]?.params[0]).toBe(175);
  });
});

describe('failures', () => {
  it.each([
    ['408', new HttpReply(408)],
    ['429', new HttpReply(429)],
    ['500', new HttpReply(500)],
    ['a dropped connection', new HttpReply(0)],
    ['a cut answer', new HttpReply(200, { 'content-type': 'application/json' }, '{"jsonrpc":')],
  ])('repeats a read after %s', async (_, failure) => {
    const { chain } = await rpc((_call, count) => (count === 1 ? failure : at(1, 42)));
    expect(await chain.balance(SYSTEM_PROGRAM_ID)).toBe(42n);
  });

  it('says what was wrong with the connection', async () => {
    const { chain } = await rpc(() => new HttpReply(0));
    await expect(chain.send('AQ==')).rejects.toMatchObject({
      code: 'NoAnswer',
      message: expect.stringMatching(/: the connection failed \(\w+\)$/) as string,
    });
  });

  it.each([
    ['in seconds', () => '7'],
    // A date has no parts of a second, so it can say up to a second less.
    ['with a date', () => new Date(Date.now() + 8_000).toUTCString()],
  ])('waits as long as the RPC asks %s', async (_, retryAfter) => {
    fakeTimers();
    const { chain } = await rpc((_call, count) =>
      count === 1 ? new HttpReply(429, { 'retry-after': retryAfter() }) : at(1, 42),
    );
    const start = Date.now();
    await settled(chain.balance(SYSTEM_PROGRAM_ID));
    expect(Date.now() - start).toBeGreaterThanOrEqual(7_000);
  });

  it('gives up after five attempts, and waits longer before each', async () => {
    fakeTimers();
    const asked: number[] = [];
    // No real request, whose own timers would ring in between.
    const chain = createChain(
      createSolanaRpcFromTransport(() => {
        asked.push(Date.now());
        return Promise.reject(new TypeError('fetch failed'));
      }),
    );
    await expect(settled(chain.balance(SYSTEM_PROGRAM_ID))).rejects.toMatchObject({ code: 'NoAnswer' });
    expect(asked).toHaveLength(5);
    const waits = asked.slice(1).map((time, index) => time - asked[index]!);
    expect(waits[0]).toBeGreaterThan(0);
    expect(waits[0]).toBeLessThan(1_000);
    for (const [index, wait] of waits.slice(1).entries()) expect(wait).toBeGreaterThan(waits[index]!);
  });

  it('stops asking when 25 seconds are over, however often the RPC says "later"', async () => {
    fakeTimers();
    const { chain } = await rpc(() => new HttpReply(429, { 'retry-after': '20' }));
    const start = Date.now();
    await expect(settled(chain.balance(SYSTEM_PROGRAM_ID))).rejects.toMatchObject({ code: 'NoAnswer' });
    expect(Date.now() - start).toBeLessThanOrEqual(25_000);
  });

  it.each([-32602, -32429])('passes on the RPC error %i and does not ask again', async (code) => {
    const { chain, calls } = await rpc(() => new Refusal(code, 'the reason'));
    await expect(chain.balance(SYSTEM_PROGRAM_ID)).rejects.toMatchObject({
      code: 'RpcError',
      rpcCode: code,
      message: `getBalance: the reason (${code})`,
    });
    expect(calls).toHaveLength(1);
  });

  it('makes up no number and no reason for a refusal that lacks them', async () => {
    for (const error of [{ message: 'the reason' }, { code: -32602 }, {}]) {
      const { chain } = await rpc(() => new HttpReply(200, {}, JSON.stringify({ jsonrpc: '2.0', id: 1, error })));
      const failure: unknown = await chain.balance(SYSTEM_PROGRAM_ID).catch((thrown: unknown) => thrown);
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).not.toMatch(/undefined|NaN/);
    }
  });

  it("keeps kit's own error for a refusal as the cause", async () => {
    const { chain } = await rpc(() => new Refusal(-32602, 'the reason'));
    const { cause } = (await chain.balance(SYSTEM_PROGRAM_ID).catch((error: unknown) => error)) as Error;
    expect(isSolanaError(cause, SOLANA_ERROR__JSON_RPC__INVALID_PARAMS)).toBe(true);
  });

  it('reports a refused key without showing it', async () => {
    const { url } = await rpc(() => new HttpReply(401));
    const failure = (await createChain(`${url}/v2/my-key?token=my-key`)
      .balance(SYSTEM_PROGRAM_ID)
      .catch((error: unknown) => error)) as Error;
    expect(failure).toMatchObject({ code: 'RpcError', rpcCode: 401 });
    // The error with everything it was made from, as a log prints it.
    expect(inspect(failure, { depth: 10 })).not.toContain('my-key');
  });

  it('reports a lost connection without the key, also where `fetch` writes the whole address into its error', async () => {
    fakeTimers();
    const talkative = (to: unknown) => Promise.reject(new TypeError(`error sending request for url (${String(to)})`));
    vi.stubGlobal('fetch', talkative);
    onTestFinished(() => void vi.unstubAllGlobals());
    const chain = createChain('https://rpc.example/v2/my-key?token=my-key');
    const failures = [
      await settled(chain.balance(SYSTEM_PROGRAM_ID)).catch((error: unknown) => error),
      await settled(chain.readAccounts([SYSTEM_PROGRAM_ID])).catch((error: unknown) => error),
    ];
    // Each with everything it was made from, as a log prints it.
    for (const logged of failures.map((failure) => inspect(failure, { depth: 10 }))) {
      expect(logged).toContain('rpc.example: the connection failed');
      expect(logged).not.toContain('my-key');
    }
  });

  it('takes an address in capitals, as `fetch` does', async () => {
    const { url } = await rpc(() => at(1, 42));
    expect(await createChain(url.replace('http:', 'HTTP:')).balance(SYSTEM_PROGRAM_ID)).toBe(42n);
  });

  it('refuses an address that is none, and does not repeat it, as it can hold a key', () => {
    for (const address of ['', 'not-a-url', 'rpc.example/my-key', 'ws://rpc.example/my-key', 'https://my-key:x']) {
      for (const create of [createChain, createRpc]) {
        let thrown: unknown;
        try {
          create(address);
        } catch (error) {
          thrown = error;
        }
        expect(thrown, address).toMatchObject({ name: 'SdkError', code: 'ConfigError' });
        expect(inspect(thrown)).not.toContain('my-key');
      }
    }
  });

  it.each([
    ['me:p%40s%3A', 'me:p@s:'],
    ['me%C3%BC:', 'meü:'],
    [':pass', ':pass'],
    ['', null],
    // A `%` that stands for itself, and bytes that are no UTF-8.
    ['me:100%', 'me:100%'],
    ['me:%FF', 'me:%FF'],
  ])('takes a name and a password out of the address %s@, which `fetch` refuses there', async (given, pair) => {
    let authorization: string | undefined;
    const url = await startServer((request, body, response) => {
      authorization = request.headers.authorization;
      const { id } = JSON.parse(body) as { readonly id: unknown };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id, result: at(1, 42) }));
    });
    const chain = createChain(url.replace('//', `//${given}@`));
    expect(await chain.balance(SYSTEM_PROGRAM_ID)).toBe(42n);
    expect(authorization).toBe(pair === null ? undefined : `Basic ${Buffer.from(pair).toString('base64')}`);
  });

  it('gives up on a request that hangs', async () => {
    const after = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => after(ms / 1_000));
    onTestFinished(() => timeout.mockRestore());
    const url = await startServer(() => undefined);
    await expect(createChain(url).send('AQ==')).rejects.toMatchObject({
      code: 'NoAnswer',
      message: expect.stringMatching(/^sendTransaction: no answer from 127\.0\.0\.1:\d+ within 8 seconds$/) as string,
    });
  });

  it('ends a request of `createRpc` when your signal says so, for your own reason, and keeps its time limit beside it', async () => {
    let asked = 0;
    const url = await startServer(() => void asked++);
    const ask = (abortSignal: AbortSignal) => createRpc(url).getBalance(SYSTEM_PROGRAM_ID).send({ abortSignal });
    const stop = new AbortController();
    const stopped = expect(ask(stop.signal)).rejects.toThrow('enough');
    await vi.waitFor(() => expect(asked).toBe(1));
    stop.abort(new Error('enough'));
    await stopped;
    await expect(ask(AbortSignal.timeout(50))).rejects.toMatchObject({ name: 'TimeoutError' });

    const after = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => after(ms / 1_000));
    onTestFinished(() => timeout.mockRestore());
    await expect(ask(new AbortController().signal)).rejects.toMatchObject({ code: 'NoAnswer' });
  });

  it("repeats a read that the caller's own RPC client gave up", async () => {
    const { url } = await rpc((_call, count) => (count === 1 ? new Silence() : at(1, 42)));
    const send = createDefaultRpcTransport({ url });
    const impatient: RpcTransport = (request) => send({ ...request, signal: AbortSignal.timeout(300) });
    expect(await createChain(createSolanaRpcFromTransport(impatient)).balance(SYSTEM_PROGRAM_ID)).toBe(42n);
  });

  it("names the errors of the caller's own RPC client the same way", async () => {
    const { url } = await rpc((_call, count) => (count === 2 ? new Refusal(-32602, 'the reason') : new HttpReply(503)));
    const chain = createChain(createSolanaRpc(url));
    await expect(chain.balance(SYSTEM_PROGRAM_ID)).rejects.toMatchObject({ code: 'RpcError', rpcCode: -32602 });
    await expect(chain.send('AQ==')).rejects.toMatchObject({ code: 'NoAnswer' });
  });

  it('passes on what it does not know as it is', async () => {
    const own = new Error('the wallet is locked');
    const kits = new SolanaError(SOLANA_ERROR__INVALID_NONCE, { actualNonceValue: 'a', expectedNonceValue: 'b' });
    for (const error of [own, kits]) {
      const chain = createChain(createSolanaRpcFromTransport(() => Promise.reject(error)));
      await expect(chain.balance(SYSTEM_PROGRAM_ID)).rejects.toBe(error);
      await expect(chain.latestBlockhash()).rejects.toBe(error);
    }
  });

  it.each([408, 503])('never sends a transaction twice, also after %i', async (status) => {
    const { chain, calls } = await rpc(() => new HttpReply(status));
    await expect(chain.send('AQ==')).rejects.toMatchObject({ code: 'NoAnswer' });
    expect(calls).toHaveLength(1);
  });
});

describe('questions about a transaction', () => {
  const TOO_MUCH = { InstructionError: [2, { Custom: 6004 }] };
  const failureOf = async (err: unknown) => {
    const { chain } = await rpc(() => at(9, [{ slot: 8, confirmationStatus: 'finalized', err }]));
    return (await chain.signatureStatus('sig')).status?.failure;
  };

  it('returns the number of the program error', async () => {
    const failure = { customCode: 6004, networkError: null, instructionIndex: 2 };
    expect(await failureOf(TOO_MUCH)).toEqual(failure);
  });

  it("returns the network's own word if no program named a number", async () => {
    for (const [err, networkError, instructionIndex] of [
      ['MaxLoadedAccountsDataSizeExceeded', 'MaxLoadedAccountsDataSizeExceeded', null],
      [{ InsufficientFundsForRent: { account_index: 0 } }, 'InsufficientFundsForRent', null],
      [{ InstructionError: [0, 'InvalidArgument'] }, 'InvalidArgument', 0],
      [{ InstructionError: [3, { BorshIoError: 'Unknown' }] }, 'BorshIoError', 3],
      [{}, null, null],
    ]) {
      expect(await failureOf(err)).toEqual({ customCode: null, networkError, instructionIndex });
    }
  });

  it('refuses an answer that does not say whether the transaction failed', async () => {
    const { chain } = await rpc(() => at(9, [{ slot: 8, confirmationStatus: 'finalized' }]));
    await expect(chain.signatureStatus('sig')).rejects.toMatchObject({ code: 'BadResponse' });
  });

  it('refuses an answer about a blockhash that is neither yes nor no, which would make a transaction look expired', async () => {
    const { chain } = await rpc(() => at(1, null));
    await expect(chain.isBlockhashValid(blockhash(SYSTEM_PROGRAM_ID), 'finalized')).rejects.toMatchObject({
      code: 'BadResponse',
    });
  });

  it('refuses an answer to a sending that is no signature', async () => {
    for (const answer of [null, 123, '', {}]) {
      const { chain } = await rpc(() => answer);
      await expect(chain.send('AQ==')).rejects.toMatchObject({ code: 'BadResponse' });
    }
  });

  it('refuses an answer without a blockhash', async () => {
    const { chain } = await rpc(() => at(1, { lastValidBlockHeight: 300 }));
    await expect(chain.latestBlockhash()).rejects.toMatchObject({ code: 'BadResponse' });
  });

  it('refuses numbers that are none', async () => {
    for (const lamports of ['5', null, 1.5]) {
      const { chain } = await rpc(() => at(1, [{ ...(account(1) as object), lamports }]));
      await expect(chain.readAccounts(wallets(1))).rejects.toMatchObject({ code: 'BadResponse' });
    }
    for (const balance of ['5', -1]) {
      const { chain } = await rpc(() => at(1, balance));
      await expect(chain.balance(SYSTEM_PROGRAM_ID)).rejects.toMatchObject({ code: 'BadResponse' });
    }
    for (const prioritizationFee of ['500', -500]) {
      const { chain } = await rpc(() => [{ slot: 1, prioritizationFee }]);
      await expect(chain.recentPrioritizationFees!(wallets(1))).rejects.toMatchObject({ code: 'BadResponse' });
    }
    const landed = {
      slot: 10,
      meta: { err: null, fee: 5_000, innerInstructions: [] },
      transaction: [getBase64EncodedWireTransaction(compileTransaction(message)), 'base64'],
    };
    for (const broken of [
      { ...landed, slot: '10' },
      { ...landed, meta: { ...landed.meta, fee: null } },
      { ...landed, meta: { ...landed.meta, loadedAddresses: { writable: SYSTEM_PROGRAM_ID, readonly: [] } } },
      { ...landed, meta: { ...landed.meta, loadedAddresses: { writable: [], readonly: [null] } } },
    ]) {
      const { chain } = await rpc(() => broken);
      await expect(chain.transaction('sig')).rejects.toMatchObject({ code: 'BadResponse' });
    }
  });

  it('refuses an account without its data or its owner', async () => {
    const text = '11111111';
    for (const missing of [
      { data: null },
      { data: text },
      { data: [text, 'base58'] },
      { owner: null },
      { owner: '' },
    ]) {
      const { chain } = await rpc(() => at(1, [{ ...(account(1) as object), ...missing }]));
      await expect(chain.readAccounts(wallets(1))).rejects.toMatchObject({ code: 'BadResponse' });
    }
  });

  it('refuses an answer without a genesis hash, which is not that of another network', async () => {
    for (const none of [null, '']) {
      const { chain } = await rpc(() => none);
      await expect(assertCluster({ chain, deployment: DEPLOYMENTS.mainnet })).rejects.toMatchObject({
        code: 'BadResponse',
      });
    }
  });

  it.each<[string, (chain: Chain) => Promise<unknown>]>([
    ['accounts', (chain) => chain.readAccounts(wallets(1))],
    ['a balance', (chain) => chain.balance(SYSTEM_PROGRAM_ID)],
    ['a blockhash', (chain) => chain.latestBlockhash()],
    ['whether a blockhash is valid', (chain) => chain.isBlockhashValid(blockhash(SYSTEM_PROGRAM_ID), 'confirmed')],
    ['a status', (chain) => chain.signatureStatus('sig')],
    ['a transaction', (chain) => chain.transaction('sig')],
    ['recent fees', (chain) => chain.recentPrioritizationFees!(wallets(1))],
  ])('refuses an answer about %s that has none of it', async (_, question) => {
    for (const answer of [{}, [null], 'soon', { value: 'soon' }]) {
      const { chain } = await rpc(() => answer);
      await expect(question(chain)).rejects.toMatchObject({ name: 'SdkError', code: 'BadResponse' });
    }
  });

  it('is sent although the node is behind and would refuse it in a simulation of its own', async () => {
    const { chain } = await rpc(({ params }) =>
      (params[1] as { readonly skipPreflight?: boolean }).skipPreflight === true
        ? 'signature'
        : new Refusal(-32002, 'Transaction simulation failed: Blockhash not found'),
    );
    expect(await chain.send('AQ==')).toBe('signature');
  });

  it.each([0, 1] as const)('is read back in version %i', async (version) => {
    const wire = getBase64EncodedWireTransaction(compileTransaction(messageOf(version)));
    const { chain } = await rpc(({ params }) => {
      const { maxSupportedTransactionVersion = 'legacy' } = params[1] as {
        readonly maxSupportedTransactionVersion?: number;
      };
      if (maxSupportedTransactionVersion === 'legacy' || maxSupportedTransactionVersion < version) {
        return new Refusal(-32015, `Transaction version (${version}) is not supported by the requesting client.`);
      }
      const instructions = [{ programIdIndex: 1, accounts: [0], data: '2', stackHeight: 2 }];
      const meta = { err: null, fee: 12_345, innerInstructions: [{ index: 0, instructions }] };
      return { slot: 10, meta, transaction: [wire, 'base64'], version };
    });
    expect(await chain.transaction('sig')).toEqual({
      slot: 10n,
      failed: false,
      networkFeeLamports: 12_345n,
      innerInstructions: [{ programAddress: SYSTEM_PROGRAM_ID, accounts: wallets(1), data: Uint8Array.of(1) }],
    });
  });

  it('says whether a transaction landed, failed, or is unknown', async () => {
    const status = (err: unknown): unknown => ({
      slot: 8,
      confirmations: null,
      err,
      confirmationStatus: 'finalized',
      status: {},
    });
    const { chain, calls } = await rpc((_call, count) => at(9, [[status(null), status(TOO_MUCH), null][count - 1]]));
    const landed = { slot: 8n, confirmationStatus: 'finalized', failure: null };
    expect(await chain.signatureStatus('sig')).toEqual({ slot: 9n, status: landed });
    expect(await chain.signatureStatus('sig')).toEqual({
      slot: 9n,
      status: { ...landed, failure: { customCode: 6004, networkError: null, instructionIndex: 2 } },
    });
    // Any state counts while it waits, or it could not say that a transaction is confirmed.
    expect(calls[0]!.params[1]).toEqual({ searchTransactionHistory: false });
    // The question before a transaction is given up.
    expect(await chain.signatureStatus('sig', true)).toEqual({ slot: 9n, status: null });
    expect(calls[2]!.params[1]).toEqual({ searchTransactionHistory: true, commitment: 'finalized' });
  });

  it('refuses an empty answer about a transaction, which is not "unknown"', async () => {
    const { chain } = await rpc(() => at(9, []));
    await expect(chain.signatureStatus('sig')).rejects.toMatchObject({ code: 'BadResponse' });
  });

  it('refuses a landed transaction without its inner instructions, which is not one that had none', async () => {
    const wire = getBase64EncodedWireTransaction(compileTransaction(message));
    const { chain } = await rpc((_call, count) => ({
      slot: 10,
      meta: { err: null, fee: 5_000, innerInstructions: count === 1 ? null : [] },
      transaction: [wire, 'base64'],
      version: 0,
    }));
    await expect(chain.transaction('sig')).rejects.toMatchObject({ code: 'BadResponse' });
    const landed = { slot: 10n, failed: false, networkFeeLamports: 5_000n, innerInstructions: [] };
    expect(await chain.transaction('sig')).toEqual(landed);
  });

  it('refuses a landed transaction without its result, or with an account that it does not name', async () => {
    const wire = getBase64EncodedWireTransaction(compileTransaction(message));
    const instructions = [{ programIdIndex: 1, accounts: [2], data: '2', stackHeight: 2 }];
    for (const meta of [null, { err: null, innerInstructions: [{ index: 0, instructions }] }]) {
      const { chain } = await rpc(() => ({ slot: 10, meta, transaction: [wire, 'base64'], version: 0 }));
      await expect(chain.transaction('sig')).rejects.toMatchObject({ code: 'BadResponse' });
    }
  });

  it('says that a landed transaction failed, and finds the accounts that came from lookup tables', async () => {
    const wire = getBase64EncodedWireTransaction(compileTransaction(message));
    const [, written, read] = wallets(3);
    const { chain } = await rpc(() => ({
      slot: 10,
      meta: {
        err: TOO_MUCH,
        fee: 5_000,
        // The message itself names two accounts: the fee payer and the system program.
        loadedAddresses: { writable: [written], readonly: [read] },
        innerInstructions: [
          { index: 0, instructions: [{ programIdIndex: 3, accounts: [2], data: '2', stackHeight: 2 }] },
        ],
      },
      transaction: [wire, 'base64'],
      version: 0,
    }));
    expect(await chain.transaction('sig')).toEqual({
      slot: 10n,
      failed: true,
      networkFeeLamports: 5_000n,
      innerInstructions: [{ programAddress: read, accounts: [written], data: Uint8Array.of(1) }],
    });
  });

  it('asks for the priority fees of no more accounts than an RPC takes', async () => {
    const { chain, calls } = await rpc(() => [{ slot: 1, prioritizationFee: 7 }]);
    expect(await chain.recentPrioritizationFees!(wallets(130))).toEqual([7n]);
    expect(calls[0]!.params[0]).toEqual(wallets(128));
  });

  it('asks for confirmed state, in the encoding that it reads, and returns what the RPC says', async () => {
    const [wallet] = wallets(1) as [Address];
    const known = blockhash(getBase58Decoder().decode(new Uint8Array(32).fill(8)));
    const confirmed = { commitment: 'confirmed' };
    const inBase64 = { ...confirmed, encoding: 'base64' };
    const questions: readonly [string, unknown, (chain: Chain) => Promise<unknown>, unknown[], unknown][] = [
      ['getMultipleAccounts', at(3, [null]), (c) => c.readAccounts([wallet]), [[wallet], inBase64], { slot: 3n }],
      ['getBalance', at(3, 0), (c) => c.balance(wallet), [wallet, confirmed], 0n],
      ['getMinimumBalanceForRentExemption', 4, (c) => c.rentExemptionLamports(175), [175, confirmed], 4n],
      [
        'getLatestBlockhash',
        at(3, { blockhash: known, lastValidBlockHeight: 480 }),
        (c) => c.latestBlockhash(),
        [confirmed],
        { blockhash: known, lastValidBlockHeight: 480n, slot: 3n },
      ],
      [
        'isBlockhashValid',
        at(3, false),
        (c) => c.isBlockhashValid(known, 'confirmed'),
        [known, confirmed],
        { valid: false, slot: 3n },
      ],
      // An RPC reads final state if the request names none, so kit leaves it out.
      ['isBlockhashValid', at(3, true), (c) => c.isBlockhashValid(known, 'finalized'), [known], { valid: true }],
      ['sendTransaction', 'sig', (c) => c.send('AQ=='), ['AQ==', { encoding: 'base64' }], 'sig'],
      [
        'getSignatureStatuses',
        at(3, [null]),
        (c) => c.signatureStatus('sig'),
        [['sig'], { searchTransactionHistory: false }],
        { slot: 3n, status: null },
      ],
      ['getTransaction', null, (c) => c.transaction('sig'), ['sig', inBase64], null],
    ];
    for (const [method, reply, question, params, result] of questions) {
      const { chain, calls } = await rpc(() => reply);
      const answer = await question(chain);
      if (typeof result === 'object' && result !== null) expect(answer, method).toMatchObject(result);
      else expect(answer, method).toBe(result);
      expect(calls).toMatchObject([{ method, params }]);
    }
  });
});

it('refuses an RPC of another network', async () => {
  const { chain } = await rpc(() => DEPLOYMENTS.devnet.genesisHash);
  await assertCluster({ chain, deployment: DEPLOYMENTS.devnet });
  await expect(assertCluster({ chain, deployment: DEPLOYMENTS.mainnet })).rejects.toMatchObject({
    code: 'WrongCluster',
    details: { expected: DEPLOYMENTS.mainnet.genesisHash, actual: DEPLOYMENTS.devnet.genesisHash },
  });
  const stopped = { chain, deployment: DEPLOYMENTS.devnet, signal: AbortSignal.abort(new Error('enough')) };
  await expect(assertCluster(stopped)).rejects.toThrow('enough');
});
