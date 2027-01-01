import { AccountRole, createNoopSigner, type Address, type Instruction } from '@solana/kit';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEPLOYMENTS,
  MPL_CORE_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  cardAuthorityPda,
  cardCollectionPda,
  cardSetPda,
  eventAuthorityPda,
  packClaimBitsetPda,
  tokenAccountPda,
  type CardClaimRequest,
  type CoSignedCheck,
} from '@onlyclankers/sdk';
import {
  getPublicInitCardSetInstructionAsync,
  getVenueClaimCardNftInstructionAsync,
  getVenueClaimCardTokensInstructionAsync,
} from '@onlyclankers/sdk/client';
import {
  COLLECTION,
  MINT,
  RARITY_NUMBERS,
  check,
  coSigned,
  coSignedChain,
  deployment,
  keys,
  moveTo,
  nft,
  stranger,
  wallet,
  type Making,
} from '../support/co-signed.js';
import type { FakeChain } from '../support/fake-chain.js';
import { putSettings } from '../support/accounts.js';

/** A coin without a card collection. */
const NEW_COIN = stranger.address;
const PACK = 5n;

const asTokens: CardClaimRequest = {
  mint: MINT,
  rarity: 'common',
  firstEdition: false,
  packId: PACK,
  packSlot: 1,
  form: 'tokens',
};
const asNft: CardClaimRequest = { mint: MINT, rarity: 'rare', firstEdition: true, packId: PACK, packSlot: 2 };
const asFirstNft: CardClaimRequest = { ...asNft, mint: NEW_COIN };

const events = async () => ({
  eventAuthority: (await eventAuthorityPda(deployment)).address,
  program: deployment.programId,
});
const claimed = async ({ mint, rarity, firstEdition, packId, packSlot }: CardClaimRequest) => ({
  agent: createNoopSigner(wallet.address),
  cardClaimAuthority: createNoopSigner(keys.cardClaim.address),
  mint,
  packClaimBitset: (await packClaimBitsetPda(deployment, packId)).address,
  ...(await events()),
  rarity: RARITY_NUMBERS[rarity],
  firstEdition,
  packId,
  packSlot,
});

const claimTokens = async (card: CardClaimRequest): Promise<Instruction> =>
  getVenueClaimCardTokensInstructionAsync(
    {
      ...(await claimed(card)),
      agentTokenAccount: (await tokenAccountPda({ owner: wallet.address, mint: card.mint })).address,
    },
    { programAddress: deployment.programId },
  );

async function claimNft(card: CardClaimRequest, asset: Address = nft.address): Promise<Instruction> {
  const cardSet = (await cardSetPda(deployment, card.mint)).address;
  return getVenueClaimCardNftInstructionAsync(
    {
      ...(await claimed(card)),
      cardSet,
      cardVault: (await tokenAccountPda({ owner: cardSet, mint: card.mint })).address,
      asset: createNoopSigner(asset),
      collection: card.mint === MINT ? COLLECTION : (await cardCollectionPda(deployment, card.mint)).address,
      cardAuthority: (await cardAuthorityPda(deployment)).address,
    },
    { programAddress: deployment.programId },
  );
}

async function setUp(mint: Address): Promise<Instruction> {
  const cardSet = (await cardSetPda(deployment, mint)).address;
  return getPublicInitCardSetInstructionAsync(
    {
      payer: createNoopSigner(wallet.address),
      mint,
      cardVault: (await tokenAccountPda({ owner: cardSet, mint })).address,
      ...(await events()),
    },
    { programAddress: deployment.programId },
  );
}

let chain: FakeChain;
beforeEach(async () => {
  chain = await coSignedChain();
});

const ask = async (
  instructions: readonly Instruction[],
  cards: readonly CardClaimRequest[],
  purpose: 'card_claim_tokens' | 'card_claim_nft' = 'card_claim_nft',
  making: Making = {},
) => check(chain, await coSigned(instructions, making), { purpose, cards }, { version: making.version ?? 0 });
const refused = (by: CoSignedCheck) => ({ ok: false, refusal: { check: by } });

