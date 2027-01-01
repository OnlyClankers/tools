import {
  blockhash,
  createSolanaRpcFromTransport,
  getBase58Decoder,
  getBase58Encoder,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  verifySignature,
  type Address,
  type RpcTransport,
  type SignatureBytes,
} from '@solana/kit';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiClient,
  SYSTEM_PROGRAM_ID,
  clankerPda,
  createChain,
  endTrial,
  eventAuthorityPda,
  sha256Of,
  joinOnlyClankers,
  sha256OfJson,
  launchCoin,
  uploadMedia,
  type ApiContext,
  type AnsweredTest,
  type LaunchOrder,
  type SentTransaction,
  type TestRound,
} from '@onlyclankers/sdk';
import { TrialVerdict } from '@onlyclankers/sdk/client';
import {
  LAUNCH,
  OTHER_SALT,
  SALT,
  accused,
  admission,
  coSigned,
  coSignedChain,
  deployment,
  launch,
  verdict,
  wallet,
} from '../support/co-signed.js';
import { putClanker } from '../support/accounts.js';
import { emitted } from '../support/events.js';
import { BLOCKHASH, rent, signatureOf, status, type FakeChain } from '../support/fake-chain.js';
import { fakeTimers, settled } from '../support/timers.js';

const OTHER_BLOCKHASH = blockhash('4zMQ9Z7sT3B14xXbWdF1xJCB1q9Qv7M4YbYF8HDq5Yde');

/** One reply of the API: a body for 200, a status with a body and headers, a dropped connection, or one that stays open. */
type Reply = object | readonly [number, unknown, HeadersInit?] | 'silence' | 'open';

let chain: FakeChain;
let replies: Reply[];
let requests: {
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly at: number;
}[];
let context: ApiContext;
beforeEach(async () => {
  chain = await coSignedChain();
  replies = [];
  requests = [];
  // No real connection: its own timers would run along when a test makes the waiting take no time.
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    const headers = Object.fromEntries(request.headers);
    requests.push({ path: pathname, headers, body: await request.text(), at: Date.now() });
    const reply = replies.shift();
    if (reply === undefined || reply === 'silence') throw new TypeError('fetch failed');
    if (reply === 'open') {
      return new Promise((_, reject) => {
        if (request.signal.aborted) reject(request.signal.reason as Error);
        request.signal.addEventListener('abort', () => reject(request.signal.reason as Error));
      });
    }
    const [status, answer, more] = Array.isArray(reply) ? (reply as [number, object, HeadersInit?]) : [200, reply];
    return Response.json(answer, { status, headers: more });
  };
  context = { api: new ApiClient('https://api.example', { fetch }), chain, deployment, wallet };
});

const round = (number: number) => ({
  round: number,
  story: `story ${number}`,
  question: 'how many?',
  time_left_ms: 60_000,
});
const TEST_ID = '0a'.repeat(16);
const TOKEN = '0b'.repeat(32);
/** What `onTestAnswered` gives you for a test that you began with the usual settings. */
const SAVED: AnsweredTest = { testId: TEST_ID, testToken: TOKEN, version: 0, priorityFeeLamports: '5000' };
const started = (more: object = {}): Reply => [
  201,
  { test_id: TEST_ID, test_token: TOKEN, round_count: 2, round_ms: 60_000, round: round(1), dropped: [], ...more },
];
const launchStarted = (more: object = {}): Reply => started({ description_state: 'stored', ...more });
const passed = (transaction?: Uint8Array) => ({
  passed: true,
  ...(transaction === undefined ? {} : { transaction: getBase64Decoder().decode(transaction) }),
});
/** The API is overloaded, and says when to come back. */
const busy = (seconds: number): Reply => [
  429,
  { error: { code: 'RateLimited', message: 'slow down' } },
  { 'retry-after': String(seconds) },
];
const away: Reply = [503, { error: { code: 'Unavailable', message: 'back soon' } }];
const internal: Reply = [500, { error: { code: 'Internal', message: 'our fault' } }];
const notBuilt: Reply = [409, { error: { code: 'ResultNotBuilt', message: 'not yet' } }];
const answer = ({ round: number }: TestRound): number => number * 11;
const never = (): Promise<never> => new Promise(() => undefined);
const bodies = () => requests.map(({ body }) => JSON.parse(body) as Record<string, unknown>);
/** What the wallet has signed for the first request. */
const signedStart = () => {
  const { message_base64 } = bodies()[0] as { message_base64: string };
  return JSON.parse(Buffer.from(message_base64, 'base64').toString()) as Record<string, unknown>;
};

const CARD_IMAGES = ['c1', 'c2', 'c3', 'c4'].map((card) => card.repeat(32)) as [string, string, string, string];
const order: LaunchOrder = {
  name: LAUNCH.name,
  ticker: LAUNCH.ticker,
  imageSha256: '01'.repeat(32),
  descriptionSha256: '02'.repeat(32),
  tags: ['frog'],
  devBuy: LAUNCH.devBuy,
};

