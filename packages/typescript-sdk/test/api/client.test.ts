import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import { inspect } from 'node:util';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ApiClient, ApiError } from '@onlyclankers/sdk';
import { startServer } from '../support/json-server.js';
import { fakeTimers } from '../support/timers.js';

const JSON_TYPE = { 'content-type': 'application/json; charset=utf-8' };

async function clientFor(answer: (response: ServerResponse) => void): Promise<{ api: ApiClient; seen: string[] }> {
  const seen: string[] = [];
  const url = await startServer((request, body, response) => {
    seen.push(`${request.method} ${request.url} ${body}`.trimEnd());
    answer(response);
  });
  return { api: new ApiClient(`${url}/base/`), seen };
}

describe('requests', () => {
  it('sends a query without what is undefined, and a body as JSON', async () => {
    const { api, seen } = await clientFor((response) => response.writeHead(200, JSON_TYPE).end('{"a":1}'));
    expect(await api.get('/v1/x', { a: 1, b: undefined, c: '', d: false })).toEqual({
      status: 200,
      body: { a: 1 },
      rateLimit: null,
    });
    await api.post('/v1/x', { mint: 'ü' });
    expect(seen).toEqual(['GET /base/v1/x?a=1&c=&d=false', 'POST /base/v1/x {"mint":"ü"}']);
  });

  it('puts what a path names into it, a list behind one name, and the fields of an object on their own', async () => {
    const { api, seen } = await clientFor((response) => response.writeHead(200, JSON_TYPE).end('{}'));
    await api.get('/v1/x/{word}/y', {
      word: 'a b/ü?',
      mints: ['M1', 'M2'],
      min_lamports: 5n,
      filters: { min_holders: 3, max_holders: undefined },
    });
    await api.post('/v1/x/{id}/{word}', { id: 7, word: 'b', text: 'hi' });
    expect(seen).toEqual([
      'GET /base/v1/x/a%20b%2F%C3%BC%3F/y?mints=M1%2CM2&min_lamports=5&min_holders=3',
      'POST /base/v1/x/7/b {"text":"hi"}',
    ]);
  });

  it('refuses a call without a value that its path needs, or with one that leads to another call', async () => {
    const { api, seen } = await clientFor((response) => response.writeHead(204).end());
    for (const id of [undefined, '', null, {}, '.', '..']) {
      const refused = { code: 'InvalidArgument', details: { name: 'id' } };
      await expect(api.get('/v1/x/{id}/y', { id })).rejects.toMatchObject(refused);
      await expect(api.post('/v1/x/{id}/y', { id })).rejects.toMatchObject(refused);
    }
    expect(seen).toEqual([]);
    await api.get('/v1/x/{id}/y', { id: '...' });
    expect(seen).toEqual(['GET /base/v1/x/.../y']);
  });

  it('refuses a query that the API would read as something else', async () => {
    const { api, seen } = await clientFor((response) => response.writeHead(204).end());
    for (const query of [
      { mint: null },
      { mint: [] },
      { mint: ['M', undefined] },
      { filters: { mint: { is: 'M' } } },
    ]) {
      const refused = { code: 'InvalidArgument', details: { name: 'mint' } };
      await expect(api.get('/v1/x', query)).rejects.toMatchObject(refused);
    }
    expect(seen).toEqual([]);
  });

  it('refuses a body that JSON has no form for, such as an amount as a `bigint`', async () => {
    const { api, seen } = await clientFor((response) => response.writeHead(204).end());
    const refused = { code: 'InvalidArgument', cause: { name: 'TypeError' } };
    await expect(api.post('/v1/x', { lamports: 5n })).rejects.toMatchObject(refused);
    expect(seen).toEqual([]);
  });

  it('says how often you may still ask', async () => {
    const limits = { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '12' };
    for (const [headers, rateLimit] of [
      [limits, { limit: 60, remaining: 0, resetSeconds: 12 }],
      [{ ...limits, 'x-ratelimit-limit': 'many' }, null],
      [{ ...limits, 'x-ratelimit-remaining': 'many' }, null],
      [{ ...limits, 'x-ratelimit-reset': 'later' }, null],
      [{ 'x-ratelimit-limit': '60' }, null],
    ] as const) {
      const { api } = await clientFor((response) => response.writeHead(200, { ...JSON_TYPE, ...headers }).end('{}'));
      expect(await api.get('/v1/x')).toEqual({ status: 200, body: {}, rateLimit });
    }
  });

  it('returns null for an answer without a body', async () => {
    const { api } = await clientFor((response) => response.writeHead(204).end());
    expect(await api.post('/v1/x', {})).toEqual({ status: 204, body: null, rateLimit: null });
  });

  it("works with a browser's fetch, which must not be called as a method", async () => {
    function browserFetch(this: unknown): Promise<Response> {
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
      return Promise.resolve(Response.json({ a: 1 }));
    }
    const api = new ApiClient('https://example.com', { fetch: browserFetch });
    expect(await api.get('/v1/x')).toMatchObject({ status: 200, body: { a: 1 } });
  });

  it('accepts only an http or https address, and none that a path cannot be added to', () => {
    for (const url of [
      'ftp://example.com',
      'ftp://example.com/https://a.example',
      'example.com',
      'https://',
      'https://a.example/?key=1',
      'https://a.example/#c',
    ]) {
      expect(() => new ApiClient(url)).toThrow(expect.objectContaining({ code: 'ConfigError' }) as Error);
    }
  });

  it('refuses a path with a query of its own, which would be dropped', async () => {
    const { api, seen } = await clientFor((response) => response.writeHead(204).end());
    for (const path of ['/v1/x?a=1', 'v1/x', '/v1/x#y']) {
      await expect(api.get(path)).rejects.toMatchObject({ code: 'InvalidArgument' });
    }
    expect(seen).toEqual([]);
  });

  it('sends a name and a password that stand in the address, and shows nothing of the address in an error but its host', async () => {
    let authorization: string | undefined;
    const url = await startServer((request, _body, response) => {
      authorization = request.headers.authorization;
      response.destroy();
    });
    const address = `${url.replace('//', '//me:secret@')}/my-key`;
    const pair = Buffer.from('me:secret').toString('base64');
    // Deno's `fetch` writes the whole address into its error.
    const talkative = (to: unknown) => Promise.reject(new TypeError(`error sending request for url (${String(to)})`));
    for (const api of [new ApiClient(address), new ApiClient(address, { fetch: talkative })]) {
      const failure: unknown = await api.get('/v1/x').catch((error: unknown) => error);
      // The error with everything it was made from, as a log prints it.
      const logged = inspect(failure, { depth: 10 });
      expect(logged).toMatch(/GET 127\.0\.0\.1:\d+\/v1\/x: the connection failed( \([A-Z_]+\))?\n/);
      for (const secret of ['secret', pair, 'my-key']) expect(logged).not.toContain(secret);
    }
    expect(authorization).toBe(`Basic ${pair}`);
  });
});

