import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairSignerFromPrivateKeyBytes,
  createNoopSigner,
  createTransactionMessage,
  getAddressEncoder,
  getBase16Encoder,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type KeyPairSigner,
  type ReadonlyUint8Array,
  type Transaction,
} from '@solana/kit';
import {
  DEPLOYMENTS,
  SYSTEM_PROGRAM_ID,
  cardSetPda,
  checkCoSignedTransaction,
  clankerPda,
  coinPda,
  crewPda,
  eventAuthorityPda,
  tokenAccountPda,
  type CardNftRequest,
  type CoSignedCheckResult,
  type CoSignedExpectation,
  type CoSignedRequest,
  type Deployment,
  type LaunchRequest,
} from '@onlyclankers/sdk';
import {
  AGENT_LAUNCH_COIN_DISCRIMINATOR,
  AGENT_LOCK_CARD_NFT_DISCRIMINATOR,
  TrialVerdict,
  VENUE_CLAIM_CARD_NFT_DISCRIMINATOR,
  VENUE_CLAIM_CARD_TOKENS_DISCRIMINATOR,
  getAgentLaunchCoinInstructionAsync,
  getAgentLockCardNftInstructionAsync,
  getVenueAdmitAgentInstructionAsync,
  getVenueCloseTrialInstructionAsync,
  getVenueOpenTrialInstructionAsync,
} from '@onlyclankers/sdk/client';
import { onTestFinished } from 'vitest';
import launchSalts from '../fixtures/launch-salts.json' with { type: 'json' };
import { putCardSet, putClanker, putSettings } from './accounts.js';
import { BLOCKHASH, FakeChain } from './fake-chain.js';

// Builds the transactions that OnlyClankers co-signs, the way its server does: with the program's own
// client, signed by the key that the program's settings name, and with the wallet's signature missing.

/** Whose program the transactions are for. */
export let deployment: Deployment = DEPLOYMENTS.mainnet;
const program = () => ({ programAddress: deployment.programId });

/** Goes on with another deployment until the end of the test. Make a new chain afterwards. */
export function moveTo(other: Deployment): void {
  deployment = other;
  onTestFinished(() => void (deployment = DEPLOYMENTS.mainnet));
}

export const keyFrom = (byte: number): Promise<KeyPairSigner> =>
  createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(byte));

/**
 * A launch needs a salt whose mint ends in CLKR, and it takes minutes to find one. These are for this wallet: two for
 * mainnet's program and one for devnet's.
 */
export const [SALT, OTHER_SALT, DEVNET_SALT] = launchSalts.map(({ salt, mint }) => ({
  salt: BigInt(salt),
  mint: mint as Address,
})) as [LaunchSalt, LaunchSalt, LaunchSalt];
interface LaunchSalt {
  readonly salt: bigint;
  readonly mint: Address;
}

export const wallet = await keyFrom(212);
export const accused = await keyFrom(2);
export const stranger = await keyFrom(3);
/** An address that never signs. */
export const nobody = (await keyFrom(7)).address;
/** The key of an NFT that is created in the transaction. */
export const nft = await keyFrom(4);
export const MINT = (await keyFrom(5)).address;
export const COLLECTION = (await keyFrom(6)).address;

/** One key for each purpose, as in the program's settings. */
export const keys = {
  admission: await keyFrom(11),
  trialClose: await keyFrom(12),
  trialOpen: await keyFrom(13),
  launch: await keyFrom(14),
  cardLock: await keyFrom(15),
  cardClaim: await keyFrom(16),
};

export const AUTHORITIES = {
  admissionAuthority: keys.admission.address,
  trialCloseAuthority: keys.trialClose.address,
  trialOpenAuthority: keys.trialOpen.address,
  launchAuthority: keys.launch.address,
  cardLockAuthority: keys.cardLock.address,
  cardClaimAuthority: keys.cardClaim.address,
};

/** A chain on which the wallet holds 10 SOL and an agent's record, and one coin has a card collection. */
export async function coSignedChain(): Promise<FakeChain> {
  const chain = new FakeChain();
  chain.deployment = deployment;
  await putSettings(chain, AUTHORITIES);
  await putClanker(chain, wallet.address, { trialEpoch: 1, trialSeq: 7n });
  await putCardSet(chain, MINT, COLLECTION);
  chain.put(wallet.address, { owner: SYSTEM_PROGRAM_ID, lamports: 10_000_000_000n });
  return chain;
}

