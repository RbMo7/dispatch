import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';

import type { ChainClient, ClientCore } from './client.js';
import type { TransactionSnapshot, TransactionStatus } from './record.js';
import type { SendInput, Transaction } from './transaction.js';

const none: readonly TransactionSnapshot[] = Object.freeze([]);
const nothing = () => () => {};

export type UseSend<Lifetime, Request> = {
  /** Signs, sends and tracks. Give an `id` where a second click must not pay twice. */
  send: (input: SendInput<Lifetime, Request>) => Transaction;
  /** The last one sent from here, or null. */
  transaction: TransactionSnapshot | null;
  /** From the signature until the chain has answered. What to disable a button with. */
  busy: boolean;
  /** Back to nothing sent. The transaction itself carries on. */
  reset: () => void;
};

/**
 * Sends on one chain and follows what was sent: `useSend(client.base)`. The
 * transaction belongs to the client, not to this component, so it carries on
 * when the component goes away.
 */
export function useSend<Lifetime, Request>(
  chain: ChainClient<Lifetime, Request>,
): UseSend<Lifetime, Request> {
  const [sent, setSent] = useState<Transaction | null>(null);
  const subscribe = useCallback(
    (changed: () => void) => sent?.subscribe(changed) ?? nothing(),
    [sent],
  );
  const read = () => sent?.snapshot ?? null;
  const transaction = useSyncExternalStore(subscribe, read, read);

  const send = useCallback(
    (input: SendInput<Lifetime, Request>) => {
      const next = chain.send(input);
      setSent(next);
      return next;
    },
    [chain],
  );
  const reset = useCallback(() => setSent(null), []);
  const busy = transaction?.status === 'signing' || transaction?.status === 'broadcasting';
  return { send, transaction, busy, reset };
}

/** One transaction by its id, wherever it was sent from, a page before the last reload included. Undefined while there is none. */
export function useTransaction(
  client: ClientCore,
  id: string | null | undefined,
): TransactionSnapshot | undefined {
  return useSyncExternalStore(
    client.transactions.subscribe,
    () => (id ? client.transactions.get(id)?.snapshot : undefined),
    () => undefined,
  );
}

/** Every transaction the client knows, newest first, or only those on one chain or in some statuses. */
export function useTransactions(
  client: ClientCore,
  { chain, status }: { chain?: string; status?: readonly TransactionStatus[] } = {},
): readonly TransactionSnapshot[] {
  const all = useSyncExternalStore(
    client.transactions.subscribe,
    client.transactions.all,
    () => none,
  );
  const wanted = status?.join();
  return useMemo(
    () =>
      all.filter(
        (transaction) =>
          (chain === undefined || transaction.chain === chain) &&
          (wanted === undefined || wanted.split(',').includes(transaction.status)),
      ),
    [all, chain, wanted],
  );
}
