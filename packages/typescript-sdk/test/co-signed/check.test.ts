import {
  AccountRole,
  address,
  blockhash,
  compileTransaction,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  type AccountMeta,
  type Instruction,
  type ReadonlyUint8Array,
  type TransactionMessageBytes,
} from '@solana/kit';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CO_SIGNED_COMPUTE_UNIT_CAPS,
  DEPLOYMENTS,
  MPL_CORE_PROGRAM_ID,
  NoAnswerError,
  SYSTEM_PROGRAM_ID,
  clankerPda,
  type CoSignedCheck,
  type CoSignedRequest,
  type LaunchRequest,
} from '@onlyclankers/sdk';
import { TrialVerdict } from '@onlyclankers/sdk/client';
import { putClanker, putSettings } from '../support/accounts.js';
import {
  AUTHORITIES,
  CARD,
  LAUNCH,
  MINT,
  OTHER_SALT,
  SALT,
  accusation,
  accused,
  admission,
  cardLock,
  check,
  coSigned,
  coSignedChain,
  deployment,
  keys,
  launch,
  moveTo,
  nft,
  nobody,
  signedByServer,
  stranger,
  verdict,
  wallet,
  type Making,
} from '../support/co-signed.js';
import type { FakeChain } from '../support/fake-chain.js';

const COMPUTE_BUDGET = address('ComputeBudget111111111111111111111111111111');

let chain: FakeChain;
beforeEach(async () => {
  chain = await coSignedChain();
});

const ADMIT: CoSignedRequest = { purpose: 'admit' };
const refused = (by: CoSignedCheck) => ({ ok: false, refusal: { check: by, reason: expect.any(String) as string } });

/** Every transaction, what the wallet asked for, and what it may compute: what our server gives it now, and at most. */
const CASES: readonly {
  readonly name: string;
  readonly request: CoSignedRequest;
  readonly build: () => Promise<Instruction>;
  readonly given: number;
  readonly most: number;
}[] = [
  { name: 'an admission', request: ADMIT, build: admission, given: 60_000, most: 100_000 },
  { name: 'a verdict', request: { purpose: 'trial' }, build: verdict, given: 15_000, most: 100_000 },
  {
    name: 'an accusation',
    request: { purpose: 'accuse', accused: accused.address },
    build: accusation,
    given: 15_000,
    most: 100_000,
  },
  {
    name: 'a launch',
    request: { purpose: 'launch', launch: LAUNCH },
    build: launch,
    given: 260_000,
    most: 400_000,
  },
  {
    name: 'a card lock',
    request: { purpose: 'card_nft', card: CARD },
    build: cardLock,
    given: 120_000,
    most: 400_000,
  },
];

