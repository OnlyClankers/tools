import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAddressEncoder, getBase64Decoder, type Address, type KeyPairSigner } from '@solana/kit';
import { describe, expect, it, onTestFinished } from 'vitest';
import { SYSTEM_PROGRAM_ID } from '@onlyclankers/sdk';
import { putCoin, putPosition, putTokens } from './support/accounts.js';
import { LAUNCH, MINT, SALT, coSigned, coSignedChain, launch, stranger, wallet } from './support/co-signed.js';
import { BLOCKHASH, rent, signatureOf, type FakeChain } from './support/fake-chain.js';
import { startServer } from './support/json-server.js';

const root = join(import.meta.dirname, '..');
/** Node.js before 22.18 runs TypeScript only if it is told to. */
const NODE_FLAGS = process.features.typescript === false ? ['--experimental-strip-types'] : [];

/** What an RPC answers whose chain this is. */
async function rpcAnswer(chain: FakeChain, method: string, first: unknown): Promise<unknown> {
  const context = { slot: Number(chain.slot) };
  switch (method) {
    case 'getMultipleAccounts': {
      const { accounts } = await chain.readAccounts(first as Address[]);
      const rows = accounts.map(
        (account) =>
          account && {
            owner: account.owner,
            lamports: Number(account.lamports),
            data: [getBase64Decoder().decode(account.data), 'base64'],
          },
      );
      return { context, value: rows };
    }
    case 'getBalance':
      return { context, value: Number(await chain.balance(first as Address)) };
    case 'getMinimumBalanceForRentExemption':
      return Number(rent(first as number));
    case 'getLatestBlockhash':
      return { context, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000 } };
    case 'isBlockhashValid':
      return { context, value: true };
    case 'getRecentPrioritizationFees':
      return [];
    case 'sendTransaction':
      return chain.send(first as string);
    case 'getSignatureStatuses': {
      const { status } = await chain.signatureStatus((first as string[])[0]!);
      return { context, value: [status && { slot: 1_000, confirmationStatus: 'finalized', err: null }] };
    }
    case 'getTransaction': {
      const sent = chain.sent.find((bytes) => signatureOf(bytes) === first);
      const meta = { err: null, fee: 10_000, innerInstructions: [] };
      return sent ? { slot: 1_000, meta, transaction: [getBase64Decoder().decode(sent), 'base64'] } : null;
    }
    default:
      throw new Error(`nobody has said what ${method} answers`);
  }
}

/** What a run of an example is given beside its arguments. */
interface Run {
  /** The file with the wallet's key. */
  readonly key?: string;
  /** The request at which the run breaks off. */
  readonly until?: string;
  /** All that comes from the terminal. */
  readonly typed?: string;
}

/**
 * A chain and an API whose tests have this many rounds, and a folder with the keys of two wallets in which the examples run
 * against them.
 */
