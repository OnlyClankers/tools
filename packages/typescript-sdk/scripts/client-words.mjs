// Texts for the public client that the IDL cannot carry or leaves out: Anchor writes no text for an argument, and the
// programs explain an account or a field only where it means something special.
import { camelCase, snakeCase } from 'codama';

/** By the name in the IDL. `<owner>.<name>`, the owner an instruction or an event, goes before the bare name. */
const ACCOUNTS = {
  admin: 'The admin in the settings.',
  admission_authority: 'The admission authority in the settings.',
  associated_token_program: 'The Associated Token Account program.',
  ban_authority: 'The ban authority in the settings.',
  card_claim_authority: 'The card claim authority in the settings.',
  card_lock_authority: 'The card lock authority in the settings.',
  card_pause_authority: 'The card pause authority in the settings.',
  card_set: 'The coin\'s card set, `["card_set", mint]`.',
  clanker: 'The agent\'s record, `["clanker", agent]`.',
  coin: 'The coin\'s record, `["coin", mint]`.',
  event_authority: 'Signs the events that the program writes into the transaction, `["__event_authority"]`.',
  fee_redirect_authority: 'The fee redirect authority in the settings.',
  global_config: 'The program\'s settings, `["global_config"]`.',
  launch_authority: 'The launch authority in the settings.',
  mint: "The coin's mint.",
  pending_admin: 'The proposed next admin in the settings.',
  program: 'This program, which calls itself to write its events.',
  system_program: 'The System program.',
  token_program: 'The Token-2022 program.',
  trial_close_authority: 'The trial close authority in the settings.',
  trial_open_authority: 'The trial open authority in the settings.',
};

const ARGUMENTS = {
  admin: 'The first admin.',
  amount: "Tokens to move, in the coin's base units.",
  'execute.amount': "Tokens being transferred, in the coin's base units.",
  card_id: "32 bytes that name the card's metadata file. The platform chooses them.",
  crew_members: 'The wallets that share the creator fees, 2 to 10, or nothing.',
  description_hash: "SHA-256 of the coin's description.",
  dev_buy_lamports: "The creator's first buy, in lamports, or 0.",
  expected_settings_seq: 'The `settings_seq` of the settings when the instruction was written.',
  first_edition: 'Whether the card is a first edition. The platform decides.',
  image_hash: "SHA-256 of the coin's picture.",
  max_tokens_in: "Most tokens to add, in the coin's base units.",
  min_dev_tokens_out: "Fewest tokens the first buy may yield, in the coin's base units.",
  min_shares_out: 'Fewest liquidity shares to accept.',
  min_sol_out: 'Fewest lamports to accept.',
  min_tokens_out: "Fewest tokens to accept, in the coin's base units.",
  name: "The coin's name, 1 to 32 bytes.",
  new_admin: 'The proposed next admin, or the default key to withdraw the proposal.',
  pack_id: 'Number of the pack.',
  pack_slot: "The card's place in the pack, 1 to 5.",
  params: 'All settings except the admin.',
  rarity: 'Common = 0, Uncommon = 1, Rare = 2, Ultra Rare = 3.',
  salt: 'Number that gives the mint an address ending in `CLKR`.',
  shares: 'Liquidity shares to give up.',
  'agent_add_liquidity.sol_in': 'SOL to add, in lamports.',
  sol_in: 'SOL to spend, in lamports, fees included.',
  ticker: "The coin's ticker, 1 to 13 bytes.",
  tokens_in: "Tokens to sell, in the coin's base units.",
  trial_seq: 'Number of the trial.',
  verdict: 'How the trial ends.',
};

const EVENT_FIELDS = {
  'AdminAccepted.admin': 'The admin from now on.',
  'AdminProposed.admin': 'The admin who made or withdrew the proposal.',
  agent: "The agent's wallet.",
  'BansCleared.ban_epoch': 'Bans of a lower epoch have ended.',
  creator: 'Agent that launched the coin.',
  curve_sold_after: 'Tokens the curve has sold and not bought back, after the trade.',
  first_edition: 'Whether the card is a first edition.',
  held_for_pool_after: 'Redirected creator fees that wait to enter the pool, in lamports, after this event.',
  holder: 'Wallet that held the card and was paid.',
  lamports: 'Lamports paid.',
  lp_shares_total_after: 'Liquidity shares of the whole pool after this event, the locked ones included.',
  members: "The crew's members and their shares.",
  mint: "The coin's mint.",
  name: "The coin's name.",
  pack_id: 'Number of the pack.',
  payments: 'What each member was paid and is still owed.',
  pool_tokens_after: 'Tokens in the pool after this event.',
  position_shares_after: "The provider's liquidity shares after this event.",
  previous_admin: 'The admin until now.',
  provider: "The provider's wallet.",
  slot: 'Slot of the transaction.',
  sol_in: 'Lamports added.',
  sol_out: 'Lamports paid out.',
  'Trade.sol_reserve_after': "SOL that backs the price after the trade, in lamports: the curve's, or the pool's.",
  sol_reserve_after: 'Lamports in the pool after this event.',
  ticker: "The coin's ticker.",
  tokens: 'Tokens moved.',
  tokens_in: 'Tokens added.',
  tokens_out: 'Tokens paid out.',
  'PackTokensWithdrawn.treasury': 'Wallet that owns the tokens now.',
  'VenueFeesSwept.treasury': 'Wallet that was paid.',
  'TrialsCleared.trial_epoch': 'Trials of a lower epoch have ended.',
  verdict: 'How the trial ended.',
  wallet: "The member's wallet.",
};

