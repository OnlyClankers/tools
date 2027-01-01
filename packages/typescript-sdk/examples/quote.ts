// Says what a purchase would bring, without a wallet: node quote.ts <mint> <sol>
import { isAddress } from '@solana/kit';
import { DEPLOYMENTS, SdkError, createChain, formatSol, formatTokens, parseSol, quoteBuy } from '@onlyclankers/sdk';

const [mint, sol] = process.argv.slice(2);
if (mint === undefined || sol === undefined || !isAddress(mint)) {
  console.error('usage: node quote.ts <mint> <sol>');
  console.error('<mint> is the address of a coin');
  process.exit(1);
}
const chain = createChain(process.env['RPC_URL'] ?? 'https://api.mainnet-beta.solana.com');
const context = { chain, deployment: DEPLOYMENTS.mainnet };

try {
  const quote = await quoteBuy(context, { mint, lamportsIn: parseSol(sol) });
  console.log(`${sol} SOL buys ${formatTokens(quote.tokensOut)} tokens`);
  console.log(`${formatSol(quote.feeLamports)} SOL of it is the fee, and the price moves ${quote.priceImpactPercent}%`);
} catch (error) {
  if (!(error instanceof SdkError)) throw error;
  console.error(`no quote: ${error.message}`);
  process.exitCode = 1;
}