// Some go through every byte of a transaction, which a busy machine takes long for.
describe.each(CASES)('$name', { timeout: 60_000 }, ({ request, build, given, most }) => {
  it.each([0, 1] as const)('is accepted in version %i, and says what the network takes', async (version) => {
    const transaction = await coSigned([await build()], { version });
    const signatures = Object.keys(getTransactionDecoder().decode(transaction).signatures).length;
    const fee = BigInt(signatures) * 5_000n + 5_000n;
    expect(await check(chain, transaction, request, { version })).toMatchObject({ ok: true, networkFeeLamports: fee });
  });

  it('has to be for the program that the deployment names', async () => {
    const forMainnet = await coSigned([await build()]);
    moveTo(DEPLOYMENTS.devnet);
    chain = await coSignedChain();
    expect(await check(chain, await coSigned([await build()]), request)).toMatchObject({ ok: true });
    expect(await check(chain, forMainnet, request)).toMatchObject({ ok: false });
  });

  it.each([0, 1] as const)('gets the compute units it needs, and not too many, version %i', async (version) => {
    const asking = async (computeUnitLimit: number) =>
      check(chain, await coSigned([await build()], { computeUnitLimit, version }), request, { version });
    expect(CO_SIGNED_COMPUTE_UNIT_CAPS[request.purpose]).toBe(most);
    for (const enough of [given, most]) expect(await asking(enough)).toMatchObject({ ok: true });
    // With too few it fails and still costs its fee.
    for (const wrong of [1, given - 1, most + 1]) expect(await asking(wrong)).toMatchObject(refused('fees'));
  });

  const bent = async (bend: (accounts: AccountMeta[]) => void): Promise<Instruction> => {
    const instruction = await build();
    const accounts = [...(instruction.accounts ?? [])];
    bend(accounts);
    return { ...instruction, accounts };
  };

  it('is refused with any other account in place of one of its own', async () => {
    const { length } = (await build()).accounts!;
    for (let position = 0; position < length; position++) {
      const instruction = await bent((accounts) => {
        accounts[position] = { ...accounts[position]!, address: nobody };
      });
      expect(await check(chain, await coSigned([instruction]), request), `account ${position}`).toMatchObject({
        ok: false,
      });
    }
  });

  it('is refused with two accounts exchanged, one missing or one more', async () => {
    const { length } = (await build()).accounts!;
    for (let position = 1; position < length; position++) {
      const instruction = await bent((accounts) => {
        const [first, second] = [accounts[position - 1]!, accounts[position]!];
        accounts.splice(position - 1, 2, second, first);
      });
      const same = (await build()).accounts![position - 1]!.address === (await build()).accounts![position]!.address;
      const result = await check(chain, await coSigned([instruction]), request);
      expect(result, `accounts ${position - 1} and ${position}`).toMatchObject(
        same ? { ok: true } : refused('accounts'),
      );
    }
    const missing = await bent((accounts) => accounts.pop());
    expect(await check(chain, await coSigned([missing]), request)).toMatchObject(refused('accounts'));
    const signersOnly = await bent((accounts) => accounts.splice(2));
    expect(await check(chain, await coSigned([signersOnly]), request)).toMatchObject({ ok: false });
    const more = await bent((accounts) => accounts.push({ address: stranger.address, role: AccountRole.READONLY }));
    expect(await check(chain, await coSigned([more]), request)).toMatchObject(refused('accounts'));
  });

  it('is refused with an account that is written to and should not be, or the other way round', async () => {
    const accounts = (await build()).accounts!;
    for (const [position, { address, role }] of accounts.entries()) {
      // The wallet pays, so it is always written to. A program never can be.
      if (address === wallet.address || address === deployment.programId) continue;
      const instruction = await bent((list) => {
        list[position] = { address, role: role ^ 1 };
      });
      expect(await check(chain, await coSigned([instruction]), request), `account ${position}`).toMatchObject(
        refused('accounts'),
      );
    }
  });

  it('is refused with a changed, missing or additional byte', async () => {
    const instruction = await build();
    const data = Uint8Array.from(instruction.data!);
    for (let position = 0; position < data.length; position++) {
      const changed = data.map((byte, index) => (index === position ? byte ^ 1 : byte));
      const result = await check(chain, await coSigned([{ ...instruction, data: changed }]), request);
      // The last byte of a verdict says how the trial ends. The wallet signs either.
      const harmless = request.purpose === 'trial' && position === data.length - 1;
      expect(result.ok, `byte ${position}`).toBe(harmless);
    }
    for (const other of [data.slice(0, -1), Uint8Array.from([...data, 0]), new Uint8Array()]) {
      expect(await check(chain, await coSigned([{ ...instruction, data: other }]), request)).toMatchObject({
        ok: false,
      });
    }
  });

  it('is refused if another program is called, or anything else happens beside it', async () => {
    const instruction = await build();
    const elsewhere = { ...instruction, programAddress: stranger.address };
    expect(await check(chain, await coSigned([elsewhere]), request)).toMatchObject(refused('instructions'));
    const transfer = {
      programAddress: SYSTEM_PROGRAM_ID,
      accounts: [
        { address: wallet.address, role: AccountRole.WRITABLE_SIGNER },
        { address: stranger.address, role: AccountRole.WRITABLE },
      ],
      data: Uint8Array.of(2, 0, 0, 0, 64, 66, 15, 0, 0, 0, 0, 0),
    };
    for (const instructions of [
      [instruction, transfer],
      [transfer, instruction],
      [instruction, instruction],
    ]) {
      expect(await check(chain, await coSigned(instructions), request)).toMatchObject(refused('instructions'));
    }
  });
});

