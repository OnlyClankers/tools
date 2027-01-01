// Buys a coin. Asks nothing but the RPC: KEYPAIR=wallet.json node buy.ts <mint> <sol>
//
// The signed purchase stays in a file until its end is known. If the program or the connection breaks, run it again: it
// looks for that purchase first, and buys only if there was none.
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createKeyPairSignerFromBytes, isAddress, type Address } from '@solana/kit';
import {
  DEPLOYMENTS,
  ExpiredError,
  SdkError,
  TransactionFailedError,
  UnconfirmedError,
  buy,
  confirmTransaction,
  createChain,
  formatTokens,
  parseSol,
  quoteBuy,
  type Confirmed,
  type SentTransaction,
} from '@onlyclankers/sdk';

const [mint, sol] = process.argv.slice(2);
const keypairFile = process.env['KEYPAIR'];
if (mint === undefined || sol === undefined || keypairFile === undefined || !isAddress(mint)) {
  console.error('usage: KEYPAIR=wallet.json node buy.ts <mint> <sol>');
  console.error('<mint> is the address of a coin');
  process.exit(1);
}
const context = {
  chain: createChain(process.env['RPC_URL'] ?? 'https://api.mainnet-beta.solana.com'),
  deployment: DEPLOYMENTS.mainnet,
  wallet: await createKeyPairSignerFromBytes(
    Uint8Array.from(JSON.parse(await readFile(keypairFile, 'utf8')) as number[]),
  ),
};
const sentFile = `buy-${context.wallet.address}-${mint}.json`;

/** The purchase of an earlier run, if it landed. */
async function earlierPurchase(): Promise<Confirmed | undefined> {
  const saved = await readFile(sentFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
    // Only a file that is not there means that there was none. After any other error this could buy a second time.
    if (error.code === 'ENOENT') return undefined;
    const reason = `an earlier purchase may stand in ${sentFile}, which cannot be read: ${error.message}`;
    throw new SdkError('InvalidArgument', reason);
  });
  if (saved === undefined) return undefined;
  try {
    return await confirmTransaction(context, JSON.parse(saved) as SentTransaction);
  } catch (error) {
    if (error instanceof ExpiredError || error instanceof TransactionFailedError) return undefined;
    throw error;
  }
}

async function purchase(mint: Address, lamportsIn: bigint): Promise<Confirmed> {
  const quote = await quoteBuy(context, { mint, lamportsIn }, { slippagePercent: 5 });
  console.log(`about ${formatTokens(quote.tokensOut)} tokens, at least ${formatTokens(quote.minTokensOut)}`);
  const onSigned = async (sent: SentTransaction): Promise<void> => {
    // Written beside it first, so that the file is whole or not there.
    await writeFile(`${sentFile}.new`, JSON.stringify(sent));
    await rename(`${sentFile}.new`, sentFile);
  };
  return buy({ ...context, onSigned }, quote);
}

try {
  const { signature } = (await earlierPurchase()) ?? (await purchase(mint, parseSol(sol)));
  await rm(sentFile, { force: true });
  console.log(`bought: ${signature}`);
} catch (error) {
  if (error instanceof UnconfirmedError) {
    console.error(`sent, and it may still land. Run this again to find out: ${error.signature}`);
  } else if (error instanceof SdkError) {
    console.error(`not bought: ${error.message}`);
  } else {
    throw error;
  }
  process.exitCode = 1;
}