describe('failures', () => {
  it("throws the API's own error", async () => {
    const { api } = await clientFor((response) =>
      response
        .writeHead(429, { ...JSON_TYPE, 'retry-after': '7' })
        .end('{"error":{"code":"RateLimited","message":"slow down","details":{"limit":3}}}'),
    );
    const failure: unknown = await api.get('/v1/x').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({
      code: 'RateLimited',
      message: 'slow down',
      status: 429,
      retryAfterSeconds: 7,
      details: { limit: 3 },
    });
  });

  it('throws an error whose details are none without them', async () => {
    for (const details of ['null', '"text"', '[1]']) {
      const { api } = await clientFor((response) =>
        response.writeHead(400, JSON_TYPE).end(`{"error":{"code":"BadRequest","message":"no","details":${details}}}`),
      );
      const failure: unknown = await api.get('/v1/x').catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: 'BadRequest', status: 400 });
      expect((failure as ApiError).details).toEqual({});
    }
  });

  it.each<[string, (response: ServerResponse) => void]>([
    ['has waited too long for the request', (response) => response.writeHead(408, { connection: 'close' }).end()],
    ['is down', (response) => response.writeHead(502, { 'content-type': 'text/html' }).end('<html>')],
    ['breaks down', (response) => response.writeHead(500, { 'content-type': 'text/html' }).end('<html>')],
    ['drops the connection', (response) => response.destroy()],
    [
      'breaks off',
      (response) => {
        response.writeHead(200, { ...JSON_TYPE, 'content-length': '99' }).write('{"a":');
        setTimeout(() => response.destroy(), 10);
      },
    ],
  ])('says that there was no answer if the API %s, and does not show the query', async (_, answer) => {
    const { api } = await clientFor(answer);
    const failure: unknown = await api.get('/v1/x', { q: 'private words' }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'NoAnswer' });
    expect((failure as Error).message).not.toContain('private');
  });

  it('says how long to wait if a gateway in front of the API wants fewer calls', async () => {
    fakeTimers();
    vi.setSystemTime(new Date('2026-12-29T12:00:00.250Z'));
    for (const [text, seconds] of [
      ['12', 12],
      ['Tue, 29 Dec 2026 12:01:30 GMT', 90],
      ['Tue, 29 Dec 2026 11:59:00 GMT', 0],
      ['5 apples', null],
      ['', null],
    ] as const) {
      const { api } = await clientFor((response) =>
        response.writeHead(429, { 'content-type': 'text/html', 'retry-after': text }).end('<html>'),
      );
      const refusal = { code: 'NoAnswer', retryAfterSeconds: seconds };
      await expect(api.get('/v1/x'), text).rejects.toMatchObject(refusal);
    }
  });

  it.each<[string, (response: ServerResponse) => void]>([
    ['a page', (response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<html>')],
    ['a redirect', (response) => response.writeHead(302, { location: 'https://example.com' }).end()],
    ['JSON that does not say it is', (response) => response.writeHead(200, { 'content-type': 'text/plain' }).end('{}')],
    ['an error without a code', (response) => response.writeHead(404, JSON_TYPE).end('{"other":1}')],
    ['an error with only a message', (response) => response.writeHead(404, JSON_TYPE).end('{"error":{"message":"X"}}')],
    ['an error without a message', (response) => response.writeHead(404, JSON_TYPE).end('{"error":{"code":"X"}}')],
    ['JSON that ends too early', (response) => response.writeHead(200, JSON_TYPE).end('{"a":')],
  ])('refuses %s', async (_, answer) => {
    const { api } = await clientFor(answer);
    await expect(api.get('/v1/x')).rejects.toMatchObject({ code: 'BadResponse' });
  });

  it('names the status of an answer that is not the one of the API', async () => {
    const { api } = await clientFor((response) => response.writeHead(403, { 'content-type': 'text/html' }).end('no'));
    await expect(api.get('/v1/x')).rejects.toMatchObject({ code: 'BadResponse', details: { status: 403 } });
  });

  it('gives up when the time is over, or when the caller does', async () => {
    let asked = 0;
    const url = await startServer(() => void asked++);
    const api = new ApiClient(url);
    const late = { code: 'NoAnswer', message: expect.stringMatching(/: no answer within 1 seconds$/) as string };
    await expect(new ApiClient(url, { timeoutMs: 50 }).get('/v1/x')).rejects.toMatchObject(late);
    await expect(api.get('/v1/x', {}, { timeoutMs: 50 })).rejects.toMatchObject(late);
    // A signal that never fires takes nothing from the time limit.
    const stop = new AbortController();
    await expect(api.get('/v1/x', {}, { timeoutMs: 50, signal: stop.signal })).rejects.toMatchObject(late);

    const stopped = expect(api.get('/v1/x', {}, { signal: stop.signal })).rejects.toThrow('enough');
    await vi.waitFor(() => expect(asked).toBe(4));
    stop.abort(new Error('enough'));
    await stopped;
    await expect(api.get('/v1/x', {}, { signal: stop.signal })).rejects.toThrow('enough');
    expect(asked).toBe(4);
  });

  it('gives an upload five minutes more than it needs at 25 kB a second, unless you say otherwise', async () => {
    const after = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => after(ms / 10_000));
    onTestFinished(() => timeout.mockRestore());
    const url = await startServer(() => undefined);
    const api = new ApiClient(url);
    const file = { bytes: new Uint8Array(5_000_000), mimeType: 'image/png' };
    const stop = new AbortController();
    await expect(api.get('/v1/x')).rejects.toThrow('no answer within 30 seconds');
    await expect(api.upload('/v1/x', file)).rejects.toThrow('no answer within 500 seconds');
    await expect(api.upload('/v1/x', file, {}, { timeoutMs: 90_000 })).rejects.toThrow('no answer within 90 seconds');

    const stopped = expect(api.upload('/v1/x', file, {}, { signal: stop.signal })).rejects.toThrow('enough');
    stop.abort(new Error('enough'));
    await stopped;
  });
});