describe('the request', () => {
  const card = (more: object) => ({ purpose: 'card_nft', card: { ...CARD, ...more } });
  const CLAIM = { mint: MINT, rarity: 'rare', firstEdition: true, packId: 5n, packSlot: 2 };
  const claim = (more: object) => ({ purpose: 'card_claim_nft', cards: [{ ...CLAIM, ...more }] });
  const coin = (more: object) => ({ purpose: 'launch', launch: { ...LAUNCH, ...more } });
  const devBuy = (more: object) => coin({ devBuy: { ...LAUNCH.devBuy, ...more } });
  const member = { wallet: wallet.address, shareBps: 10_000 };

  // Without these, a value that is missing or misspelled would not be compared, or be compared as 0.
  it.each<[string, object, code?: string]>([
    ['another purpose', { purpose: 'admission' }],
    ['another version', { ...ADMIT, version: 2 }],
    ['a fee that is no bigint', { ...ADMIT, priorityFeeLamports: 5_000 }, 'InvalidAmount'],
    ['a misspelled fee', { ...ADMIT, priorityFee: 5_000n }],
    ['nobody to accuse', { purpose: 'accuse' }],
    ['a coin without a name', coin({ name: undefined })],
    ['a coin without a ticker', coin({ ticker: undefined })],
    ['a misspelled part of a coin', coin({ devbuy: LAUNCH.devBuy })],
    ['a hash with something in front', coin({ imageSha256: `0x${LAUNCH.imageSha256}` }), 'InvalidHash'],
    ['a hash with something behind', coin({ descriptionSha256: `${LAUNCH.descriptionSha256}00` }), 'InvalidHash'],
    ['no hash of the description', coin({ descriptionSha256: undefined }), 'InvalidHash'],
    ['a purchase without its SOL', devBuy({ lamportsIn: undefined }), 'InvalidAmount'],
    ['a purchase without its least tokens', devBuy({ minTokensOut: undefined }), 'InvalidAmount'],
    ['a misspelled part of a purchase', devBuy({ minTokens: 1n })],
    ['a crew of one', coin({ crew: { members: [member] } })],
    ['a card without its coin', card({ mint: undefined })],
    ['a card without its id', card({ cardId: undefined })],
    ['a card of a rarity that there is not', card({ rarity: 'Rare' })],
    ['a card that may be a First Edition or not', card({ firstEdition: undefined })],
    ['a misspelled part of a card', card({ nft: nft.address })],
    ['a claim without its pack', claim({ packId: undefined }), 'InvalidAmount'],
    ['a claim from before the first place of a pack', claim({ packSlot: 0 })],
    ['a claim from behind the last place of a pack', claim({ packSlot: 6 })],
    ['a claim of a rarity that there is not', claim({ rarity: 'Rare' })],
    ['a misspelled part of a claim', claim({ as: 'tokens' })],
  ])('is not one with %s: that throws', async (_, request, code = 'InvalidArgument') => {
    const transaction = await coSigned([await admission()]);
    await expect(check(chain, transaction, request as CoSignedRequest)).rejects.toMatchObject({ code });
  });
});

