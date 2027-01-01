import { address } from '@solana/kit';
import { expect, it, vi } from 'vitest';
import {
  DEPLOYMENTS,
  cardAuthorityPda,
  cardCollectionPda,
  cardOraclePda,
  cardSetPda,
  clankerPda,
  coinPda,
  crewPda,
  eventAuthorityPda,
  globalConfigPda,
  liquidityPositionPda,
  mintPda,
  packClaimBitsetPda,
  packVaultPda,
  tokenAccountPda,
  type Deployment,
  type Pda,
} from '@onlyclankers/sdk';
// Worked out from the seeds by a program that shares no code with this SDK.
import fixture from './fixtures/addresses.json' with { type: 'json' };

const deployment: Deployment = {
  ...DEPLOYMENTS.mainnet,
  programId: address(fixture.programId),
  hookProgramId: address(fixture.hookProgramId),
};
const wallet = address(fixture.wallet);
const mint = address(fixture.mint);

// Before the others: an address that has been worked out is kept, and needs no crypto any more.
it('an address that could not be worked out once is worked out again', async () => {
  const digest = vi.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('no crypto yet'));
  await expect(clankerPda(deployment, wallet)).rejects.toThrow('no crypto yet');
  digest.mockRestore();
  expect(await clankerPda(deployment, wallet)).toEqual(fixture.addresses.clanker);
});

const PARTS = {
  ...deployment,
  wallet,
  mint,
  launchCount: fixture.launchCount,
  salt: BigInt(fixture.salt),
  packId: BigInt(fixture.packId),
};
type Parts = typeof PARTS;
const OTHERS: Parts = {
  ...DEPLOYMENTS.devnet,
  wallet: mint,
  mint: wallet,
  launchCount: 4,
  salt: 1n,
  packId: PARTS.packId + 1n,
};
/** Every address, and what it is made from. */
const ADDRESSES: Readonly<
  Record<keyof typeof fixture.addresses, readonly [readonly (keyof Parts)[], (parts: Parts) => Promise<Pda>]>
> = {
  globalConfig: [['programId'], (of) => globalConfigPda(of)],
  clanker: [['programId', 'wallet'], (of) => clankerPda(of, of.wallet)],
  mint: [['programId', 'wallet', 'launchCount', 'salt'], (of) => mintPda(of, of)],
  coin: [['programId', 'mint'], (of) => coinPda(of, of.mint)],
  crew: [['programId', 'mint'], (of) => crewPda(of, of.mint)],
  liquidityPosition: [['programId', 'wallet', 'mint'], (of) => liquidityPositionPda(of, of)],
  packVault: [['programId', 'mint'], (of) => packVaultPda(of, of.mint)],
  packClaimBitset: [['programId', 'packId'], (of) => packClaimBitsetPda(of, of.packId)],
  cardSet: [['programId', 'mint'], (of) => cardSetPda(of, of.mint)],
  cardCollection: [['programId', 'mint'], (of) => cardCollectionPda(of, of.mint)],
  cardAuthority: [['programId'], (of) => cardAuthorityPda(of)],
  cardOracle: [['programId', 'mint'], (of) => cardOraclePda(of, of.mint)],
  eventAuthority: [['programId'], (of) => eventAuthorityPda(of)],
  tokenAccount: [['wallet', 'mint'], ({ wallet: owner, mint: of }) => tokenAccountPda({ owner, mint: of })],
};

it.each(Object.entries(ADDRESSES))(
  'the address %s is the one that its seeds give, and another one for any other seed',
  async (name, [parts, find]) => {
    const own = fixture.addresses[name as keyof typeof ADDRESSES];
    expect(await find(PARTS)).toEqual(own);
    const others = await Promise.all(parts.map((part) => find({ ...PARTS, [part]: OTHERS[part] })));
    expect(new Set([own, ...others].map((pda) => pda.address)).size).toBe(1 + parts.length);
    // One that has been worked out before is not taken for another.
    expect(await find(PARTS)).toEqual(own);
  },
);

it('packs share a record of claims if they are 16 apart on one page of 4,096, and only then', async () => {
  const record = async (packId: bigint): Promise<string> => (await packClaimBitsetPda(deployment, packId)).address;
  expect(await record(4_079n)).toBe(await record(4_095n));
  expect(await record(4_094n)).not.toBe(await record(4_095n));
  expect(await record(4_111n)).not.toBe(await record(4_095n));
  expect(await record(4_096n)).not.toBe(await record(4_080n));
});
