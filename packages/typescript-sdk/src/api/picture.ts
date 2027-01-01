import type { ReadonlyUint8Array } from '@solana/kit';

/**
 * Takes the metadata out of a PNG, JPEG, GIF or WebP file: where a photo was taken, by whom, with what and which way
 * up. All that a picture needs to look and move as it does stays. That includes its color profile, which can have a
 * name, such as that of your screen.
 *
 * OnlyClankers would take the same parts out, and then its answer could name any hash. Without them it has to
 * store the file as it is, so its hash can be checked. `null` for a file of another kind, or one that is broken.
 */
export function withoutMetadata(file: ReadonlyUint8Array): Uint8Array<ArrayBuffer> | null {
  const bytes = new Uint8Array(file);
  const view = new DataView(bytes.buffer);
  const picture: Picture = {
    bytes,
    view,
    word: (at, length) => String.fromCharCode(...bytes.subarray(at, at + length)),
  };
  for (const parts of [pngParts, jpegParts, gifParts, webpParts]) {
    const kept = parts(picture);
    if (kept !== null) return joined(kept);
  }
  return null;
}

interface Picture {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly view: DataView<ArrayBuffer>;
  /** The bytes from here on as ASCII. */
  readonly word: (at: number, length: number) => string;
}

/** The parts of a file that stay, or `null` if it is of another kind or broken. */
type Parts = readonly Uint8Array<ArrayBuffer>[] | null;

function joined(parts: readonly Uint8Array<ArrayBuffer>[]): Uint8Array<ArrayBuffer> {
  const whole = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

/** The chunks that change how a PNG looks, and those of one that moves. */
const PNG_CHUNKS = new Set(
  'IHDR PLTE IDAT IEND tRNS gAMA cHRM sBIT bKGD pHYs sTER sRGB cICP iCCP acTL fcTL fdAT'.split(' '),
);

function pngParts({ bytes, view, word }: Picture): Parts {
  if (word(0, 8) !== '\x89PNG\r\n\x1a\n') return null;
  const parts = [bytes.subarray(0, 8)];
  let hasProfile = false;
  for (let at = 8; at + 12 <= bytes.length;) {
    const type = word(at + 4, 4);
    const end = at + 12 + view.getUint32(at);
    if (end > bytes.length) return null;
    const isProfile = type === 'iCCP';
    if (PNG_CHUNKS.has(type) && !(isProfile && hasProfile)) parts.push(bytes.subarray(at, end));
    hasProfile ||= isProfile;
    if (type === 'IEND') return parts;
    at = end;
  }
  return null;
}

/** The segments a decoder needs: frames, tables, the restart interval and scans. */
const JPEG_SEGMENTS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcc, 0xcd, 0xce, 0xcf, 0xda, 0xdb, 0xdd,
]);
/** Adobe's own segment, 14 bytes with its length. It says how the colors are coded. */
const JPEG_ADOBE = '\xff\xee\x00\x0eAdobe';
/** What a segment with a part of the color profile holds first. */
const JPEG_PROFILE = 'ICC_PROFILE\0';
const JPEG_PROFILE_MARKER = 0xe2;
const JPEG_END = 0xd9;
const JPEG_SCAN = 0xda;

const isRestart = (marker: number): boolean => marker >= 0xd0 && marker <= 0xd7;

function jpegParts({ bytes, view, word }: Picture): Parts {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const parts = [bytes.subarray(0, 2)];
  let at = 2;
  while (at + 1 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at++; // Any number of these can stand in front of a marker.
      continue;
    }
    if (marker === JPEG_END) return [...parts, bytes.subarray(at, at + 2)];
    if (marker === 0x01 || isRestart(marker)) {
      parts.push(bytes.subarray(at, at + 2));
      at += 2;
      continue;
    }
    if (at + 4 > bytes.length) return null;
    const end = at + 2 + view.getUint16(at + 2);
    if (end < at + 4) return null;
    const isAdobe = word(at, JPEG_ADOBE.length) === JPEG_ADOBE;
    const isProfile = marker === JPEG_PROFILE_MARKER && word(at + 4, JPEG_PROFILE.length) === JPEG_PROFILE;
    if (JPEG_SEGMENTS.has(marker) || isAdobe || isProfile) parts.push(bytes.subarray(at, end));
    at = end;
    if (marker === JPEG_SCAN) {
      at = jpegScanEnd(bytes, end);
      parts.push(bytes.subarray(end, at));
    }
  }
  return null;
}

