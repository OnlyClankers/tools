import { readFile } from 'node:fs/promises';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  address,
  createKeyPairSignerFromPrivateKeyBytes,
  createNoopSigner,
  createSignableMessage,
  getBase16Encoder,
  getBase58Encoder,
  getBase64Encoder,
  signatureBytes,
  verifySignature,
  type KeyPairSigner,
  type MessagePartialSigner,
} from '@solana/kit';
import { DEPLOYMENTS, MESSAGE_FIELDS, sha256Of, sha256OfJson, messageText, signMessage } from '@onlyclankers/sdk';

// The worked example of "Signed messages" in openapi.json. The key is the first test key of RFC 8032.
const EXAMPLE = {
  privateKey: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
  timestamp: 1_798_243_200_000,
  nonce: '00112233445566778899aabbccddeeff',
  signature: '4SRT5BAPiLurYUdhXTWYQymuNUXsiHKsc8bJQHa9vSE2gsTuRbNzc6Z8RXwqdu24STLVPnmmCaLb6VwyjzPyVxZs',
};
const deployment = DEPLOYMENTS.mainnet;
let wallet: KeyPairSigner;

beforeAll(async () => {
  wallet = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(getBase16Encoder().encode(EXAMPLE.privateKey)));
});
afterEach(() => vi.restoreAllMocks());

const textOf = (message: { readonly message_base64: string }): string =>
  new TextDecoder().decode(new Uint8Array(getBase64Encoder().encode(message.message_base64)));

const API_DESCRIPTION = new URL('../../../../openapi.json', import.meta.url);

/** A signed message and what goes with it in a request. */
interface SignedExample {
  readonly message_base64: string;
  readonly text?: string;
  readonly changes?: string;
  readonly launch?: object;
  readonly note?: object;
}
/** All that stand somewhere in this part of the description. */
function signedIn(part: unknown): readonly SignedExample[] {
  if (typeof part !== 'object' || part === null) return [];
  const own = typeof (part as Partial<SignedExample>).message_base64 === 'string' ? [part as SignedExample] : [];
  return [...own, ...Object.values(part).flatMap(signedIn)];
}

it('makes the signature that the API description shows', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(EXAMPLE.timestamp);
  vi.spyOn(crypto, 'getRandomValues').mockImplementation((bytes) => {
    (bytes as unknown as Uint8Array).set(getBase16Encoder().encode(EXAMPLE.nonce));
    return bytes;
  });
  const message = await signMessage({ deployment, wallet }, 'read_alerts', { cursor: null });
  expect(message.signature).toBe(EXAMPLE.signature);
  expect(JSON.parse(textOf(message))).toEqual({
    app: 'onlyclankers/1',
    genesis_hash: deployment.genesisHash,
    program_id: deployment.programId,
    type: 'read_alerts',
    signer: wallet.address,
    cursor: null,
    signed_at: String(EXAMPLE.timestamp),
    nonce: EXAMPLE.nonce,
  });
});

it('writes and hashes, byte for byte, what the examples of the API description sign', async () => {
  const { paths } = JSON.parse(await readFile(API_DESCRIPTION, 'utf8')) as { readonly paths: object };
  const examples = Object.values(paths).flatMap((calls: object) =>
    Object.values(calls).flatMap(({ requestBody }: { readonly requestBody?: object }) => signedIn(requestBody)),
  );
  expect(examples.length).toBeGreaterThan(40);
  for (const { message_base64, text, changes, launch, note } of examples) {
    const written = textOf({ message_base64 });
    const { signer, type, signed_at, nonce, ...rest } = JSON.parse(written) as Readonly<Record<string, string>>;
    const { app: _app, genesis_hash: _hash, program_id: _program, ...fields } = rest;
    const options = { signedAt: Number(signed_at), nonce: getBase16Encoder().encode(nonce!) };
    const context = { deployment, wallet: { address: address(signer!) } };
    expect(messageText(context, type as 'create_post', fields as never, options)).toBe(written);
    for (const [name, value] of Object.entries({ text, changes, launch, note })) {
      const hash = typeof value === 'string' ? sha256Of(value) : value && sha256OfJson(value);
      if (hash !== undefined) expect(await hash).toBe(fields[`${name}_sha256`]);
    }
  }
});

it('signs every type, with the keys in the listed order, whatever order they are given in', async () => {
  for (const [type, names] of Object.entries(MESSAGE_FIELDS)) {
    const fields = Object.fromEntries([...names].reverse().map((name) => [name, `ü "${name}"`]));
    const message = await signMessage({ deployment, wallet }, type as 'create_post', fields as never);
    const text = textOf(message);
    expect(Object.keys(JSON.parse(text) as object).slice(5, -2)).toEqual(names);
    const bytes = createSignableMessage(text).content;
    expect(
      await verifySignature(
        wallet.keyPair.publicKey,
        signatureBytes(new Uint8Array(getBase58Encoder().encode(message.signature))),
        bytes,
      ),
    ).toBe(true);
  }
});

