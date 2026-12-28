import { Connection } from '@solana/web3.js';
import { createPublicClient, http, TransactionReceiptNotFoundError, type Hex } from 'viem';

/**
 * ADR-0070: the Signer's own view of a chain, from its own RPC URL. It asks
 * one question, whether a transaction it signed can still land, and never
 * takes the engine's word for it. Every method throws when it cannot tell.
 */
export type EvmReader = {
  chainId(): Promise<number>;
  /** The account's next nonce at the chain's `safe` block, which a reorganization cannot undo short of one on L1. */
  settledNonce(address: string): Promise<number>;
  hasReceipt(hash: string): Promise<boolean>;
};

export type SolanaReader = {
  /** CAIP-2, from the genesis hash. */
  network(): Promise<string>;
  blockHeight(): Promise<number>;
  /** Whether the chain has any record of this signature, landed or failed. */
  hasSeen(signature: string): Promise<boolean>;
};

const TIMEOUT_MS = 10_000;

/** Runs `read` once and keeps the answer, but never a failure. */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => {
    answer ??= read().catch((cause: unknown) => {
      answer = undefined;
      throw cause;
    });
    return answer;
  };
}

export function createEvmReader(url: string): EvmReader {
  const client = createPublicClient({ transport: http(url, { timeout: TIMEOUT_MS }) });
  return {
    chainId: once(() => client.getChainId()),
    settledNonce: (address) =>
      client.getTransactionCount({ address: address as Hex, blockTag: 'safe' }),
    hasReceipt: async (hash) => {
      try {
        await client.getTransactionReceipt({ hash: hash as Hex });
        return true;
      } catch (cause) {
        if (cause instanceof TransactionReceiptNotFoundError) return false;
        throw cause;
      }
    },
  };
}

export function createSolanaReader(url: string): SolanaReader {
  const connection = new Connection(url, {
    commitment: 'confirmed',
    fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }),
  });
  return {
    network: once(async () => solanaNetwork(await connection.getGenesisHash())),
    blockHeight: () => connection.getBlockHeight('confirmed'),
    hasSeen: async (signature) => {
      const { value } = await connection.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      });
      return value[0] !== null && value[0] !== undefined;
    },
  };
}

/** CAIP-2 names a Solana cluster by the first 32 characters of its genesis hash. */
export function solanaNetwork(genesisHash: string): string {
  return `solana:${genesisHash.slice(0, 32)}`;
}
