import type { Chain } from './chain/chain.js';
import type { Deployment } from './deployments.js';

/** What every function that asks the chain takes first. The functions that build and send need more on top. */
export interface ReadContext {
  readonly chain: Chain;
  readonly deployment: Deployment;
  /** Ends the call at once, with the signal's reason. */
  readonly signal?: AbortSignal | undefined;
}
