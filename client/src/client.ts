import type { Chain, Json } from './chain.js';
import type { Link, LinkStats } from './link.js';
import { chainQueries, type ChainQueries } from './queries.js';
import type { TransactionRecord, TransactionSnapshot } from './record.js';
import { memoryStorage, type Storage } from './storage.js';
import { Transaction, type SendInput } from './transaction.js';

// `any`, not `unknown`: a map of chains has to accept each one's own Lifetime and Request.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyChain = Chain<any, any>;

export type ClientOptions<Chains extends Record<string, AnyChain>> = {
  /** Each chain, under the name you want to call it by. */
  chains: Chains;
  /** Where transactions are written down (default: memory). `webStorage()` in a browser and `fileStorage()` in Node survive a restart. */
  storage?: Storage;
  /** How many finished transactions to keep, newest first (default 100). */
  keep?: number;
  /** Told when a write to storage fails after a transaction is already out. It is still tracked in memory. */
  onError?: (cause: unknown) => void;
};

export type ChainClient<Lifetime = unknown, Request = never> = {
  readonly name: string;
  readonly family: string;
  /** One JSON-RPC call, batched and shared with the others. Hand it to viem or Kit as their transport. */
  readonly request: Link['request'];
  readonly stats: LinkStats;
  /** Options for TanStack Query: `useQuery(client.base.query.balance(address))`. */
  readonly query: ChainQueries;
  readonly height: () => Promise<bigint>;
  /** In the smallest unit: of the native coin, or of the token named. */
  readonly balance: (address: string, token?: string) => Promise<bigint>;
  /** Signs, sends and tracks a transaction. Returns at once; the transaction carries on by itself. */
  readonly send: (input: SendInput<Lifetime, Request>) => Transaction;
  /** Tracks a transaction something else sent, from its hash. */
  readonly track: (
    hash: string,
    options?: { id?: string; meta?: Json; until?: 'included' | 'final' },
  ) => Transaction;
};

export type Transactions = {
  /** Every transaction known, newest first. */
  readonly all: () => readonly TransactionSnapshot[];
  readonly get: (id: string) => Transaction | undefined;
  /** Forgets a finished one. */
  readonly remove: (id: string) => Promise<void>;
  /** Calls back when any of them changes or is forgotten. Returns how to stop. */
  readonly subscribe: (listener: (changed: TransactionSnapshot) => void) => () => void;
};

type ClientOf<C> =
  C extends Chain<infer Lifetime, infer Request> ? ChainClient<Lifetime, Request> : never;

export type Client<Chains extends Record<string, AnyChain> = Record<string, AnyChain>> = {
  readonly [Name in keyof Chains]: ClientOf<Chains[Name]>;
} & ClientCore;

export type ClientCore = {
  readonly transactions: Transactions;
  /** Every chain, by name. */
  readonly chains: ReadonlyMap<string, ChainClient>;
  /** Settles once the transactions an earlier run left in flight are being tracked again. */
  readonly ready: Promise<void>;
  /** Stops tracking. What is in flight stays written down, and the next client picks it up. */
  readonly close: () => void;
};

const RESERVED = new Set(['transactions', 'chains', 'ready', 'close', 'then']);