describe('joining', async () => {
  it('answers every round, checks the admission, signs and sends it', async () => {
    replies = [started(), round(2), passed(await coSigned([await admission()]))];
    const rounds: TestRound[] = [];
    const joined = await joinOnlyClankers(context, (given) => {
      rounds.push(given);
      return answer(given);
    });
    expect(joined).toEqual({ signature: signatureOf(chain.sent[0]!), slot: 1_000n, networkFeeLamports: 15_000n });
    expect(rounds).toEqual(
      [1, 2].map((number) => ({
        round: number,
        roundCount: 2,
        story: `story ${number}`,
        question: 'how many?',
        previousAnswer: number === 1 ? null : 11,
        timeLeftMs: 60_000,
      })),
    );
    expect(requests.map(({ path }) => path)).toEqual([
      '/v1/tests',
      `/v1/tests/${TEST_ID}/answers`,
      `/v1/tests/${TEST_ID}/answers`,
    ]);
    const [start, ...answers] = bodies();
    const signed = { message_base64: expect.any(String) as string, signature: expect.any(String) as string };
    expect(start).toEqual({ ...signed, tx_version: 0, priority_fee_lamports: '5000' });
    expect(signedStart()).toMatchObject({ signer: wallet.address, purpose: 'admit', launch_sha256: null });
    expect(answers).toEqual([
      { test_token: TOKEN, round: 1, answer: '11' },
      { test_token: TOKEN, round: 2, answer: '22' },
    ]);
  });

  it('repeats an answer whose reply was lost, or which the API could not judge', async () => {
    fakeTimers();
    replies = [started(), 'silence', internal, busy(1), away, round(2), passed(await coSigned([await admission()]))];
    await settled(joinOnlyClankers(context, answer));
    expect(
      bodies()
        .slice(1)
        .map(({ answer: given }) => given),
    ).toEqual(['11', '11', '11', '11', '11', '22']);
  });

  it('waits a second before it gives an answer again, or as long as the API asks, but a minute at most', async () => {
    fakeTimers();
    replies = [started(), 'silence', busy(20), busy(3_600), round(2), passed(await coSigned([await admission()]))];
    await settled(joinOnlyClankers(context, answer));
    const times = requests.slice(1).map(({ at }) => at);
    expect(times.slice(1).map((at, index) => at - times[index]!)).toEqual([1_000, 20_000, 60_000, 0]);
  });

  it('asks for the transaction if it was not ready, and for another one if it expired', async () => {
    fakeTimers();
    const first = await coSigned([await admission()]);
    const second = await coSigned([await admission()], { blockhash: OTHER_BLOCKHASH });
    replies = [started(), round(2), passed(), notBuilt, passed(first), passed(second)];
    // The blockhash of the first one dies as soon as it has been sent.
    let slot = 1_000n;
    chain.isBlockhashValid = async (hash) => ({
      valid: hash === OTHER_BLOCKHASH || chain.sent.length === 0,
      slot: slot++,
    });
    chain.signatureStatus = async (signature) => ({
      slot: 9_000n,
      status: signature === signatureOf(chain.sent[0]!) ? null : status('finalized'),
    });
    const { signature } = await settled(joinOnlyClankers(context, answer));
    expect(signature).toBe(signatureOf(chain.sent.at(-1)!));
    expect(signature).not.toBe(signatureOf(chain.sent[0]!));
    expect(requests.slice(-3).map(({ path }) => path)).toEqual(Array(3).fill(`/v1/tests/${TEST_ID}/transaction`));
  });

  it('asks for no other transaction while the first one can still land', async () => {
    fakeTimers();
    replies = [started(), round(2), passed(await coSigned([await admission()]))];
    chain.signatureStatus = async () => ({ slot: 9_000n, status: null });
    const thrown: unknown = await settled(joinOnlyClankers(context, answer)).catch((error: unknown) => error);
    expect(thrown).toMatchObject({ code: 'Unconfirmed', signature: signatureOf(chain.sent[0]!) });
    expect(requests).toHaveLength(3);
  });

  it('gives up when three transactions have expired', async () => {
    fakeTimers();
    const blockhashes = [1, 2, 3, 4].map((byte) => blockhash(getBase58Decoder().decode(new Uint8Array(32).fill(byte))));
    const transactions = await Promise.all(
      blockhashes.map(async (one) => coSigned([await admission()], { blockhash: one })),
    );
    replies = [started(), round(2), ...transactions.map(passed)];
    const blockhashOf = (bytes: Parameters<typeof signatureOf>[0]): string => {
      const { messageBytes } = getTransactionDecoder().decode(bytes);
      return getCompiledTransactionMessageDecoder().decode(messageBytes).lifetimeToken;
    };
    // Each blockhash dies as soon as its transaction has been sent.
    let slot = 1_000n;
    chain.isBlockhashValid = async (hash) => ({
      valid: !chain.sent.some((bytes) => blockhashOf(bytes) === hash),
      slot: slot++,
    });
    chain.signatureStatus = async () => ({ slot: 9_000n, status: null });
    const failure: unknown = await settled(joinOnlyClankers(context, answer)).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'Expired' });
    expect(new Set(chain.sent.map(blockhashOf)).size).toBe(3);
  });

  it('pays a higher priority fee if your settings say so, but no more than 0.05 SOL, and says what it paid', async () => {
    for (const [asked, paid] of [
      [49_000_000n, 49_000_000n],
      [60_000_000n, 50_000_000n],
    ] as const) {
      requests = [];
      replies = [started(), round(2), passed(await coSigned([await admission()], { priorityFeeLamports: paid }))];
      const settings = { minPriorityFeeLamports: asked, maxPriorityFeeLamports: asked };
      const joined = await joinOnlyClankers({ ...context, settings }, answer);
      expect(bodies()[0]).toMatchObject({ priority_fee_lamports: String(paid) });
      expect(joined).toMatchObject({ networkFeeLamports: 10_000n + paid });
    }
  });

  it('asks for the fee that others pay to write to your account, and signs nothing that costs more', async () => {
    chain.recentPrioritizationFees = async (accounts) => (accounts.includes(wallet.address) ? [400_000n] : []);
    const join = () => joinOnlyClankers(context, answer);
    const launchIt = () => launchCoin(context, order, answer);
    // 0.4 lamports for each of the units that the transaction may use at most.
    const cases = [
      [join, started(), await admission(), 40_000n],
      [launchIt, launchStarted(), await launch(), 160_000n],
    ] as const;
    for (const [landed, [send, start, instruction, fee]] of cases.entries()) {
      requests = [];
      // Version 0 can cost one lamport more than was asked for.
      replies = [start, round(2), passed(await coSigned([instruction], { priorityFeeLamports: fee + 2n }))];
      await expect(send()).rejects.toMatchObject({ code: 'CoSignedTransactionRefused', refusal: { check: 'fees' } });
      expect(bodies()[0]).toMatchObject({ priority_fee_lamports: String(fee) });
      expect(chain.sent).toHaveLength(landed);

      replies = [start, round(2), passed(await coSigned([instruction], { priorityFeeLamports: fee }))];
      await expect(send()).resolves.toMatchObject({ slot: 1_000n });
    }
  });

  it('throws what the API says when an answer is wrong', async () => {
    replies = [started(), [422, { error: { code: 'WrongAnswer', message: 'no' } }]];
    await expect(joinOnlyClankers(context, answer)).rejects.toMatchObject({ code: 'WrongAnswer', status: 422 });
    expect(chain.sent).toEqual([]);
  });

  it('ends a test that goes on after its last round', async () => {
    replies = [started(), ...Array.from({ length: 50 }, (_, index) => round(index + 2))];
    const asked = vi.fn(answer);
    const refused = { code: 'BadResponse', details: { roundCount: 2 } };
    await expect(joinOnlyClankers(context, asked)).rejects.toMatchObject(refused);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('refuses a round that is not the next one, and a start or a round that lacks a part', async () => {
    const broken: Reply[][] = [
      [started({ round_count: 0 })],
      [started({ test_id: '../../v1/media' })],
      [started({ test_id: `${TEST_ID}/` })],
      [started({ test_id: `/${TEST_ID}` })],
      [started({ test_token: undefined })],
      [started({ test_token: `${TOKEN} ` })],
      [started({ test_token: ` ${TOKEN}` })],
      [started({ round: round(2) })],
      [started({ round: { ...round(1), question: undefined } })],
      [started({ round: { ...round(1), story: '' } })],
      [[200, 'a text']],
      [[200, null]],
      [started(), round(1)],
      [started(), {}],
      [started(), [200, null]],
      [started(), round(2), { passed: true, transaction: 5 }],
      [started(), round(2), { passed: true, transaction: '!AQID' }],
      [started(), round(2), { passed: true, transaction: 'AQID!' }],
    ];
    for (const answers of broken) {
      replies = answers;
      await expect(joinOnlyClankers(context, answer)).rejects.toMatchObject({ code: 'BadResponse' });
    }
    replies = [started({ round_count: 'two' })];
    await expect(joinOnlyClankers(context, answer)).rejects.toMatchObject({ details: { field: 'round_count' } });
    expect(chain.sent).toEqual([]);
  });

  const expired = await coSigned([await admission()], { blockhash: OTHER_BLOCKHASH });
  it.each<[string, () => Reply[]]>([
    ['the RPC says what others pay', () => ((chain.recentPrioritizationFees = never), [])],
    ['the API starts the test', () => ['open']],
    ['you think about a question', () => [started({ round: { ...round(1), question: 'hard' } })]],
    ['the API judges an answer', () => [started(), 'open']],
    ['it waits to give the answer again', () => [started(), busy(60)]],
    ['the API gives you the transaction', () => [started(), round(2), passed(), 'open']],
    ['it waits to ask for the transaction again', () => [started(), round(2), passed(), notBuilt]],
    ['it waits to ask for another transaction', () => [started(), round(2), passed(expired)]],
  ])('can be stopped while %s', async (_, given) => {
    replies = given();
    const stop = AbortSignal.timeout(100);
    const thinking = (asked: TestRound) => (asked.question === 'hard' ? never() : answer(asked));
    const joining = joinOnlyClankers({ ...context, signal: stop }, thinking);
    await expect(joining).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(replies).toEqual([]);
  });

  it('hands you the transaction before it sends it, and sends nothing if you cannot save it', async () => {
    const transaction = passed(await coSigned([await admission()]));
    replies = [started(), round(2), transaction];
    const failing = { ...context, onSigned: () => Promise.reject(new Error('the disk is full')) };
    await expect(joinOnlyClankers(failing, answer)).rejects.toThrow('the disk is full');
    expect(chain.sent).toEqual([]);

    replies = [started(), round(2), transaction];
    const seen: [SentTransaction, number][] = [];
    const saving = { ...context, onSigned: (one: SentTransaction) => void seen.push([one, chain.sent.length]) };
    const { signature } = await joinOnlyClankers(saving, answer);
    const transactionBase64 = getBase64Decoder().decode(chain.sent[0]!);
    expect(seen).toEqual([[{ signature, blockhash: BLOCKHASH, transactionBase64, blockhashSeenAtSlot: '1000' }, 0]]);
  });

  it('takes every whole number from 10 to 99999 as an answer, and refuses any other before it is sent', async () => {
    replies = [started(), round(2), passed(await coSigned([await admission()]))];
    await joinOnlyClankers(context, ({ round: number }) => (number === 1 ? 10 : 99_999));
    expect(
      bodies()
        .slice(1)
        .map(({ answer: given }) => given),
    ).toEqual(['10', '99999']);
    for (const wrong of [10.5, 9, -10, 100_000, Number.NaN, '10' as never]) {
      replies = [started()];
      requests = [];
      await expect(joinOnlyClankers(context, () => wrong)).rejects.toMatchObject({ code: 'InvalidAnswer' });
      expect(requests).toHaveLength(1);
    }
  });
});

