import type { TransactionRecord } from './record.js';

/** Where transactions are written down before they are sent. */
export interface Storage {
  /** Answers false, and changes nothing, when the id is already there: that is what makes one id one transaction. */
  create(record: TransactionRecord): Promise<boolean>;
  update(record: TransactionRecord): Promise<void>;
  read(id: string): Promise<TransactionRecord | null>;
  remove(id: string): Promise<void>;
  load(): Promise<TransactionRecord[]>;
  /**
   * Takes charge of a transaction, for as long as this process or tab lives
   * or until `release`. Answers false while another one has it. Only the one
   * in charge sends, signs again or settles, so two tabs never both act.
   */
  claim(id: string): Promise<boolean>;
  release(id: string): void;
}

/** Keeps transactions for as long as the process lives. The default, and enough only when losing track on a reload is acceptable. */
export function memoryStorage(): Storage {
  const records = new Map<string, TransactionRecord>();
  return {
    create: (record) => {
      if (records.has(record.id)) return Promise.resolve(false);
      records.set(record.id, record);
      return Promise.resolve(true);
    },
    update: (record) => Promise.resolve(void records.set(record.id, record)),
    read: (id) => Promise.resolve(records.get(id) ?? null),
    remove: (id) => Promise.resolve(void records.delete(id)),
    load: () => Promise.resolve([...records.values()]),
    // Nobody else can see this memory.
    claim: () => Promise.resolve(true),
    release: () => {},
  };
}

type WebStorage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;
type Locks = Pick<LockManager, 'request'>;

/**
 * Keeps transactions in the browser, one key each, so a reload or a closed tab
 * loses nothing. Uses `localStorage` unless told otherwise, and falls back to
 * memory where there is none, as on a server.
 *
 * Tabs share it, and the browser's Web Locks decide which one is in charge of
 * each transaction. A page served without HTTPS has no Web Locks, so there
 * every tab believes it is the only one.
 */
export function webStorage(
  options: { storage?: WebStorage; prefix?: string; locks?: Locks } = {},
): Storage {
  const web = options.storage ?? browserStorage();
  if (!web) return memoryStorage();
  const prefix = options.prefix ?? 'dispatch:tx:';
  const locks = options.locks ?? (globalThis.navigator as Navigator | undefined)?.locks;
  const releases = new Map<string, () => void>();
  // Runs when called, so a full or blocked storage rejects instead of throwing at the caller.
  const run = async <T>(work: () => T): Promise<T> => Promise.resolve(work());
  return {
    create: (record) =>
      run(() => {
        if (web.getItem(prefix + record.id) !== null) return false;
        web.setItem(prefix + record.id, JSON.stringify(record));
        return true;
      }),
    update: (record) => run(() => web.setItem(prefix + record.id, JSON.stringify(record))),
    read: (id) => run(() => parseRecord(web.getItem(prefix + id))),
    remove: (id) => run(() => web.removeItem(prefix + id)),
    claim: (id) => {
      if (!locks || releases.has(id)) return Promise.resolve(true);
      return new Promise((resolve, reject) => {
        locks
          .request(prefix + id, { ifAvailable: true }, (lock) => {
            resolve(lock !== null);
            if (!lock) return undefined;
            // The browser keeps the lock until this settles, or the tab goes away.
            return new Promise<void>((done) => releases.set(id, done));
          })
          .catch(reject);
      });
    },
    release: (id) => {
      releases.get(id)?.();
      releases.delete(id);
    },
    load: () =>
      run(() => {
        const records: TransactionRecord[] = [];
        for (let i = 0; i < web.length; i++) {
          const key = web.key(i);
          if (!key?.startsWith(prefix)) continue;
          const record = parseRecord(web.getItem(key));
          if (record) records.push(record);
        }
        return records;
      }),
  };
}

function browserStorage(): WebStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    // A page with site data blocked throws on the very mention of it.
    return undefined;
  }
}

/** Null for text that is not a record this version wrote. */
export function parseRecord(text: string | null): TransactionRecord | null {
  if (text === null) return null;
  try {
    const record = JSON.parse(text) as Partial<TransactionRecord>;
    return record.v === 1 && typeof record.id === 'string' ? (record as TransactionRecord) : null;
  } catch {
    return null;
  }
}