describe('a claim', () => {
  const inOtherPack = { ...asTokens, packId: PACK + 1n };
  it.each<[string, () => Promise<Instruction[]>, CardClaimRequest[], 'card_claim_tokens' | 'card_claim_nft']>([
    ['as tokens', async () => [await claimTokens(asTokens)], [asTokens], 'card_claim_tokens'],
    [
      'as tokens out of two packs',
      async () => [await claimTokens(asTokens), await claimTokens(inOtherPack)],
      [asTokens, inOtherPack],
      'card_claim_tokens',
    ],
    ['as an NFT', async () => [await claimNft(asNft)], [asNft], 'card_claim_nft'],
    [
      "as the coin's first NFT, with its collection set up first",
      async () => [await setUp(NEW_COIN), await claimNft(asFirstNft)],
      [asFirstNft],
      'card_claim_nft',
    ],
    [
      'of a whole pack',
      async () => [await claimTokens(asTokens), await claimNft(asNft)],
      [asTokens, { ...asNft, form: 'nft' }],
      'card_claim_nft',
    ],
  ])('%s is accepted in both versions', async (_, build, cards, purpose) => {
    for (const version of [0, 1] as const) {
      expect(await ask(await build(), cards, purpose, { version })).toMatchObject({ ok: true });
    }
  });

  it('has to be for the program that the deployment names', async () => {
    const build = async () => [await setUp(NEW_COIN), await claimTokens(asTokens), await claimNft(asFirstNft)];
    const forMainnet = await build();
    moveTo(DEPLOYMENTS.devnet);
    chain = await coSignedChain();
    expect(await ask(await build(), [asTokens, asFirstNft])).toMatchObject({ ok: true });
    expect(await ask([await claimNft(asNft)], [asNft])).toMatchObject({ ok: true });
    expect(await ask(forMainnet, [asTokens, asFirstNft])).toMatchObject({ ok: false });
  });

  const [tokens, nft, newSet, pack, spare] = [24_035, 72_390, 94_329, 8_352, 25_000];
  it.each<[string, () => Promise<Instruction[]>, CardClaimRequest[], 'card_claim_tokens' | 'card_claim_nft', number]>([
    ['as tokens', async () => [await claimTokens(asTokens)], [asTokens], 'card_claim_tokens', tokens + pack + spare],
    [
      'as tokens out of two packs',
      async () => [await claimTokens(asTokens), await claimTokens(inOtherPack)],
      [asTokens, inOtherPack],
      'card_claim_tokens',
      2 * tokens + 2 * pack + spare,
    ],
    [
      'as an NFT and as tokens out of one pack, with a new collection',
      async () => [await setUp(NEW_COIN), await claimTokens(asTokens), await claimNft(asFirstNft)],
      [asTokens, asFirstNft],
      'card_claim_nft',
      newSet + tokens + nft + pack + spare,
    ],
  ])('%s gets the compute units that its parts need, and not too many', async (_, build, cards, purpose, least) => {
    const most = purpose === 'card_claim_tokens' ? 200_000 : 400_000;
    for (const version of [0, 1] as const) {
      const asking = async (computeUnitLimit: number) =>
        ask(await build(), cards, purpose, { computeUnitLimit, version });
      for (const enough of [least, most]) expect(await asking(enough)).toMatchObject({ ok: true });
      for (const wrong of [1, least - 1, most + 1]) expect(await asking(wrong)).toMatchObject(refused('fees'));
    }
  });
});

it('a claim may take any of the five cards of a pack', async () => {
  for (const packSlot of [1, 2, 3, 4, 5]) {
    const card = { ...asTokens, packSlot };
    expect(await ask([await claimTokens(card)], [card]), `card ${packSlot}`).toMatchObject({ ok: true });
  }
});

