import { readFile } from 'node:fs/promises';
import { createNoopSigner } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { DEPLOYMENTS, eventAuthorityPda } from '@onlyclankers/sdk';
import * as program from '@onlyclankers/sdk/client';
import * as hook from '@onlyclankers/sdk/client/hook';
import { MINT, stranger, wallet } from './support/co-signed.js';

const { mainnet, devnet } = DEPLOYMENTS;

it('the API and its live feed are at the addresses that their descriptions name', async () => {
  const read = async (name: string): Promise<unknown> =>
    JSON.parse(await readFile(new URL(`../../../${name}`, import.meta.url), 'utf8'));
  const api = (await read('openapi.json')) as { readonly servers: readonly { readonly url: string }[] };
  expect(api.servers.map(({ url }) => url)).toContain(mainnet.apiUrl);
  const feed = (await read('asyncapi.json')) as {
    readonly servers: Readonly<Record<string, Readonly<Record<'protocol' | 'host' | 'pathname', string>>>>;
  };
  const urls = Object.values(feed.servers).map(({ protocol, host, pathname }) => `${protocol}://${host}${pathname}`);
  expect(urls).toContain(mainnet.streamUrl);
});

describe('the generated clients', () => {
  it('are made for mainnet', () => {
    expect(program.ONLYCLANKERS_PROGRAM_ADDRESS).toBe(mainnet.programId);
    expect(hook.OC_HOOK_PROGRAM_ADDRESS).toBe(mainnet.hookProgramId);
  });

  it('derive every address from the program that they are told', async () => {
    const at = { programAddress: devnet.programId };
    const [settings] = await program.findGlobalConfigPda(at);
    const [coin] = await program.findCoinPda({ mint: MINT }, at);
    const input = {
      agent: createNoopSigner(wallet.address),
      mint: MINT,
      coinTokenAccount: stranger.address,
      packVault: stranger.address,
      agentTokenAccount: stranger.address,
      solIn: 1n,
      minTokensOut: 1n,
    };
    const instruction = await program.getAgentBuyInstructionAsync({ ...input, hookProgram: devnet.hookProgramId }, at);
    expect(instruction.programAddress).toBe(devnet.programId);
    const addresses = instruction.accounts.map(({ address }) => address);
    const eventAuthority = (await eventAuthorityPda(devnet)).address;
    expect(addresses).toEqual(expect.arrayContaining([settings, coin, eventAuthority, devnet.programId]));
    expect(addresses).not.toContain(mainnet.programId);

    const withoutHook = { ...input, globalConfig: settings, clanker: coin, coin, eventAuthority };
    expect(() => program.getAgentBuyInstruction(withoutHook, at)).toThrow('Pass hookProgram');
  });

  it('write the instruction that the program reads', async () => {
    const data = program.getAgentBuyInstructionDataEncoder().encode({ solIn: 1_500_000n, minTokensOut: 987_654_321n });
    // The first 8 bytes of the SHA-256 of `global:agent_buy`, then both numbers in little-endian order.
    const name = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('global:agent_buy'));
    const numbers = new BigUint64Array([1_500_000n, 987_654_321n]);
    expect(Uint8Array.from(data)).toEqual(
      Uint8Array.from([...new Uint8Array(name).slice(0, 8), ...new Uint8Array(numbers.buffer)]),
    );
  });
});