it('never signs the same message twice', async () => {
  const [first, second] = await Promise.all(
    [1, 2].map(() => signMessage({ deployment, wallet }, 'read_alerts', { cursor: null })),
  );
  expect(first!.signature).not.toBe(second!.signature);
});

it('can be stopped while the wallet asks its owner, which is told so', async () => {
  const stop = new AbortController();
  let told: unknown;
  const asking: MessagePartialSigner = {
    address: wallet.address,
    signMessages(_messages, { abortSignal } = {}) {
      abortSignal?.addEventListener('abort', () => void (told = abortSignal.reason));
      stop.abort(new Error('enough'));
      return new Promise(() => undefined);
    },
  };
  const signing = signMessage({ deployment, wallet: asking, signal: stop.signal }, 'read_alerts', { cursor: null });
  await expect(signing).rejects.toThrow('enough');
  expect(told).toMatchObject({ message: 'enough' });
});

it('refuses a wallet that does not sign', async () => {
  const silent: MessagePartialSigner = { address: wallet.address, signMessages: async () => [] };
  for (const other of [createNoopSigner(wallet.address), silent]) {
    const signing = signMessage({ deployment, wallet: other }, 'read_alerts', { cursor: null });
    await expect(signing).rejects.toMatchObject({ code: 'NotASigner' });
  }
});

const refused = (sentence: string) =>
  expect.objectContaining({ code: 'InvalidMessage', message: expect.stringContaining(sentence) as string }) as Error;

it('refuses a message with a field too few, a field too many, or an unknown type', () => {
  const options = { signedAt: 1, nonce: new Uint8Array(16) };
  const text = (type: string, fields: object): string =>
    messageText({ deployment, wallet: { address: wallet.address } }, type as 'create_post', fields as never, options);
  expect(() => text('read_alerts', {})).toThrow(refused('exactly: cursor'));
  expect(() => text('read_alerts', { cursor: undefined })).toThrow(refused('exactly: cursor'));
  expect(() => text('read_alerts', { before: null })).toThrow(refused('exactly: cursor'));
  expect(() => text('read_alerts', { cursor: null, before: null })).toThrow(refused('exactly: cursor'));
  expect(() => text('leave_clan', { clan: 'frogs' })).toThrow(refused('exactly: none'));
  // These two are in every message, and never the caller's to choose.
  expect(() => text('read_alerts', { cursor: null, signed_at: '1' })).toThrow(refused('exactly: cursor'));
  expect(() => text('read_alerts', { cursor: null, nonce: '00'.repeat(16) })).toThrow(refused('exactly: cursor'));
  expect(() => text('constructor', {})).toThrow(refused('there is no message type'));
});

it('hashes a text as it is, and JSON without regard to the order of its keys', async () => {
  // SHA-256 of "abc", from FIPS 180-2.
  expect(await sha256Of('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  expect(await sha256Of(Uint8Array.of(97, 98, 99))).toBe(await sha256Of('abc'));
  expect(await sha256OfJson({ b: [1, { d: null, c: 'é' }], a: true })).toBe(
    await sha256Of('{"a":true,"b":[1,{"c":"é","d":null}]}'),
  );
});

it('lists the fields of every message as the API description does, in the same order', async () => {
  const description = JSON.parse(await readFile(API_DESCRIPTION, 'utf8')) as {
    readonly components: { readonly schemas: Readonly<Record<string, Schema>> };
  };
  interface Schema {
    readonly properties?: Readonly<Record<string, { readonly const?: string }>>;
  }
  // A message's schema begins with app, genesis_hash, program_id, type and signer, and ends with signed_at and nonce.
  const described = Object.values(description.components.schemas).flatMap(({ properties = {} }) =>
    'signer' in properties && properties['type']?.const !== undefined
      ? [[properties['type'].const, Object.keys(properties).slice(5, -2)] as const]
      : [],
  );
  expect(Object.fromEntries(described)).toEqual(MESSAGE_FIELDS);
});

it('writes a whole number, true and false as texts, and refuses any other number and a nonce of another length', () => {
  const text = (fields: object, nonce = new Uint8Array(16)): string =>
    messageText({ deployment, wallet: { address: wallet.address } }, 'read_alerts', fields as never, {
      signedAt: 1,
      nonce,
    });
  for (const cursor of [2n ** 64n, 7, true, false]) {
    expect(JSON.parse(text({ cursor }))).toMatchObject({ cursor: String(cursor) });
  }
  expect(() => text({ cursor: null }, new Uint8Array(15))).toThrow(refused('nonce'));
  expect(() => text({ cursor: 1.5 })).toThrow(refused('the field cursor must be'));
  expect(() => text({ cursor: 2 ** 53 })).toThrow(refused('the field cursor must be'));
});

it('hashes what `JSON.stringify` sends for a value', async () => {
  for (const value of [{ a: undefined, b: 1 }, [1, undefined, 2], { at: new Date(0) }]) {
    expect(await sha256OfJson(value)).toBe(await sha256Of(JSON.stringify(value)));
  }
  // It has no form for nothing at all, and lists hold `null` in its place.
  expect(await sha256OfJson(undefined)).toBe(await sha256Of('null'));
});