describe('a claim is refused', { timeout: 60_000 }, () => {
  it('if its number of cards is not the one you asked for', async () => {
    const one = await claimTokens(asTokens);
    const second = { ...asTokens, packSlot: 3 };
    await expect(ask([one], [])).rejects.toMatchObject({ code: 'InvalidArgument' });
    expect(await ask([one], [asTokens, second])).toMatchObject(refused('instructions'));
    expect(await ask([one, await claimTokens(second)], [asTokens])).toMatchObject(refused('instructions'));
  });

  it('and the reason says which part is wrong', async () => {
    const second = { ...asTokens, packSlot: 3 };
    const both = [await claimTokens(asTokens), await claimTokens({ ...second, rarity: 'rare' })];
    const result = await ask(both, [asTokens, second]);
    expect(result).toMatchObject({ refusal: { reason: expect.stringContaining('instruction 2 ') as string } });
  });

  it('if a card is another than the one you asked for', async () => {
    const good = [await claimTokens(asTokens)];
    for (const other of [{ rarity: 'uncommon' }, { firstEdition: true }, { packSlot: 2 }] as const) {
      expect(await ask(good, [{ ...asTokens, ...other }])).toMatchObject(refused('arguments'));
    }
    expect(await ask(good, [{ ...asTokens, mint: NEW_COIN }])).toMatchObject(refused('accounts'));
    expect(await ask(good, [{ ...asTokens, packId: PACK + 1_000_000n }])).toMatchObject({ ok: false });
  });

  it('if a card comes in the other form', async () => {
    const making = { computeUnitLimit: 200_000 };
    const nftForTokens = await ask([await claimNft(asNft)], [asNft], 'card_claim_tokens', making);
    expect(nftForTokens).toMatchObject(refused('instructions'));
    expect(await ask([await claimNft(asNft)], [{ ...asNft, form: 'tokens' }])).toMatchObject(refused('instructions'));
    expect(await ask([await claimTokens(asNft)], [asNft])).toMatchObject(refused('instructions'));
  });

  it('if it does anything else', async () => {
    const claim = await claimTokens(asTokens);
    const transfer = {
      programAddress: SYSTEM_PROGRAM_ID,
      accounts: [
        { address: wallet.address, role: AccountRole.WRITABLE_SIGNER },
        { address: stranger.address, role: AccountRole.WRITABLE },
      ],
      data: Uint8Array.of(2, 0, 0, 0, 64, 66, 15, 0, 0, 0, 0, 0),
    };
    expect(await ask([transfer, claim], [asTokens])).toMatchObject(refused('instructions'));
    expect(await ask([claim, transfer], [asTokens])).toMatchObject(refused('instructions'));
    expect(await ask([claim, transfer], [asTokens, asNft])).toMatchObject(refused('instructions'));
    expect(await ask([await setUp(MINT), claim], [asTokens])).toMatchObject(refused('accounts'));
  });

  it('if it sets up a collection that it does not need', async () => {
    const claim = await claimNft(asFirstNft);
    expect(await ask([await setUp(MINT), claim], [asFirstNft])).toMatchObject(refused('accounts'));
    expect(await ask([await setUp(NEW_COIN), await setUp(NEW_COIN), claim], [asFirstNft])).toMatchObject(
      refused('accounts'),
    );
    const instruction = await setUp(NEW_COIN);
    const longer = { ...instruction, data: Uint8Array.from([...instruction.data!, 0]) };
    expect(await ask([longer, claim], [asFirstNft])).toMatchObject(refused('arguments'));
    expect(await ask([claim], [asFirstNft])).toMatchObject(refused('accounts'));
  });

  it('if an instruction names no accounts, or only those that sign', async () => {
    const first = (count: number, { accounts, ...rest }: Instruction) => ({
      ...rest,
      accounts: accounts!.slice(0, count),
    });
    const [preparation, claim] = [await setUp(NEW_COIN), await claimNft(asFirstNft)];
    expect(await ask([first(0, preparation), claim], [asFirstNft])).toMatchObject(refused('accounts'));
    expect(await ask([preparation, first(2, claim)], [asFirstNft])).toMatchObject(refused('accounts'));
    const second = { ...asTokens, packSlot: 3 };
    const both = [await claimTokens(asTokens), first(0, await claimTokens(second))];
    expect(await ask(both, [asTokens, second])).toMatchObject(refused('accounts'));
  });

  it('if its NFT exists already, or is not the one that was announced', async () => {
    const good = [await claimNft(asNft)];
    expect(await ask(good, [{ ...asNft, asset: nft.address }])).toMatchObject({ ok: true });
    expect(await ask(good, [{ ...asNft, asset: stranger.address }])).toMatchObject(refused('accounts'));
    chain.put(nft.address, { owner: MPL_CORE_PROGRAM_ID });
    expect(await ask(good, [asNft])).toMatchObject(refused('accounts'));
  });

  it('if its signatures are not complete, or the settings name no key for claims', async () => {
    const good = [await claimNft(asNft)];
    for (const without of [[nft], [keys.cardClaim]]) {
      expect(await ask(good, [asNft], 'card_claim_nft', { without })).toMatchObject(refused('signatures'));
    }
    await putSettings(chain);
    expect(await ask(good, [asNft])).toMatchObject(refused('settings'));
  });

  it('if it names an account that is not the right one, or gives it another role', async () => {
    for (const [build, card] of [
      [claimTokens, asTokens],
      [claimNft, asNft],
    ] as const) {
      const instruction = await build(card);
      const accounts = instruction.accounts!;
      for (const [position, { address, role }] of accounts.entries()) {
        const bend = (meta: { address: Address; role: AccountRole }) => ({
          ...instruction,
          accounts: accounts.map((own, index) => (index === position ? meta : own)),
        });
        if (address !== MPL_CORE_PROGRAM_ID) {
          // An address that exists, so that it cannot pass for a new NFT either.
          const swapped = await ask([bend({ address: MPL_CORE_PROGRAM_ID, role })], [card]);
          expect(swapped, `account ${position}`).toMatchObject({ ok: false });
        }
        if (address === wallet.address || address === deployment.programId) continue;
        expect(await ask([bend({ address, role: role ^ 1 })], [card]), `role ${position}`).toMatchObject({ ok: false });
      }
    }
  });
});