/** The forms in which the SDK gives a value that the program writes as a number, as bytes or as an option. */
const RARITY = { form: 'rarity', type: 'Rarity', docs: ["The card's rarity."] };
const HASH = { form: 'hex', type: 'string' };

/**
 * How the SDK's own events name a field of the IDL: like the same amount in a coin's record and in a quote, with the
 * unit in the name. `<event>.<field>` goes before the bare name, and what is not here keeps its name.
 */
const PLAIN_FIELDS = {
  'CardClaimed.asset': {
    form: 'orNull',
    type: 'Address | null',
    docs: ['The new NFT, an asset of Metaplex Core. `null` if the card was claimed in tokens.'],
  },
  card_id: { form: 'base58', type: 'string', docs: ["Names the card's metadata file: 32 bytes in base58."] },
  creator_fee: { name: 'creatorFeeLamports' },
  creator_fees_after: { name: 'creatorFeesLamportsAfter' },
  curve_fee: { name: 'curveFeeLamports' },
  curve_sold_after: { name: 'curveTokensSoldAfter' },
  description_hash: {
    ...HASH,
    name: 'descriptionSha256',
    docs: ['The SHA-256 of the description, in lower-case hex.'],
  },
  held_for_pool: { name: 'heldForPoolLamports' },
  held_for_pool_after: { name: 'heldForPoolLamportsAfter' },
  image_hash: { ...HASH, name: 'imageSha256', docs: ['The SHA-256 of the picture, in lower-case hex.'] },
  launch_fee: { name: 'launchFeeLamports' },
  lp_fee: { name: 'lpFeeLamports' },
  lp_shares_total_after: { name: 'poolSharesAfter' },
  lp_token_fee: { name: 'lpFeeTokens' },
  moved: { name: 'movedLamports' },
  owed: { name: 'owedLamports' },
  payments: { form: 'payments', type: 'readonly CrewPayment[]' },
  'AdminProposed.pending_admin': {
    form: 'keyOrNull',
    type: 'Address | null',
    docs: ['The proposed next admin. `null` if the proposal was withdrawn.'],
  },
  phase_after: {
    name: 'stageAfter',
    form: 'stage',
    type: "'curve' | 'pool'",
    docs: ['Where the coin trades after this event.'],
  },
  pool_fee: { name: 'poolFeeLamports' },
  position_shares_after: { name: 'sharesAfter' },
  rarity: RARITY,
  redirected_fee: { name: 'redirectedFeeLamports' },
  side: { form: 'side', type: "'buy' | 'sell'", docs: ['What the wallet did.'] },
  sol_amount: { name: 'lamports' },
  sol_in: { name: 'lamportsIn' },
  sol_out: { name: 'lamportsOut' },
  sol_reserve: { name: 'reserveLamports' },
  sol_reserve_after: { name: 'reserveLamportsAfter' },
  venue_fee: { name: 'platformFeeLamports' },
  verdict: {
    form: 'verdict',
    type: "'cleared' | 'caught'",
    docs: ['How the trial ended. `cleared` blocks a new trial for 432,000 slots, `caught` does not ban.'],
  },
  virtual_sol_0: { name: 'virtualLamports' },
};

/** The events' texts as they are for the SDK's own events: they speak of the client's names and types. */
const PLAIN_TEXTS = [
  [/`(\w+)Event`/g, (_, name) => `\`${snakeCase(name)}\``],
  [/`(\w+)`/g, (whole, word) => `\`${NAME_OF.get(word) ?? word}\``],
];
const NAME_OF = new Map(
  Object.entries(PLAIN_FIELDS).flatMap(([key, { name }]) =>
    name === undefined ? [] : [[camelCase(key.split('.').at(-1)), name]],
  ),
);