/** The one object an app needs: every chain by name, and every transaction it has sent. */
export function createClient<const Chains extends Record<string, AnyChain>>(
  options: ClientOptions<Chains>,
): Client<Chains> {
  const storage = options.storage ?? memoryStorage();
  const keep = options.keep ?? 100;
  const onError = options.onError ?? (() => {});
  const transactions = new Map<string, Transaction>();
  const listeners = new Set<(changed: TransactionSnapshot) => void>();
  let sorted: readonly TransactionSnapshot[] | null = null;
  let closed = false;

  const adopt = (chain: AnyChain, record: TransactionRecord): Transaction => {
    const transaction = new Transaction(record, { chain, storage, onChange, onError });
    transactions.set(record.id, transaction);
    sorted = null;
    return transaction;
  };

  function onChange(transaction: Transaction): void {
    sorted = null;
    const { snapshot } = transaction;
    for (const listener of [...listeners]) listener(snapshot);
    if (snapshot.status === 'confirmed' || snapshot.status === 'failed') prune();
  }

  const all = (): readonly TransactionSnapshot[] =>
    (sorted ??= Object.freeze(
      [...transactions.values()].map((t) => t.snapshot).sort((a, b) => b.createdAt - a.createdAt),
    ));

  const remove = async (id: string): Promise<void> => {
    const gone = transactions.get(id);
    gone?.stop();
    transactions.delete(id);
    sorted = null;
    if (gone) for (const listener of [...listeners]) listener(gone.snapshot);
    await storage.remove(id);
  };

  const prune = (): void => {
    const finished = all().filter(({ status }) => status === 'confirmed' || status === 'failed');
    for (const { id } of finished.slice(keep)) remove(id).catch(onError);
  };

  const start = (
    name: string,
    chain: AnyChain,
    input: SendInput<unknown, unknown>,
    known: Partial<TransactionRecord>,
  ): Transaction => {
    if (closed) throw new Error('this client is closed');
    const id = input.id ?? crypto.randomUUID();
    const existing = transactions.get(id);
    if (existing) {
      if (existing.snapshot.chain !== name) {
        throw new Error(`the id ${id} already names a transaction on ${existing.snapshot.chain}`);
      }
      return existing;
    }
    const now = Date.now();
    const transaction = adopt(chain, {
      v: 1,
      id,
      chain: name,
      mode: 'send' in input ? 'send' : 'sign',
      status: 'signing',
      hash: null,
      hashes: [],
      payload: null,
      expires: null,
      note: null,
      height: null,
      final: false,
      error: null,
      stage: null,
      detail: null,
      meta: input.meta ?? null,
      attempts: 0,
      signatures: 0,
      until: input.until ?? 'included',
      createdAt: now,
      updatedAt: now,
      sentAt: null,
      ...known,
    });
    transaction.begin(input).catch(onError);
    return transaction;
  };

  const clients = new Map<string, ChainClient>();
  for (const [name, chain] of Object.entries<AnyChain>(options.chains)) {
    if (RESERVED.has(name)) throw new Error(`"${name}" is taken: give the chain another name`);
    clients.set(name, {
      name,
      family: chain.family,
      request: chain.link.request,
      stats: chain.link.stats,
      query: chainQueries(name, chain),
      height: () => chain.height(),
      balance: (address, token) => chain.balance(address, token),
      send: (input: SendInput<unknown, unknown>) => {
        if (!('request' in input)) return start(name, chain, input, {});
        if (!chain.encode) throw new Error(`${name} takes a signed transaction, not a request`);
        return start(name, chain, input, {
          status: 'broadcasting',
          payload: chain.encode(input.request),
        });
      },
      track: (hash, { id = `${name}:${hash}`, ...rest } = {}) =>
        start(
          name,
          chain,
          { ...rest, id, send: () => hash },
          {
            status: 'broadcasting',
            hash,
            hashes: [hash],
            attempts: 1,
            sentAt: Date.now(),
          },
        ),
    });
  }

  const ready = storage.load().then((records) => {
    for (const record of records) {
      const chain = options.chains[record.chain];
      // A chain this client was not given: left as it is, for a client that has it.
      if (!chain || closed || transactions.has(record.id)) continue;
      adopt(chain, record).resume().catch(onError);
    }
    prune();
    const [newest] = all();
    if (newest) for (const listener of [...listeners]) listener(newest);
  });
  ready.catch(onError);

  const core: ClientCore = {
    transactions: {
      all,
      get: (id) => transactions.get(id),
      remove,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    chains: clients,
    ready,
    close: () => {
      closed = true;
      for (const transaction of transactions.values()) transaction.stop();
    },
  };
  return Object.assign(core, Object.fromEntries(clients)) as unknown as Client<Chains>;
}