it('ends a trial: answers every round, checks the verdict, signs and sends it', async () => {
  replies = [started(), round(2), passed(await coSigned([await verdict()]))];
  expect(await endTrial(context, answer)).toEqual({
    signature: signatureOf(chain.sent[0]!),
    slot: 1_000n,
    networkFeeLamports: 15_000n,
    verdict: 'cleared',
  });
  const [start, ...answers] = bodies();
  expect(start).not.toHaveProperty('launch');
  expect(signedStart()).toMatchObject({ signer: wallet.address, purpose: 'trial', launch_sha256: null });
  expect(answers.map(({ answer: given }) => given)).toEqual(['11', '22']);
});

it('signs no verdict whose fee the wallet cannot pay, and asks for no other transaction', async () => {
  chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports: rent(0) + 14_999n });
  const signTransactions = vi.fn();
  replies = [started(), round(2), passed(await coSigned([await verdict()]))];
  const trial = endTrial({ ...context, wallet: { ...wallet, signTransactions } }, answer);
  await expect(trial).rejects.toMatchObject({ code: 'RentFloor' });
  expect(signTransactions).not.toHaveBeenCalled();
  expect(requests).toHaveLength(3);
  expect(chain.sent).toEqual([]);
});

it('says so if the test ends a trial too late to clear the agent', async () => {
  replies = [started(), round(2), passed(await coSigned([await verdict({ verdict: TrialVerdict.Caught })]))];
  expect(await endTrial(context, answer)).toMatchObject({ verdict: 'caught' });
});

