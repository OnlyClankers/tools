/** The part of the check that refused a transaction. */
export type CoSignedCheck =
  'format' | 'settings' | 'signatures' | 'instructions' | 'fees' | 'accounts' | 'arguments' | 'blockhash';

/** Why a co-signed transaction was not signed. */
export interface CoSignedRefusal {
  readonly check: CoSignedCheck;
  /** What is wrong, in one sentence. */
  readonly reason: string;
}

/** Thrown by the single checks and caught by `checkCoSignedTransaction`. */
export class Refused extends Error {
  readonly refusal: CoSignedRefusal;

  constructor(refusal: CoSignedRefusal) {
    super(refusal.reason);
    this.refusal = refusal;
  }
}

export function refuse(check: CoSignedCheck, reason: string): never {
  throw new Refused({ check, reason });
}