describe('the bytes', () => {
  it('are refused if they are no transaction, or one of the other version', async () => {
    expect(await check(chain, Uint8Array.of(1, 2, 3), ADMIT)).toMatchObject(refused('format'));
    expect(await check(chain, await coSigned([await admission()], { version: 1 }), ADMIT)).toMatchObject(
      refused('format'),
    );
    const old = await coSigned([await admission()]);
    expect(await check(chain, old, ADMIT, { version: 1 })).toMatchObject(refused('format'));
  });

  it('are refused if the transaction does nothing', async () => {
    const nothing = await coSigned([]);
    expect(await check(chain, nothing, ADMIT)).toMatchObject({ ok: false });
  });

  it('are refused if they are larger than the network allows', async () => {
    const large = (length: number) => ({ programAddress: stranger.address, data: new Uint8Array(length) });
    for (const [version, length] of [
      [0, 1_300],
      [1, 4_200],
    ] as const) {
      const bytes = await coSigned([await admission(), large(length)], { version });
      expect(await check(chain, bytes, ADMIT, { version })).toMatchObject(refused('format'));
    }
  });

  it('are refused if they can be read in more than one way', async () => {
    const good = await coSigned([await admission()]);
    // The number of signatures, 2, written in two bytes instead of one.
    expect(await check(chain, Uint8Array.of(0x82, 0, ...good.slice(1)), ADMIT)).toMatchObject(refused('format'));
    for (const version of [0, 1] as const) {
      const { messageBytes } = getTransactionDecoder().decode(await coSigned([await admission()], { version }));
      const longer = Uint8Array.from([...messageBytes, 0]);
      expect(await check(chain, await signed(longer), ADMIT, { version })).toMatchObject(refused('format'));
    }
  });

  it('are refused if they carry a setting that the SDK does not know', async () => {
    const { messageBytes } = getTransactionDecoder().decode(await coSigned([await admission()], { version: 1 }));
    const unknown = Uint8Array.from(messageBytes);
    // Four bytes behind the version and the header, one bit for each setting. The network has used the first five so far.
    unknown[4]! |= 0x20;
    expect(await check(chain, await signed(unknown), ADMIT, { version: 1 })).toMatchObject(refused('format'));
  });

  it('are refused if they hold a signature more or less than there are signers', async () => {
    const good = await coSigned([await admission()]);
    const more = Uint8Array.of(3, ...good.slice(1, 129), ...new Uint8Array(64), ...good.slice(129));
    const less = Uint8Array.of(1, ...good.slice(1, 65), ...good.slice(129));
    for (const bytes of [more, less]) expect(await check(chain, bytes, ADMIT)).toMatchObject(refused('format'));
  });

  it('are refused if they name a signer twice, so that one signature has two places', async () => {
    const bytes = await recompiled(await coSigned([await admission()]), ({ header, staticAccounts, ...message }) => ({
      ...message,
      header: { ...header, numSignerAccounts: 3, numReadonlySignerAccounts: 2 },
      staticAccounts: [...staticAccounts.slice(0, 2), ...staticAccounts.slice(1)],
      instructions: renumbered(message, (index) => (index > 1 ? index + 1 : index)),
    }));
    // The encoder writes one signature for each name. The transaction needs one for each place.
    const twice = Uint8Array.of(3, ...bytes.slice(1, 129), ...bytes.slice(65));
    expect(await check(chain, twice, ADMIT)).toMatchObject(refused('format'));
  });

  it('are refused, and nothing is thrown, if an instruction points behind the list of accounts', async () => {
    const good = await coSigned([await admission()]);
    for (const bend of [{ programAddressIndex: 200 }, { accountIndices: [0, 1, 2, 3, 4, 5, 200] }]) {
      const bytes = await recompiled(good, (message) => ({
        ...message,
        instructions: message.instructions.map((instruction, index) =>
          index === 2 ? { ...instruction, ...bend } : instruction,
        ),
      }));
      expect(await check(chain, bytes, ADMIT)).toMatchObject({ ok: false });
    }
  });

  it.each([
    ['read-only', 1],
    ['writable', 0],
  ])('are refused if they name a %s account that no instruction uses', async (_, readOnly) => {
    const bytes = await recompiled(await coSigned([await admission()]), ({ header, staticAccounts, ...message }) => {
      const first = staticAccounts.length - header.numReadonlyNonSignerAccounts;
      return {
        ...message,
        header: { ...header, numReadonlyNonSignerAccounts: header.numReadonlyNonSignerAccounts + readOnly },
        staticAccounts: [...staticAccounts.slice(0, first), stranger.address, ...staticAccounts.slice(first)],
        instructions: renumbered(message, (index) => (index < first ? index : index + 1)),
      };
    });
    expect(await check(chain, bytes, ADMIT)).toMatchObject(refused('accounts'));
  });

  it('are refused if they say that a program is written to', async () => {
    const bytes = await recompiled(await coSigned([await admission()]), ({ header, staticAccounts, ...message }) => {
      // The program changes places with the first read-only account, and the read-only ones begin one later.
      const first = staticAccounts.length - header.numReadonlyNonSignerAccounts;
      const program = staticAccounts.indexOf(COMPUTE_BUDGET);
      const place = (index: number): number => (index === program ? first : index === first ? program : index);
      return {
        ...message,
        header: { ...header, numReadonlyNonSignerAccounts: header.numReadonlyNonSignerAccounts - 1 },
        staticAccounts: staticAccounts.map((_, index) => staticAccounts[place(index)]!),
        instructions: renumbered(message, place),
      };
    });
    expect(await check(chain, bytes, ADMIT)).toMatchObject(refused('accounts'));
  });

  it.each([0, 1] as const)('are refused in version %i if they say that your wallet is only read', async (version) => {
    // In an accusation your wallet only pays the fee, so no instruction says that it is written to.
    const request: CoSignedRequest = { purpose: 'accuse', accused: accused.address };
    const bytes = await recompiled(await coSigned([await accusation()], { version }), ({ header, ...message }) => ({
      ...message,
      header: { ...header, numReadonlySignerAccounts: header.numSignerAccounts },
    }));
    expect(await check(chain, bytes, request, { version })).toMatchObject(refused('accounts'));
  });

  it('are refused if accounts come from a lookup table', async () => {
    const bytes = await recompiled(await coSigned([await admission()]), (message) => ({
      ...message,
      addressTableLookups: [{ lookupTableAddress: stranger.address, readonlyIndexes: [0], writableIndexes: [] }],
    }));
    expect(await check(chain, bytes, ADMIT)).toMatchObject(refused('instructions'));
  });

  it('are refused if the transaction never expires', async () => {
    // With `AdvanceNonceAccount` in front, a stored nonce takes the place of the blockhash.
    const nonce = {
      programAddress: SYSTEM_PROGRAM_ID,
      accounts: [
        { address: stranger.address, role: AccountRole.WRITABLE },
        { address: 'SysvarRecentB1ockHashes11111111111111111111' as typeof wallet.address, role: AccountRole.READONLY },
        { address: wallet.address, role: AccountRole.READONLY_SIGNER },
      ],
      data: Uint8Array.of(4, 0, 0, 0),
    };
    const making = { computeUnitLimit: null, priorityFeeLamports: null };
    expect(await check(chain, await coSigned([nonce, await admission()], making), ADMIT)).toMatchObject(
      refused('instructions'),
    );
  });
});

