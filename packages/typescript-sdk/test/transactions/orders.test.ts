import {
  address,
  compileTransactionMessage,
  createNoopSigner,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  type Address,
} from '@solana/kit';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  DEPLOYMENTS,
  MPL_CORE_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  addLiquidity,
  buildAddLiquidity,
  buildBuy,
  buildClaimCreatorFees,
  buildCloseTokenAccount,
  buildRedeemCard,
  buildRemoveLiquidity,
  buildSell,
  buy,
  claimCreatorFees,
  closeTokenAccount,
  clankerPda,
  decodeEvent,
  eventAuthorityPda,
  liquidityPositionPda,
  redeemCard,
  removeLiquidity,
  sell,
  tokenAccountPda,
  type BuildContext,
  type BuiltOrder,
  type Confirmed,
  type Deployment,
  type ProgramEvent,
  type TransactionContext,
} from '@onlyclankers/sdk';
import {
  IN_POOL,
  ON_CURVE,
  putClanker,
  putCoin,
  putCrew,
  putPosition,
  putSettings,
  putTokens,
} from '../support/accounts.js';
import { COLLECTION, MINT, SALT, nft, stranger, wallet } from '../support/co-signed.js';
import { emitted } from '../support/events.js';
import { FakeChain, failure, signatureOf, status } from '../support/fake-chain.js';
import { fakeTimers, settled } from '../support/timers.js';

/** A coin whose creators are a crew. */
const CREW_MINT = SALT.mint;
const BUY = { mint: MINT, lamportsIn: 1_000_000n, minTokensOut: 34_000_000n };
const SELL = { mint: MINT, tokensIn: 5_000_000n, minLamportsOut: 140_000n };
const ADD = { mint: MINT, lamportsIn: 1_000_000n, maxTokensIn: 5_000_000n, minSharesOut: 990n };
const REMOVE = { mint: MINT, shares: 900n, minLamportsOut: 890n, minTokensOut: 26_000n };
const CARD = { mint: MINT, asset: nft.address };

interface Order {
  readonly name: string;
  readonly send: (context: TransactionContext) => Promise<Confirmed & { readonly event: object | null }>;
  readonly build: (context: BuildContext) => Promise<BuiltOrder>;
  /** What the program reports about it. */
  readonly reports: ProgramEvent['kind'];
}
const ORDERS: readonly Order[] = [
  { name: 'a purchase', send: (at) => buy(at, BUY), build: (at) => buildBuy(at, BUY), reports: 'trade' },
  { name: 'a sale', send: (at) => sell(at, SELL), build: (at) => buildSell(at, SELL), reports: 'trade' },
  {
    name: 'adding liquidity',
    send: (at) => addLiquidity(at, ADD),
    build: (at) => buildAddLiquidity(at, ADD),
    reports: 'liquidity_added',
  },
  {
    name: 'taking liquidity out',
    send: (at) => removeLiquidity(at, REMOVE),
    build: (at) => buildRemoveLiquidity(at, REMOVE),
    reports: 'liquidity_removed',
  },
  {
    name: "a claim of a creator's fees",
    send: (at) => claimCreatorFees(at, { mint: MINT }),
    build: (at) => buildClaimCreatorFees(at, { mint: MINT }),
    reports: 'creator_fees_claimed',
  },
  {
    name: "a claim of a crew's fees",
    send: (at) => claimCreatorFees(at, { mint: CREW_MINT }),
    build: (at) => buildClaimCreatorFees(at, { mint: CREW_MINT }),
    reports: 'crew_fees_claimed',
  },
  {
    name: 'giving a card back',
    send: (at) => redeemCard(at, CARD),
    build: (at) => buildRedeemCard(at, CARD),
    reports: 'card_nft_redeemed',
  },
];

/** A chain on which the wallet can make every one of these orders. */
async function chainOf(deployment: Deployment): Promise<FakeChain> {
  const chain = new FakeChain();
  chain.deployment = deployment;
  await putSettings(chain);
  await putClanker(chain, wallet.address);
  await putCoin(chain, MINT, { phase: IN_POOL, creator: wallet.address });
  await putCoin(chain, CREW_MINT, { phase: IN_POOL, creator: wallet.address, crew: true });
  await putCrew(chain, CREW_MINT, [
    { wallet: wallet.address, shareBps: 6_000 },
    { wallet: stranger.address, shareBps: 4_000 },
  ]);
  await putTokens(chain, wallet.address, MINT, SELL.tokensIn);
  await putPosition(chain, MINT, wallet.address, REMOVE.shares);
  chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports: 10n ** 10n });
  return chain;
}

