import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createClient, memoryStorage, webStorage } from '../src/index.js';
import { fileStorage } from '../src/node.js';
import type { TransactionRecord } from '../src/record.js';
import type { Storage } from '../src/storage.js';
import { confirmed, FakeChain, until } from './support/fake-chain.js';

const record = (id: string, patch: Partial<TransactionRecord> = {}): TransactionRecord => ({
  v: 1,
  id,
  chain: 'fake',
  mode: 'sign',
  status: 'broadcasting',
  hash: 'h',
  hashes: ['h'],
  payload: 'aa',
  expires: null,
  note: null,
  height: null,
  final: false,
  error: null,
  stage: null,
  detail: null,
  meta: null,
  attempts: 1,
  signatures: 1,
  until: 'included',
  createdAt: 1,
  updatedAt: 1,
  sentAt: 1,
  ...patch,
});

/** localStorage, as a page sees it. */
function fakeWeb() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    key: (at: number) => [...map.keys()][at] ?? null,
    get length() {
      return map.size;
    },
  };
}

/** The browser's Web Locks, shared by every tab of a page: only `ifAvailable`, which is all that is used. */
function fakeLocks() {
  const held = new Set<string>();
  return {
    request: async (name: string, _options: unknown, use: (lock: unknown) => unknown) => {
      if (held.has(name)) return use(null);
      held.add(name);
      try {
        return await use({ name });
      } finally {
        held.delete(name);
      }
    },
  } as unknown as LockManager;
}

const folders: string[] = [];
const folder = () => {
  const made = mkdtempSync(path.join(tmpdir(), 'dispatch-client-'));
  folders.push(made);
  return made;
};
afterEach(() => {
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true });
});

const kinds: [string, () => Storage][] = [
  ['memoryStorage', () => memoryStorage()],
  ['webStorage', () => webStorage({ storage: fakeWeb(), locks: fakeLocks() })],
  ['fileStorage', () => fileStorage(folder())],
];

describe.each(kinds)('%s', (_name, make) => {
  it('creates an id once, and reads, updates, lists and removes it', async () => {
    const storage = make();
    expect(await storage.create(record('../a b.c'))).toBe(true);
    expect(await storage.create(record('../a b.c', { hash: 'other' }))).toBe(false);
    expect((await storage.read('../a b.c'))?.hash).toBe('h');
    await storage.update(record('../a b.c', { hash: 'new' }));
    await storage.create(record('b'));
    expect((await storage.load()).map(({ id, hash }) => `${id} ${hash}`).sort()).toEqual([
      '../a b.c new',
      'b h',
    ]);
    await storage.remove('b');
    expect(await storage.read('b')).toBeNull();
    expect(await storage.load()).toHaveLength(1);
  });

  it('can be claimed again by whoever has it, and after a release', async () => {
    const storage = make();
    expect(await storage.claim('a')).toBe(true);
    expect(await storage.claim('a')).toBe(true);
    storage.release('a');
    // A browser frees a lock a moment after it is let go.
    await vi.waitFor(async () => expect(await storage.claim('a')).toBe(true));
  });
});

describe('webStorage', () => {
  it('ignores what it did not write', async () => {
    const web = fakeWeb();
    web.setItem('theme', 'dark');
    web.setItem('dispatch:tx:broken', '{');
    web.setItem('dispatch:tx:newer', '{"v":2,"id":"newer"}');
    expect(await webStorage({ storage: web }).load()).toEqual([]);
  });

  it('rejects, rather than throws, when it is full', async () => {
    const web = {
      ...fakeWeb(),
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    await expect(webStorage({ storage: web }).create(record('a'))).rejects.toThrow('Quota');
  });

  it('lets one tab act and the other follow, and hands over when the first goes away', async () => {
    const web = fakeWeb();
    const locks = fakeLocks();
    const [first, second] = [new FakeChain(), new FakeChain()];
    const tabA = createClient({
      chains: { fake: first },
      storage: webStorage({ storage: web, locks }),
    });
    tabA.fake.send({ id: 't', sign: () => 'aa' });
    await until(() => first.sent.length > 0);

    const tabB = createClient({
      chains: { fake: second },
      storage: webStorage({ storage: web, locks }),
    });
    await tabB.ready;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(second.looks).toEqual([]);

    tabA.close();
    second.sees = () => confirmed;
    await expect(tabB.transactions.get('t')!.wait()).resolves.toMatchObject({
      status: 'confirmed',
    });
    tabB.close();
  });
});

describe('fileStorage', () => {
  it('leaves a transaction to a living process, and takes over from one that is gone', async () => {
    const at = folder();
    const storage = fileStorage(at);
    // This test's own parent is alive, and is not this process.
    writeFileSync(path.join(at, 'a.lock'), String(process.ppid));
    expect(await storage.claim('a')).toBe(false);

    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(path.join(at, 'a.lock'), String(gone));
    expect(await storage.claim('a')).toBe(true);
    storage.release('a');
    expect(readdirSync(at)).toEqual([]);
  });

  it('takes over a lock with its own number from before a restart, as in a container', async () => {
    const at = folder();
    writeFileSync(path.join(at, 'a.lock'), String(process.pid));
    expect(await fileStorage(at).claim('a')).toBe(true);
  });

  it('keeps two users in one process apart', async () => {
    const at = folder();
    const [one, two] = [fileStorage(at), fileStorage(at)];
    expect(await one.claim('a')).toBe(true);
    expect(await two.claim('a')).toBe(false);
    one.release('a');
    expect(await two.claim('a')).toBe(true);
  });
});