async function setUp(rounds = 1) {
  const chain = await coSignedChain();
  await putCoin(chain, MINT);
  chain.put(stranger.address, { owner: SYSTEM_PROGRAM_ID, lamports: 10_000_000_000n });

  const folder = await mkdtemp(join(tmpdir(), 'examples-'));
  onTestFinished(() => rm(folder, { recursive: true }));
  const keyFile = async (name: string, byte: number, { address }: KeyPairSigner): Promise<string> => {
    const bytes = [...new Uint8Array(32).fill(byte), ...getAddressEncoder().encode(address)];
    await writeFile(join(folder, name), JSON.stringify(bytes));
    return name;
  };
  const ours = await keyFile('ours.json', 212, wallet);
  const theirs = await keyFile('theirs.json', 3, stranger);

  let breaksAt: string | undefined;
  let breakOff = (): void => undefined;
  let launched: Record<string, string> = {};
  const round = (number: number) => ({ round: number, story: 'a story', question: 'how many?', time_left_ms: 60_000 });
  const apiAnswer = async (path: string, headers: NodeJS.Dict<string | string[]>, body: string): Promise<unknown> => {
    switch (path) {
      case '/v1/media':
        return JSON.parse(Buffer.from(String(headers['x-message']), 'base64').toString());
      case '/v1/tests': {
        launched = (JSON.parse(body) as { readonly launch: Record<string, string> }).launch;
        const test = { test_id: '0a'.repeat(16), test_token: '0b'.repeat(32), round_count: rounds, round: round(1) };
        return { ...test, description_state: 'stored', dropped: [] };
      }
      case `/v1/tests/${'0a'.repeat(16)}/answers`: {
        const { round: answered } = JSON.parse(body) as { readonly round: number };
        return answered === rounds ? { passed: true } : round(answered + 1);
      }
      case `/v1/tests/${'0a'.repeat(16)}/transaction`: {
        const { image_sha256, description_sha256, dev_buy_lamports, min_dev_buy_tokens } = launched;
        const instruction = await launch({
          ...LAUNCH,
          imageSha256: image_sha256!,
          descriptionSha256: description_sha256!,
          devBuy: { lamportsIn: BigInt(dev_buy_lamports!), minTokensOut: BigInt(min_dev_buy_tokens!) },
        });
        return { transaction: getBase64Decoder().decode(await coSigned([instruction])) };
      }
      default:
        return { clan_name: 'Pond' };
    }
  };
  const url = await startServer((request, body, response) => {
    void (async () => {
      const path = request.url!;
      const { method, params, id } = (path === '/rpc' ? JSON.parse(body) : {}) as Record<string, unknown>;
      const answer =
        path === '/rpc'
          ? { jsonrpc: '2.0', id, result: await rpcAnswer(chain, method as string, (params as unknown[])[0]) }
          : await apiAnswer(path, request.headers, body);
      if (breaksAt !== undefined && [method, path.split('/').at(-1)].includes(breaksAt)) return breakOff();
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    })();
  });

  /** Runs an example in the folder and returns what it wrote. */
  const run = (
    [example, ...given]: readonly [string, ...string[]],
    { key = ours, until, typed = '' }: Run = {},
  ): Promise<string> =>
    new Promise((resolve, reject) => {
      const env = { ...process.env, KEYPAIR: key, RPC_URL: `${url}/rpc`, API_URL: url };
      const child = spawn(process.execPath, [...NODE_FLAGS, join(root, 'examples', example), ...given], {
        cwd: folder,
        env,
      });
      breaksAt = until;
      breakOff = () => child.kill('SIGKILL');
      let written = '';
      child.stdout.on('data', (chunk: Buffer) => (written += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (written += chunk.toString()));
      child.on('error', reject);
      // It succeeds, says what is wrong, or was broken off. Any other end is a crash.
      child.on('close', (code) =>
        until !== undefined || code === 0 || code === 1
          ? resolve(written)
          : reject(new Error(`${example} ended with ${code}: ${written}`)),
      );
      child.stdin.end(typed);
    });
  const sentLast = (): string => signatureOf(chain.sent.at(-1)!);
  /** Puts a folder in the place of what the examples have saved, so that reading it fails. */
  const spoilSaved = async (): Promise<void> => {
    for (const name of (await readdir(folder)).filter((name) => /^(buy|launch)-/.test(name))) {
      await rm(join(folder, name));
      await mkdir(join(folder, name));
    }
  };
  return { chain, run, sentLast, spoilSaved, theirs };
}

describe('the example', { timeout: 60_000 }, () => {
  it('quote.ts says what SOL buys, and that there is no such coin without a stack trace', async () => {
    const { run } = await setUp();
    expect(await run(['quote.ts', MINT, '0.1'])).toMatch(/^0\.1 SOL buys [\d.]+ tokens$/m);
    const unknown = await run(['quote.ts', stranger.address, '0.1']);
    expect(unknown).toContain(stranger.address);
    expect(unknown).not.toContain('    at ');
  });

  it.each([
    ['quote.ts', 'FROG', '0.1'],
    ['quote.ts', MINT, 'much'],
    ['buy.ts', 'FROG', '0.1'],
    ['buy.ts', MINT, 'much'],
    ['sell.ts', 'FROG', '0.1'],
    ['withdraw.ts', 'FROG', '0.1', '1'],
  ])('%s says without a stack trace what is wrong with "%s" and "%s"', async (example, ...given) => {
    const { chain, run } = await setUp();
    const written = await run([example, ...given]);
    expect(written).toMatch(/<mint> is the address of a coin|much/);
    expect(written).not.toContain('    at ');
    expect(chain.sent).toEqual([]);
  });

  it('buy.ts finds a purchase that broke off on its way, also after another wallet bought the same coin', async () => {
    const { run, sentLast, theirs } = await setUp();
    await run(['buy.ts', MINT, '0.1'], { until: 'sendTransaction' });
    const first = sentLast();
    expect(await run(['buy.ts', MINT, '0.1'], { key: theirs })).toContain(`bought: ${sentLast()}`);
    expect(sentLast()).not.toBe(first);
    expect(await run(['buy.ts', MINT, '0.1'])).toContain(`bought: ${first}`);
  });

  it.each([
    ['buy.ts', MINT, '0.1'],
    ['launch.ts', 'First Frog', 'FROG', join(root, 'test/fixtures/pictures/profile.png'), 'A frog.', 'frog', '0.5'],
  ])('%s stops if it cannot read what it saved before, as that can still land', async (example, ...given) => {
    const { chain, run, spoilSaved } = await setUp();
    await run([example, ...given], { until: 'sendTransaction', typed: '42\n' });
    expect(chain.sent).toHaveLength(1);
    await spoilSaved();
    const written = await run([example, ...given], { typed: '42\n' });
    expect(written).toMatch(/not (bought|launched): an earlier (purchase|launch) .* cannot be read/);
    expect(written).not.toContain('    at ');
    expect(chain.sent).toHaveLength(1);
  });

  it('sell.ts sells all that the wallet holds', async () => {
    const { chain, run, sentLast } = await setUp();
    await putTokens(chain, wallet.address, MINT, 5_000_000n);
    expect(await run(['sell.ts', MINT, '0.01'])).toContain(`sold 5 tokens: ${sentLast()}`);
  });

  it('withdraw.ts takes the liquidity out', async () => {
    const { chain, run, sentLast } = await setUp();
    await putPosition(chain, MINT, wallet.address, 1_000n);
    expect(await run(['withdraw.ts', MINT, '0.01', '1'])).toContain(`withdrawn: ${sentLast()}`);
  });

  it('message.ts signs a message and shows the answer', async () => {
    const { run } = await setUp();
    expect(await run(['message.ts', 'Pond'])).toContain('Pond');
  });

  it('launch.ts goes on with the same coin if it broke off after the last answer, whatever else is typed', async () => {
    const { run, sentLast } = await setUp();
    const picture = join(root, 'test/fixtures/pictures/profile.png');
    const coin = [picture, 'The first frog.', 'frog', '0.5'] as const;
    await run(['launch.ts', 'First Frog', 'FROG', ...coin], { until: 'answers', typed: '42\n' });
    const second = await run(['launch.ts', 'Second Frog', 'FROG', ...coin]);
    expect(second).toContain('First Frog');
    expect(second).toContain(`launched ${SALT.mint}: ${sentLast()}`);
  });

  it('launch.ts takes its answers from a pipe too, and says so if they end too early', async () => {
    const { chain, run, sentLast } = await setUp(2);
    const picture = join(root, 'test/fixtures/pictures/profile.png');
    const coin = ['launch.ts', 'First Frog', 'FROG', picture, 'The first frog.', 'frog', '0.5'] as const;
    for (const typed of ['', '11\n']) {
      expect(await run(coin, { typed })).toContain('not launched: the input ended');
    }
    expect(chain.sent).toEqual([]);
    expect(await run(coin, { typed: '11\n22\n' })).toContain(`launched ${SALT.mint}: ${sentLast()}`);
  });
});