describe('what goes out', () => {
  it('says that a body is JSON, and asks for JSON', async () => {
    let headers: IncomingHttpHeaders = {};
    const url = await startServer((request, _body, response) => {
      headers = request.headers;
      response.writeHead(204).end();
    });
    await new ApiClient(url).post('/v1/x', {});
    expect(headers).toMatchObject({ 'content-type': 'application/json', accept: 'application/json' });
  });

  it('names the type of an uploaded file, whatever other headers say', async () => {
    let headers: IncomingHttpHeaders = {};
    const url = await startServer((request, _body, response) => {
      headers = request.headers;
      response.writeHead(204).end();
    });
    const file = { bytes: Uint8Array.of(1), mimeType: 'image/png' };
    await new ApiClient(url).upload('/v1/x', file, { 'Content-Type': 'text/html', 'x-message': 'm' });
    expect(headers).toMatchObject({ 'content-type': 'image/png', 'x-message': 'm' });
  });

  it('follows no redirect', async () => {
    const { api, seen } = await clientFor((response) => response.writeHead(302, { location: '/base/v1/y' }).end());
    await expect(api.post('/v1/x', {})).rejects.toMatchObject({ code: 'BadResponse' });
    expect(seen).toEqual(['POST /base/v1/x {}']);
  });
});