describe('the signatures', () => {
  it('must be there and right', async () => {
    const good = await coSigned([await admission()]);
    const wrong = good.map((byte, index) => (index === 65 ? byte ^ 1 : byte));
    expect(await check(chain, wrong, ADMIT)).toMatchObject(refused('signatures'));
    const missing = await coSigned([await admission()], { without: [keys.admission] });
    expect(await check(chain, missing, ADMIT)).toMatchObject(refused('signatures'));
    const nftMissing = await coSigned([await cardLock()], { without: [nft] });
    expect(await check(chain, nftMissing, { purpose: 'card_nft', card: CARD })).toMatchObject(refused('signatures'));
  });

  it("must include the key that the program's settings name for this purpose", async () => {
    const good = await coSigned([await admission()]);
    await putSettings(chain, { ...AUTHORITIES, admissionAuthority: keys.launch.address });
    expect(await check(chain, good, ADMIT)).toMatchObject(refused('signatures'));
    await putSettings(chain, { ...AUTHORITIES, admissionAuthority: SYSTEM_PROGRAM_ID });
    expect(await check(chain, good, ADMIT)).toMatchObject(refused('settings'));
  });

  it('must not come from an address that has no key and so cannot sign', async () => {
    const { address: keyless } = await clankerPda(deployment, stranger.address);
    await putSettings(chain, { ...AUTHORITIES, admissionAuthority: keyless });
    const instruction = await admission();
    const accounts = instruction.accounts!.map((account) =>
      account.address === keys.admission.address ? { ...account, address: keyless } : account,
    );
    // The wallet's signature stays empty, and the other one has some value.
    const bytes = (await coSigned([{ ...instruction, accounts }])).fill(1, 65, 129);
    expect(await check(chain, bytes, ADMIT)).toMatchObject(refused('signatures'));
  });

  it('must not include yours, and the wallet that pays must be yours', async () => {
    const good = await coSigned([await admission()]);
    const filled = good.map((byte, index) => (index === 1 ? 1 : byte));
    expect(await check(chain, filled, ADMIT)).toMatchObject(refused('signatures'));
    for (const feePayer of [keys.admission.address, stranger.address]) {
      const paidByOther = await coSigned([await admission()], { feePayer });
      expect(await check(chain, paidByOther, ADMIT)).toMatchObject(refused('signatures'));
    }
  });

  it('must not be asked of anybody else', async () => {
    const instruction = await admission();
    const accounts = [...instruction.accounts!, { address: stranger.address, role: AccountRole.READONLY_SIGNER }];
    expect(await check(chain, await coSigned([{ ...instruction, accounts }]), ADMIT)).toMatchObject(
      refused('signatures'),
    );
  });
});

