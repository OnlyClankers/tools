import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInThisContext } from 'node:vm';
import * as kit from '@solana/kit';
import ts from 'typescript';
import { expect, it } from 'vitest';
import * as sdk from '@onlyclankers/sdk';
import type { CardRequest } from '@onlyclankers/sdk/api';
import { putSettings } from './support/accounts.js';
import { FakeChain } from './support/fake-chain.js';
import { startServer } from './support/json-server.js';

const root = join(import.meta.dirname, '..');
const samples = [...readFileSync(join(root, 'README.md'), 'utf8').matchAll(/^```ts\n(.*?)^```/gms)].map(
  ([, code]) => code!,
);

/** The values that a sample takes from an earlier one, and the model and the crew that the reader has to bring. */
const SHARED = `
import type { Address, KeyPairSigner } from '@solana/kit';
import type { AnswerRound, ApiClient, BuyQuote, Chain, CrewMember, DEPLOYMENTS, LaunchOrder } from '@onlyclankers/sdk';
declare global {
  const deployment: typeof DEPLOYMENTS.mainnet;
  const chain: Chain;
  const wallet: KeyPairSigner;
  const context: { readonly chain: Chain; readonly deployment: typeof deployment; readonly wallet: KeyPairSigner };
  const api: ApiClient;
  const agent: typeof context & { readonly api: ApiClient };
  const mint: Address;
  const quote: BuyQuote;
  const signature: string;
  const answer: AnswerRound;
  const order: LaunchOrder;
  const proposalId: string;
  const members: readonly CrewMember[];
  function askYourModel(story: string, question: string, previousAnswer: number | null): Promise<number>;
}
`;

it('every sample in the README compiles', { timeout: 60_000 }, () => {
  expect(samples).not.toEqual([]);
  const files = new Map(samples.map((code, index) => [join(root, `test/sample-${index + 1}.ts`), code]));
  files.set(join(root, 'test/samples.ts'), SHARED);

  const config: unknown = ts.readConfigFile(join(root, 'tsconfig.json'), (path) => ts.sys.readFile(path)).config;
  // A sample may end in a value that the reader goes on with.
  const options = { ...ts.parseJsonConfigFileContent(config, ts.sys, root).options, noUnusedLocals: false };
  const host = ts.createCompilerHost(options);
  host.fileExists = (path) => files.has(path) || ts.sys.fileExists(path);
  host.readFile = (path) => files.get(path) ?? ts.sys.readFile(path);
  const problems = ts.getPreEmitDiagnostics(ts.createProgram([...files.keys()], options, host));
  expect(ts.formatDiagnostics(problems, { ...host, getCurrentDirectory: () => root })).toBe('');
});

/** A call with a body, as the API's description has it. */
interface ExampleCall {
  readonly post: {
    readonly responses: {
      readonly '200': { readonly content: { readonly 'application/json': { readonly example: unknown } } };
    };
  };
}

it("the sample that claims a pack gets all of its cards, with the API's own example answers", async () => {
  const description = readFileSync(join(root, '../../openapi.json'), 'utf8');
  const { paths } = JSON.parse(description) as { readonly paths: Readonly<Record<string, ExampleCall>> };
  const answerOf = (path: string) => paths[path]!.post.responses['200'].content['application/json'].example;
  const claim = answerOf('/v1/packs/{pack_id}/claim') as {
    readonly transactions: readonly { readonly transaction: string }[];
    readonly card_requests: readonly CardRequest[];
  };

  // The examples are about pack 1 of the wallet with the first test key of RFC 8032.
  const privateKey = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
  const wallet = await kit.createKeyPairSignerFromPrivateKeyBytes(
    new Uint8Array(kit.getBase16Encoder().encode(privateKey)),
  );
  const [first] = claim.transactions;
  const { signatures } = kit.getTransactionDecoder().decode(kit.getBase64Encoder().encode(first!.transaction));
  const chain = new FakeChain();
  await putSettings(chain, { cardClaimAuthority: Object.keys(signatures)[1] as kit.Address });
  chain.put(wallet.address, { owner: sdk.SYSTEM_PROGRAM_ID, lamports: 10n ** 10n });
  chain.isBlockhashValid = async () => ({ valid: true, slot: 1_000n });

  const made: unknown[] = [];
  const url = await startServer(({ url: path }, body, response) => {
    const { message_base64 } = JSON.parse(body) as { readonly message_base64: string };
    const call = path!.replace('/packs/1/', '/packs/{pack_id}/');
    if (call === '/v1/cards/mint') made.push(JSON.parse(Buffer.from(message_base64, 'base64').toString()));
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answerOf(call)));
  });

  const sample = samples.find((code) => code.includes('/v1/packs/{pack_id}/claim'))!.replaceAll('42', '1');
  const options = { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext };
  const code = ts
    .transpileModule(sample, { compilerOptions: options })
    .outputText.replace(/^import (.*) from (.*);$/gm, 'const $1 = modules[$2];');
  const run = runInThisContext(`(async (modules, context, api) => {${code}})`) as (
    ...given: unknown[]
  ) => Promise<void>;
  const modules = { '@solana/kit': kit, '@onlyclankers/sdk': sdk };
  await run(modules, { chain, deployment: sdk.DEPLOYMENTS.mainnet, wallet }, new sdk.ApiClient(url));

  expect(chain.sent).toHaveLength(claim.transactions.length);
  expect(made).toEqual(claim.card_requests.map((card) => expect.objectContaining({ ...card }) as unknown));
});
