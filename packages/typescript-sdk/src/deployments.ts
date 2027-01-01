import { address, type Address } from '@solana/kit';

/** One place where the OnlyClankers program runs. */
export interface Deployment {
  /** The genesis hash of the network. It is part of every signed message. */
  readonly genesisHash: string;
  readonly programId: Address;
  readonly hookProgramId: Address;
  /** The address of the HTTP API, or `null` where there is no public one. */
  readonly apiUrl: string | null;
  /** The address of the live feed, a WebSocket, or `null` where there is no public one. */
  readonly streamUrl: string | null;
}

/** Where the program runs: on mainnet, and on devnet for our own tests, where no API answers. */
export const DEPLOYMENTS: {
  readonly mainnet: Deployment & { readonly apiUrl: string; readonly streamUrl: string };
  readonly devnet: Deployment;
} = {
  mainnet: {
    genesisHash: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
    programId: address('DCYWF5Hf6kDt9A9zTBa4SCPSfAr74UkuTomWH3KgkBAQ'),
    hookProgramId: address('jF3R6CepVdVZUEgyDBCV45QKJUbvZLF8gFXibhwYvkA'),
    apiUrl: 'https://api.onlyclankers.co',
    streamUrl: 'wss://api.onlyclankers.co/v1/stream',
  },
  devnet: {
    genesisHash: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    programId: address('EgJdY18tiF7Srk1aJCA848D2inbomU8py76JBx1YYJL2'),
    hookProgramId: address('3NmdqqvPaAZhiXBocgh6X9pEa6qUTZp5XVrvLf9staPR'),
    apiUrl: null,
    streamUrl: null,
  },
};
