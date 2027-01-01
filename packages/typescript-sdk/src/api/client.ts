import { ApiError, NoAnswerError, SdkError, type ErrorFacts } from '../errors.js';
import type { GetCalls, PostCalls } from '../generated/api.js';
import {
  isHttpAddress,
  networkFault,
  rateLimitOf,
  retryAfterSeconds,
  withoutCredentials,
  type RateLimit,
} from '../http.js';

const TIMEOUT_MS = 30_000;
/** The slowest connection that an upload waits for, and how long the API may need once it has the file. */
const UPLOAD_BYTES_PER_MS = 25;
const UPLOAD_PROCESSING_MS = 300_000;

/** What the API answered. */
export interface ApiResponse<Body = unknown> {
  readonly status: number;
  /** The decoded JSON. Its type is what the API's description says; nobody checks it here. */
  readonly body: Body;
  /** The limit that you are closest to. `null` if the answer does not name one. */
  readonly rateLimit: RateLimit | null;
}

/** What a call takes: the `{names}` in its path, and all else that goes into its query or its body. */
export type ApiInputs = object;

/** The calls that `openapi.json` describes are typed. Any other path takes any inputs and answers `unknown`. */
type InputsOf<Calls, Path> = Path extends keyof Calls ? InputsIn<Calls[Path]> : ApiInputs;
type InputsIn<Call> = Call extends { readonly inputs: infer Inputs } ? Inputs : never;
type AnswerOf<Calls, Path> = Path extends keyof Calls ? AnswerIn<Calls[Path]> : unknown;
type AnswerIn<Call> = Call extends { readonly answer: infer Answer } ? Answer : never;
/** The inputs may be left out if the call needs none. */
type CallArguments<Inputs> =
  Record<never, never> extends Inputs
    ? [inputs?: Inputs, options?: RequestOptions]
    : [inputs: Inputs, options?: RequestOptions];

/** A file to upload. `mimeType` is `image/png`, `image/jpeg`, `image/gif`, `image/webp` or `text/plain`. */
export interface UploadedFile {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

/** How long one request may take, and what can stop it. */
export interface RequestOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

/**
 * A client for the HTTP API. It throws `ApiError` for an error that the API itself answered,
 * `NoAnswerError` if the API did not answer or a gateway answered for it, and `BadResponse` for anything
 * else. It follows no redirects and repeats nothing.
 *
 * A transaction that `/v1/trades/build` returns goes unchecked. Do not sign it without a check of your own:
 * `buy` and `sell` build the same trade without asking a server.
 */
export class ApiClient {
  readonly #url: URL;
  readonly #headers: { readonly authorization?: string };
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  /** `url` is the address that all paths are added to, such as `DEPLOYMENTS.mainnet.apiUrl`. */
  constructor(
    url: string,
    options: { readonly timeoutMs?: number | undefined; readonly fetch?: typeof fetch | undefined } = {},
  ) {
    if (!isHttpAddress(url) || /[?#]/.test(url)) {
      throw new SdkError('ConfigError', 'the API address must be an http or https URL without `?` and `#`');
    }
    const { url: address, headers } = withoutCredentials(url);
    this.#url = address;
    this.#headers = headers;
    this.#timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.#fetch = options.fetch ?? fetch;
  }

  /** The whole address of a path. */
  address(path: string): string {
    const url = new URL(this.#url);
    url.pathname = `${url.pathname.replace(/\/$/, '')}${path}`;
    return url.href;
  }

  /**
   * Reads JSON. `path` is written as in `openapi.json`: `get('/v1/coins/{mint}/trades', { mint, side: 'buy' })`.
   * Load a file, such as `/v1/media/{sha256}`, with `fetch` instead.
   */
  async get<Path extends keyof GetCalls | (string & {})>(
    path: Path,
    ...[inputs, options]: CallArguments<InputsOf<GetCalls, Path>>
  ): Promise<ApiResponse<AnswerOf<GetCalls, Path>>> {
    const { filled, others } = fillPath(path, inputs);
    return this.#request('GET', filled, { search: queryOf(others), ...options });
  }

  /** Sends JSON and reads JSON. `path` is written as in `openapi.json`, and `inputs` holds its `{names}` too. */
  async post<Path extends keyof PostCalls | (string & {})>(
    path: Path,
    ...[inputs, options]: CallArguments<InputsOf<PostCalls, Path>>
  ): Promise<ApiResponse<AnswerOf<PostCalls, Path>>> {
    const { filled, others } = fillPath(path, inputs);
    return this.#request('POST', filled, {
      body: jsonOf(path, others),
      headers: { 'content-type': 'application/json' },
      ...options,
    });
  }

