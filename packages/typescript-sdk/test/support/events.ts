import { getBase58Decoder, isAddress, type ReadonlyUint8Array } from '@solana/kit';
import type { ProgramEvent } from '@onlyclankers/sdk';
import * as client from '@onlyclankers/sdk/client';

/** What Anchor puts in front of an event. */
export const TAG = [0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d];

/**
 * An event as the program writes it, in the program's own names. Every number that `fields` leaves out has a value of
 * its own, every key is another one, and every text and list is empty.
 */
export function emitted(
  kind: ProgramEvent['kind'],
  fields: object = {},
): { readonly event: object; readonly data: Uint8Array } {
  const name = kind.replace(/(?:^|_)(.)/g, (_, letter: string) => letter.toUpperCase());
  const generated = client as unknown as Record<
    string,
    () => { decode(data: Uint8Array): object; encode(event: object): ReadonlyUint8Array }
  >;
  const discriminator = (client as unknown as Record<string, ReadonlyUint8Array>)[
    `${kind.toUpperCase()}_EVENT_DISCRIMINATOR`
  ]!;
  const codec = generated[`get${name}EventCodec`]!();
  const empty = codec.decode(Uint8Array.from([...discriminator, ...new Uint8Array(1_000)]));
  const event = { ...Object.fromEntries(Object.entries(empty).map(filled)), ...fields };
  return { event, data: Uint8Array.from([...TAG, ...codec.encode(event)]) };
}

/** The numbers that stand for a word. */
const WORDS = ['phaseAfter', 'rarity', 'side', 'verdict'];

function filled([name, value]: [string, unknown], index: number): [string, unknown] {
  const own = index + 1;
  if (typeof value === 'bigint') return [name, BigInt(own)];
  if (typeof value === 'number') return [name, WORDS.includes(name) ? 1 : own];
  if (typeof value === 'boolean') return [name, true];
  if (typeof value === 'string' && isAddress(value)) {
    return [name, getBase58Decoder().decode(new Uint8Array(32).fill(own))];
  }
  return [name, value];
}
