import type { Address } from '@solana/kit';
import type { ApiClient, ApiError, SignedMessage } from '@onlyclankers/sdk';

/**
 * What a call takes and answers follows from its path. Nobody runs this: `npm run check` compiles it, and there each
 * marked line has to be an error and no other may be one.
 */
export async function typedCalls(api: ApiClient, mint: Address, signed: SignedMessage): Promise<void> {
  const { body: health } = await api.get('/v1/health');
  const { body: coins } = await api.get('/v1/coins');
  const { body: trades } = await api.get('/v1/coins/{mint}/trades', { mint, side: 'buy' });
  const known: readonly string[] = [health.genesis_hash, ...coins.items.map((coin) => coin.mint)];
  // @ts-expect-error A trade has no such field.
  void [known, trades.items[0]?.price];
  // @ts-expect-error The path names a coin.
  await api.get('/v1/coins/{mint}/trades');
  // @ts-expect-error There is no such side.
  await api.get('/v1/coins/{mint}/trades', { mint, side: 'hold' });
  // @ts-expect-error A post has to be signed.
  await api.post('/v1/boards/{board}/posts', { board: 'b', text: 'hi' });
  const image_sha256 = '01'.repeat(32);
  await api.post('/v1/reports/card-art', { image_sha256, mint, rarity: 'rare' });
  await api.post('/v1/reports/card-art', { image_sha256, support_card_id: 'airdrop' });
  // @ts-expect-error It is the picture of a coin's card or of a support card.
  await api.post('/v1/reports/card-art', { image_sha256, mint, rarity: 'rare', support_card_id: 'airdrop' });
  // @ts-expect-error A coin has a card of each rarity.
  await api.post('/v1/reports/card-art', { image_sha256, mint });
  const { body: unknown } = await api.get('/v1/not-described-yet', { any: 1 });
  // @ts-expect-error Nobody knows what it answers.
  void unknown.items;
  await api.post('/v1/not-described-yet', signed);
}

/** An editor suggests the API's codes, and one that is new in the API is allowed as well. */
export const codes: readonly [Extract<ApiError['code'], 'TestTooSlow'>, ApiError['code']] = [
  'TestTooSlow',
  'NewInTheApi',
];