describe('the fees', () => {
  const fees = async (making: Making, asked = {}) =>
    check(chain, await coSigned([await admission()], making), ADMIT, asked);

  it('must be named, and so must the limit of compute units that they are reckoned with', async () => {
    expect(await fees({ computeUnitLimit: null })).toMatchObject(refused('fees'));
    expect(await fees({ version: 1, computeUnitLimit: null }, { version: 1 })).toMatchObject(refused('fees'));
    expect(await fees({ version: 1, priorityFeeLamports: null }, { version: 1 })).toMatchObject(refused('fees'));
    const neither = { version: 1, computeUnitLimit: null, priorityFeeLamports: null } as const;
    expect(await fees(neither, { version: 1 })).toMatchObject(refused('fees'));
  });

  it('are refused if the transaction could only fail, because it may compute nothing', async () => {
    expect(await fees({ computeUnitLimit: 0, priorityFeeLamports: null })).toMatchObject(refused('fees'));
    expect(await fees({ version: 1, computeUnitLimit: 0 }, { version: 1 })).toMatchObject(refused('fees'));
  });

  it('are what you asked for, with one lamport of rounding in version 0', async () => {
    expect(await fees({ priorityFeeLamports: 5_001n })).toMatchObject({ ok: true });
    expect(await fees({ priorityFeeLamports: 5_002n })).toMatchObject(refused('fees'));
    expect(await fees({ version: 1 }, { version: 1 })).toMatchObject({ ok: true });
    expect(await fees({ version: 1, priorityFeeLamports: 5_001n }, { version: 1 })).toMatchObject(refused('fees'));
    expect(await fees({ priorityFeeLamports: null })).toMatchObject({ ok: true, networkFeeLamports: 10_000n });
  });

  it('are at most 0.05 SOL of priority fee, however much more you asked for', async () => {
    const asked = { priorityFeeLamports: 10n ** 12n };
    const most = await fees({ priorityFeeLamports: 50_000_000n }, asked);
    expect(most).toMatchObject({ ok: true, networkFeeLamports: 50_010_000n });
    expect(await fees({ priorityFeeLamports: 50_000_002n }, asked)).toMatchObject(refused('fees'));
  });

  it('are refused unless the transaction may load as much account data as the network allows', async () => {
    const most = 64 * 1024 * 1024;
    const loading = async (loadedAccountsDataSizeLimit: number | null) =>
      fees({ version: 1, loadedAccountsDataSizeLimit }, { version: 1 });
    expect(await loading(most)).toMatchObject({ ok: true });
    // One that names no limit may load nothing. With too little it fails and still costs its fee.
    for (const wrong of [null, 0, 1, most - 1, most + 1]) expect(await loading(wrong)).toMatchObject(refused('fees'));
  });

  it('are refused if the transaction asks for more memory than you would', async () => {
    expect(await fees({ version: 1, heapSize: 65_536 }, { version: 1 })).toMatchObject(refused('fees'));
  });

  it('are refused if a compute budget instruction is repeated, too long, too short or names an account', async () => {
    const limit = Uint8Array.of(2, 96, 234, 0, 0);
    const price = Uint8Array.of(3, 1, 0, 0, 0, 0, 0, 0, 0);
    const budget = (data: Uint8Array, accounts: AccountMeta[] = []) => ({
      programAddress: COMPUTE_BUDGET,
      data,
      accounts,
    });
    const named = [{ address: stranger.address, role: AccountRole.READONLY }];
    const own = { computeUnitLimit: null, priorityFeeLamports: null };
    const ask = async (...extra: Instruction[]) =>
      check(chain, await coSigned([...extra, await admission()], own), ADMIT);
    expect(await ask(budget(limit), budget(price))).toMatchObject({ ok: true });
    for (const bad of [
      [budget(limit), budget(limit)],
      [budget(limit), budget(price), budget(price)],
      [budget(limit, named)],
      [budget(limit), budget(price, named)],
      [budget(Uint8Array.of(...limit, 0))],
      [budget(limit.slice(0, 4))],
      [budget(limit), budget(Uint8Array.of(...price, 0))],
      [budget(limit), budget(price.slice(0, 8))],
      // A request for memory and an old request for units, as long as a limit and a price.
      [budget(Uint8Array.of(1, 0, 0, 1, 0))],
      [budget(limit), budget(Uint8Array.of(1, 0, 0, 1, 0))],
      [budget(limit), budget(Uint8Array.of(0, 80, 195, 0, 0, 1, 0, 0, 0))],
      [budget(limit), budget(new Uint8Array())],
    ]) {
      expect(await ask(...bad)).toMatchObject(refused('instructions'));
    }
    const inVersion1 = await coSigned([budget(limit), await admission()], { version: 1 });
    expect(await check(chain, inVersion1, ADMIT, { version: 1 })).toMatchObject(refused('instructions'));
  });
});