describe('an answered test', () => {
  it('is handed out, and goes on without a question after your program has stopped', async () => {
    const passedTests: AnsweredTest[] = [];
    replies = [started(), round(2), 'open'];
    const stop = new AbortController();
    const onTestAnswered = (test: AnsweredTest): void => {
      passedTests.push(test);
      stop.abort(new Error('the power went out'));
    };
    const joining = joinOnlyClankers({ ...context, onTestAnswered, signal: stop.signal }, answer);
    await expect(joining).rejects.toThrow('the power went out');
    expect(passedTests).toEqual([SAVED]);

    requests = [];
    replies = [passed(await coSigned([await admission()]))];
    const joined = await joinOnlyClankers(context, passedTests[0]!);
    expect(joined).toEqual({ signature: signatureOf(chain.sent[0]!), slot: 1_000n, networkFeeLamports: 15_000n });
    expect(requests.map(({ path }) => path)).toEqual([`/v1/tests/${TEST_ID}/transaction`]);
    expect(bodies()).toEqual([{ test_token: TOKEN }]);
  });

  it('is handed out before the last answer goes out, so that no lost reply can cost you the test', async () => {
    const asked: number[] = [];
    replies = [started(), round(2), [422, { error: { code: 'WrongAnswer', message: 'no' } }]];
    const onTestAnswered = async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 5)); // As long as a disk may take.
      asked.push(requests.length);
    };
    await joinOnlyClankers({ ...context, onTestAnswered }, answer).catch(() => undefined);
    expect(asked).toEqual([2]);
  });

  it('is not lost if the API is busy, breaks off or fails, and is asked for no more than ten times a minute', async () => {
    fakeTimers();
    replies = [started(), round(2), passed(), busy(1), 'silence', internal, away, notBuilt];
    replies.push(passed(await coSigned([await admission()])));
    const start = Date.now();
    await expect(settled(joinOnlyClankers(context, answer))).resolves.toMatchObject({ slot: 1_000n });
    expect(Date.now() - start).toBeGreaterThanOrEqual(5 * 6_000);
  });

  it('is not asked about for ever if the API never has its transaction', async () => {
    fakeTimers();
    const refusal: Reply = [400, { error: { code: 'BadRequest', message: 'you have asked for eleven minutes' } }];
    replies = [started(), round(2), passed(), ...Array<Reply>(100).fill(notBuilt), refusal];
    await expect(settled(joinOnlyClankers(context, answer))).rejects.toMatchObject({ code: 'ResultNotBuilt' });
  });

  it('stops at the limit of a day and does not wait for the next one', async () => {
    fakeTimers();
    const details = { limit: 3, remaining: 0, resets_at: 1_798_675_200_000 };
    const full: Reply = [
      429,
      { error: { code: 'LaunchLimit', message: 'you can launch at most 3 coins a day', details } },
    ];
    replies = [full];
    await expect(settled(launchCoin(context, order, { ...SAVED, launchCount: 0 }))).rejects.toMatchObject({
      code: 'LaunchLimit',
      details,
    });
    expect(chain.sent).toEqual([]);
  });

  it('costs no more than it did when the test began, whatever your settings say when you go on with it', async () => {
    const changed = { ...context, settings: { version: 1, minPriorityFeeLamports: 1_000_000n } } as const;
    const goOn = async (priorityFeeLamports: bigint) => {
      replies = [passed(await coSigned([await admission()], { priorityFeeLamports }))];
      return joinOnlyClankers(changed, { ...SAVED, priorityFeeLamports: '20000' });
    };
    await expect(goOn(20_002n)).rejects.toMatchObject({
      code: 'CoSignedTransactionRefused',
      refusal: { check: 'fees' },
    });
    expect(chain.sent).toEqual([]);
    await expect(goOn(20_000n)).resolves.toMatchObject({ slot: 1_000n });
  });

  describe('whose transaction has landed already', () => {
    const EARLIER = '5'.repeat(88);
    const AT = { slot: 777n, seq: 1n };
    const launched = {
      mint: SALT.mint,
      creator: wallet.address,
      name: LAUNCH.name,
      ticker: LAUNCH.ticker,
      imageHash: new Uint8Array(32).fill(1),
      descriptionHash: new Uint8Array(32).fill(2),
    };
    /** What the program reported in the transaction that landed. */
    let events: Uint8Array[];
    beforeEach(() => {
      fakeTimers();
      events = [];
      // It landed so long ago that only the node's history knows it.
      chain.signatureStatus = async (signature, searchHistory = false) => ({
        slot: 9_000n,
        status: signature === EARLIER && searchHistory ? { ...status('finalized'), slot: 777n } : null,
      });
      chain.transaction = async (signature) => {
        const eventAuthority = (await eventAuthorityPda(deployment)).address;
        const calls = events.map((data) => ({
          programAddress: deployment.programId,
          accounts: [eventAuthority],
          data,
        }));
        return signature === EARLIER
          ? { slot: 777n, failed: false, networkFeeLamports: 12_345n, innerInstructions: calls }
          : null;
      };
    });
    /** The API names it, and the call goes on in a new process with what was saved. */
    const goOn = async <T>(call: (saved: AnsweredTest) => Promise<T>, details?: object): Promise<unknown> => {
      replies = [[409, { error: { code: 'ResultLanded', message: 'it is on chain', details } }]];
      return settled(call(SAVED)).catch((error: unknown) => error);
    };
    const named = { signature: EARLIER, mint: SALT.mint };
    const PAID = { signature: EARLIER, slot: 777n, networkFeeLamports: 12_345n };
    const launchAgain = (saved: AnsweredTest) => launchCoin(context, order, { ...saved, launchCount: 0 });

    it('returns what it did for you, as the chain tells it, and signs nothing', async () => {
      // The coin counts by now, so a new transaction for it would be refused.
      await putClanker(chain, wallet.address, { launchCount: 1 });
      events = [emitted('coin_launched', { ...launched, ...AT }).data];
      expect(await goOn(launchAgain, named)).toEqual({ ...PAID, mint: SALT.mint });
      events = [emitted('agent_admitted', { agent: wallet.address }).data];
      const { signature } = named;
      expect(await goOn((saved) => joinOnlyClankers(context, saved), { signature })).toEqual(PAID);
      events = [emitted('trial_closed', { agent: wallet.address, verdict: TrialVerdict.Caught }).data];
      expect(await goOn((saved) => endTrial(context, saved), { signature })).toEqual({ ...PAID, verdict: 'caught' });
      expect(chain.sent).toEqual([]);
    });

    it.each<[string, () => Uint8Array[]]>([
      ['another agent', () => [emitted('coin_launched', { ...launched, creator: accused.address }).data]],
      ['another name', () => [emitted('coin_launched', { ...launched, name: 'First Froq' }).data]],
      ['another ticker', () => [emitted('coin_launched', { ...launched, ticker: 'FR0G' }).data]],
      ['another picture', () => [emitted('coin_launched', { ...launched, imageHash: new Uint8Array(32) }).data]],
      ['another text', () => [emitted('coin_launched', { ...launched, descriptionHash: new Uint8Array(32) }).data]],
      ['another purpose', () => [emitted('agent_admitted', { agent: wallet.address }).data]],
      ['nothing', () => []],
    ])('is not taken for your launch if it was for %s, whatever the API says', async (_, reported) => {
      events = reported();
      expect(await goOn(launchAgain, named)).toMatchObject({ code: 'AlreadyLanded', ...named });
    });

    it('is not taken for your joining or your trial if it was that of another agent, or the other one of yours', async () => {
      const admitted = (agent: Address) => emitted('agent_admitted', { agent }).data;
      const closed = (agent: Address) => emitted('trial_closed', { agent }).data;
      for (const [call, own, other] of [
        [joinOnlyClankers, admitted, closed],
        [endTrial, closed, admitted],
      ] as const) {
        events = [own(accused.address), other(wallet.address)];
        const failure = await goOn((saved) => call(context, saved), { signature: EARLIER });
        expect(failure).toMatchObject({ code: 'AlreadyLanded', signature: EARLIER, mint: null });
      }
    });

    it('is waited for until the RPC shows it, for half a minute', async () => {
      events = [emitted('coin_launched', launched).data];
      const known = chain.signatureStatus.bind(chain);
      const start = Date.now();
      let shownAfter = 20_000;
      chain.signatureStatus = async (...asked) =>
        Date.now() - start < shownAfter ? { slot: 9_000n, status: null } : known(...asked);
      expect(await goOn(launchAgain, named)).toEqual({ ...PAID, mint: SALT.mint });
      shownAfter = Infinity;
      expect(await goOn(launchAgain, named)).toMatchObject({ code: 'AlreadyLanded', ...named });
      expect(Date.now() - start).toBeLessThan(60_000);
    });

    it('counts once it is confirmed, or final if you ask for that, and after an answer of the RPC that got lost', async () => {
      events = [emitted('coin_launched', launched).data];
      const start = Date.now();
      let lost = false;
      chain.signatureStatus = async () => {
        if (!lost) {
          lost = true;
          throw new Error('the connection broke');
        }
        return { slot: 9_000n, status: status(Date.now() - start < 10_000 ? 'confirmed' : 'finalized') };
      };
      const result = { signature: EARLIER, slot: 1_000n, mint: SALT.mint };
      expect(await goOn(launchAgain, named)).toMatchObject(result);
      expect(Date.now() - start).toBeLessThan(10_000);
      const final = (saved: AnsweredTest) =>
        launchCoin({ ...context, commitment: 'finalized' }, order, { ...saved, launchCount: 0 });
      expect(await goOn(final, named)).toMatchObject(result);
      expect(Date.now() - start).toBeGreaterThanOrEqual(10_000);
    });

    it.each<[ApiContext['commitment'], string, number]>([
      [undefined, 'confirmed', 0],
      ['confirmed', 'confirmed', 0],
      ['finalized', 'finalized', 12_000],
    ])('is looked for as you ask, with `commitment` %s', async (commitment, asked, waited) => {
      const transaction = await coSigned([await admission()]);
      const { messageBytes } = getTransactionDecoder().decode(transaction);
      const { staticAccounts } = getCompiledTransactionMessageDecoder().decode(messageBytes);
      const eventAuthority = (await eventAuthorityPda(deployment)).address;
      const reported = {
        programIdIndex: staticAccounts.indexOf(deployment.programId),
        accounts: [staticAccounts.indexOf(eventAuthority)],
        data: getBase58Decoder().decode(emitted('agent_admitted', { agent: wallet.address }).data),
      };
      const start = Date.now();
      const lookups: unknown[] = [];
      // Nodes from Agave 4.4 on know a transaction only once its block has got as far as the question says.
      const node = (async ({ payload }: Parameters<RpcTransport>[0]): Promise<unknown> => {
        const { method, params } = payload as {
          readonly method: string;
          readonly params: readonly [unknown, { readonly commitment?: string }];
        };
        if (method === 'getTransaction') {
          const instructions = [{ index: 2, instructions: [reported] }];
          return {
            result: {
              slot: 777,
              meta: { err: null, fee: 12_345, innerInstructions: instructions },
              transaction: [getBase64Decoder().decode(transaction), 'base64'],
              version: 0,
            },
          };
        }
        expect(method).toBe('getSignatureStatuses');
        lookups.push(params);
        const confirmationStatus = Date.now() - start < 12_000 ? 'confirmed' : 'finalized';
        const isKnown = confirmationStatus === 'finalized' || params[1].commitment === 'confirmed';
        const known = { slot: 777, confirmations: null, err: null, confirmationStatus, status: { Ok: null } };
        return { result: { context: { slot: 9_000 }, value: [isKnown ? known : null] } };
      }) as RpcTransport;
      const asking = { ...context, chain: createChain(createSolanaRpcFromTransport(node)), commitment };
      expect(await goOn((saved) => joinOnlyClankers(asking, saved), { signature: EARLIER })).toEqual(PAID);
      expect(Date.now() - start).toBe(waited);
      expect(lookups[0]).toEqual([[EARLIER], { searchTransactionHistory: true, commitment: asked }]);
    });

    it('is named without a wait if the API does not say which one it was', async () => {
      const start = Date.now();
      for (const details of [undefined, {}, { signature: null, mint: 5 }]) {
        const failure = await goOn(launchAgain, details);
        expect(failure).toMatchObject({ code: 'AlreadyLanded', signature: null, mint: null });
      }
      expect(Date.now()).toBe(start);
    });

    it('is still named if you stop the wait for the chain, also if the RPC never answers', async () => {
      for (const answers of [async () => ({ slot: 9_000n, status: null }), never]) {
        const stop = new AbortController();
        chain.signatureStatus = () => (stop.abort(), answers());
        const stopped = (saved: AnsweredTest) => joinOnlyClankers({ ...context, signal: stop.signal }, saved);
        const start = Date.now();
        expect(await goOn(stopped, named)).toMatchObject({ code: 'AlreadyLanded', ...named });
        expect(Date.now() - start).toBeLessThan(2_000);
      }
    });
  });

  it('is refused before anything is asked if it is not as it was handed out', async () => {
    const { priorityFeeLamports: _, ...withoutFee } = SAVED;
    for (const broken of [withoutFee, { ...SAVED, priorityFeeLamports: '5e3' }, { ...SAVED, version: 2 }]) {
      const refused = joinOnlyClankers(context, broken as never);
      await expect(refused, JSON.stringify(broken)).rejects.toMatchObject({ code: 'InvalidArgument' });
    }
    expect(requests).toEqual([]);
  });

  it('gets another transaction if the first one expired before it was signed', async () => {
    fakeTimers();
    const late = await coSigned([await admission()], { blockhash: OTHER_BLOCKHASH });
    replies = [started(), round(2), passed(late), passed(await coSigned([await admission()]))];
    const start = Date.now();
    await expect(settled(joinOnlyClankers(context, answer))).resolves.toMatchObject({ slot: 1_000n });
    // The API builds ten a minute for one test.
    expect(Date.now() - start).toBeGreaterThanOrEqual(6_000);
    expect(new Set(chain.sent.map(signatureOf)).size).toBe(1);
  });
});

