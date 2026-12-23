/** Which network the engine talks to for a chain, so a reader can link to the right explorer. */
export type Network =
  'base' | 'base-sepolia' | { chainId: number } | 'mainnet-beta' | 'devnet' | 'testnet' | 'unknown';

export function baseNetwork(chainId: number): Network {
  if (chainId === 8453) return 'base';
  if (chainId === 84532) return 'base-sepolia';
  return { chainId };
}

/**
 * CAIP-2, how a signed payment list names its network (ADR-0070), so a list
 * for a testnet is never paid on mainnet. Undefined for a cluster not known by name.
 */
export function networkId(network: Network): string | undefined {
  if (typeof network === 'object') return `eip155:${network.chainId}`;
  if (network === 'base') return 'eip155:8453';
  if (network === 'base-sepolia') return 'eip155:84532';
  const genesisHash = Object.keys(SOLANA_GENESIS_HASHES).find(
    (hash) => SOLANA_GENESIS_HASHES[hash] === network,
  );
  return genesisHash && `solana:${genesisHash.slice(0, 32)}`;
}

const SOLANA_GENESIS_HASHES: Partial<Record<string, Network>> = {
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d': 'mainnet-beta',
  EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: 'devnet',
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY': 'testnet',
};

export function solanaNetwork(genesisHash: string | undefined): Network {
  return (genesisHash === undefined ? undefined : SOLANA_GENESIS_HASHES[genesisHash]) ?? 'unknown';
}