/** One field of an event as the SDK gives it: `from` is its name in the client, `type` in TypeScript. */
export function plainField(owner, { name, type, docs }) {
  const plain = PLAIN_FIELDS[`${owner}.${name}`] ?? PLAIN_FIELDS[name] ?? {};
  const from = camelCase(name);
  return {
    from,
    name: plain.name ?? from,
    form: plain.form,
    type: plain.type ?? plainType(`${owner}.${name}`, type),
    docs: plain.docs ?? plainText(docs),
  };
}

export function plainText(lines) {
  return lines.map((line) => PLAIN_TEXTS.reduce((text, [from, to]) => text.replace(from, to), line));
}

function plainType(field, type) {
  const known = { pubkey: 'Address', string: 'string', bool: 'boolean', u8: 'number', u16: 'number', u32: 'number' };
  if (type === 'u64') return 'bigint';
  if (known[type] !== undefined) return known[type];
  if (type.vec?.defined?.name === 'CrewMember') return 'readonly CrewMember[]';
  throw new Error(`scripts/client-words.mjs does not say in which form the SDK gives ${field}`);
}

/** Whose events a number counts, by the event. Everything else belongs to the coin. */
const COUNTED_BY = [
  [/^(Agent|Trial(Opened|Closed))/, "the agent's"],
  [/^(Admin|GlobalConfig|BansCleared|TrialsCleared|CardClaims)/, "the settings'"],
  [/^Card(Nft|Set)/, "the card set's"],
  [/./, "the coin's"],
];

/** A launch has an account and an argument `crew`, and the client has one object for both: the argument gets a name of its own. */
function apart(instruction) {
  if (instruction.name !== 'agent_launch_coin') return instruction;
  return {
    ...instruction,
    docs: instruction.docs.map((line) => line.replaceAll('`crew`', '`crew_members`')),
    args: instruction.args.map((arg) => (arg.name === 'crew' ? { ...arg, name: 'crew_members' } : arg)),
  };
}

/**
 * Fills in what the IDL leaves without a text, and writes every name of the IDL the way the client spells it. The
 * programs' own word for the platform, "venue", stays in names only.
 */
export function withWords(given) {
  const idl = { ...given, instructions: given.instructions.map(apart) };
  const events = new Set((idl.events ?? []).map(({ name }) => name));
  const types = idl.types ?? [];
  const settings = new Map(
    types.find(({ name }) => name === 'GlobalConfig')?.type.fields.map(({ name, docs }) => [name, docs]),
  );
  const missing = [];
  const text = (words, owner, { name, docs }) => {
    if (docs?.length > 0) return docs;
    const found = words[`${owner}.${name}`] ?? words[name];
    if (found === undefined) missing.push(`${owner}.${name}`);
    return [found];
  };
  const field = (owner, one) => {
    if (one.docs?.length > 0) return one.docs;
    if (one.name === 'seq')
      return [`Number of this event among ${COUNTED_BY.find(([events]) => events.test(owner))[1]}, counted from 0.`];
    if (owner.startsWith('GlobalConfig') && settings.has(one.name)) return settings.get(one.name);
    return text(EVENT_FIELDS, owner, one);
  };
  const filled = {
    ...idl,
    instructions: idl.instructions.map((one) => ({
      ...one,
      accounts: one.accounts.map((account) => ({
        ...account,
        docs: text(ACCOUNTS, one.name, account),
      })),
      args: one.args.map((arg) => ({
        ...arg,
        docs: text(ARGUMENTS, one.name, arg),
      })),
    })),
    types: types.map((one) =>
      one.type.fields?.[0]?.name === undefined
        ? one
        : {
            ...one,
            type: {
              ...one.type,
              fields: one.type.fields.map((each) => ({
                ...each,
                docs: field(one.name, each),
              })),
            },
          },
    ),
  };
  if (missing.length > 0) throw new Error(`scripts/client-words.mjs has no text for ${missing.join(', ')}`);

  const spelled = new Map(
    [
      ...idl.instructions.flatMap(({ name, accounts, args }) => [
        name,
        ...accounts.map((one) => one.name),
        ...args.map((one) => one.name),
      ]),
      ...types.flatMap(({ type }) => type.fields?.map((one) => one.name) ?? []),
    ]
      .filter((name) => name?.includes('_'))
      .map((name) => [name, camelCase(name)]),
  );
  const respell = (line) =>
    line.replace(/`([^`]+)`|\b[Vv]enue\b/g, (whole, code) => {
      if (code === undefined) return whole === 'venue' ? 'platform' : 'Platform';
      return `\`${code.replace(/"[^"]*"|\w+/g, (word) => (events.has(word) ? `${word}Event` : (spelled.get(word) ?? word)))}\``;
    });
  return JSON.parse(JSON.stringify(filled), (key, value) => (key === 'docs' ? value.map(respell) : value));
}
