import type { Logger } from 'pino';
import postgres from 'postgres';

/**
 * ADR-0041: one worker sends for a database at a time. A second one would
 * assign the same Base nonces and could send an expired payment again beside
 * the first. The number only has to differ from other advisory locks in the
 * same database.
 */
const WORKER_LOCK_KEY = 8_420_001;
const RETRY_MS = 2_000;

export type WorkerLock = {
  /** Settles when the database connection holding the lock is gone, so another worker may take it. */
  lost: Promise<void>;
  release(): Promise<void>;
};

/** Takes the lock, or answers null when another worker has it. Rejects when the database can't be read. */
export type TryWorkerLock = () => Promise<WorkerLock | null>;

/**
 * Held by a transaction left open on a connection of its own, rather than by
 * the session: a transaction keeps its connection through a pooler such as
 * PgBouncer, and the lock always ends with it, so a crashed worker never leaves
 * it behind. It writes nothing and keeps no snapshot, so it does not hold back
 * vacuum.
 */
export async function tryWorkerLock(
  databaseUrl: string,
  key = WORKER_LOCK_KEY,
): Promise<WorkerLock | null> {
  // By default postgres.js closes a connection after 30 to 60 minutes.
  const client = postgres(databaseUrl, { max: 1, max_lifetime: 0, fetch_types: false });
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));

  let answer!: (taken: boolean) => void;
  const answered = new Promise<boolean>((resolve) => (answer = resolve));
  const transaction = client.begin(async (tx) => {
    // A server may end a transaction that sits idle; this one is meant to. And a worker cut off
    // from the network must not hold the lock for hours: Postgres notices in about 30 seconds.
    await tx.unsafe(`
      set local idle_in_transaction_session_timeout = 0;
      set local tcp_keepalives_idle = 15;
      set local tcp_keepalives_interval = 5;
      set local tcp_keepalives_count = 3`);
    // `unsafe` with no parameters is a simple query: a prepared one would keep its snapshot open.
    const [row] = await tx.unsafe<{ taken: boolean }[]>(
      `select pg_try_advisory_xact_lock(${key}) as taken`,
    );
    answer(row?.taken === true);
    if (row?.taken) await released;
  });
  // Ends when the lock is released, or when the connection is lost.
  const over = transaction.then(
    () => {},
    () => {},
  );

  // `transaction` settles first only when it fails: before the answer, that is the error to report.
  const taken = await Promise.race([answered, transaction.then(() => false)]).catch(
    async (cause: unknown) => {
      await client.end({ timeout: 1 });
      throw cause;
    },
  );
  const close = async () => {
    release();
    await over;
    await client.end({ timeout: 1 });
  };
  if (taken) return { lost: over, release: close };
  await close();
  return null;
}

type Deps = {
  tryLock: TryWorkerLock;
  isRunning: () => boolean;
  sleep: (ms: number) => Promise<void>;
  logger: Logger;
};

/** Waits for the lock, so a new worker can start before the old one has stopped. Null when told to stop first. */
export async function waitForWorkerLock(deps: Deps): Promise<WorkerLock | null> {
  const { tryLock, isRunning, sleep, logger } = deps;
  let waiting = false;
  while (isRunning()) {
    const lock = await tryLock();
    if (lock) {
      if (waiting) logger.info('the other worker has stopped; this one takes over');
      return lock;
    }
    if (!waiting) {
      logger.warn(
        'another worker is already running on this database; waiting for it to stop. Run one worker per engine',
      );
      waiting = true;
    }
    await sleep(RETRY_MS);
  }
  return null;
}

/**
 * Keeps the lock while the worker runs, taking it again after a dropped
 * connection or a database restart. Returns `false` once another worker has it:
 * this one must then stop.
 */
export async function keepWorkerLock(held: WorkerLock, deps: Deps): Promise<boolean> {
  const { tryLock, isRunning, sleep, logger } = deps;
  let lock = held;
  for (;;) {
    await lock.lost;
    if (!isRunning()) return true;
    logger.warn('lost the database connection that marks this worker as the only one');
    let retaken: WorkerLock | null | undefined;
    while (retaken === undefined) {
      try {
        retaken = await tryLock();
      } catch (cause) {
        logger.warn({ err: cause }, 'the database is not reachable yet');
        await sleep(RETRY_MS);
        if (!isRunning()) return true;
      }
    }
    if (!retaken) return false;
    logger.info('this worker is the only one again');
    lock = retaken;
  }
}
