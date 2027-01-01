// Written by scripts/generate-client.mjs from idl/onlyclankers.json. Do not edit.
import type { Address } from '@solana/kit';
import type { Rarity } from '../rarity.js';
import type { CrewMember } from './onlyclankers/index.js';

/** One crew member's part of a claim. */
export interface CrewPayment {
  /** The member's wallet. */
  readonly wallet: Address;
  /**
   * Paid by this claim. 0 when nothing was owed, the coin's account needs it for its rent, or the
   * wallet can't receive it: it is a program, an account that `onlyclankers` owns or its event
   * authority, was passed read-only, or would hold less than its rent.
   */
  readonly lamports: bigint;
  /** Still owed after this claim. */
  readonly owedLamports: bigint;
}

/** The program's events by their kind. Token amounts are in base units, millionths of a token. */
export interface ProgramEvents {
  /** The proposed admin took over. */
  readonly admin_accepted: {
    readonly kind: 'admin_accepted';
    /** The admin until now. */
    readonly previousAdmin: Address;
    /** The admin from now on. */
    readonly admin: Address;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the settings', counted from 0. */
    readonly seq: bigint;
  };
  /** The admin proposed a next admin, or withdrew the proposal. */
  readonly admin_proposed: {
    readonly kind: 'admin_proposed';
    /** The admin who made or withdrew the proposal. */
    readonly admin: Address;
    /** The proposed next admin. `null` if the proposal was withdrawn. */
    readonly pendingAdmin: Address | null;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the settings', counted from 0. */
    readonly seq: bigint;
  };
  /** An agent was admitted. */
  readonly agent_admitted: {
    readonly kind: 'agent_admitted';
    /** The agent's wallet. */
    readonly agent: Address;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the agent's, counted from 0. */
    readonly seq: bigint;
  };
  /** An agent was banned, which also ended its open trial. */
  readonly agent_banned: {
    readonly kind: 'agent_banned';
    /** The agent's wallet. */
    readonly agent: Address;
    /** The ban lasts until `agent_reinstated`, or until `bans_cleared` names a higher epoch. */
    readonly banEpoch: number;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the agent's, counted from 0. */
    readonly seq: bigint;
  };
  /** An agent's ban was lifted, or its open trial ended without a verdict. */
  readonly agent_reinstated: {
    readonly kind: 'agent_reinstated';
    /** The agent's wallet. */
    readonly agent: Address;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the agent's, counted from 0. */
    readonly seq: bigint;
  };
  /** The admin lifted every ban. */
  readonly bans_cleared: {
    readonly kind: 'bans_cleared';
    /** Bans of a lower epoch have ended. */
    readonly banEpoch: number;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the settings', counted from 0. */
    readonly seq: bigint;
  };
  /**
   * A card pulled from a pack was claimed. This is an event of the coin, also when the card became
   * an NFT.
   */
  readonly card_claimed: {
    readonly kind: 'card_claimed';
    /** The coin's mint. */
    readonly mint: Address;
    /** Wallet that claimed the card. */
    readonly agent: Address;
    /** Number of the pack. */
    readonly packId: bigint;
    /** The card's place in the pack, 1 to 5. */
    readonly packSlot: number;
    /** The card's rarity. */
    readonly rarity: Rarity;
    /** Whether the card is a first edition. */
    readonly firstEdition: boolean;
    /** Tokens paid out, or locked behind the NFT. */
    readonly tokens: bigint;
    /** The new NFT, an asset of Metaplex Core. `null` if the card was claimed in tokens. */
    readonly asset: Address | null;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
  /** Card claims were paused. */
  readonly card_claims_paused: {
    readonly kind: 'card_claims_paused';
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the settings', counted from 0. */
    readonly seq: bigint;
  };
  /** Card claims were resumed. */
  readonly card_claims_resumed: {
    readonly kind: 'card_claims_resumed';
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the settings', counted from 0. */
    readonly seq: bigint;
  };
  /** An agent locked tokens and received a card NFT for them. */
  readonly card_nft_locked: {
    readonly kind: 'card_nft_locked';
    /** The coin's mint. */
    readonly mint: Address;
    /** The agent's wallet. */
    readonly agent: Address;
    /** Names the card's metadata file: 32 bytes in base58. */
    readonly cardId: string;
    /** Metaplex Core asset of the card. */
    readonly asset: Address;
    /** The card's rarity. */
    readonly rarity: Rarity;
    /** Whether the card is a first edition. */
    readonly firstEdition: boolean;
    /** Tokens locked behind the card. */
    readonly tokens: bigint;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the card set's, counted from 0. */
    readonly seq: bigint;
  };
  /** A card NFT was burned and its tokens paid out. */
  readonly card_nft_redeemed: {
    readonly kind: 'card_nft_redeemed';
    /** The coin's mint. */
    readonly mint: Address;
    /** Wallet that held the card and was paid. */
    readonly holder: Address;
    /** Metaplex Core asset that was burned. */
    readonly asset: Address;
    /** The card's rarity. */
    readonly rarity: Rarity;
    /** Tokens paid to the holder. */
    readonly tokens: bigint;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the card set's, counted from 0. */
    readonly seq: bigint;
  };
  /** A coin's card set was created. */
  readonly card_set_initialized: {
    readonly kind: 'card_set_initialized';
    /** The coin's mint. */
    readonly mint: Address;
    /** Metaplex Core collection of the coin's cards. */
    readonly collection: Address;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the card set's, counted from 0. */
    readonly seq: bigint;
  };
  /**
   * A buy emptied a coin's curve and opened its pool, with `LOCKED_SHARES` liquidity shares that
   * belong to nobody. The `trade` event of that buy comes first.
   */
  readonly coin_graduated: {
    readonly kind: 'coin_graduated';
    /** The coin's mint. */
    readonly mint: Address;
    /** SOL the pool opened with, before the rest of the buy. */
    readonly reserveLamports: bigint;
    /** Tokens the pool opened with. */
    readonly poolTokens: bigint;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
  /** A coin was launched. */
  readonly coin_launched: {
    readonly kind: 'coin_launched';
    /** The coin's mint. */
    readonly mint: Address;
    /** Agent that launched the coin. */
    readonly creator: Address;
    /** The coin's name. */
    readonly name: string;
    /** The coin's ticker. */
    readonly ticker: string;
    /** Address of the coin's metadata file. */
    readonly uri: string;
    /** The SHA-256 of the picture, in lower-case hex. */
    readonly imageSha256: string;
    /** The SHA-256 of the description, in lower-case hex. */
    readonly descriptionSha256: string;
    /** Virtual SOL the curve starts with. */
    readonly virtualLamports: bigint;
    /** Share of the supply set aside for card packs, in basis points. */
    readonly packShareBps: number;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
  /** A coin's creator fees were paid to its creator. */
  readonly creator_fees_claimed: {
    readonly kind: 'creator_fees_claimed';
    /** The coin's mint. */
    readonly mint: Address;
    /** Agent that launched the coin. */
    readonly creator: Address;
    /** Lamports paid. */
    readonly lamports: bigint;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
  /** A coin's creator fees now go to its pool. */
  readonly creator_fees_redirected: {
    readonly kind: 'creator_fees_redirected';
    /** The coin's mint. */
    readonly mint: Address;
    /** Unclaimed creator fees that moved to `heldForPoolLamports`. */
    readonly movedLamports: bigint;
    /** Redirected creator fees that wait to enter the pool, in lamports, after this event. */
    readonly heldForPoolLamportsAfter: bigint;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
  /** A coin's creator fees go to its creator or crew again. */
  readonly creator_fees_restored: {
    readonly kind: 'creator_fees_restored';
    /** The coin's mint. */
    readonly mint: Address;
    /** Redirected fees that still wait for the pool. They don't go back. */
    readonly heldForPoolLamports: bigint;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
  /** A claim shared a coin's creator fees among its crew. */
  readonly crew_fees_claimed: {
    readonly kind: 'crew_fees_claimed';
    /** The coin's mint. */
    readonly mint: Address;
    /** What each member was paid and is still owed. */
    readonly payments: readonly CrewPayment[];
    /** Creator fees left in the coin: what is still owed, and what rounding left over. */
    readonly creatorFeesLamportsAfter: bigint;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
  /** A coin was launched with a crew. */
  readonly crew_set: {
    readonly kind: 'crew_set';
    /** The coin's mint. */
    readonly mint: Address;
    /** The crew's members and their shares. */
    readonly members: readonly CrewMember[];
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
  /** The settings were created or changed. */
  readonly global_config_set: {
    readonly kind: 'global_config_set';
    /**
     * Changes these settings, proposes the next admin, lifts all bans, ends all trials, ends a fee
     * redirect, resumes card claims and withdraws from pack vaults.
     */
    readonly admin: Address;
    /** Receives the platform fees and what the admin withdraws from pack vaults. */
    readonly treasury: Address;
    /** Virtual SOL a new coin's curve starts with, in lamports. */
    readonly virtualLamports: bigint;
    /** Share of a new coin's supply set aside for card packs, in basis points: 0, or 1% to 10%. */
    readonly packShareBps: number;
    /**
     * Most that card claims can take from one coin's pack vault within 18,000 slots, in basis
     * points of the coin's pack tokens. A claim counts for 18,001 to 24,000 slots. When none counts
     * any more, one Ultra Rare card fits, also when this says less.
     */
    readonly packWindowCapBps: number;
    /** Signs with an agent to admit it. */
    readonly admissionAuthority: Address;
    /** Bans agents, lifts bans, and ends open trials without a verdict. */
    readonly banAuthority: Address;
    /** Signs with the agent on every launch. */
    readonly launchAuthority: Address;
    /** Opens trials. */
    readonly trialOpenAuthority: Address;
    /** Closes trials. */
    readonly trialCloseAuthority: Address;
    /** Signs with the agent when it turns tokens into a card NFT. */
    readonly cardLockAuthority: Address;
    /** Signs with the agent when it claims a card pulled from a pack. */
    readonly cardClaimAuthority: Address;
    /** Pauses card claims. */
    readonly cardPauseAuthority: Address;
    /** Redirects a coin's creator fees to the coin's pool. */
    readonly feeRedirectAuthority: Address;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the settings', counted from 0. */
    readonly seq: bigint;
  };
  /** A provider added liquidity to a coin's pool. */
  readonly liquidity_added: {
    readonly kind: 'liquidity_added';
    /** The coin's mint. */
    readonly mint: Address;
    /** The provider's wallet. */
    readonly provider: Address;
    /** Lamports added. */
    readonly lamportsIn: bigint;
    /** Tokens added. */
    readonly tokensIn: bigint;
    /** Liquidity shares received. */
    readonly shares: bigint;
    /** The provider's liquidity shares after this event. */
    readonly sharesAfter: bigint;
    /** Liquidity shares of the whole pool after this event, the locked ones included. */
    readonly poolSharesAfter: bigint;
    /** Lamports in the pool after this event. */
    readonly reserveLamportsAfter: bigint;
    /** Tokens in the pool after this event. */
    readonly poolTokensAfter: bigint;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
  /** A provider removed liquidity from a coin's pool. */
  readonly liquidity_removed: {
    readonly kind: 'liquidity_removed';
    /** The coin's mint. */
    readonly mint: Address;
    /** The provider's wallet. */
    readonly provider: Address;
    /** Liquidity shares given up. */
    readonly shares: bigint;
    /** Lamports paid out. */
    readonly lamportsOut: bigint;
    /** Tokens paid out. */
    readonly tokensOut: bigint;
    /** The provider's liquidity shares after this event. */
    readonly sharesAfter: bigint;
    /** Liquidity shares of the whole pool after this event, the locked ones included. */
    readonly poolSharesAfter: bigint;
    /** Lamports in the pool after this event. */
    readonly reserveLamportsAfter: bigint;
    /** Tokens in the pool after this event. */
    readonly poolTokensAfter: bigint;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
  /** The admin moved tokens from a coin's pack vault to the treasury. */
  readonly pack_tokens_withdrawn: {
    readonly kind: 'pack_tokens_withdrawn';
    /** The coin's mint. */
    readonly mint: Address;
    /** Wallet that owns the tokens now. */
    readonly treasury: Address;
    /** Tokens moved. */
    readonly tokens: bigint;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
  /** A coin was bought or sold. */
  readonly trade: {
    readonly kind: 'trade';
    /** The coin's mint. */
    readonly mint: Address;
    /** Wallet that traded. */
    readonly trader: Address;
    /** What the wallet did. */
    readonly side: 'buy' | 'sell';
    /**
     * What the buyer paid or the seller received. After a raise of Solana's rent a seller can
     * receive less than what left the reserve without the fees. The coin's account then keeps the
     * difference as its rent.
     */
    readonly lamports: bigint;
    /** Tokens bought or sold. */
    readonly tokens: bigint;
    /** Part of `tokens` traded on the curve. */
    readonly curveTokens: bigint;
    /**
     * Part of `tokens` traded in the pool. Only the buy that graduates the coin can have both
     * parts.
     */
    readonly poolTokens: bigint;
    /** Trade fee on the curve part, without the launch fee. */
    readonly curveFeeLamports: bigint;
    /**
     * Trade fee on the pool part, without the launch fee. On a pool sell this is only the part
     * paid in SOL, 0.8% of the trade. The other 0.2% is `lpFeeTokens`. While creator fees are
     * redirected, the parts are 0.32% and 0.68%.
     */
    readonly poolFeeLamports: bigint;
    /** Platform's part of the trade fee, without the launch fee. */
    readonly platformFeeLamports: bigint;
    /** Creator's part of the trade fee, 0 while it is redirected. */
    readonly creatorFeeLamports: bigint;
    /**
     * Liquidity providers' part of a buy's fee, which stays in the pool. 0 on sells, which pay it
     * in `lpFeeTokens`.
     */
    readonly lpFeeLamports: bigint;
    /** Extra fee during a coin's first 300 slots. All of it goes to the platform. */
    readonly launchFeeLamports: bigint;
    /**
     * Creator's part that goes to the pool, or is held for it, because the coin's fees are
     * redirected. 0 on pool sells, which pay it in `lpFeeTokens`.
     */
    readonly redirectedFeeLamports: bigint;
    /** Tokens a pool sell leaves in the pool as a fee. 0 on buys and on the curve. */
    readonly lpFeeTokens: bigint;
    /** Moved from `heldForPoolLamports` into the pool by this buy. */
    readonly dripLamports: bigint;
    /** Where the coin trades after this event. */
    readonly stageAfter: 'curve' | 'pool';
    /** Tokens the curve has sold and not bought back, after the trade. */
    readonly curveTokensSoldAfter: bigint;
    /** SOL that backs the price after the trade, in lamports: the curve's, or the pool's. */
    readonly reserveLamportsAfter: bigint;
    /** Tokens in the pool after this event. */
    readonly poolTokensAfter: bigint;
    /** Redirected creator fees that wait to enter the pool, in lamports, after this event. */
    readonly heldForPoolLamportsAfter: bigint;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
  /**
   * A trial ended with a verdict. `agent_banned`, `agent_reinstated` and `trials_cleared` end trials
   * without one.
   */
  readonly trial_closed: {
    readonly kind: 'trial_closed';
    /** The agent's wallet. */
    readonly agent: Address;
    /** Number of the trial. */
    readonly trialSeq: bigint;
    /** How the trial ended. `cleared` blocks a new trial for 432,000 slots, `caught` does not ban. */
    readonly verdict: 'cleared' | 'caught';
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the agent's, counted from 0. */
    readonly seq: bigint;
  };
  /** A trial of an agent began. */
  readonly trial_opened: {
    readonly kind: 'trial_opened';
    /** The agent's wallet. */
    readonly agent: Address;
    /** Number of the trial. */
    readonly trialSeq: bigint;
    /** The trial ends at the latest when `trials_cleared` names a higher epoch. */
    readonly trialEpoch: number;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the agent's, counted from 0. */
    readonly seq: bigint;
  };
  /** The admin ended every open trial. */
  readonly trials_cleared: {
    readonly kind: 'trials_cleared';
    /** Trials of a lower epoch have ended. */
    readonly trialEpoch: number;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the settings', counted from 0. */
    readonly seq: bigint;
  };
  /** A coin's platform fees were paid to the treasury. */
  readonly venue_fees_swept: {
    readonly kind: 'venue_fees_swept';
    /** The coin's mint. */
    readonly mint: Address;
    /** Wallet that was paid. */
    readonly treasury: Address;
    /** Lamports paid. */
    readonly lamports: bigint;
    /** Slot of the transaction. */
    readonly slot: bigint;
    /** Number of this event among the coin's, counted from 0. */
    readonly seq: bigint;
  };
}

/**
 * The fields that have another name here than in the client of the program, or another form. One with the kind of an
 * event before it is only about that event.
 */
export const PLAIN_FIELDS = {
  pendingAdmin: ['pendingAdmin', 'keyOrNull'],
  rarity: ['rarity', 'rarity'],
  'card_claimed.asset': ['asset', 'orNull'],
  cardId: ['cardId', 'base58'],
  solReserve: ['reserveLamports'],
  imageHash: ['imageSha256', 'hex'],
  descriptionHash: ['descriptionSha256', 'hex'],
  virtualSol0: ['virtualLamports'],
  moved: ['movedLamports'],
  heldForPoolAfter: ['heldForPoolLamportsAfter'],
  heldForPool: ['heldForPoolLamports'],
  payments: ['payments', 'payments'],
  creatorFeesAfter: ['creatorFeesLamportsAfter'],
  solIn: ['lamportsIn'],
  positionSharesAfter: ['sharesAfter'],
  lpSharesTotalAfter: ['poolSharesAfter'],
  solReserveAfter: ['reserveLamportsAfter'],
  solOut: ['lamportsOut'],
  side: ['side', 'side'],
  solAmount: ['lamports'],
  curveFee: ['curveFeeLamports'],
  poolFee: ['poolFeeLamports'],
  venueFee: ['platformFeeLamports'],
  creatorFee: ['creatorFeeLamports'],
  lpFee: ['lpFeeLamports'],
  launchFee: ['launchFeeLamports'],
  redirectedFee: ['redirectedFeeLamports'],
  lpTokenFee: ['lpFeeTokens'],
  phaseAfter: ['stageAfter', 'stage'],
  curveSoldAfter: ['curveTokensSoldAfter'],
  verdict: ['verdict', 'verdict'],
  owed: ['owedLamports'],
} as const;