const deployment = DEPLOYMENTS.mainnet;
let chain: FakeChain;
beforeEach(async () => {
  fakeTimers();
  chain = await chainOf(deployment);
});
const never = new Promise<never>(() => undefined);

describe.each(ORDERS)('$name', ({ send, build, reports }) => {
  it('sends what it builds, and returns what the program reports about it', async () => {
    const authority = (await eventAuthorityPda(deployment)).address;
    const { data } = emitted(reports);
    // One transaction can do more than one thing: this one also graduates a coin.
    const innerInstructions = [emitted('coin_graduated').data, data].map((event) => ({
      programAddress: deployment.programId,
      accounts: [authority],
      data: event,
    }));
    // The RPC says that it landed before it shows what it did.
    const start = Date.now();
    chain.transaction = async (signature) => {
      if (Date.now() - start < 3_000 || signature !== signatureOf(chain.sent[0]!)) return null;
      return { slot: 1_000n, failed: false, networkFeeLamports: 10_000n, innerInstructions };
    };

    const sent = await settled(send({ chain, deployment, wallet }));
    const paid = { networkFeeLamports: 10_000n };
    expect(sent).toEqual({ signature: signatureOf(chain.sent[0]!), slot: 1_000n, ...paid, event: decodeEvent(data) });
    expect(Date.now() - start).toBeLessThan(5_000);
    const { message } = await build({ chain, deployment, wallet });
    expect(getTransactionDecoder().decode(chain.sent[0]!).messageBytes).toEqual(
      getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(message)),
    );
  });

  it('has landed all the same if the RPC cannot show what it did, or you no longer want to wait for it', async () => {
    for (const shown of [() => Promise.reject(new Error('the RPC keeps no transactions')), async () => null]) {
      chain.transaction = shown;
      expect(await settled(send({ chain, deployment, wallet }))).toMatchObject({ slot: 1_000n, event: null });
    }

    const stop = new AbortController();
    chain.transaction = () => {
      stop.abort();
      return never;
    };
    const sending = send({ chain, deployment, wallet, signal: stop.signal });
    expect(await settled(sending)).toMatchObject({ slot: 1_000n, event: null });
  });

  it('can be stopped while it is built, and then nothing is sent', async () => {
    const stop = new AbortController();
    chain.readAccounts = () => never;
    const sending = send({ chain, deployment, wallet, signal: stop.signal });
    stop.abort(new Error('enough'));
    await expect(sending).rejects.toThrow('enough');
    expect(chain.sent).toEqual([]);
  });

  it('calls the program of the deployment that it is told, with its accounts', async () => {
    const addresses = async (at: Deployment): Promise<Address[]> => {
      const { message } = await build({
        chain: await chainOf(at),
        deployment: at,
        wallet: createNoopSigner(wallet.address),
      });
      const [own] = message.instructions.slice(-1);
      expect(own!.programAddress).toBe(at.programId);
      return own!.accounts!.map(({ address }) => address);
    };
    // The same wherever the program runs. Every other address belongs to one deployment.
    const everywhere: readonly Address[] = [
      wallet.address,
      stranger.address,
      MINT,
      (await tokenAccountPda({ owner: wallet.address, mint: MINT })).address,
      nft.address,
      COLLECTION,
      TOKEN_2022_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
      SYSTEM_PROGRAM_ID,
      MPL_CORE_PROGRAM_ID,
    ];
    const onMainnet = await addresses(DEPLOYMENTS.mainnet);
    const onDevnet = await addresses(DEPLOYMENTS.devnet);
    expect(onDevnet.filter((address) => onMainnet.includes(address) && !everywhere.includes(address))).toEqual([]);
    expect(onDevnet).toHaveLength(onMainnet.length);
  });
});