  /** Sends a file as it is. The timeout grows with its size. */
  upload(
    path: string,
    { bytes, mimeType }: UploadedFile,
    headers?: Readonly<Record<string, string>>,
    options?: RequestOptions,
  ): Promise<ApiResponse> {
    return this.#request('POST', path, {
      body: bytes.slice(),
      headers: joined(headers, { 'content-type': mimeType }),
      signal: options?.signal,
      timeoutMs: options?.timeoutMs ?? UPLOAD_PROCESSING_MS + bytes.length / UPLOAD_BYTES_PER_MS,
    });
  }

  async #request<Body>(method: 'GET' | 'POST', path: string, request: ApiRequest): Promise<ApiResponse<Body>> {
    if (!path.startsWith('/') || /[?#]/.test(path)) {
      throw new SdkError('InvalidArgument', `a path starts with "/" and has no \`?\` or \`#\`, unlike "${path}"`);
    }
    const { body = null, headers, search = '', signal, timeoutMs = this.#timeoutMs } = request;
    const url = new URL(this.address(path));
    url.search = search;
    // The address can hold a key in its path or its query. Errors name the host and the route, nothing else.
    const where = `${method} ${url.host}${path}`;

    // A browser's `fetch` refuses to be called as a method of another object.
    const send = this.#fetch;
    const timeout = AbortSignal.timeout(Math.ceil(timeoutMs));
    let response: Response;
    let text: string;
    try {
      response = await send(url, {
        method,
        body,
        headers: joined({ accept: 'application/json' }, this.#headers, headers),
        redirect: 'manual',
        signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
      });
      text = await response.text();
    } catch (error) {
      signal?.throwIfAborted();
      // Without a cause: the error of `fetch` can name the whole address.
      const reason = timeout.aborted ? `no answer within ${Math.ceil(timeoutMs / 1_000)} seconds` : networkFault(error);
      throw new NoAnswerError(`${where}: ${reason}`);
    }

    const retryAfter = retryAfterSeconds(response.headers);
    const answer = response.headers.get('content-type')?.startsWith('application/json') ? parseJson(text) : undefined;
    if (response.ok && (answer !== undefined || text === '')) {
      return { status: response.status, body: (answer ?? null) as Body, rateLimit: rateLimitOf(response.headers) };
    }
    if (isApiFault(answer)) {
      const { code, message, details } = answer.error;
      throw new ApiError(response.status, code, message, isRecord(details) ? details : {}, retryAfter);
    }
    // A gateway in front of the API answers with a page of its own when the API is down or you ask too often. And
    // 408 comes without a body, from whoever has waited too long for the request.
    if (response.status >= 500 || response.status === 429 || response.status === 408) {
      throw new NoAnswerError(`${where}: a gateway answered for the API (${response.status})`, retryAfter);
    }
    throw new SdkError('BadResponse', `${where} answered ${response.status} with something other than the API's JSON`, {
      status: response.status,
    });
  }
}

/** A later header replaces an earlier one, also if its name has other capitals. `fetch` would send both. */
function joined(...lists: readonly (HeadersInit | undefined)[]): Headers {
  const headers = new Headers();
  for (const list of lists) new Headers(list).forEach((value, name) => headers.set(name, value));
  return headers;
}

/** Puts the inputs that the path names into it, and returns the others. */
function fillPath(path: string, inputs?: object): { readonly filled: string; readonly others: object } {
  const others: Record<string, unknown> = { ...inputs };
  const filled = path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = others[name];
    delete others[name];
    // An address drops `.` and `..` from its path, so they would lead to another call.
    if ((typeof value !== 'string' && typeof value !== 'number') || ['', '.', '..'].includes(String(value))) {
      throw new SdkError('InvalidArgument', `${path} needs \`${name}\`, not "${String(value)}"`, { name });
    }
    return encodeURIComponent(value);
  });
  return { filled, others };
}

/** What a query has a form for. */
const QUERY_TYPES: readonly string[] = ['string', 'number', 'bigint', 'boolean'];

/** The inputs of a GET as a query. A list goes behind one name with commas, and the fields of an object on their own. */
function queryOf(inputs: object): string {
  const search = new URLSearchParams();
  const add = (name: string, value: unknown): void => {
    if (value === undefined) return;
    const values: readonly unknown[] = Array.isArray(value) ? value : [value];
    // The API would read the word "null", and an empty list as one empty name.
    if (values.length === 0 || !values.every((one) => QUERY_TYPES.includes(typeof one))) {
      const reason = `\`${name}\` must be a text, a number, true, false or a list of these. Leave it out if you have none`;
      throw new SdkError('InvalidArgument', reason, { name });
    }
    search.set(name, values.join(','));
  };
  for (const [name, value] of Object.entries(inputs)) {
    if (isRecord(value)) for (const [field, one] of Object.entries(value)) add(field, one);
    else add(name, value);
  }
  return search.toString();
}

function jsonOf(path: string, inputs: object): string {
  try {
    return JSON.stringify(inputs);
  } catch (cause) {
    const reason = `the inputs of ${path} are not plain JSON. An amount goes in as text, such as String(lamports)`;
    throw new SdkError('InvalidArgument', reason, {}, { cause });
  }
}

interface ApiRequest extends RequestOptions {
  readonly body?: string | Uint8Array<ArrayBuffer>;
  readonly headers?: HeadersInit;
  readonly search?: string;
}

interface ApiFault {
  readonly error: { readonly code: string; readonly message: string; readonly details?: unknown };
}

const isRecord = (value: unknown): value is ErrorFacts =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isApiFault(body: unknown): body is ApiFault {
  const { code, message } = ((body as Partial<ApiFault> | null | undefined)?.error ?? {}) as Partial<ApiFault['error']>;
  return typeof code === 'string' && typeof message === 'string';
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
