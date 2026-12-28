import type { Transaction } from '../../domain/transaction.js';
import type { DispatchStore } from '../dispatch-store.js';

/** `replaceTransactions` for one Transaction that is known to be PENDING. */
export async function replaceOne(
  store: DispatchStore,
  predecessorId: string,
  replacement: { signedBytes: string; hash: string },
  dead?: Parameters<DispatchStore['replaceTransactions']>[2],
): Promise<Transaction> {
  const [replaced] = (await store.replaceTransactions([predecessorId], replacement, dead)) ?? [];
  if (!replaced) throw new Error(`${predecessorId} is no longer PENDING`);
  return replaced;
}
