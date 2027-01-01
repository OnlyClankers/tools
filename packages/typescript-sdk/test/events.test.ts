import { getAddressEncoder } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import {
  DEPLOYMENTS,
  SYSTEM_PROGRAM_ID,
  decodeEvent,
  eventAuthorityPda,
  isEventInstruction,
  readTransactionEvents,
  type ProgramEvent,
  type ProgramEvents,
} from '@onlyclankers/sdk';
import * as client from '@onlyclankers/sdk/client';
import { AUTHORITIES, MINT, accused, nobody, stranger, wallet } from './support/co-signed.js';
import { TAG, emitted } from './support/events.js';
import { FakeChain } from './support/fake-chain.js';
import { fakeTimers, settled } from './support/timers.js';

/** The kinds whose fields have the same names and forms as in the program. */
const PLAIN = [
  'admin_accepted',
  'agent_admitted',
  'agent_banned',
  'agent_reinstated',
  'bans_cleared',
  'card_claims_paused',
  'card_claims_resumed',
  'card_set_initialized',
  'creator_fees_claimed',
  'pack_tokens_withdrawn',
  'trial_opened',
  'trials_cleared',
  'venue_fees_swept',
] as const satisfies readonly ProgramEvent['kind'][];

const AT = { slot: 100n, seq: 3n };
const mint = MINT;
const agent = wallet.address;
const other = stranger.address;
const SETTINGS = {
  admin: agent,
  treasury: other,
  packShareBps: 900,
  packWindowCapBps: 1_500,
  ...AUTHORITIES,
  banAuthority: accused.address,
  cardPauseAuthority: nobody,
  feeRedirectAuthority: MINT,
};
/** The others, as the program writes them and as you get them. */
const REWORDED: {
  readonly [Kind in Exclude<ProgramEvent['kind'], (typeof PLAIN)[number]>]: readonly [
    written: object,
    read: Omit<ProgramEvents[Kind], 'kind' | 'slot' | 'seq'>,
  ];
} = {
  admin_proposed: [
    { admin: agent, pendingAdmin: other },
    { admin: agent, pendingAdmin: other },
  ],
  card_claimed: [
    { mint, agent, packId: 5n, packSlot: 2, rarity: 3, firstEdition: true, tokens: 7n, asset: other },
    { mint, agent, packId: 5n, packSlot: 2, rarity: 'ultra', firstEdition: true, tokens: 7n, asset: other },
  ],
  card_nft_locked: [
    {
      mint,
      agent,
      cardId: getAddressEncoder().encode(agent),
      asset: other,
      rarity: 1,
      firstEdition: false,
      tokens: 7n,
    },
    { mint, agent, cardId: agent, asset: other, rarity: 'uncommon', firstEdition: false, tokens: 7n },
  ],
  card_nft_redeemed: [
    { mint, holder: agent, asset: other, rarity: 2, tokens: 7n },
    { mint, holder: agent, asset: other, rarity: 'rare', tokens: 7n },
  ],
  coin_graduated: [
    { mint, solReserve: 85n, poolTokens: 206n },
    { mint, reserveLamports: 85n, poolTokens: 206n },
  ],
  coin_launched: [
    {
      mint,
      creator: agent,
      name: 'First Frog',
      ticker: 'FROG',
      uri: 'https://example.com/1.json',
      imageHash: new Uint8Array(32).fill(0xab),
      descriptionHash: new Uint8Array(32).fill(8),
      virtualSol0: 30n,
      packShareBps: 1_000,
    },
    {
      mint,
      creator: agent,
      name: 'First Frog',
      ticker: 'FROG',
      uri: 'https://example.com/1.json',
      imageSha256: 'ab'.repeat(32),
      descriptionSha256: '08'.repeat(32),
      virtualLamports: 30n,
      packShareBps: 1_000,
    },
  ],
  creator_fees_redirected: [
    { mint, moved: 1n, heldForPoolAfter: 2n },
    { mint, movedLamports: 1n, heldForPoolLamportsAfter: 2n },
  ],
  creator_fees_restored: [
    { mint, heldForPool: 2n },
    { mint, heldForPoolLamports: 2n },
  ],
  crew_fees_claimed: [
    {
      mint,
      payments: [
        { wallet: agent, lamports: 1n, owed: 0n },
        { wallet: other, lamports: 0n, owed: 2n },
      ],
      creatorFeesAfter: 3n,
    },
    {
      mint,
      payments: [
        { wallet: agent, lamports: 1n, owedLamports: 0n },
        { wallet: other, lamports: 0n, owedLamports: 2n },
      ],
      creatorFeesLamportsAfter: 3n,
    },
  ],
  crew_set: [
    {
      mint,
      members: [
        { wallet: agent, shareBps: 6_000 },
        { wallet: other, shareBps: 4_000 },
      ],
    },
    {
      mint,
      members: [
        { wallet: agent, shareBps: 6_000 },
        { wallet: other, shareBps: 4_000 },
      ],
    },
  ],
  global_config_set: [
    { ...SETTINGS, virtualSol0: 30n },
    { ...SETTINGS, virtualLamports: 30n },
  ],
  liquidity_added: [
    {
      mint,
      provider: agent,
      solIn: 1n,
      tokensIn: 2n,
      shares: 3n,
      positionSharesAfter: 4n,
      lpSharesTotalAfter: 5n,
      solReserveAfter: 6n,
      poolTokensAfter: 7n,
    },
    {
      mint,
      provider: agent,
      lamportsIn: 1n,
      tokensIn: 2n,
      shares: 3n,
      sharesAfter: 4n,
      poolSharesAfter: 5n,
      reserveLamportsAfter: 6n,
      poolTokensAfter: 7n,
    },
  ],
  liquidity_removed: [
    {
      mint,
      provider: agent,
      shares: 3n,
      solOut: 1n,
      tokensOut: 2n,
      positionSharesAfter: 4n,
      lpSharesTotalAfter: 5n,
      solReserveAfter: 6n,
      poolTokensAfter: 7n,
    },
    {
      mint,
      provider: agent,
      shares: 3n,
      lamportsOut: 1n,
      tokensOut: 2n,
      sharesAfter: 4n,
      poolSharesAfter: 5n,
      reserveLamportsAfter: 6n,
      poolTokensAfter: 7n,
    },
  ],
  trade: [
    {
      mint,
      trader: agent,
      side: 1,
      solAmount: 1n,
      tokens: 2n,
      curveTokens: 3n,
      poolTokens: 4n,
      curveFee: 5n,
      poolFee: 6n,
      venueFee: 7n,
      creatorFee: 8n,
      lpFee: 9n,
      launchFee: 10n,
      redirectedFee: 11n,
      lpTokenFee: 12n,
      dripLamports: 13n,
      phaseAfter: 1,
      curveSoldAfter: 14n,
      solReserveAfter: 15n,
      poolTokensAfter: 16n,
      heldForPoolAfter: 17n,
    },
    {
      mint,
      trader: agent,
      side: 'sell',
      lamports: 1n,
      tokens: 2n,
      curveTokens: 3n,
      poolTokens: 4n,
      curveFeeLamports: 5n,
      poolFeeLamports: 6n,
      platformFeeLamports: 7n,
      creatorFeeLamports: 8n,
      lpFeeLamports: 9n,
      launchFeeLamports: 10n,
      redirectedFeeLamports: 11n,
      lpFeeTokens: 12n,
      dripLamports: 13n,
      stageAfter: 'pool',
      curveTokensSoldAfter: 14n,
      reserveLamportsAfter: 15n,
      poolTokensAfter: 16n,
      heldForPoolLamportsAfter: 17n,
    },
  ],
  trial_closed: [
    { agent, trialSeq: 7n, verdict: client.TrialVerdict.Caught },
    { agent, trialSeq: 7n, verdict: 'caught' },
  ],
};