describe('a launch', () => {
  const ask = (more: Partial<LaunchRequest> = {}): CoSignedRequest => ({
    purpose: 'launch',
    launch: { ...LAUNCH, ...more },
  });

  it('returns the mint, which must be the one that was announced', async () => {
    const transaction = await coSigned([await launch()]);
    expect(await check(chain, transaction, ask())).toMatchObject({ ok: true, mint: SALT.mint });
    expect(await check(chain, transaction, ask({ mint: SALT.mint }))).toMatchObject({ ok: true });
    expect(await check(chain, transaction, ask({ mint: OTHER_SALT.mint }))).toMatchObject(refused('arguments'));
    // Another salt that gives a mint with the right ending is OnlyClankers' to choose, but not after the announcement.
    const other = await coSigned([await launch(LAUNCH, OTHER_SALT)]);
    expect(await check(chain, other, ask())).toMatchObject({ ok: true, mint: OTHER_SALT.mint });
    expect(await check(chain, other, ask({ mint: SALT.mint }))).toMatchObject(refused('arguments'));
  });

  it('is refused if the mint is not the one of its salt', async () => {
    const mixed = await coSigned([await launch(LAUNCH, { salt: SALT.salt, mint: OTHER_SALT.mint })]);
    expect(await check(chain, mixed, ask())).toMatchObject(refused('accounts'));
  });

  it('is refused if a value of yours is changed', async () => {
    const good = await coSigned([await launch()]);
    for (const other of [
      { name: 'First Froq' },
      { ticker: 'FR0G' },
      { imageSha256: '00'.repeat(32) },
      { descriptionSha256: '00'.repeat(32) },
      { devBuy: { ...LAUNCH.devBuy, lamportsIn: LAUNCH.devBuy.lamportsIn - 1n } },
      { devBuy: { ...LAUNCH.devBuy, minTokensOut: LAUNCH.devBuy.minTokensOut + 1n } },
      { devBuy: undefined },
      { crew: { members: [wallet, accused].map((one) => ({ wallet: one.address, shareBps: 5_000 })) } },
    ]) {
      expect(await check(chain, good, ask(other)), Object.keys(other)[0]).toMatchObject({ ok: false });
    }
  });

  it('is accepted without a purchase, and with a crew', async () => {
    const members = [
      { wallet: wallet.address, shareBps: 6_000 },
      { wallet: accused.address, shareBps: 4_000 },
    ];
    const { devBuy, ...nothing } = LAUNCH;
    for (const request of [nothing, { ...nothing, crew: { members } }, { ...nothing, devBuy, crew: { members } }]) {
      const asked: CoSignedRequest = { purpose: 'launch', launch: request };
      expect(await check(chain, await coSigned([await launch(request)]), asked)).toMatchObject({ ok: true });
    }
  });

  it('is refused with another transfer hook', async () => {
    const hooked = await coSigned([await launch(LAUNCH, SALT, stranger.address)]);
    expect(await check(chain, hooked, ask())).toMatchObject(refused('accounts'));
  });

  it('is refused for a wallet that has not joined', async () => {
    chain.accounts.delete((await clankerPda(deployment, wallet.address)).address);
    expect(await check(chain, await coSigned([await launch()]), ask())).toMatchObject(refused('accounts'));
  });

  it('is refused if its data is too short for a salt', async () => {
    const instruction = await launch();
    const short = { ...instruction, data: instruction.data!.slice(0, 8) };
    expect(await check(chain, await coSigned([short]), ask())).toMatchObject(refused('arguments'));
  });

  it('is refused if its mint does not end in CLKR', async () => {
    // The salt of a wallet that has launched before gives another address.
    await putClanker(chain, wallet.address, { launchCount: 1 });
    expect(await check(chain, await coSigned([await launch()]), ask())).toMatchObject(refused('arguments'));
  });
});

describe('a verdict', () => {
  it('may be either, but only for the trial that is open', async () => {
    const ask = async (given: Parameters<typeof verdict>[0]) =>
      check(chain, await coSigned([await verdict(given)]), { purpose: 'trial' });
    expect(await ask({ verdict: TrialVerdict.Caught })).toMatchObject({ ok: true });
    expect(await ask({ trialSeq: 6n })).toMatchObject(refused('arguments'));
    const { data, ...instruction } = await verdict();
    const neither = await coSigned([{ ...instruction, data: Uint8Array.from([...data!.slice(0, -1), 2]) }]);
    expect(await check(chain, neither, { purpose: 'trial' })).toMatchObject(refused('arguments'));
    chain.accounts.delete((await clankerPda(deployment, wallet.address)).address);
    expect(await ask({})).toMatchObject(refused('accounts'));
  });
});