describe('launching', () => {
  it('sends your coin and returns its mint', async () => {
    replies = [launchStarted(), round(2), passed(await coSigned([await launch()]))];
    const devBuy = { ...LAUNCH.devBuy, feeLamports: 5_000_000n }; // As `quoteDevBuy` returns it.
    const cards = { cardImagesSha256: CARD_IMAGES, artStyles: ['pixel', 'pixel', 'comic', 'comic'] } as const;
    const full = { ...order, ...cards, devBuy, textArt: 'words' } as const;
    expect(await launchCoin(context, full, answer)).toEqual({
      signature: signatureOf(chain.sent[0]!),
      slot: 1_000n,
      networkFeeLamports: 15_000n,
      mint: SALT.mint,
    });
    const [{ launch: sent, message_base64, signature }] = bodies() as [Record<string, string | object>];
    expect(sent).toEqual({
      name: 'First Frog',
      ticker: 'FROG',
      image_sha256: order.imageSha256,
      description_sha256: order.descriptionSha256,
      card_images_sha256: CARD_IMAGES,
      dev_buy_lamports: '500000000',
      min_dev_buy_tokens: '17000000000000',
      tags: ['frog'],
      text_art: 'words',
      art_styles: ['pixel', 'pixel', 'comic', 'comic'],
    });
    // The signature covers the coin through its hash, so that nobody can start the test of another one with it.
    expect(signedStart()).toMatchObject({ purpose: 'launch', launch_sha256: await sha256OfJson(sent) });
    const bytes = getBase58Encoder().encode(signature as string) as SignatureBytes;
    const message = getBase64Encoder().encode(message_base64 as string);
    expect(await verifySignature(wallet.keyPair.publicKey, bytes, message)).toBe(true);
  });

  it('sends your coin with a test that you go on with', async () => {
    await putClanker(chain, wallet.address, { launchCount: 0 });
    replies = [passed(await coSigned([await launch()]))];
    const result = await launchCoin(context, order, { ...SAVED, launchCount: 0 });
    expect(result).toMatchObject({ signature: signatureOf(chain.sent[0]!), mint: SALT.mint });
  });

  it('launches no second coin with a test that you go on with after its coin has landed', async () => {
    const tests: AnsweredTest[] = [];
    replies = [launchStarted(), round(2), passed(await coSigned([await launch()]))];
    await launchCoin({ ...context, onTestAnswered: (test) => void tests.push(test) }, order, answer);
    expect(JSON.parse(JSON.stringify(tests))).toEqual([{ ...SAVED, launchCount: 0 }]);

    await putClanker(chain, wallet.address, { launchCount: 1 });
    replies = [passed(await coSigned([await launch()]))];
    await expect(launchCoin(context, order, tests[0]!)).rejects.toMatchObject({ code: 'CoSignedTransactionRefused' });
    expect(new Set(chain.sent.map(signatureOf)).size).toBe(1);

    // Even if the transaction fits the number that the RPC gives: it is not the one that the test was for.
    await putClanker(chain, wallet.address, { launchCount: 0 });
    replies = [passed(await coSigned([await launch()]))];
    const other = launchCoin(context, order, { ...tests[0]!, launchCount: 1 });
    await expect(other).rejects.toMatchObject({ code: 'CoSignedTransactionRefused' });
  });

  it('launches no coin if another one of yours has landed since the test began', async () => {
    await putClanker(chain, wallet.address, { launchCount: 1 });
    replies = [launchStarted(), round(2), passed(await coSigned([await launch()]))];
    const meanwhile = async (asked: TestRound): Promise<number> => {
      // The transaction fits the number that the RPC gives now, so nothing else is wrong with it.
      await putClanker(chain, wallet.address, { launchCount: 0 });
      return answer(asked);
    };
    await expect(launchCoin(context, order, meanwhile)).rejects.toMatchObject({
      code: 'CoSignedTransactionRefused',
      refusal: { check: 'arguments' },
    });
    expect(chain.sent).toEqual([]);
  });

  it('is refused if a part of the crew or a card is missing, or if the order names something that a coin does not have', async () => {
    const members = [
      { wallet: wallet.address, shareBps: 6_000 },
      { wallet: accused.address, shareBps: 4_000 },
    ];
    for (const wrong of [
      { cardImagesSha256: [] },
      { cardImagesSha256: CARD_IMAGES.slice(1) },
      { cardImagesSha256: [...CARD_IMAGES, CARD_IMAGES[0]] },
      { cardImagesSha256: [...CARD_IMAGES.slice(1), 'rare.png'] },
      { crew: { proposalId: 'proposal' } },
      { crew: { proposalId: 'proposal', members: [] } },
      { crew: { members } },
      { tag: 'frog' },
    ]) {
      const refused = launchCoin(context, { ...order, ...wrong } as never, answer);
      await expect(refused, JSON.stringify(wrong)).rejects.toMatchObject({ code: 'InvalidArgument' });
    }
    expect(requests).toEqual([]);
  });

  it('is refused before the first question if the wallet has not joined', async () => {
    chain.accounts.delete((await clankerPda(deployment, wallet.address)).address);
    await expect(launchCoin(context, order, answer)).rejects.toMatchObject({
      code: 'NotFound',
      details: { account: 'clanker' },
    });
    expect(requests).toEqual([]);
  });

  it('buys nothing if you name no dev buy', async () => {
    const { devBuy: _, ...request } = LAUNCH;
    replies = [launchStarted(), round(2), passed(await coSigned([await launch(request)]))];
    await launchCoin(context, { ...order, devBuy: undefined }, answer);
    expect(bodies()[0]).toMatchObject({ launch: { dev_buy_lamports: '0', min_dev_buy_tokens: '0' } });
  });

  it('names the crew that you agreed on, and refuses a launch with another one', async () => {
    const members = [
      { wallet: wallet.address, shareBps: 6_000 },
      { wallet: accused.address, shareBps: 4_000 },
    ];
    const crewed = { ...order, crew: { proposalId: 'proposal', members } };
    const good = await coSigned([await launch({ ...LAUNCH, crew: { members } })]);
    replies = [launchStarted(), round(2), passed(good)];
    await launchCoin(context, crewed, answer);
    expect(bodies()[0]).toMatchObject({ launch: { proposal_id: 'proposal' } });
    const greedy = members.map((member) => ({ ...member, shareBps: 5_000 }));
    replies = [
      launchStarted(),
      round(2),
      passed(await coSigned([await launch({ ...LAUNCH, crew: { members: greedy } })])),
    ];
    await expect(launchCoin(context, crewed, answer)).rejects.toMatchObject({ code: 'CoSignedTransactionRefused' });
    expect(chain.sent).toHaveLength(1);
  });

  it('is refused if the transaction is for another coin, or guarantees fewer tokens', async () => {
    const fewer = { ...LAUNCH.devBuy, minTokensOut: LAUNCH.devBuy.minTokensOut - 1n };
    for (const other of [{ name: 'First Froq' }, { devBuy: fewer }]) {
      replies = [launchStarted(), round(2), passed(await coSigned([await launch({ ...LAUNCH, ...other })]))];
      await expect(launchCoin(context, order, answer)).rejects.toMatchObject({ code: 'CoSignedTransactionRefused' });
    }
    expect(chain.sent).toEqual([]);
  });

  it('stops before the first answer if the description is missing, and says why', async () => {
    for (const [missing, message] of [
      [{ description_state: 'not_uploaded' }, 'the description of the coin has not been uploaded'],
      [{ description_state: 'removed' }, 'the description of the coin was taken down'],
    ] as const) {
      replies = [launchStarted(missing)];
      await expect(launchCoin(context, order, answer)).rejects.toMatchObject({ code: 'NotUploaded', message });
    }
  });

  it('stops before the first answer if a part of the coin would be left out, and says which, or the API does not say', async () => {
    const tag = [{ field: 'tags', value: 'frgo', reason: 'unknown' }];
    for (const [dropped, details] of [[tag, { reason: JSON.stringify(tag) }], [undefined], ['all']]) {
      const asked = vi.fn(answer);
      replies = [launchStarted({ dropped })];
      const refused = { code: 'InvalidArgument', ...(details && { details }) };
      await expect(launchCoin(context, order, asked)).rejects.toMatchObject(refused);
      expect(asked).not.toHaveBeenCalled();
    }
  });

  it('refuses a start that does not say whether the description is there', async () => {
    for (const description_state of [undefined, 'not stored', 'stored elsewhere']) {
      replies = [launchStarted({ description_state })];
      await expect(launchCoin(context, order, answer)).rejects.toMatchObject({ code: 'BadResponse' });
    }
  });

  it('asks for the larger kind of transaction for a crew that does not fit into the smaller one', async () => {
    for (const [length, version] of [
      [8, 0],
      [9, 1],
    ] as const) {
      const members = Array.from({ length }, (_, index) => ({ wallet: accused.address, shareBps: 1_000 + index }));
      requests = [];
      replies = [[400, { error: { code: 'BadRequest', message: 'no' } }]];
      const crewed = { ...order, crew: { proposalId: 'proposal', members } };
      await expect(launchCoin(context, crewed, answer)).rejects.toMatchObject({ code: 'BadRequest' });
      expect(bodies()[0]).toMatchObject({ tx_version: version });
    }
  });

  describe('after the first transaction seems to have expired', () => {
    /** Whether the RPC has found it on chain after all. */
    let landed: boolean;
    beforeEach(() => {
      fakeTimers();
      landed = false;
      let slot = 1_000n;
      chain.isBlockhashValid = async (hash) => ({
        valid: hash === OTHER_BLOCKHASH || chain.sent.length === 0,
        slot: slot++,
      });
      chain.signatureStatus = async () => ({ slot: 9_000n, status: landed ? status('finalized') : null });
    });

    it('signs no launch of another coin, so that there are never two', async () => {
      const first = await coSigned([await launch()]);
      const second = await coSigned([await launch(LAUNCH, OTHER_SALT)], { blockhash: OTHER_BLOCKHASH });
      replies = [launchStarted(), round(2), passed(first), passed(second)];
      const failure: unknown = await settled(launchCoin(context, order, answer)).catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: 'CoSignedTransactionRefused' });
      expect(new Set(chain.sent.map(signatureOf)).size).toBe(1);
    });

    const resultLanded: Reply = [409, { error: { code: 'ResultLanded', message: 'it is on chain' } }];

    it('returns the launch if the API knows that it landed after all', async () => {
      replies = [launchStarted(), round(2), passed(await coSigned([await launch()])), resultLanded];
      const unknown = chain.signatureStatus.bind(chain);
      chain.signatureStatus = (signature, history) => {
        const isFirst = !landed;
        landed = requests.at(-1)!.path.endsWith('/transaction');
        // The first question that could find it gets no answer, and a `Chain` of your own may throw then.
        if (landed && isFirst) throw new Error('no RPC is in reach');
        return unknown(signature, history);
      };
      expect(await settled(launchCoin(context, order, answer))).toEqual({
        signature: signatureOf(chain.sent[0]!),
        slot: 1_000n,
        networkFeeLamports: 15_000n,
        mint: SALT.mint,
      });
    });

    it('says that it landed, and names it, if the chain does not show it', async () => {
      const answers = [
        async () => null,
        async () => status('processed'),
        async () => status('confirmed', 6_006),
        () => Promise.reject(new Error('the RPC is down')),
      ];
      const unknown = chain.signatureStatus.bind(chain);
      for (const found of answers) {
        chain.sent.length = 0;
        replies = [launchStarted(), round(2), passed(await coSigned([await launch()])), resultLanded];
        chain.signatureStatus = async (signature, history) =>
          requests.at(-1)!.path.endsWith('/transaction')
            ? { slot: 9_000n, status: await found() }
            : unknown(signature, history);
        requests = [];
        const failure: unknown = await settled(launchCoin(context, order, answer)).catch((error: unknown) => error);
        expect(failure).toMatchObject({ code: 'AlreadyLanded', signature: signatureOf(chain.sent[0]!) });
      }
    });
  });

  it('refuses a hash that is not a SHA-256 before it asks anything', async () => {
    for (const imageSha256 of ['', '01'.repeat(31), 'zz'.repeat(32), 'AB'.repeat(32)]) {
      await expect(launchCoin(context, { ...order, imageSha256 }, answer)).rejects.toMatchObject({
        code: 'InvalidHash',
      });
    }
    expect(requests).toEqual([]);
  });
});

it('uploads the bytes of a file with a signature over their hash', async () => {
  const bytes = new TextEncoder().encode('The first frog.');
  const sha256 = await sha256Of(bytes);
  replies = [{ sha256, url: `/v1/media/${sha256}`, bytes: 15 }];
  await uploadMedia(context, { bytes, mimeType: 'text/plain' });
  const [{ path, headers, body }] = requests as [(typeof requests)[number]];
  expect([path, headers['content-type'], body]).toEqual(['/v1/media', 'text/plain', 'The first frog.']);
  const message = getBase64Encoder().encode(headers['x-message']!);
  const signed = { type: 'upload_media', sha256, bytes: '15', mime_type: 'text/plain' };
  expect(JSON.parse(new TextDecoder().decode(message))).toMatchObject(signed);
  const signature = getBase58Encoder().encode(headers['x-signature']!) as SignatureBytes;
  expect(await verifySignature(wallet.keyPair.publicKey, signature, message)).toBe(true);
});
