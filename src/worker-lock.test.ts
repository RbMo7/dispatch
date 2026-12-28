import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';

import { queryClient } from './db/client.js';
import { config } from './config.js';
import {
  keepWorkerLock,
  tryWorkerLock,
  waitForWorkerLock,
  type WorkerLock,
} from './worker-lock.js';

const logger = pino({ level: 'silent' });
const taken: WorkerLock[] = [];
let key = 0;

/** Each test takes a lock no other test file, and no real worker, knows. */
function setup() {
  key = 1 + Math.floor(Math.random() * 1_000_000_000);
  const tryLock = async () => {
    const lock = await tryWorkerLock(config.databaseUrl, key);
    if (lock) taken.push(lock);
    return lock;
  };
  const deps = {
    tryLock,
    running: true,
    isRunning: () => deps.running,
    sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 5)),
    logger,
  };
  return deps;
}

const holders = () =>
  queryClient<{ pid: number; backend_xmin: string | null }[]>`
    select a.pid, a.backend_xmin from pg_locks l join pg_stat_activity a using (pid)
    where l.locktype = 'advisory' and l.objid = ${key} and l.granted`;

/** Ends the holder's connection, as a database restart would. */
async function dropConnection() {
  const [holder] = await holders();
  await queryClient`select pg_terminate_backend(${holder!.pid})`;
}

afterEach(async () => {
  await Promise.all(taken.splice(0).map((lock) => lock.release()));
});

describe('the worker lock (real Postgres)', () => {
  it('lets one worker have it at a time, and the next one once it is released', async () => {
    const { tryLock } = setup();
    const first = await tryLock();
    expect(first).not.toBeNull();
    expect(await tryLock()).toBeNull();

    await first!.release();

    expect(await tryLock()).not.toBeNull();
  });

  it('holds no snapshot, so it never stops vacuum from cleaning up', async () => {
    await setup().tryLock();

    expect(await holders()).toEqual([{ pid: expect.any(Number) as number, backend_xmin: null }]);
  });

  it('is free again as soon as its connection is lost', async () => {
    const { tryLock } = setup();
    const first = await tryLock();

    await dropConnection();
    await first!.lost;

    expect(await tryLock()).not.toBeNull();
  });

  it('says the database cannot be reached, rather than that another worker is running', async () => {
    await expect(tryWorkerLock('postgres://nobody:none@127.0.0.1:1/none')).rejects.toThrow();
  });
});

describe('waitForWorkerLock', () => {
  it('waits for the other worker to stop, then takes over', async () => {
    const deps = setup();
    const other = await deps.tryLock();
    let mine: WorkerLock | null | undefined;
    const waiting = waitForWorkerLock(deps).then((lock) => (mine = lock));

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(mine).toBeUndefined();
    await other!.release();

    expect(await waiting).not.toBeNull();
  });

  it('gives up when it is told to stop while waiting', async () => {
    const deps = setup();
    await deps.tryLock();
    const waiting = waitForWorkerLock(deps);
    deps.running = false;

    expect(await waiting).toBeNull();
  });
});

describe('keepWorkerLock', () => {
  it('takes the lock again after its connection is lost', async () => {
    const deps = setup();
    const kept = keepWorkerLock((await deps.tryLock())!, deps);

    await dropConnection();
    await expect.poll(() => taken.length).toBe(2);
    expect(await deps.tryLock()).toBeNull();

    deps.running = false;
    await taken[1]!.release();
    expect(await kept).toBe(true);
  });

  it('keeps trying while the database is down', async () => {
    const deps = setup();
    let failures = 3;
    const kept = keepWorkerLock((await deps.tryLock())!, {
      ...deps,
      tryLock: () =>
        failures-- > 0 ? Promise.reject(new Error('connect ECONNREFUSED')) : deps.tryLock(),
    });

    await dropConnection();
    await expect.poll(() => taken.length).toBe(2);

    deps.running = false;
    await taken[1]!.release();
    expect(await kept).toBe(true);
  });

  it('answers false once another worker has taken it', async () => {
    const deps = setup();
    const mine = (await deps.tryLock())!;
    const kept = keepWorkerLock(mine, { ...deps, tryLock: () => Promise.resolve(null) });

    await dropConnection();

    expect(await kept).toBe(false);
  });
});
