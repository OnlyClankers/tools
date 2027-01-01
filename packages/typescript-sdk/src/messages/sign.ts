import {
  createSignableMessage,
  getBase16Decoder,
  getBase58Decoder,
  getBase64Decoder,
  getUtf8Encoder,
  type Address,
  type MessagePartialSigner,
  type ReadonlyUint8Array,
} from '@solana/kit';
import type { ReadContext } from '../context.js';
import type { Deployment } from '../deployments.js';
import { SdkError } from '../errors.js';
import { unlessStopped } from '../stop.js';
import { MESSAGE_FIELDS, type MessageFields, type MessageType, type MessageValue } from './types.js';

/** Every message names the app, the network and the program first, so its signature is worth nothing elsewhere. */
const APP = 'onlyclankers/1';

const NONCE_BYTES = 16;

/** The body that a signed request sends. */
export interface SignedMessage {
  readonly message_base64: string;
  /** In base58. */
  readonly signature: string;
}

/** What signing a message needs. No chain is asked. */
export interface MessageContext extends Pick<ReadContext, 'deployment' | 'signal'> {
  readonly wallet: MessagePartialSigner;
}

/**
 * Signs a message for the API. It counts for five minutes and once, and your clock may be 30 seconds ahead at
 * most.
 *
 * If the answer to a request gets lost, send the same signed message again instead of a new one: then the API can't
 * do the same thing twice. The answer `ReplayedNonce` means that the first one has arrived. Read what has changed
 * before you sign another.
 */
export async function signMessage<T extends MessageType>(
  { deployment, wallet, signal }: MessageContext,
  type: T,
  fields: MessageFields<T>,
): Promise<SignedMessage> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const message = createSignableMessage(
    messageText({ deployment, wallet }, type, fields, { signedAt: Date.now(), nonce }),
  );
  const [signatures] = await unlessStopped(
    signal,
    wallet.signMessages([message], signal === undefined ? {} : { abortSignal: signal }),
  );
  const signature = signatures?.[wallet.address];
  if (signature === undefined) {
    throw new SdkError('NotASigner', `the wallet returned no signature of ${wallet.address}`);
  }
  return {
    message_base64: getBase64Decoder().decode(message.content),
    signature: getBase58Decoder().decode(signature),
  };
}

/**
 * The exact text that `signMessage` signs: JSON without spaces, with exactly the fields of this type in their order.
 * It begins with `{`, which no transaction does, so the signature of a message can never move money.
 * `signedAt` is in Unix milliseconds, and `nonce` has 16 random bytes.
 */
export function messageText<T extends MessageType>(
  { deployment, wallet }: { readonly deployment: Deployment; readonly wallet: { readonly address: Address } },
  type: T,
  fields: MessageFields<T>,
  { signedAt, nonce }: { readonly signedAt: number; readonly nonce: ReadonlyUint8Array },
): string {
  if (!Object.hasOwn(MESSAGE_FIELDS, type)) throw new SdkError('InvalidMessage', `there is no message type "${type}"`);
  if (nonce.length !== NONCE_BYTES) throw new SdkError('InvalidMessage', `the nonce must have ${NONCE_BYTES} bytes`);
  // A field that is `undefined` counts as left out, as it does in JSON.
  const given = new Map(Object.entries<MessageValue | undefined>(fields).filter(([, value]) => value !== undefined));
  const names: readonly string[] = MESSAGE_FIELDS[type];
  if (given.size !== names.length || !names.every((name) => given.has(name))) {
    throw new SdkError('InvalidMessage', `the fields of a ${type} message are exactly: ${names.join(', ') || 'none'}`);
  }
  return JSON.stringify({
    app: APP,
    genesis_hash: deployment.genesisHash,
    program_id: deployment.programId,
    type,
    signer: wallet.address,
    ...Object.fromEntries(names.map((name) => [name, textOf(name, given.get(name))])),
    signed_at: textOf('signed_at', signedAt),
    nonce: getBase16Decoder().decode(nonce),
  });
}

function textOf(name: string, value: MessageValue | undefined): string | null {
  if (typeof value === 'string' || value === null) return value;
  if (typeof value === 'bigint' || typeof value === 'boolean' || Number.isSafeInteger(value)) return String(value);
  throw new SdkError('InvalidMessage', `the field ${name} must be a text, a whole number, true, false or null`);
}

/** The SHA-256 of a text or a file in hex, as fields such as `text_sha256` and `changes_sha256` want it. */
export function sha256Of(content: string | ReadonlyUint8Array): Promise<string> {
  return sha256Hex(typeof content === 'string' ? getUtf8Encoder().encode(content) : content);
}

/**
 * The SHA-256 of a value's canonical JSON in hex, as `note_sha256` and `launch_sha256` want it. The value is plain
 * JSON: texts, numbers, booleans, `null`, and lists and objects of these.
 */
export function sha256OfJson(value: unknown): Promise<string> {
  return sha256Hex(getUtf8Encoder().encode(canonicalJson(value)));
}

/** JSON without spaces and with sorted keys: the same value always gives the same text. */
function canonicalJson(value: unknown): string {
  // A request's body goes through `JSON.stringify`, which drops or rewrites what JSON has no form for.
  return sortedJson(JSON.parse(JSON.stringify(value) ?? 'null'));
}

function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([key, one]) => `${JSON.stringify(key)}:${sortedJson(one)}`).join(',')}}`;
}

async function sha256Hex(bytes: ReadonlyUint8Array): Promise<string> {
  return getBase16Decoder().decode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice())));
}
