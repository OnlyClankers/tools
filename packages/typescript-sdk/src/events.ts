import {
  combineCodec,
  fixDecoderSize,
  getAddressDecoder,
  getBase16Decoder,
  getBase58Decoder,
  getBytesDecoder,
  getConstantDecoder,
  getHiddenPrefixDecoder,
  getStructDecoder,
  getU16Decoder,
  getU64Decoder,
  unwrapOption,
  type Address,
  type Codec,
  type Option,
  type ReadonlyUint8Array,
} from '@solana/kit';
import { SYSTEM_PROGRAM_ID, eventAuthorityPda } from './addresses.js';
import { bytesEqual, exactText } from './bytes.js';
import type { LandedTransaction } from './chain/chain.js';
import { landedTransaction } from './chain/landed.js';
import type { ReadContext } from './context.js';
import type { Deployment } from './deployments.js';
import { SdkError } from './errors.js';
import * as client from './generated/onlyclankers/index.js';
import { PLAIN_FIELDS, type ProgramEvents } from './generated/events.js';
import { rarityOf } from './rarity.js';

/** One event. `kind` says which. */
export type ProgramEvent = ProgramEvents[keyof ProgramEvents];

/** Anchor puts these bytes in front of every event that a program emits through a call to itself. */
const EVENT_TAG = Uint8Array.of(0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d);

interface EventCodec {
  readonly decode: (body: ReadonlyUint8Array) => object;
  readonly encode: (event: never) => ReadonlyUint8Array;
}

const EVENTS: { readonly [Kind in keyof ProgramEvents]: readonly [ReadonlyUint8Array, EventCodec] } = {
  admin_accepted: [client.ADMIN_ACCEPTED_EVENT_DISCRIMINATOR, client.getAdminAcceptedEventCodec()],
  admin_proposed: [client.ADMIN_PROPOSED_EVENT_DISCRIMINATOR, client.getAdminProposedEventCodec()],
  agent_admitted: [client.AGENT_ADMITTED_EVENT_DISCRIMINATOR, client.getAgentAdmittedEventCodec()],
  agent_banned: [client.AGENT_BANNED_EVENT_DISCRIMINATOR, client.getAgentBannedEventCodec()],
  agent_reinstated: [client.AGENT_REINSTATED_EVENT_DISCRIMINATOR, client.getAgentReinstatedEventCodec()],
  bans_cleared: [client.BANS_CLEARED_EVENT_DISCRIMINATOR, client.getBansClearedEventCodec()],
  card_claimed: [client.CARD_CLAIMED_EVENT_DISCRIMINATOR, client.getCardClaimedEventCodec()],
  card_claims_paused: [client.CARD_CLAIMS_PAUSED_EVENT_DISCRIMINATOR, client.getCardClaimsPausedEventCodec()],
  card_claims_resumed: [client.CARD_CLAIMS_RESUMED_EVENT_DISCRIMINATOR, client.getCardClaimsResumedEventCodec()],
  card_nft_locked: [client.CARD_NFT_LOCKED_EVENT_DISCRIMINATOR, client.getCardNftLockedEventCodec()],
  card_nft_redeemed: [client.CARD_NFT_REDEEMED_EVENT_DISCRIMINATOR, client.getCardNftRedeemedEventCodec()],
  card_set_initialized: [client.CARD_SET_INITIALIZED_EVENT_DISCRIMINATOR, client.getCardSetInitializedEventCodec()],
  coin_graduated: [client.COIN_GRADUATED_EVENT_DISCRIMINATOR, client.getCoinGraduatedEventCodec()],
  coin_launched: [client.COIN_LAUNCHED_EVENT_DISCRIMINATOR, coinLaunchedCodec()],
  creator_fees_claimed: [client.CREATOR_FEES_CLAIMED_EVENT_DISCRIMINATOR, client.getCreatorFeesClaimedEventCodec()],
  creator_fees_redirected: [
    client.CREATOR_FEES_REDIRECTED_EVENT_DISCRIMINATOR,
    client.getCreatorFeesRedirectedEventCodec(),
  ],
  creator_fees_restored: [client.CREATOR_FEES_RESTORED_EVENT_DISCRIMINATOR, client.getCreatorFeesRestoredEventCodec()],
  crew_fees_claimed: [client.CREW_FEES_CLAIMED_EVENT_DISCRIMINATOR, client.getCrewFeesClaimedEventCodec()],
  crew_set: [client.CREW_SET_EVENT_DISCRIMINATOR, client.getCrewSetEventCodec()],
  global_config_set: [client.GLOBAL_CONFIG_SET_EVENT_DISCRIMINATOR, client.getGlobalConfigSetEventCodec()],
  liquidity_added: [client.LIQUIDITY_ADDED_EVENT_DISCRIMINATOR, client.getLiquidityAddedEventCodec()],
  liquidity_removed: [client.LIQUIDITY_REMOVED_EVENT_DISCRIMINATOR, client.getLiquidityRemovedEventCodec()],
  pack_tokens_withdrawn: [client.PACK_TOKENS_WITHDRAWN_EVENT_DISCRIMINATOR, client.getPackTokensWithdrawnEventCodec()],
  trade: [client.TRADE_EVENT_DISCRIMINATOR, client.getTradeEventCodec()],
  trial_closed: [client.TRIAL_CLOSED_EVENT_DISCRIMINATOR, client.getTrialClosedEventCodec()],
  trial_opened: [client.TRIAL_OPENED_EVENT_DISCRIMINATOR, client.getTrialOpenedEventCodec()],
  trials_cleared: [client.TRIALS_CLEARED_EVENT_DISCRIMINATOR, client.getTrialsClearedEventCodec()],
  venue_fees_swept: [client.VENUE_FEES_SWEPT_EVENT_DISCRIMINATOR, client.getVenueFeesSweptEventCodec()],
};

