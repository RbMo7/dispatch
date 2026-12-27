import type { ChainHandler } from '../chain-handler/chain-handler.js';
import type { SenderRef } from '../domain/sender.js';
import type { PromisedAmount, PurchaseStore } from '../repository/purchase-store.js';

/**
 * ADR-0071: what `sender`'s x402 purchases still hold back from its balance of
 * an asset, by symbol. The sellers can take it at any moment, so the Funding
 * Check never spends it. Read from the store once, and only if asked.
 */
export function promisedBy(
  store: Pick<PurchaseStore, 'promised'>,
  handler: Pick<ChainHandler, 'purchases'>,
  sender: SenderRef,
): (asset: string) => Promise<bigint> {
  let read: Promise<PromisedAmount[]> | undefined;
  return async (asset) => {
    const contract = handler.purchases?.contractOf(asset);
    if (contract === undefined) return 0n;
    read ??= store.promised(sender);
    return (await read).find((entry) => entry.asset === contract)?.amount ?? 0n;
  };
}
