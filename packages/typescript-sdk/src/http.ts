import { getBase64Decoder, getUtf8Encoder } from '@solana/kit';

/**
 * What `fetch` threw when the connection failed, by the name of the fault, such as `ECONNREFUSED`. Its own
 * message can hold the whole address.
 */
export function networkFault(error: unknown): string {
  const code = (error as { readonly cause?: { readonly code?: unknown } }).cause?.code;
  return typeof code === 'string' ? `the connection failed (${code})` : 'the connection failed';
}

/** Whether `fetch` can ask this address. */
export function isHttpAddress(address: string): boolean {
  return /^https?:\/\//i.test(address) && URL.canParse(address);
}

/**
 * Splits an address into one that `fetch` takes and the name and password that it can hold, which `fetch`
 * refuses there.
 */
export function withoutCredentials(address: string): {
  readonly url: URL;
  readonly headers: { readonly authorization?: string };
} {
  const url = new URL(address);
  const { username, password } = url;
  if (username === '' && password === '') return { url, headers: {} };
  url.username = '';
  url.password = '';
  const pair = getUtf8Encoder().encode(`${plain(username)}:${plain(password)}`);
  return { url, headers: { authorization: `Basic ${getBase64Decoder().decode(pair)}` } };
}

/** A name or a password as it was meant: `%40` is `@`, and a `%` that stands for itself stays. */
function plain(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (escaped) => {
    try {
      return decodeURIComponent(escaped);
    } catch {
      return escaped;
    }
  });
}

/** Reads a `Retry-After` header, which is a number of seconds or a date. */
export function retryAfterSeconds(headers: Headers): number | null {
  const text = headers.get('retry-after') ?? '';
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1_000));
}

/** How often you may still ask. */
export interface RateLimit {
  /** How many requests the limit allows in all. */
  readonly limit: number;
  /** How many of them are left. */
  readonly remaining: number;
  /** How many seconds it takes until the count begins again. */
  readonly resetSeconds: number;
}

/** Reads the `X-RateLimit-…` headers, or `null` if one of them is missing. */
export function rateLimitOf(headers: Headers): RateLimit | null {
  const [limit, remaining, resetSeconds] = ['limit', 'remaining', 'reset'].map((name) => {
    const text = headers.get(`x-ratelimit-${name}`) ?? '';
    return /^\d+$/.test(text) ? Number(text) : undefined;
  });
  if (limit === undefined || remaining === undefined || resetSeconds === undefined) return null;
  return { limit, remaining, resetSeconds };
}