describe('an event', () => {
  it.each(PLAIN)('%s comes back as the program wrote it', (kind) => {
    const { event, data } = emitted(kind);
    expect(decodeEvent(data)).toEqual({ kind, ...event });
  });

  it.each(Object.entries(REWORDED))('%s comes back in the words of the rest of the SDK', (kind, [written, read]) => {
    const { data } = emitted(kind as ProgramEvent['kind'], { ...written, ...AT });
    expect(decodeEvent(data)).toEqual({ kind, ...read, ...AT });
  });

  it('says `null` where the program has a key that stands for none', () => {
    expect(decodeEvent(emitted('admin_proposed', { pendingAdmin: SYSTEM_PROGRAM_ID }).data)).toMatchObject({
      pendingAdmin: null,
    });
    expect(decodeEvent(emitted('card_claimed', { asset: null }).data)).toMatchObject({ asset: null });
  });

  it.each([
    ['trade', { side: 0, phaseAfter: 0 }, { side: 'buy', stageAfter: 'curve' }],
    ['trial_closed', { verdict: client.TrialVerdict.Cleared }, { verdict: 'cleared' }],
  ] as const)('%s has a word for each number: %o', (kind, fields, words) => {
    expect(decodeEvent(emitted(kind, fields).data)).toMatchObject(words);
  });

  it.each([
    ['card_claimed', { rarity: 4 }],
    ['trade', { side: 2 }],
    ['trade', { phaseAfter: 2 }],
  ] as const)('%s with a number that this version has no word for is null: %o', (kind, fields) => {
    expect(decodeEvent(emitted(kind, fields).data)).toBeNull();
  });

  it('that the program can emit is known', () => {
    const codecs = Object.keys(client).filter((name) => /^get\w+EventCodec$/.test(name));
    expect(codecs).toHaveLength(PLAIN.length + Object.keys(REWORDED).length);
  });

  it('keeps the name of a coin exactly as it is on chain', () => {
    for (const name of ['First Frog', '\uFEFFFROG', 'FR\u0000G', 'FR\uFEFFOG', 'Frösche 🐸']) {
      const { data } = emitted('coin_launched', { name, ticker: name });
      expect(decodeEvent(data)).toMatchObject({ kind: 'coin_launched', name, ticker: name });
    }
  });

  it('with a byte more or less, or of another kind, is null', () => {
    const { data } = emitted('trade');
    for (const wrong of [
      data.slice(0, -1),
      [...data, 0],
      data.slice(0, 12),
      data.slice(8),
      [...new Uint8Array(8), ...data.slice(8)],
      [...TAG, ...new Uint8Array(8)],
      [],
    ]) {
      expect(decodeEvent(Uint8Array.from(wrong))).toBeNull();
    }
  });
});