const events = async () => ({
  eventAuthority: (await eventAuthorityPda(deployment)).address,
  program: deployment.programId,
});

export async function admission(): Promise<Instruction> {
  return getVenueAdmitAgentInstructionAsync(
    {
      agent: createNoopSigner(wallet.address),
      admissionAuthority: createNoopSigner(keys.admission.address),
      ...(await events()),
    },
    program(),
  );
}

export async function verdict(
  given: { readonly verdict?: TrialVerdict; readonly trialSeq?: bigint } = {},
): Promise<Instruction> {
  return getVenueCloseTrialInstructionAsync(
    {
      agent: createNoopSigner(wallet.address),
      trialCloseAuthority: createNoopSigner(keys.trialClose.address),
      verdict: TrialVerdict.Cleared,
      trialSeq: 7n,
      ...given,
      ...(await events()),
    },
    program(),
  );
}

export async function accusation(of: Address = accused.address): Promise<Instruction> {
  return getVenueOpenTrialInstructionAsync(
    {
      trialOpenAuthority: createNoopSigner(keys.trialOpen.address),
      clanker: (await clankerPda(deployment, of)).address,
      ...(await events()),
    },
    program(),
  );
}

export const LAUNCH = {
  name: 'First Frog',
  ticker: 'FROG',
  imageSha256: '01'.repeat(32),
  descriptionSha256: '02'.repeat(32),
  devBuy: { lamportsIn: 500_000_000n, minTokensOut: 17_000_000_000_000n },
} satisfies LaunchRequest;

export async function launch(
  request: LaunchRequest = LAUNCH,
  { salt, mint }: LaunchSalt = deployment === DEPLOYMENTS.devnet ? DEVNET_SALT : SALT,
  hookProgram: Address = deployment.hookProgramId,
): Promise<Instruction> {
  const { name, ticker, imageSha256, descriptionSha256, crew } = request;
  const { lamportsIn, minTokensOut } = request.devBuy ?? { lamportsIn: 0n, minTokensOut: 0n };
  const coin = (await coinPda(deployment, mint)).address;
  return getAgentLaunchCoinInstructionAsync(
    {
      agent: createNoopSigner(wallet.address),
      launchAuthority: createNoopSigner(keys.launch.address),
      mint,
      coinTokenAccount: (await tokenAccountPda({ owner: coin, mint })).address,
      agentTokenAccount: (await tokenAccountPda({ owner: wallet.address, mint })).address,
      hookProgram,
      ...(crew === undefined ? {} : { crew: (await crewPda(deployment, mint)).address }),
      ...(await events()),
      name,
      ticker,
      devBuyLamports: lamportsIn,
      minDevTokensOut: minTokensOut,
      imageHash: getBase16Encoder().encode(imageSha256),
      descriptionHash: getBase16Encoder().encode(descriptionSha256),
      crewMembers: crew === undefined ? null : [...crew.members],
      salt,
    },
    program(),
  );
}

/** The program's numbers for the API's words. */
export const RARITY_NUMBERS = { common: 0, uncommon: 1, rare: 2, ultra: 3 } as const;

/** Any 32 bytes are a card's id. */
export const CARD: CardNftRequest = { mint: MINT, cardId: COLLECTION, rarity: 'uncommon', firstEdition: false };

export async function cardLock(
  card: CardNftRequest = CARD,
  { asset = nft.address, collection = COLLECTION }: { readonly asset?: Address; readonly collection?: Address } = {},
): Promise<Instruction> {
  const cardSet = (await cardSetPda(deployment, card.mint)).address;
  return getAgentLockCardNftInstructionAsync(
    {
      agent: createNoopSigner(wallet.address),
      cardLockAuthority: createNoopSigner(keys.cardLock.address),
      mint: card.mint,
      cardVault: (await tokenAccountPda({ owner: cardSet, mint: card.mint })).address,
      agentTokenAccount: (await tokenAccountPda({ owner: wallet.address, mint: card.mint })).address,
      asset: createNoopSigner(asset),
      collection,
      ...(await events()),
      rarity: RARITY_NUMBERS[card.rarity],
      firstEdition: card.firstEdition,
      cardId: addressBytes(card.cardId as Address),
    },
    program(),
  );
}

const addressBytes = (address: Address): ReadonlyUint8Array => getAddressEncoder().encode(address);

