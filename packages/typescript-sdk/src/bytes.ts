import {
  addDecoderSizePrefix,
  getBase58Encoder,
  getU32Decoder,
  getUtf8Decoder,
  type Decoder,
  type ReadonlyUint8Array,
} from '@solana/kit';

export function bytesEqual(a: ReadonlyUint8Array, b: ReadonlyUint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** Kit encodes and decodes the other way round: its base58 encoder turns text into bytes. */
export function base58Bytes(text: string): ReadonlyUint8Array {
  return getBase58Encoder().encode(text);
}

/**
 * A text with its length in front, exactly as it is on chain. Kit's own decoder drops a byte order mark and zero
 * characters, and a coin's name can hold both.
 */
export const exactText: Decoder<string> = addDecoderSizePrefix(
  getUtf8Decoder({ ignoreBOM: true, removeNullCharacters: false }),
  getU32Decoder(),
);
