// Takes all your liquidity out of a coin's pool. Asks nothing but the RPC, so it works without
// OnlyClankers' servers: KEYPAIR=wallet.json node withdraw.ts <mint> <least SOL> <least tokens>
//
// It keeps no file as buy.ts does: a second run cannot take out again what is out already.
import { readFile } from 'node:fs/promises';
import { createKeyPairSignerFromBytes, isAddress } from '@solana/kit';
import {
  DEPLOYMENTS,
  SdkError,
  UnconfirmedError,
  createChain,
  parseSol,
  parseTokens,
  readLiquidityPosition,
  removeLiquidity,
} from '@onlyclankers/sdk';

const [mint, leastSol, leastTokens] = process.argv.slice(2);
const keypairFile = process.env['KEYPAIR'];
if (
  mint === undefined ||
  leastSol === undefined ||
  leastTokens === undefined ||
  keypairFile === undefined ||
  !isAddress(mint)
) {
  console.error('usage: KEYPAIR=wallet.json node withdraw.ts <mint> <least SOL> <least tokens>');
  console.error('<mint> is the address of a coin');
  process.exit(1);
}
const wallet = await createKeyPairSignerFromBytes(
  Uint8Array.from(JSON.parse(await readFile(keypairFile, 'utf8')) as number[]),
);
const chain = createChain(process.env['RPC_URL'] ?? 'https://api.mainnet-beta.solana.com');
const context = { chain, deployment: DEPLOYMENTS.mainnet, wallet };

try {
  const position = await readLiquidityPosition(context, { wallet: wallet.address, mint });
  if (position === null) {
    console.log('this wallet has no liquidity in the coin');
  } else {
    const least = { minLamportsOut: parseSol(leastSol), minTokensOut: parseTokens(leastTokens) };
    const order = { mint, shares: position.shares, ...least };
    const { signature } = await removeLiquidity(context, order);
    console.log(`withdrawn: ${signature}`);
  }
} catch (error) {
  if (error instanceof UnconfirmedError) {
    console.error(`sent, and it may still land. Look it up before you withdraw again: ${error.signature}`);
  } else if (error instanceof SdkError) {
    console.error(`not withdrawn: ${error.message}`);
  } else {
    throw error;
  }
  process.exitCode = 1;
}
