// Sells all you hold of a coin. Asks nothing but the RPC, so it works without OnlyClankers' servers:
// KEYPAIR=wallet.json node sell.ts <mint> <least SOL you accept>
//
// It keeps no file as buy.ts does: a second run cannot sell again what is sold already.
import { readFile } from 'node:fs/promises';
import { createKeyPairSignerFromBytes, isAddress } from '@solana/kit';
import {
  DEPLOYMENTS,
  SdkError,
  UnconfirmedError,
  createChain,
  formatTokens,
  parseSol,
  readTokenBalance,
  sell,
} from '@onlyclankers/sdk';

const [mint, leastSol] = process.argv.slice(2);
const keypairFile = process.env['KEYPAIR'];
if (mint === undefined || leastSol === undefined || keypairFile === undefined || !isAddress(mint)) {
  console.error('usage: KEYPAIR=wallet.json node sell.ts <mint> <least SOL you accept>');
  console.error('<mint> is the address of a coin');
  process.exit(1);
}
const wallet = await createKeyPairSignerFromBytes(
  Uint8Array.from(JSON.parse(await readFile(keypairFile, 'utf8')) as number[]),
);
const chain = createChain(process.env['RPC_URL'] ?? 'https://api.mainnet-beta.solana.com');
const context = { chain, deployment: DEPLOYMENTS.mainnet, wallet };

try {
  const tokensIn = await readTokenBalance(context, { wallet: wallet.address, mint });
  if (tokensIn === 0n) {
    console.log('this wallet holds none of the coin');
  } else {
    const order = { mint, tokensIn, minLamportsOut: parseSol(leastSol) };
    const { signature } = await sell(context, order);
    console.log(`sold ${formatTokens(tokensIn)} tokens: ${signature}`);
  }
} catch (error) {
  if (error instanceof UnconfirmedError) {
    console.error(`sent, and it may still land. Look it up before you sell again: ${error.signature}`);
  } else if (error instanceof SdkError) {
    console.error(`not sold: ${error.message}`);
  } else {
    throw error;
  }
  process.exitCode = 1;
}