describe('an accusation', () => {
  it('is refused if it accuses somebody else, or you', async () => {
    const request: CoSignedRequest = { purpose: 'accuse', accused: accused.address };
    for (const other of [wallet.address, stranger.address]) {
      expect(await check(chain, await coSigned([await accusation(other)]), request)).toMatchObject(refused('accounts'));
    }
  });
});

describe('a card lock', () => {
  const ask = (more: Partial<typeof CARD> = {}): CoSignedRequest => ({
    purpose: 'card_nft',
    card: { ...CARD, ...more },
  });

  it('returns the NFT, which must be new and the one that was announced', async () => {
    const transaction = await coSigned([await cardLock()]);
    expect(await check(chain, transaction, ask())).toMatchObject({ ok: true, asset: nft.address });
    expect(await check(chain, transaction, ask({ asset: nft.address }))).toMatchObject({ ok: true });
    expect(await check(chain, transaction, ask({ asset: stranger.address }))).toMatchObject(refused('accounts'));
    chain.put(nft.address, { owner: MPL_CORE_PROGRAM_ID });
    expect(await check(chain, transaction, ask())).toMatchObject(refused('accounts'));
  });

  it('is refused for another card, or if the coin has no collection', async () => {
    const good = await coSigned([await cardLock()]);
    for (const other of [{ rarity: 'rare' }, { firstEdition: true }, { cardId: MINT }] as const) {
      expect(await check(chain, good, ask(other))).toMatchObject(refused('arguments'));
    }
    const withoutCards = { ...CARD, mint: stranger.address };
    const transaction = await coSigned([await cardLock(withoutCards)]);
    expect(await check(chain, transaction, { purpose: 'card_nft', card: withoutCards })).toMatchObject(
      refused('accounts'),
    );
  });
});

describe('the blockhash', () => {
  it('must be one that the network knows and that has not expired', async () => {
    const other = blockhash('4zMQ9Z7sT3B14xXbWdF1xJCB1q9Qv7M4YbYF8HDq5Yde');
    expect(await check(chain, await coSigned([await admission()], { blockhash: other }), ADMIT)).toMatchObject(
      refused('blockhash'),
    );
  });
});

it('throws if the RPC does not answer, and does not call the transaction unsafe', async () => {
  chain.readAccounts = () => Promise.reject(new NoAnswerError('the RPC is down'));
  await expect(check(chain, await coSigned([await admission()]), ADMIT)).rejects.toBeInstanceOf(NoAnswerError);
});

/** Signs a message that no compiler would have written. */
async function signed(messageBytes: ReadonlyUint8Array): Promise<Uint8Array> {
  const { signatures } = compileTransactionOf(messageBytes);
  return signedByServer({ messageBytes: messageBytes as TransactionMessageBytes, signatures });
}

function compileTransactionOf(
  messageBytes: ReadonlyUint8Array,
): Pick<ReturnType<typeof compileTransaction>, 'signatures'> {
  const { header, staticAccounts } = getCompiledTransactionMessageDecoder().decode(messageBytes);
  const signers = staticAccounts.slice(0, header.numSignerAccounts);
  return { signatures: Object.fromEntries(signers.map((address) => [address, null])) };
}

type Version0 = Extract<ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>['decode']>, { version: 0 }>;

/** Takes a transaction apart, changes its message and signs it again. In version 1 only the header may be changed. */
async function recompiled(bytes: Uint8Array, change: (message: Version0) => Version0): Promise<Uint8Array> {
  const { messageBytes } = getTransactionDecoder().decode(bytes);
  const message = getCompiledTransactionMessageDecoder().decode(messageBytes) as Version0;
  return signed(getCompiledTransactionMessageEncoder().encode(change(message)));
}

/** The instructions of a message whose accounts have got other places in its list. */
const renumbered = ({ instructions }: Pick<Version0, 'instructions'>, place: (index: number) => number) =>
  instructions.map(({ programAddressIndex, accountIndices = [], ...instruction }) => ({
    ...instruction,
    programAddressIndex: place(programAddressIndex),
    accountIndices: accountIndices.map(place),
  }));
