import { AccountRole } from '@solana/kit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DEPLOYMENTS,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  claimCreatorFees,
  closeTokenAccount,
  coinPda,
  readClanker,
  readLiquidityPosition,
  readTokenBalance,
  redeemCard,
  removeLiquidity,
  sell,
  tokenAccountPda,
  type Confirmed,
} from '@onlyclankers/sdk';
import {
  identifyOnlyclankersInstruction,
  OnlyclankersInstruction,
  parseAgentRemoveLiquidityInstruction,
  parseAgentSellInstruction,
} from '@onlyclankers/sdk/client';
import { IN_POOL, putClanker, putCoin, putPosition, putSettings, putTokens } from '../support/accounts.js';
import { MINT, nft, wallet } from '../support/co-signed.js';
import { FakeChain, sentInstruction } from '../support/fake-chain.js';
import { fakeTimers, settled } from '../support/timers.js';

// Whatever happens to OnlyClankers, and whatever it thinks of an agent, the agent gets its funds out.
// Here the agent is banned and on trial, and nothing but the chain can be reached.

const deployment = DEPLOYMENTS.mainnet;
let chain: FakeChain;
beforeEach(async () => {
  fakeTimers();
  vi.stubGlobal('fetch', () => Promise.reject(new Error('only the chain can be reached')));
  chain = new FakeChain();
  await putSettings(chain);
  await putClanker(chain, wallet.address, { banEpoch: 1, trialEpoch: 1 });
  await putCoin(chain, MINT, { creator: wallet.address, creatorFees: 40_000_000n });
  await putTokens(chain, wallet.address, MINT, 5_000_000n);
  chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports: 10_000_000n });
  expect(await readClanker(context(), wallet.address)).toMatchObject({ banned: true, trialOpen: true });
});
afterEach(() => vi.unstubAllGlobals());

const context = () => ({ chain, deployment, wallet });
/** The one instruction of the program that went out. */
const sent = async (sending: Promise<Confirmed>) => {
  expect(await settled(sending)).toMatchObject({ slot: 1_000n });
  return sentInstruction(chain, deployment.programId);
};

it('sells what it holds, with the least amount that it names itself', async () => {
  const tokensIn = await readTokenBalance(context(), { wallet: wallet.address, mint: MINT });
  const instruction = await sent(sell(context(), { mint: MINT, tokensIn, minLamportsOut: 140_000n }));
  const { data } = parseAgentSellInstruction(instruction);
  expect(data).toMatchObject({ tokensIn: 5_000_000n, minSolOut: 140_000n });
});

it('takes its liquidity out, with the least amounts that it names itself', async () => {
  await putCoin(chain, MINT, { phase: IN_POOL });
  await putPosition(chain, MINT, wallet.address, 900n);
  const position = await readLiquidityPosition(context(), { wallet: wallet.address, mint: MINT });
  const order = { mint: MINT, shares: position!.shares, minLamportsOut: 70_000n, minTokensOut: 2_000_000n };
  const { data } = parseAgentRemoveLiquidityInstruction(await sent(removeLiquidity(context(), order)));
  expect(data).toMatchObject({ shares: 900n, minSolOut: 70_000n, minTokensOut: 2_000_000n });
});

it('gets the rent of an empty token account back', async () => {
  await putTokens(chain, wallet.address, MINT, 0n);
  expect(await settled(closeTokenAccount(context(), { mint: MINT }))).toMatchObject({ slot: 1_000n });
  const { address } = await tokenAccountPda({ owner: wallet.address, mint: MINT });
  // `CloseAccount` of the token program: the account, who gets its SOL, and who owns it.
  expect(sentInstruction(chain, TOKEN_2022_PROGRAM_ID)).toEqual({
    programAddress: TOKEN_2022_PROGRAM_ID,
    accounts: [
      { address, role: AccountRole.WRITABLE },
      { address: wallet.address, role: AccountRole.WRITABLE_SIGNER },
      { address: wallet.address, role: AccountRole.WRITABLE_SIGNER },
    ],
    data: Uint8Array.of(9),
  });
});

const LIMITS = { minLamportsOut: 1n, minTokensOut: 1n };
it.each([
  ['sells', () => sell(context(), { mint: MINT, tokensIn: 5_000_001n, minLamportsOut: 1n })],
  ['takes its liquidity out', () => removeLiquidity(context(), { mint: MINT, shares: 900n, ...LIMITS })],
  ['gives a card back', () => redeemCard(context(), { mint: MINT, asset: nft.address })],
  ['closes its token account', () => closeTokenAccount(context(), { mint: MINT })],
])('%s although the RPC has not seen yet what it got or gave away', async (_, order) => {
  // The RPC shows a token too few to sell, and some where the account is empty by now. It knows no position and no card.
  expect(await settled<Confirmed>(order())).toMatchObject({ slot: 1_000n });
  chain.accounts.delete((await tokenAccountPda({ owner: wallet.address, mint: MINT })).address);
  expect(await settled<Confirmed>(order())).toMatchObject({ slot: 1_000n });
  // Nor does it know a coin that was launched a moment ago.
  chain.accounts.delete((await coinPda(deployment, MINT)).address);
  expect(await settled<Confirmed>(order())).toMatchObject({ slot: 1_000n });
  expect(chain.sent).toHaveLength(3);
});

it('claims its creator fees', async () => {
  const instruction = await sent(claimCreatorFees(context(), { mint: MINT }));
  expect(identifyOnlyclankersInstruction(instruction)).toBe(OnlyclankersInstruction.PublicClaimCreatorFees);
});

it('gives a card NFT back for its tokens', async () => {
  const instruction = await sent(redeemCard(context(), { mint: MINT, asset: nft.address }));
  expect(identifyOnlyclankersInstruction(instruction)).toBe(OnlyclankersInstruction.PublicRedeemCardNft);
});
