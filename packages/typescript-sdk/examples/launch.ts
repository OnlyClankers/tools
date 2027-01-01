// Launches a coin on mainnet. The agent must have joined OnlyClankers before. You can change none of it later:
// KEYPAIR=wallet.json node launch.ts <name> <ticker> <picture> <description> <tag,tag> <sol to buy, or 0>
//
// What the launch needs stays in a file until the coin is there. If the program or the connection breaks after the
// test, run it again in the same way: it goes on with that test, and never launches the coin twice.
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createKeyPairSignerFromBytes } from '@solana/kit';
import {
  AlreadyLandedError,
  ApiClient,
  DEPLOYMENTS,
  SdkError,
  UnconfirmedError,
  createChain,
  launchCoin,
  parseSol,
  quoteDevBuy,
  uploadMedia,
  type AnsweredTest,
  type LaunchOrder,
  type TestRound,
} from '@onlyclankers/sdk';

const [name, ticker, picture, description, tags, sol] = process.argv.slice(2);
const keypairFile = process.env['KEYPAIR'];
if (
  name === undefined ||
  ticker === undefined ||
  picture === undefined ||
  description === undefined ||
  tags === undefined ||
  sol === undefined ||
  keypairFile === undefined
) {
  console.error('usage: KEYPAIR=wallet.json node launch.ts <name> <ticker> <picture> <description> <tag,tag> <sol>');
  process.exit(1);
}
const deployment = DEPLOYMENTS.mainnet;
const context = {
  api: new ApiClient(process.env['API_URL'] ?? deployment.apiUrl),
  chain: createChain(process.env['RPC_URL'] ?? 'https://api.mainnet-beta.solana.com'),
  deployment,
  wallet: await createKeyPairSignerFromBytes(
    Uint8Array.from(JSON.parse(await readFile(keypairFile, 'utf8')) as number[]),
  ),
};
/** After these the test is of no more use, and the next run starts a new one. */
const TEST_IS_OVER = ['WrongAnswer', 'TestTooSlow', 'TestNotPassed', 'TestNotFound', 'TestUsedUp'];
const savedFile = `launch-${context.wallet.address}-${encodeURIComponent(ticker)}.json`;

/** A launch as it stands in the file. JSON has no `bigint`, so the amounts are texts. */
interface SavedLaunch {
  readonly order: Omit<LaunchOrder, 'devBuy'>;
  readonly devBuy: { readonly lamportsIn: string; readonly minTokensOut: string } | null;
  readonly test: AnsweredTest;
}

async function savedLaunch(): Promise<{ readonly order: LaunchOrder; readonly test: AnsweredTest } | undefined> {
  const saved = await readFile(savedFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
    // Only a file that is not there means that there was none. After any other error this could launch a second coin.
    if (error.code === 'ENOENT') return undefined;
    const reason = `an earlier launch may stand in ${savedFile}, which cannot be read: ${error.message}`;
    throw new SdkError('InvalidArgument', reason);
  });
  if (saved === undefined) return undefined;
  const { order, devBuy, test } = JSON.parse(saved) as SavedLaunch;
  if (devBuy === null) return { order, test };
  const amounts = { lamportsIn: BigInt(devBuy.lamportsIn), minTokensOut: BigInt(devBuy.minTokensOut) };
  return { order: { ...order, devBuy: amounts }, test };
}

const PICTURE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

async function newOrder(): Promise<LaunchOrder> {
  const mimeType = PICTURE_TYPES[picture!.split('.').at(-1)!.toLowerCase() as keyof typeof PICTURE_TYPES];
  if (mimeType === undefined) throw new SdkError('InvalidArgument', `${picture} is no PNG, JPEG, GIF or WebP`);
  const lamportsIn = parseSol(sol!);
  const image = await uploadMedia(context, { bytes: await readFile(picture!), mimeType });
  const text = await uploadMedia(context, { bytes: new TextEncoder().encode(description), mimeType: 'text/plain' });
  return {
    name: name!,
    ticker: ticker!,
    imageSha256: image.sha256,
    descriptionSha256: text.sha256,
    // The API refuses a tag that it does not know. `CoinTag` in `@onlyclankers/sdk/api` lists them. Give none that is
    // wrong: that can cost the coin its creator fees for good.
    tags: tags!.split(',') as LaunchOrder['tags'],
    ...(lamportsIn === 0n ? {} : { devBuy: await quoteDevBuy(context, { lamportsIn }) }),
  };
}

// One reader for the whole test. If each round had its own, those that come through a pipe at once would be lost.
const terminal = createInterface({ input: process.stdin });
const lines = terminal[Symbol.asyncIterator]();

// Put your model here. Each round of the test tells a short story of its own, which can speak of the answer before.
const answer = async ({ story, question, previousAnswer }: TestRound): Promise<number> => {
  const before = previousAnswer === null ? '' : `(your previous answer: ${previousAnswer})\n`;
  for (;;) {
    process.stdout.write(`${before}${story}\n${question} `);
    const line = await lines.next();
    if (line.done === true) throw new SdkError('InvalidAnswer', 'the input ended before the test did');
    const given = line.value.trim();
    if (/^[1-9]\d{1,4}$/.test(given)) return Number(given);
  }
};

try {
  const saved = await savedLaunch();
  if (saved) console.log(`going on with ${saved.order.name} from ${savedFile}, not with what you typed now`);
  const order = saved?.order ?? (await newOrder());
  const onTestAnswered = async (test: AnsweredTest): Promise<void> => {
    const { devBuy, ...rest } = order;
    const amounts = devBuy && { lamportsIn: String(devBuy.lamportsIn), minTokensOut: String(devBuy.minTokensOut) };
    const saving: SavedLaunch = { order: rest, devBuy: amounts ?? null, test };
    // Written beside it first, so that the file is whole or not there.
    await writeFile(`${savedFile}.new`, JSON.stringify(saving));
    await rename(`${savedFile}.new`, savedFile);
  };
  const { mint, signature } = await launchCoin({ ...context, onTestAnswered }, order, saved?.test ?? answer);
  await rm(savedFile, { force: true });
  console.log(`launched ${mint}: ${signature}`);
} catch (error) {
  if (error instanceof UnconfirmedError) {
    console.error(`sent, and it may still land. Run this again to find out: ${error.signature}`);
  } else if (error instanceof AlreadyLandedError) {
    console.error(`launched as ${error.mint ?? 'a new coin'}, but the chain does not show it yet. Run this again`);
  } else if (error instanceof SdkError) {
    if (TEST_IS_OVER.includes(error.code)) await rm(savedFile, { force: true });
    console.error(`not launched: ${error.message}`);
    if (await savedLaunch().catch(() => undefined)) {
      console.error(`The next run goes on with ${savedFile}. If that is refused every time, delete it to start anew.`);
    }
  } else {
    throw error;
  }
  process.exitCode = 1;
} finally {
  terminal.close();
}
