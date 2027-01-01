import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { ApiClient, sha256Of, uploadMedia, type UploadedFile } from '@onlyclankers/sdk';
import { deployment, wallet } from '../support/co-signed.js';

/** Uploads a file to an API that stores what it gets, or `stores` in its place. Returns what arrived. */
async function upload(file: UploadedFile, stores?: string) {
  let arrived = new Uint8Array();
  let signed: unknown;
  const api = new ApiClient('https://example.com/base', {
    async fetch(input, init) {
      const request = new Request(input, init);
      signed = JSON.parse(Buffer.from(request.headers.get('x-message')!, 'base64').toString());
      arrived = new Uint8Array(await request.arrayBuffer());
      const sha256 = stores ?? (await sha256Of(arrived));
      return Response.json({ sha256, url: '//somewhere.else/', bytes: arrived.length, mime: file.mimeType });
    },
  });
  return { answer: await uploadMedia({ api, deployment, wallet }, file), arrived, signed };
}

const bytes = (...parts: readonly (string | readonly number[] | Uint8Array)[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((part) => (typeof part === 'string' ? [...Buffer.from(part, 'latin1')] : [...part])));
const big = (value: number): number[] => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const little = (value: number): number[] => big(value).reverse();

const pngChunk = (type: string, data: string): Uint8Array => bytes(big(data.length), type, data, [1, 2, 3, 4]);
const png = (...chunks: readonly Uint8Array[]): Uint8Array => bytes('\x89PNG\r\n\x1a\n', ...chunks);
const IHDR = pngChunk('IHDR', '0123456789abc');
const IDAT = pngChunk('IDAT', 'the pixels');
const IEND = pngChunk('IEND', '');
/** All that a PNG can say about how it looks, but for its profile. */
const LOOKS = ['PLTE', 'tRNS', 'gAMA', 'cHRM', 'sBIT', 'bKGD', 'pHYs', 'sTER', 'sRGB', 'cICP'].map((type) =>
  pngChunk(type, '1234'),
);

/** One that moves: how many pictures, and then the time of each and the pixels of all but the first. */
const MOVES = ['acTL', 'fcTL', 'fcTL', 'fdAT', 'fcTL', 'fdAT'].map((type, index) => pngChunk(type, `part ${index}`));

const jpegSegment = (marker: number, data: string): Uint8Array =>
  bytes([0xff, marker], [(data.length + 2) >> 8, (data.length + 2) & 255], data);
const FRAME = jpegSegment(0xc0, 'a frame');
/** A scan whose data holds what looks like markers: a stuffed byte and restarts. */
const SCAN = bytes(jpegSegment(0xda, 'scan'), [7, 0xff, 0x00, 8, 0xff, 0xd0, 9, 0xff, 0xd7, 10]);
const TABLE = jpegSegment(0xc4, 'a table');
/** Every kind that has a length but for the scan, and those of them that a decoder needs: frames and their tables. */
const JPEG_KINDS = Array.from({ length: 0xff - 0xc0 }, (_, index) => 0xc0 + index).filter(
  (marker) => marker < 0xd0 || marker > 0xda,
);
const JPEG_NEEDED = JPEG_KINDS.filter((marker) => (marker < 0xd0 && marker !== 0xc8) || [0xdb, 0xdd].includes(marker));
/** Markers without a length: one that says nothing, and restarts. */
const ALONE = [0xff, 0x01, 0xff, 0xd0, 0xff, 0xd7];
const PROFILE = ['\x01\x02half', '\x02\x02rest'].map((part) => jpegSegment(0xe2, `ICC_PROFILE\0${part}`));
/** After the name: a version, two flags, and the kind of colors, here those for printing. */
const ADOBE = jpegSegment(0xee, 'Adobe\0d\0\0\0\0\x02');

/** With a table of four colors. */
const GIF_HEAD = bytes('GIF89a', [2, 0, 2, 0, 0x81, 0, 0], 'red, blue...');
const GIF_HEAD_WITHOUT_COLORS = bytes('GIF87a', [2, 0, 2, 0, 0x71, 0, 0]);
const GIF_TIMING = bytes([0x21, 0xf9, 4, 0, 5, 0, 0, 0]);
const GIF_REPEAT = bytes([0x21, 0xff, 11], 'NETSCAPE2.0', [3, 1, 0, 0, 0]);
const GIF_FRAME = bytes([0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0], [2], [3, 0x21, 0xfe, 9], [0]);
/** With colors of its own. */
const GIF_COLORED_FRAME = bytes([0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0x81], 'its own, too', [2], [3, 0x21, 0xfe, 9], [0]);
/** Of the length, of the kind or with the name of the two that matter, and none of them. */
const GIF_LOOKALIKES = bytes(
  bytes([0x21, 0xfe, 4], 'I am', [0]),
  bytes([0x21, 0xf9, 5], 'here!', [0]),
  bytes([0x21, 0xff, 11], 'SOME1ELSE.0', [3, 1, 0, 0, 0]),
  bytes([0x21, 0xfe, 11], 'NETSCAPE2.0', [3, 1, 0, 0, 0]),
  bytes([0x21, 0xff, 11], 'NETSCAPE2.0', [4], 'home', [0]),
);

const webpChunk = (type: string, data: Uint8Array | string): Uint8Array =>
  bytes(type, little(data.length), data, data.length % 2 ? [0] : []);
const webp = (...chunks: readonly Uint8Array[]): Uint8Array => {
  const body = bytes('WEBP', ...chunks);
  return bytes('RIFF', little(body.length), body);
};
const description = (flags: number): Uint8Array => webpChunk('VP8X', bytes([flags, 0, 0, 0, 1, 0, 0, 1, 0, 0]));
const PIXELS = webpChunk('VP8L', 'odd pixels!');
const COLORS = webpChunk('ICCP', 'colors');
const LOSSY = [webpChunk('ALPH', 'transparency'), webpChunk('VP8 ', 'pixels')];
const frame = (...chunks: readonly Uint8Array[]): Uint8Array => webpChunk('ANMF', bytes('16 bytes of head', ...chunks));

it.each<[string, Uint8Array, Uint8Array]>([
  [
    'PNG',
    png(IHDR, pngChunk('tEXt', 'by me'), ...LOOKS, pngChunk('eXIf', 'home'), IDAT, IEND, bytes('more')),
    png(IHDR, ...LOOKS, IDAT, IEND),
  ],
  [
    'PNG with a color profile, and with a second one that no program reads',
    png(IHDR, pngChunk('iCCP', 'colors'), pngChunk('iCCP', 'home'), IDAT, IEND),
    png(IHDR, pngChunk('iCCP', 'colors'), IDAT, IEND),
  ],
  [
    'moving PNG',
    png(IHDR, ...MOVES.slice(0, 2), IDAT, pngChunk('tEXt', 'by me'), ...MOVES.slice(2), IEND),
    png(IHDR, ...MOVES.slice(0, 2), IDAT, ...MOVES.slice(2), IEND),
  ],
  [
    'JPEG',
    bytes(
      [0xff, 0xd8],
      jpegSegment(0xe1, 'Exif home'),
      TABLE,
      FRAME,
      jpegSegment(0xfe, 'by me'),
      jpegSegment(0xfe, ''),
      SCAN,
      TABLE,
      SCAN,
      [0xff, 0xd9],
      'more',
    ),
    bytes([0xff, 0xd8], TABLE, FRAME, SCAN, TABLE, SCAN, [0xff, 0xd9]),
  ],
  [
    'JPEG with every kind of segment',
    bytes([0xff, 0xd8], ...JPEG_KINDS.map((marker) => jpegSegment(marker, 'a segment')), SCAN, [0xff, 0xd9]),
    bytes([0xff, 0xd8], ...JPEG_NEEDED.map((marker) => jpegSegment(marker, 'a segment')), SCAN, [0xff, 0xd9]),
  ],
  [
    'JPEG with a color profile in two segments',
    bytes([0xff, 0xd8], ...PROFILE, jpegSegment(0xe2, 'MPF\0more'), FRAME, SCAN, [0xff, 0xd9]),
    bytes([0xff, 0xd8], ...PROFILE, FRAME, SCAN, [0xff, 0xd9]),
  ],
  [
    'JPEG whose colors are coded in the way that Adobe has a segment for',
    bytes([0xff, 0xd8], ADOBE, jpegSegment(0xee, 'Adobe and more than that'), FRAME, SCAN, [0xff, 0xd9]),
    bytes([0xff, 0xd8], ADOBE, FRAME, SCAN, [0xff, 0xd9]),
  ],
  [
    'JPEG with filling bytes and markers that stand alone',
    bytes([0xff, 0xd8, 0xff, 0xff, 0xff], jpegSegment(0xe1, 'home').slice(1), ALONE, FRAME, SCAN, [0xff, 0xd9]),
    bytes([0xff, 0xd8], ALONE, FRAME, SCAN, [0xff, 0xd9]),
  ],
  [
    'GIF',
    bytes(GIF_HEAD, GIF_REPEAT, [0x21, 0xfe, 5], 'by me', [0], GIF_TIMING, GIF_FRAME, GIF_FRAME, ';more'),
    bytes(GIF_HEAD, GIF_REPEAT, GIF_TIMING, GIF_FRAME, GIF_FRAME, ';'),
  ],
  [
    'GIF without a table of colors that ends in a short comment',
    bytes(GIF_HEAD_WITHOUT_COLORS, GIF_FRAME, [0x21, 0xfe, 2], 'me', [0], ';'),
    bytes(GIF_HEAD_WITHOUT_COLORS, GIF_FRAME, ';'),
  ],
  [
    'GIF with other extensions, and with a frame that has colors of its own',
    bytes(GIF_HEAD, GIF_LOOKALIKES, GIF_FRAME, GIF_COLORED_FRAME, GIF_FRAME, ';'),
    bytes(GIF_HEAD, GIF_FRAME, GIF_COLORED_FRAME, GIF_FRAME, ';'),
  ],
  [
    'WebP',
    webp(description(0x3c), COLORS, webpChunk('ICCP', 'home'), PIXELS, webpChunk('EXIF', 'home!')),
    webp(description(0x30), COLORS, PIXELS),
  ],
  [
    'WebP with lossy colors and transparency',
    webp(description(0x18), ...LOSSY, webpChunk('EXIF', 'home!')),
    webp(description(0x10), ...LOSSY),
  ],
  [
    'moving WebP',
    webp(
      description(0x0a),
      webpChunk('ANIM', '123456'),
      frame(webpChunk('EXIF', 'home'), PIXELS),
      frame(COLORS, ...LOSSY),
    ),
    webp(description(0x02), webpChunk('ANIM', '123456'), frame(PIXELS), frame(...LOSSY)),
  ],
])('takes the metadata out of a %s before it sends it, and returns the hash of the rest', async (_, own, rest) => {
  const { answer, arrived, signed } = await upload({ bytes: own, mimeType: 'image/any' });
  expect(arrived).toEqual(rest);
  const sha256 = await sha256Of(rest);
  // The API refuses a file that is not the signed one.
  expect(signed).toMatchObject({ sha256, bytes: String(rest.length) });
  // The address is on the API that you named, whatever its answer says.
  expect(answer).toEqual({ sha256, url: `https://example.com/base/v1/media/${sha256}` });
  // What has no metadata goes out as it is.
  expect((await upload({ bytes: rest, mimeType: 'image/any' })).arrived).toEqual(rest);
});

it('sends nothing whose metadata it cannot take out, whatever you call it', async () => {
  const heic = bytes([0, 0, 0, 24], 'ftypheic', 'home');
  const broken = [png(IHDR, IDAT), bytes('GIF89a'), bytes([0xff, 0xd8, 0xff]), bytes('RIFF1234WEBP'), bytes()];
  for (const own of [heic, ...broken]) {
    for (const mimeType of ['image/png', 'IMAGE/HEIC', 'application/octet-stream']) {
      await expect(upload({ bytes: own, mimeType })).rejects.toMatchObject({ code: 'InvalidArgument' });
    }
  }
});

it.each<[string, Uint8Array]>([
  ['PNG whose last chunk is longer than the file', png(IHDR, IDAT, bytes(big(5), 'IEND', [1, 2, 3, 4]))],
  ['PNG whose first bytes were changed on the way', bytes('\x89PNG\n\n\x1a\n', IHDR, IDAT, IEND)],
  ['JPEG without its first byte', bytes([0, 0xd8], FRAME, SCAN, [0xff, 0xd9])],
  ['JPEG that begins with another marker', bytes([0xff, 0xd0], FRAME, SCAN, [0xff, 0xd9])],
  ['JPEG with something between its segments', bytes([0xff, 0xd8], FRAME, [0, 0, 0, 2], SCAN, [0xff, 0xd9])],
  ['JPEG that ends inside the length of a segment', bytes([0xff, 0xd8], FRAME, [0xff, 0xe1, 0])],
  [
    'JPEG with a segment too short for its own length',
    bytes([0xff, 0xd8], FRAME, [0xff, 0xda, 0, 1], 'scan', [0xff, 0xd9]),
  ],
  ['JPEG that ends inside a scan', bytes([0xff, 0xd8], FRAME, SCAN)],
  ['GIF of a version that there is not', bytes('GIF88a', GIF_HEAD.slice(6), GIF_FRAME, ';')],
  ['GIF with a block of an unknown kind', bytes(GIF_HEAD, [0x22, 0xfe, 4], 'home', [0], GIF_FRAME, ';')],
  ['GIF that ends inside the head of a frame', bytes(GIF_HEAD, GIF_FRAME.slice(0, 9))],
  ['GIF that ends inside a comment', bytes(GIF_HEAD, GIF_FRAME, [0x21, 0xfe, 5], 'home')],
  ['GIF without an end', bytes(GIF_HEAD, GIF_FRAME)],
  ['sound in the same container as a WebP', bytes('RIFF', little(4), 'WAVE')],
  ['WebP in another container', bytes('RIFX', webp(PIXELS).slice(4))],
  ['WebP that is longer than it says', bytes(webp(description(0x10), PIXELS), 'home')],
  ['WebP that ends inside the head of a chunk', webp(PIXELS, bytes('VP8L'))],
  ['WebP with a chunk that is longer than the file', webp(PIXELS, bytes('VP8L', little(9), 'home'))],
  ['WebP with a frame shorter than its head', webp(webpChunk('ANMF', '15 bytes of head'.slice(1)))],
  ['WebP with a broken chunk in a frame', webp(frame(bytes('VP8L', little(9), 'home')))],
])('sends no %s', async (_, own) => {
  await expect(upload({ bytes: own, mimeType: 'image/any' })).rejects.toMatchObject({ code: 'InvalidArgument' });
});

it('sends a text as it is, and nothing as a text that is none', async () => {
  const text = Uint8Array.from(Buffer.from('\uFEFFDie erste Kröte\r\n\0🐸'));
  expect((await upload({ bytes: text, mimeType: 'text/plain' })).arrived).toEqual(text);
  // A photo with the wrong type would go out with all that it says about you.
  for (const own of [png(IHDR, pngChunk('eXIf', 'home'), IDAT, IEND), text.slice(0, -1), bytes('Kr\xf6te')]) {
    await expect(upload({ bytes: own, mimeType: 'text/plain' })).rejects.toMatchObject({ code: 'InvalidArgument' });
  }
});

it('refuses an answer that names another file, which a launch would carry forever', async () => {
  const file = { bytes: bytes('a text'), mimeType: 'text/plain' };
  const stored = 'ab'.repeat(32);
  const details = { sent: await sha256Of(file.bytes), stored };
  await expect(upload(file, stored)).rejects.toMatchObject({ code: 'BadResponse', details });
  await expect(upload(file, 'no hash')).rejects.toMatchObject({ code: 'BadResponse', details: { field: 'sha256' } });
});

it('can be stopped while the wallet asks its owner, and while the file is on its way', async () => {
  const file = { bytes: bytes('a text'), mimeType: 'text/plain' };
  const stop = new AbortController();
  const never = (): Promise<never> => {
    stop.abort(new Error('enough'));
    return new Promise(() => undefined);
  };
  const api = new ApiClient('https://example.com', { fetch: () => fetch('data:,') });
  const asking = { address: wallet.address, signMessages: never, signTransactions: never };
  await expect(uploadMedia({ api, deployment, wallet: asking, signal: stop.signal }, file)).rejects.toThrow('enough');

  const later = new AbortController();
  const slow = new ApiClient('https://example.com', {
    async fetch(_, init) {
      later.abort(new Error('too long'));
      init?.signal?.throwIfAborted();
      return Response.json({});
    },
  });
  const sending = uploadMedia({ api: slow, deployment, wallet, signal: later.signal }, file);
  await expect(sending).rejects.toThrow('too long');
});

it.each(['profile.png', 'profile.jpg', 'profile.webp', 'moving.png'])(
  'sends %s as the API stores it: with its colors and its movement, without what it says about you',
  async (name) => {
    const samples = new URL('../fixtures/pictures/', import.meta.url);
    const kind = name.slice(name.lastIndexOf('.') + 1);
    const mimeType = `image/${kind === 'jpg' ? 'jpeg' : kind}`;
    const { arrived } = await upload({ bytes: await readFile(new URL(name, samples)), mimeType });
    expect(Buffer.from(arrived).equals(await readFile(new URL(`stored/${name}`, samples)))).toBe(true);
  },
);
