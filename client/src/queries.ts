import type { Chain } from './chain.js';

/**
 * Plain option objects for TanStack Query, in React, Vue, Svelte, Solid or
 * Angular. Nothing here imports it: the shapes are enough.
 */
export type QueryOptions<T> = {
  queryKey: readonly string[];
  queryFn: () => Promise<T>;
  staleTime: number;
};

export type ChainQueries = {
  balance(address: string, token?: string): QueryOptions<bigint>;
  height(): QueryOptions<bigint>;
  /**
   * Any other read, with whatever SDK you use. One that can change with the
   * next block is refreshed by `followBlocks`. One that never changes (a
   * finalized block, a token's decimals) is `immutable`, and is read once.
   */
  read<T>(
    key: readonly string[],
    queryFn: () => Promise<T>,
    options?: { immutable?: boolean },
  ): QueryOptions<T>;
};

/** Every key starts with this, then the chain's name, then `live` or `immutable`. */
export const QUERY_ROOT = 'dispatch';

export function chainQueries(name: string, chain: Pick<Chain, 'balance' | 'height'>): ChainQueries {
  const live = <T>(key: readonly string[], queryFn: () => Promise<T>): QueryOptions<T> => ({
    queryKey: [QUERY_ROOT, name, 'live', ...key],
    queryFn,
    // Two components that mount one after the other share the read. A new block refreshes it (`followBlocks`).
    staleTime: 1_000,
  });
  return {
    balance: (address, token) =>
      live(['balance', address, ...(token === undefined ? [] : [token])], () =>
        chain.balance(address, token),
      ),
    height: () => live(['height'], () => chain.height()),
    read: (key, queryFn, { immutable = false } = {}) =>
      immutable
        ? { queryKey: [QUERY_ROOT, name, 'immutable', ...key], queryFn, staleTime: Infinity }
        : live(key, queryFn),
  };
}