it('says in words that SOL was missing or an account not empty, but nothing that could be untrue', async () => {
  // Version 0 has its limit and its price in front of the order.
  for (const [version, instructionIndex] of [
    [0, 2],
    [1, 0],
  ] as const) {
    const context = { chain, deployment, wallet, settings: { version } };
    const refused = async (send: (at: TransactionContext) => Promise<Confirmed>, customCode: number) => {
      const landed = { ...status('finalized'), failure: failure(customCode, instructionIndex) };
      chain.signatureStatus = async () => ({ slot: 1_001n, status: landed });
      return settled(send(context)).catch((error: unknown) => error);
    };
    expect(await refused((at) => buy(at, BUY), 1)).toMatchObject({
      programError: 1,
      message: expect.stringMatching(/ with error 1: the wallet has too little SOL$/) as string,
    });
    // Metaplex Core, which burns the card, has an error 1 too.
    expect(await refused((at) => redeemCard(at, CARD), 1)).toMatchObject({
      programError: 1,
      message: expect.stringMatching(new RegExp(` with error 1 of the program ${deployment.programId}$`)) as string,
    });
    expect(await refused((at) => closeTokenAccount(at, { mint: MINT }), 11)).toMatchObject({
      programError: 11,
      message: expect.stringMatching(/ with error 11: the token account still holds tokens$/) as string,
    });
  }
});

describe('the compute limit', () => {
  /** Wallets of which the program finds one address only after 12 to 18 tries: token account, record, position. */
  const LATE = [
    '11QGLdYJ3KK8fgQbYZAyag7ta8ESZSxiN6CmXD6fBLU',
    '113pf8kxgBfQNtwwzWcmfZwVpzx4m2fBaFL5U7uLWnA',
    '11Z6d65iR9Aq2nPeDLkSTiGk2hs8QipwmHiHSqrNZC',
  ].map((late) => address(late));
  /** An address that the program looks for, and what each try costs. */
  type Search = readonly [(owner: Address) => Promise<{ readonly bump: number }>, number];
  const THERE: Search = [(owner) => tokenAccountPda({ owner, mint: MINT }), 354];
  const OPENED: Search = [THERE[0], 1_854];
  const RECORD: Search = [(owner) => clankerPda(deployment, owner), 1_500];
  const POSITION: Search = [(owner) => liquidityPositionPda(deployment, { wallet: owner, mint: MINT }), 1_500];
  const onCurve = async (context: BuildContext): Promise<BuiltOrder> => {
    await putCoin(chain, MINT, { phase: ON_CURVE });
    return buildBuy(context, BUY);
  };

  // With the most units that the real programs used.
  it.each<[string, (context: BuildContext) => Promise<BuiltOrder>, number, ...Search[]]>([
    ['a purchase that graduates the coin', onCurve, 74_535, OPENED, RECORD],
    ['a purchase in the pool', (at) => buildBuy(at, BUY), 56_480, OPENED, RECORD],
    ['a sale', (at) => buildSell(at, SELL), 27_439, THERE],
    ['adding liquidity', (at) => buildAddLiquidity(at, ADD), 39_033, THERE, RECORD, POSITION],
    ['taking liquidity out', (at) => buildRemoveLiquidity(at, REMOVE), 47_531, OPENED],
    ["a claim of a creator's fees", (at) => buildClaimCreatorFees(at, { mint: MINT }), 9_782],
    ["a claim of a crew's fees", (at) => buildClaimCreatorFees(at, { mint: CREW_MINT }), 29_072],
    ['giving a card back', (at) => buildRedeemCard(at, CARD), 61_483, OPENED],
    ['closing a token account', (at) => buildCloseTokenAccount(at, { mint: MINT }), 1_961],
  ])('of %s is enough for every wallet', async (_, build, used, ...searches) => {
    for (const late of LATE) {
      chain.put(late, { owner: SYSTEM_PROGRAM_ID, lamports: 10n ** 10n });
      const { computeUnitLimit } = await build({ chain, deployment, wallet: createNoopSigner(late) });
      let needed = used;
      for (const [find, units] of searches) needed += (255 - (await find(late)).bump) * units;
      expect(computeUnitLimit).toBeGreaterThanOrEqual(needed);
    }
  });
});
