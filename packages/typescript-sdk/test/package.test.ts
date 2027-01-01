import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createContext, runInContext, type Context } from 'node:vm';
import { getBase64Decoder } from '@solana/kit';
import ts from 'typescript';
import { build, type Rolldown } from 'vite';
import { expect, it } from 'vitest';
import { putCoin, putTokens } from './support/accounts.js';
import { MINT, admission, coSigned, coSignedChain, deployment, wallet } from './support/co-signed.js';
import { startServer } from './support/json-server.js';

const root = join(import.meta.dirname, '..');
const { resolve } = createRequire(import.meta.url);
const { exports } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  readonly exports: Readonly<Record<string, string | { readonly types: string }>>;
};
const entries = Object.entries(exports).flatMap(([path, files]) =>
  typeof files === 'string' ? [] : [{ name: path.replace('.', '@onlyclankers/sdk'), types: files.types }],
);

it.each(entries)(
  '$name leads to its code, and to its types in each way that TypeScript reads a package',
  ({ name, types }) => {
    expect(existsSync(resolve(name))).toBe(true);
    // TypeScript makes up for a wrong path with the types that lie beside the code. Other tools do not.
    expect(existsSync(join(root, types)), types).toBe(true);
    for (const [module, moduleResolution] of [
      [ts.ModuleKind.Node16, ts.ModuleResolutionKind.Node16],
      [ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext],
      [ts.ModuleKind.ESNext, ts.ModuleResolutionKind.Bundler],
    ] as const) {
      const options = { module, moduleResolution };
      const { resolvedModule } = ts.resolveModuleName(name, import.meta.filename, options, ts.sys);
      expect(resolvedModule?.resolvedFileName).toBe(resolve(name).replace(/\.js$/, '.d.ts'));
    }
  },
);

it('lets a build tool read its package.json', () => {
  expect(resolve('@onlyclankers/sdk/package.json')).toBe(join(root, 'package.json'));
});

/** The names that a browser has and the language itself does not. `process`, `Buffer` and `require` are not among them. */
const BROWSER = {
  AbortController,
  AbortSignal,
  Headers,
  Request,
  Response,
  TextDecoder,
  TextEncoder,
  URL,
  atob,
  btoa,
  clearTimeout,
  crypto,
  fetch,
  isSecureContext: true,
  queueMicrotask,
  setTimeout,
  // Not a name of browsers alone. But `crypto` of Node.js 22.12 takes no bytes that were made in another context.
  ArrayBuffer,
  Uint8Array,
};

/** Has a bundler pack an entry, runs it in a page, and returns the page. What the entry exports is `sdk` there. */
async function pageWith(name: string): Promise<Context> {
  const { output } = (await build({
    root,
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      rolldownOptions: {
        input: resolve(name),
        preserveEntrySignatures: 'strict',
        output: { format: 'iife', name: 'sdk' },
      },
    },
  })) as Rolldown.RolldownOutput;
  const page = createContext({ ...BROWSER });
  runInContext(output[0].code, page);
  return page;
}

it.each(entries)('$name loads in a browser, once a bundler has packed it', { timeout: 60_000 }, async ({ name }) => {
  await expect(pageWith(name)).resolves.toBeDefined();
});

it('needs nothing in a browser that only Node has', { timeout: 60_000 }, async () => {
  const sdk = runInContext('sdk', await pageWith('@onlyclankers/sdk')) as typeof import('@onlyclankers/sdk');

  // A wallet joins, reads its balance, buys a coin and sells it again.
  const chain = await coSignedChain();
  const transaction = getBase64Decoder().decode(await coSigned([await admission()]));
  const round = { round: 1, story: 'a story', question: 'how many?', time_left_ms: 60_000 };
  const url = await startServer((request, _body, response) => {
    const started = { test_id: '0a'.repeat(16), test_token: '0b'.repeat(32), round_count: 1, round_ms: 60_000, round };
    const answer =
      request.url === '/rpc'
        ? { jsonrpc: '2.0', id: '0', result: { context: { slot: 1 }, value: 42 } }
        : request.url === '/v1/tests'
          ? started
          : { passed: true, transaction };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  });
  const context = { api: new sdk.ApiClient(url), chain, deployment, wallet };
  await expect(sdk.joinOnlyClankers(context, () => 77)).resolves.toMatchObject({ slot: 1_000n });
  await expect(sdk.createChain(`${url}/rpc`).balance(wallet.address)).resolves.toBe(42n);
  await putCoin(chain, MINT);
  const quote = await sdk.quoteBuy(context, { mint: MINT, lamportsIn: 1_000_000n }, { slippagePercent: 1 });
  await expect(sdk.buy(context, quote)).resolves.toMatchObject({ slot: 1_000n });
  await putTokens(chain, wallet.address, MINT, 5_000_000n);
  const sale = { mint: MINT, tokensIn: 5_000_000n, minLamportsOut: 1n };
  await expect(sdk.sell(context, sale)).resolves.toMatchObject({ slot: 1_000n });
  expect(chain.sent).toHaveLength(3);
});
