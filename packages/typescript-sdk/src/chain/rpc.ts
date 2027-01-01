import {
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  createDefaultRpcTransport,
  createSolanaRpcFromTransport,
  getSolanaErrorFromJsonRpcError,
  isSolanaError,
  type Rpc,
  type RpcTransport,
  type SolanaRpcApi,
} from '@solana/kit';
import { NoAnswerError, RpcError, SdkError } from '../errors.js';
import { isHttpAddress, networkFault, retryAfterSeconds, withoutCredentials } from '../http.js';

/** Less than a third of what a read gets in all, so that one request that hangs leaves time for others. */
const RPC_TIMEOUT_MS = 8_000;

/** The RPC client that `createChain` makes from a URL. */
export function createRpc(url: string): Rpc<SolanaRpcApi> {
  return createSolanaRpcFromTransport(createTransport(url));
}

/**
 * Kit's transport with a timeout. A failure of the RPC or the network becomes a `NoAnswerError` or an
 * `RpcError`. Your own abort and kit's own errors pass unchanged.
 */
function createTransport(url: string): RpcTransport {
  if (!isHttpAddress(url)) throw new SdkError('ConfigError', 'the address of the RPC must be an http or https URL');
  // An RPC's address often has the user's key in its path or query, so errors name the host only.
  const {
    url: { host, href },
    headers,
  } = withoutCredentials(url);
  const send = createDefaultRpcTransport({ url: href, headers });
  return async <T>(request: Parameters<RpcTransport>[0]): Promise<T> => {
    const method = methodOf(request.payload);
    const timeout = AbortSignal.timeout(RPC_TIMEOUT_MS);
    const signal = request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout]);
    let answer: T;
    try {
      answer = await send<T>({ ...request, signal });
    } catch (error) {
      if (request.signal?.aborted === true) throw error;
      if (timeout.aborted) {
        const seconds = RPC_TIMEOUT_MS / 1_000;
        throw new NoAnswerError(`${method}: no answer from ${host} within ${seconds} seconds`, null, { cause: error });
      }
      throw namedRpcError(error, `${method} at ${host}`);
    }
    const refusal = jsonRpcRefusalOf(answer);
    if (refusal === undefined) return answer;
    throw new RpcError(refusal.code, `${method}: ${refusal.message} (${refusal.code})`, { cause: kitErrorOf(answer) });
  };
}

/** Gives kit's errors, and those of `fetch`, the names of this SDK. Other errors stay what they are. */
export function namedRpcError(error: unknown, request: string): unknown {
  if (isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) {
    const { statusCode, headers } = error.context;
    // 408 comes from whoever has waited too long for the request.
    return statusCode === 408 || statusCode === 429 || statusCode >= 500
      ? new NoAnswerError(`${request}: the RPC is busy (${statusCode})`, retryAfterSeconds(headers), { cause: error })
      : new RpcError(statusCode, `${request}: the RPC refused the request (${statusCode})`, { cause: error });
  }
  if (isSolanaError(error)) {
    // The numbers of JSON-RPC errors are negative, kit's own are not.
    const { __code: code } = error.context;
    return code < 0 ? new RpcError(code, `${request}: ${error.message} (${code})`, { cause: error }) : error;
  }
  // `fetch` throws a TypeError if the connection fails. It can name the whole address, so it is no cause here.
  if (error instanceof TypeError) return new NoAnswerError(`${request}: ${networkFault(error)}`);
  let reason: string;
  // A cut answer is a SyntaxError.
  if (error instanceof SyntaxError) reason = 'no answer that can be read';
  else if (error instanceof Error && error.name === 'TimeoutError') reason = 'no answer in time';
  else return error;
  return new NoAnswerError(`${request}: ${reason}`, null, { cause: error });
}

/** The error in an answer that arrived. */
function jsonRpcRefusalOf(answer: unknown): { readonly code: number; readonly message: string } | undefined {
  const { error } = (answer ?? {}) as {
    readonly error?: { readonly code?: unknown; readonly message?: unknown } | null;
  };
  const { code, message } = error ?? {};
  // Kit parses the integers of an answer as `bigint`.
  if ((typeof code !== 'number' && typeof code !== 'bigint') || typeof message !== 'string') return undefined;
  return { code: Number(code), message };
}

/** Kit's own error for the answer, which can hold more, such as why a transaction was refused. */
function kitErrorOf(answer: unknown): unknown {
  try {
    return getSolanaErrorFromJsonRpcError((answer as { readonly error: unknown }).error);
  } catch {
    // Kit throws a bare TypeError for the numbers that it does not know.
    return undefined;
  }
}

function methodOf(payload: unknown): string {
  return String((payload as { readonly method?: unknown }).method);
}