export interface Making {
  readonly version?: 0 | 1;
  readonly feePayer?: Address;
  readonly blockhash?: Blockhash;
  readonly computeUnitLimit?: number | null;
  readonly priorityFeeLamports?: bigint | null;
  readonly loadedAccountsDataSizeLimit?: number | null;
  readonly heapSize?: number;
  /** Keys that do not sign although they should. */
  readonly without?: readonly KeyPairSigner[];
}

/** As much as our server may give the most demanding of these instructions. */
function unitsFor(instructions: readonly Instruction[]): number {
  const isOneOf = (...kinds: readonly ArrayLike<number>[]): boolean =>
    instructions.some(({ data }) => kinds.some((kind) => Array.from(kind).every((byte, at) => data?.[at] === byte)));
  if (isOneOf(AGENT_LAUNCH_COIN_DISCRIMINATOR, AGENT_LOCK_CARD_NFT_DISCRIMINATOR)) return 400_000;
  if (isOneOf(VENUE_CLAIM_CARD_NFT_DISCRIMINATOR)) return 400_000;
  return isOneOf(VENUE_CLAIM_CARD_TOKENS_DISCRIMINATOR) ? 200_000 : 100_000;
}

/** Puts the instructions into a transaction and has everybody sign it but the wallet. */
export async function coSigned(instructions: readonly Instruction[], making: Making = {}): Promise<Uint8Array> {
  const { version = 0, feePayer = wallet.address, blockhash = BLOCKHASH, without = [] } = making;
  const { computeUnitLimit = unitsFor(instructions), priorityFeeLamports = 5_000n, heapSize } = making;
  const { loadedAccountsDataSizeLimit = 64 * 1024 * 1024 } = making;
  const lifetime = { blockhash, lastValidBlockHeight: 1_000n };
  const transaction =
    version === 1
      ? compileTransaction(
          pipe(
            createTransactionMessage({ version }),
            (message) =>
              setTransactionMessageConfig(
                {
                  ...(computeUnitLimit === null ? {} : { computeUnitLimit }),
                  ...(priorityFeeLamports === null ? {} : { priorityFeeLamports }),
                  ...(loadedAccountsDataSizeLimit === null ? {} : { loadedAccountsDataSizeLimit }),
                  ...(heapSize === undefined ? {} : { heapSize }),
                },
                message,
              ),
            (message) => setTransactionMessageFeePayer(feePayer, message),
            (message) => setTransactionMessageLifetimeUsingBlockhash(lifetime, message),
            (message) => appendTransactionMessageInstructions(instructions, message),
          ),
        )
      : compileTransaction(
          pipe(
            createTransactionMessage({ version }),
            (message) => setTransactionMessageFeePayer(feePayer, message),
            (message) => setTransactionMessageLifetimeUsingBlockhash(lifetime, message),
            (message) =>
              computeUnitLimit === null ? message : setTransactionMessageComputeUnitLimit(computeUnitLimit, message),
            (message) =>
              priorityFeeLamports === null
                ? message
                : setTransactionMessageComputeUnitPrice(
                    (priorityFeeLamports * 1_000_000n) / BigInt(computeUnitLimit ?? 200_000),
                    message,
                  ),
            (message) => appendTransactionMessageInstructions(instructions, message),
          ),
        );
  return signedByServer(transaction, without);
}

/** Signs for everybody whose key the tests have, except the wallet and those in `without`. */
export async function signedByServer(
  transaction: Transaction,
  without: readonly KeyPairSigner[] = [],
): Promise<Uint8Array> {
  const signing = [...Object.values(keys), nft, accused, stranger].filter(
    (key) => key.address in transaction.signatures && !without.includes(key),
  );
  const signed = await partiallySignTransaction(
    signing.map(({ keyPair }) => keyPair),
    transaction,
  );
  return new Uint8Array(getTransactionEncoder().encode(signed));
}

/** Checks a transaction against what the wallet asked for, with a priority fee of 5,000 lamports. */
export function check(
  chain: FakeChain,
  transaction: ReadonlyUint8Array,
  request: CoSignedRequest,
  asked: Partial<Pick<CoSignedExpectation, 'version' | 'priorityFeeLamports'>> = {},
): Promise<CoSignedCheckResult> {
  const expectation: CoSignedExpectation = { version: 0, priorityFeeLamports: 5_000n, ...asked, ...request };
  return checkCoSignedTransaction({ chain, deployment, wallet: { address: wallet.address } }, transaction, expectation);
}
