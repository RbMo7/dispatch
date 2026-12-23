import type { ClientCore } from './client.js';
import { QUERY_ROOT } from './queries.js';

export type { ChainQueries, QueryOptions } from './queries.js';

/** The parts of TanStack Query's `QueryClient` used here. */
export type QueryClientLike = {
  invalidateQueries(filters: { queryKey: readonly string[] }): Promise<unknown>;
  getQueryCache(): {
    findAll(filters: { queryKey: readonly string[]; type: 'active' }): readonly unknown[];
  };
};

/**
 * Keeps every query on screen as fresh as the chain. While a chain has a query
 * in use, its height is watched, and a new block refreshes all of that chain's
 * live queries together, in one request. A transaction that lands refreshes
 * them at once. Returns how to stop.
 */
export function followBlocks(
  client: ClientCore,
  queryClient: QueryClientLike,
  options: { everyMs?: number } = {},
): () => void {
  const everyMs = options.everyMs ?? 2_000;
  const heights = new Map<string, bigint>();
  const refresh = (chain: string) =>
    void queryClient.invalidateQueries({ queryKey: [QUERY_ROOT, chain, 'live'] });

  const timer = setInterval(() => {
    for (const [name, chain] of client.chains) {
      const queryKey = [QUERY_ROOT, name, 'live'];
      if (queryClient.getQueryCache().findAll({ queryKey, type: 'active' }).length === 0) continue;
      chain.height().then(
        (height) => {
          const last = heights.get(name);
          // Never backwards: a node that is behind has nothing new to show.
          if (last !== undefined && height <= last) return;
          heights.set(name, height);
          if (last !== undefined) refresh(name);
        },
        // The next turn asks again.
        () => {},
      );
    }
  }, everyMs);
  if (typeof timer === 'object') timer.unref();

  const settled = new Set<string>();
  const unsubscribe = client.transactions.subscribe(({ id, chain, status }) => {
    if (status !== 'confirmed' || settled.has(id)) return;
    settled.add(id);
    refresh(chain);
  });
  return () => {
    clearInterval(timer);
    unsubscribe();
  };
}