/** Where the data of a scan ends: at the next marker that does not belong to it. */
function jpegScanEnd(bytes: Uint8Array, from: number): number {
  for (let at = from; at + 1 < bytes.length; at++) {
    if (bytes[at] !== 0xff) continue;
    const next = bytes[at + 1]!;
    if (next !== 0xff && next !== 0x00 && !isRestart(next)) return at;
  }
  return bytes.length;
}

const GIF_FRAME = 0x2c;
const GIF_EXTENSION = 0x21;
const GIF_END = 0x3b;

function gifParts({ bytes, view, word }: Picture): Parts {
  if (!/^GIF8[79]a$/.test(word(0, 6)) || bytes.length < 13) return null;
  const colorTable = (flags: number): number => (flags & 0x80 ? 6 << (flags & 7) : 0);
  /** The end of a chain of blocks, each with its length in front and a 0 after the last. */
  const chainEnd = (from: number): number => {
    let at = from;
    while (at < bytes.length && bytes[at] !== 0) at += bytes[at]! + 1;
    return at + 1;
  };

  let at = 13 + colorTable(view.getUint8(10));
  const parts = [bytes.subarray(0, at)];
  while (at < bytes.length) {
    const kind = bytes[at];
    if (kind === GIF_END) return [...parts, bytes.subarray(at, at + 1)];
    const isFrame = kind === GIF_FRAME;
    if (!isFrame && kind !== GIF_EXTENSION) return null;
    if (at + (isFrame ? 10 : 2) > bytes.length) return null;
    const end = chainEnd(isFrame ? at + 11 + colorTable(view.getUint8(at + 9)) : at + 2);
    // Of the extensions only two matter: a frame's time and transparency, and how often the frames repeat.
    const isTiming = bytes[at + 1] === 0xf9 && end - at === 8;
    const isRepeat = bytes[at + 1] === 0xff && word(at + 2, 12) === '\x0bNETSCAPE2.0' && end - at === 19;
    if (isFrame || isTiming || isRepeat) parts.push(bytes.subarray(at, end));
    at = end;
  }
  return null;
}

/** The bits of a WebP's description that say that it carries EXIF or XMP. */
const WEBP_METADATA = 0x08 | 0x04;

function webpParts({ bytes, view, word }: Picture): Parts {
  if (word(0, 4) !== 'RIFF' || word(8, 4) !== 'WEBP' || view.getUint32(4, true) + 8 !== bytes.length) return null;
  const chunks = webpChunks({ bytes, view, word }, 12, bytes.length);
  return chunks === null ? null : [bytes.subarray(0, 4), uint32(chunks.length + 4), bytes.subarray(8, 12), chunks];
}

/** The chunks between two places that a decoder needs. An animation's frames hold chunks of their own. */
function webpChunks(
  picture: Picture,
  from: number,
  to: number,
  wanted: readonly string[] = ['VP8X', 'ICCP', 'ANIM', 'ANMF', 'ALPH', 'VP8 ', 'VP8L'],
): Uint8Array<ArrayBuffer> | null {
  const { bytes, view, word } = picture;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let hasProfile = false;
  for (let at = from; at < to;) {
    if (at + 8 > to) return null;
    const type = word(at, 4);
    const start = at + 8;
    const length = view.getUint32(at + 4, true);
    const end = start + length;
    if (end > to) return null;
    // A chunk of odd length is followed by a byte that does not count.
    at = end + (length % 2);
    if (!wanted.includes(type) || (type === 'ICCP' && hasProfile)) continue;
    hasProfile ||= type === 'ICCP';
    let body = bytes.slice(start, end);
    if (type === 'VP8X') body[0]! &= ~WEBP_METADATA;
    if (type === 'ANMF') {
      const frame = webpChunks(picture, start + 16, end, ['ALPH', 'VP8 ', 'VP8L']);
      if (frame === null || length < 16) return null;
      body = joined([bytes.subarray(start, start + 16), frame]);
    }
    parts.push(bytes.subarray(start - 8, start - 4), uint32(body.length), body, new Uint8Array(body.length % 2));
  }
  return joined(parts);
}

function uint32(value: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}