/**
 * The events of a transaction that landed, in the order the program emitted them. A failed one has none. An RPC can take a
 * moment to show one that has just landed, so this waits for it, up to five seconds.
 */
export async function readTransactionEvents(
  { chain, deployment, signal }: ReadContext,
  signature: string,
): Promise<readonly ProgramEvent[]> {
  const transaction = await landedTransaction({ chain, signal }, signature);
  if (transaction === null) throw new SdkError('NotFound', `there is no transaction ${signature}`, { signature });
  return eventsIn(deployment, transaction);
}

/** What the program reported in a transaction that landed. */
export async function eventsIn(
  deployment: Deployment,
  transaction: LandedTransaction,
): Promise<readonly ProgramEvent[]> {
  // The network keeps what a failed transaction tried to do, forged events included.
  if (transaction.failed) return [];
  const program = {
    programId: deployment.programId,
    eventAuthority: (await eventAuthorityPda(deployment)).address,
  };
  return transaction.innerInstructions
    .filter((instruction) => isEventInstruction(instruction, program))
    .map(({ data }) => decodeEvent(data))
    .filter((event) => event !== null);
}

/**
 * Whether an instruction inside a transaction that succeeded is an event of the program. Anybody can call
 * the program with bytes that look like one, but without the signature of its event authority the whole
 * transaction fails. `eventAuthorityPda` gives you that address.
 */
export function isEventInstruction(
  instruction: {
    readonly programAddress: Address;
    readonly accounts: readonly Address[];
    readonly data: ReadonlyUint8Array;
  },
  { programId, eventAuthority }: { readonly programId: Address; readonly eventAuthority: Address },
): boolean {
  return (
    instruction.programAddress === programId &&
    instruction.accounts.length === 1 &&
    instruction.accounts[0] === eventAuthority &&
    bytesEqual(instruction.data.subarray(0, 8), EVENT_TAG)
  );
}

/** Decodes the data of an event instruction, or returns `null` if it is no event this version knows. */
export function decodeEvent(data: ReadonlyUint8Array): ProgramEvent | null {
  if (!bytesEqual(data.subarray(0, 8), EVENT_TAG)) return null;
  const body = data.subarray(8);
  const found = Object.entries(EVENTS).find(([, [discriminator]]) => bytesEqual(body.subarray(0, 8), discriminator));
  if (found === undefined) return null;
  const [kind, [, codec]] = found;
  try {
    const event = codec.decode(body);
    // The decoder stops at the last field. Bytes left over mean that this is another version's event.
    if (!bytesEqual(codec.encode(event as never), body)) return null;
    return { kind, ...inPlainWords(event, kind) } as unknown as ProgramEvent;
  } catch {
    return null;
  }
}

type Form = Extract<(typeof PLAIN_FIELDS)[keyof typeof PLAIN_FIELDS][1], string>;

/** A number without a word belongs to a later version of the program, whose events this one does not know. */
function wordOf(words: readonly string[], number: unknown): string {
  const word = words[number as number];
  if (word === undefined) throw new RangeError(`there is no word for ${String(number)}`);
  return word;
}

const FORMS: { readonly [Name in Form]: (value: never) => unknown } = {
  base58: (bytes: ReadonlyUint8Array) => getBase58Decoder().decode(bytes),
  hex: (bytes: ReadonlyUint8Array) => getBase16Decoder().decode(bytes),
  keyOrNull: (key: Address) => (key === SYSTEM_PROGRAM_ID ? null : key),
  orNull: (option: Option<Address>) => unwrapOption(option),
  payments: (payments: readonly object[]) => payments.map((payment) => inPlainWords(payment, 'crew_payment')),
  rarity: rarityOf,
  side: (side: number) => wordOf(['buy', 'sell'], side),
  stage: (phase: number) => wordOf(['curve', 'pool'], phase),
  verdict: (verdict: number) => wordOf(['cleared', 'caught'], verdict),
};

/** Gives the fields of an event the names and the forms of `ProgramEvents`. */
function inPlainWords(event: object, kind: string): Record<string, unknown> {
  const fields: Readonly<Record<string, readonly [string, Form?]>> = PLAIN_FIELDS;
  return Object.fromEntries(
    Object.entries(event).map(([field, value]) => {
      const [name, form] = fields[`${kind}.${field}`] ?? fields[field] ?? [field];
      return [name, form === undefined ? value : FORMS[form](value as never)];
    }),
  );
}

/** Reads the coin's name, its ticker and the address of its metadata exactly as they are on chain. */
function coinLaunchedCodec(): Codec<client.CoinLaunchedEvent> {
  const decoder = getHiddenPrefixDecoder(
    getStructDecoder([
      ['mint', getAddressDecoder()],
      ['creator', getAddressDecoder()],
      ['name', exactText],
      ['ticker', exactText],
      ['uri', exactText],
      ['imageHash', fixDecoderSize(getBytesDecoder(), 32)],
      ['descriptionHash', fixDecoderSize(getBytesDecoder(), 32)],
      ['virtualSol0', getU64Decoder()],
      ['packShareBps', getU16Decoder()],
      ['slot', getU64Decoder()],
      ['seq', getU64Decoder()],
    ]),
    [getConstantDecoder(client.COIN_LAUNCHED_EVENT_DISCRIMINATOR)],
  );
  return combineCodec(client.getCoinLaunchedEventEncoder(), decoder);
}
