export const RARITIES = ['common', 'uncommon', 'rare', 'ultra'] as const;

/** How rare a card is, in the API's words. */
export type Rarity = (typeof RARITIES)[number];

/** The program numbers them from 0. */
export const rarityNumber = (rarity: Rarity): number => RARITIES.indexOf(rarity);

export function rarityOf(number: number): Rarity {
  const rarity = RARITIES[number];
  if (rarity === undefined) throw new RangeError(`there is no rarity ${number}`);
  return rarity;
}