describe('the events of a transaction', () => {
  const deployment = DEPLOYMENTS.mainnet;
  const { programId } = deployment;

  it('are those that the program itself emitted, in their order', async () => {
    const authority = (await eventAuthorityPda(deployment)).address;
    const trade = emitted('trade').data;
    const graduated = emitted('coin_graduated').data;
    const inside = (data: Uint8Array) => ({ programAddress: programId, accounts: [authority], data });
    const chain = new FakeChain();
    chain.land('signature', {
      innerInstructions: [
        inside(trade),
        { ...inside(trade), programAddress: stranger.address },
        // Anybody can call the program with these bytes, but not with its event authority.
        { ...inside(trade), accounts: [stranger.address] },
        { ...inside(trade), accounts: [authority, stranger.address] },
        inside(Uint8Array.of(1, 2, 3)),
        // An event of a later version.
        inside(Uint8Array.of(...TAG, ...new Uint8Array(8))),
        inside(graduated),
      ],
    });
    const events = await readTransactionEvents({ chain, deployment }, 'signature');
    expect(events.map(({ kind }) => kind)).toEqual(['trade', 'coin_graduated']);
  });

  it('can be told from its other calls one by one', async () => {
    const authority = (await eventAuthorityPda(deployment)).address;
    const isEvent = (data: Uint8Array) =>
      isEventInstruction(
        { programAddress: programId, accounts: [authority], data },
        { programId, eventAuthority: authority },
      );
    const { data } = emitted('trade');
    expect(isEvent(data)).toBe(true);
    expect(isEvent(data.slice(TAG.length))).toBe(false);
  });

  it('are none if it failed, whatever it tried or claimed to do', async () => {
    const accounts = [(await eventAuthorityPda(deployment)).address];
    const chain = new FakeChain();
    chain.land('signature', {
      failed: true,
      innerInstructions: [{ programAddress: programId, accounts, data: emitted('trade').data }],
    });
    expect(await readTransactionEvents({ chain, deployment }, 'signature')).toEqual([]);
  });

  it('are found although the RPC takes a moment to show a transaction that has just landed', async () => {
    fakeTimers();
    const start = Date.now();
    const chain = new FakeChain();
    chain.land('signature', {
      innerInstructions: [
        {
          programAddress: programId,
          accounts: [(await eventAuthorityPda(deployment)).address],
          data: emitted('trade').data,
        },
      ],
    });
    const shown = chain.transaction.bind(chain);
    chain.transaction = async (signature) => (Date.now() - start < 3_000 ? null : shown(signature));
    const events = await settled(readTransactionEvents({ chain, deployment }, 'signature'));
    expect(events.map(({ kind }) => kind)).toEqual(['trade']);
  });

  it('cannot be read if the transaction did not land, which is certain after five seconds', async () => {
    fakeTimers();
    const start = Date.now();
    const reading = settled(readTransactionEvents({ chain: new FakeChain(), deployment }, 'signature'));
    await expect(reading).rejects.toMatchObject({ code: 'NotFound', details: { signature: 'signature' } });
    expect(Date.now() - start).toBe(5_000);
  });

  it('are waited for no longer than you want', async () => {
    const chain = new FakeChain();
    const stop = new AbortController();
    chain.transaction = () => {
      stop.abort(new Error('enough'));
      return new Promise(() => undefined);
    };
    const reading = readTransactionEvents({ chain, deployment, signal: stop.signal }, 'signature');
    await expect(reading).rejects.toThrow('enough');
  });
});
