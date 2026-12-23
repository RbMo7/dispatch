import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createClient,
  memoryStorage,
  Refused,
  TransactionError,
  type Client,
} from '../src/index.js';
import type { TransactionRecord } from '../src/record.js';
import type { Storage } from '../src/storage.js';
import { confirmed, FakeChain, until } from './support/fake-chain.js';

let chain: FakeChain;
let storage: Storage;
let client: Client<{ fake: FakeChain }>;
const open: { close(): void }[] = [];

function connect(options: { chain?: FakeChain; storage?: Storage; keep?: number } = {}) {
  const made = createClient({
    chains: { fake: options.chain ?? chain },
    storage: options.storage ?? storage,
    ...(options.keep === undefined ? {} : { keep: options.keep }),
  });
  open.push(made);
  return made;
}

beforeEach(() => {
  chain = new FakeChain();
  storage = memoryStorage();
  client = connect();
});
afterEach(() => {
  for (const made of open.splice(0)) made.close();
  vi.useRealTimers();
});

const stored = async (id: string, from = storage) => (await from.read(id))!;

describe('sending', () => {
  it('signs, writes the bytes and the hash down, sends, and confirms', async () => {
    let writtenBeforeSend: TransactionRecord | null = null;
    chain.onBroadcast = async () => {
      writtenBeforeSend = await storage.read('t1');
      chain.sees = () => confirmed;
      return {};
    };
    const seen: string[] = [];
    const transaction = client.fake.send({ id: 't1', sign: () => 'aa', meta: { order: 7 } });
    transaction.subscribe(({ status }) => seen.push(status));

    const landed = await transaction.wait();

    expect(writtenBeforeSend).toMatchObject({ payload: 'aa', hash: 'hash-of-aa', attempts: 1 });
    expect(landed).toMatchObject({
      status: 'confirmed',
      hash: 'hash-of-aa',
      height: '7',
      meta: { order: 7 },
      error: null,
    });
    expect([...new Set(seen)]).toEqual(['signing', 'broadcasting', 'confirmed']);
  });

  it('takes signed bytes as well as text', async () => {
    chain.sees = () => confirmed;
    const landed = await client.fake.send({ sign: () => new Uint8Array([1, 255]) }).wait();
    expect(landed.hash).toBe('hash-of-01ff');
  });

  it('sends nothing, and says so, when signing is refused', async () => {
    const transaction = client.fake.send({
      sign: () => Promise.reject(new Error('User rejected the request')),
    });
    const error = await transaction.wait().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(TransactionError);
    expect(error).toMatchObject({ code: 'SIGN_REJECTED', safeToRetry: true });
    expect(chain.sent).toEqual([]);
  });

  it('sends nothing when the transaction cannot be written down', async () => {
    const full = {
      ...memoryStorage(),
      update: () => Promise.reject(new Error('the disk is full')),
    };
    const transaction = connect({ storage: full }).fake.send({ sign: () => 'aa' });
    await expect(transaction.wait()).rejects.toMatchObject({
      code: 'STORAGE_FAILED',
      safeToRetry: true,
    });
    expect(chain.sent).toEqual([]);
  });

  it('fails when the first send is refused outright', async () => {
    chain.onBroadcast = () => Promise.reject(new Refused('insufficient funds'));
    await expect(client.fake.send({ sign: () => 'aa' }).wait()).rejects.toMatchObject({
      code: 'REFUSED',
      safeToRetry: true,
      message: 'insufficient funds',
    });
  });

  it('keeps going after a send with no answer, and never takes a later refusal for a failure', async () => {
    chain.onBroadcast = (_payload, attempt) => {
      if (attempt === 1) return Promise.reject(new Error('timed out'));
      // The first send did arrive, so the chain calls the second a duplicate.
      if (attempt === 2) return Promise.reject(new Refused('nonce too low'));
      chain.sees = () => confirmed;
      return Promise.resolve({});
    };
    const landed = await client.fake.send({ sign: () => 'aa' }).wait();
    expect(landed.attempts).toBe(3);
    expect(chain.sent.map(({ payload }) => payload)).toEqual(['aa', 'aa', 'aa']);
  });

  it('stops resending once a node has it', async () => {
    chain.sees = () => ({ state: 'pending' });
    const transaction = client.fake.send({ sign: () => 'aa' });
    await until(() => chain.looks.length > 12);
    expect(chain.sent).toHaveLength(1);
    expect(transaction.snapshot.stage).toBe('pending');
  });

  it('learns the hash from the chain when it cannot be worked out here', async () => {
    chain.hashOf = () => undefined;
    chain.onBroadcast = () => {
      chain.sees = () => confirmed;
      return Promise.resolve({ hash: 'from-the-chain' });
    };
    const landed = await client.fake.send({ sign: () => 'aa' }).wait();
    expect(landed.hash).toBe('from-the-chain');
  });

  it('keeps the hash worked out from the bytes when a node answers with another', async () => {
    chain.onBroadcast = () => Promise.resolve({ hash: 'something-else' });
    chain.sees = ({ hash }) => (hash === 'hash-of-aa' ? confirmed : { state: 'missing' });
    await expect(client.fake.send({ sign: () => 'aa' }).wait()).resolves.toMatchObject({
      hash: 'hash-of-aa',
    });
  });

  it('reports a transaction the chain undid', async () => {
    chain.sees = () => ({ state: 'reverted', message: 'reverted in block 9' });
    await expect(client.fake.send({ sign: () => 'aa' }).wait()).rejects.toMatchObject({
      code: 'REVERTED',
      hash: 'hash-of-aa',
    });
  });

  it('says when the chain cannot be reached, and carries on when it can', async () => {
    chain.sees = () => Promise.reject(new Error('offline'));
    const transaction = client.fake.send({ sign: () => 'aa' });
    await until(() => transaction.snapshot.stage === 'unreachable');
    expect(transaction.snapshot.status).toBe('broadcasting');
    chain.sees = () => confirmed;
    await expect(transaction.wait()).resolves.toMatchObject({ status: 'confirmed', stage: null });
  });
});

describe('one id, one transaction', () => {
  it('gives back the first one when the same id is sent again', async () => {
    chain.sees = () => confirmed;
    const sign = vi.fn(() => 'aa');
    const first = client.fake.send({ id: 'order-1', sign });
    const second = client.fake.send({ id: 'order-1', sign });
    expect(second).toBe(first);
    await first.wait();
    expect(sign).toHaveBeenCalledTimes(1);
    expect(chain.sent).toHaveLength(1);
  });

  it('does so across a restart, even when asked before the old ones are read back', async () => {
    chain.sees = () => confirmed;
    await client.fake.send({ id: 'order-1', sign: () => 'aa' }).wait();
    client.close();

    const sign = vi.fn(() => 'bb');
    const again = connect().fake.send({ id: 'order-1', sign });
    await expect(again.wait()).resolves.toMatchObject({ hash: 'hash-of-aa' });
    expect(sign).not.toHaveBeenCalled();
    expect(chain.sent).toHaveLength(1);
  });

  it('refuses an id that names a transaction on another chain', async () => {
    const two = createClient({ chains: { a: chain, b: new FakeChain() }, storage });
    open.push(two);
    two.a.send({ id: 'x', sign: () => 'aa' });
    expect(() => two.b.send({ id: 'x', sign: () => 'aa' })).toThrow(
      'already names a transaction on a',
    );
  });
});

describe('expiry', () => {
  const dead = (): { state: 'dead'; reason: 'EXPIRED'; message: string } => ({
    state: 'dead',
    reason: 'EXPIRED',
    message: 'its blockhash expired',
  });

  it('fails, safe to retry, once it provably cannot land', async () => {
    chain.sees = dead;
    await expect(client.fake.send({ sign: () => 'aa' }).wait()).rejects.toMatchObject({
      code: 'EXPIRED',
      safeToRetry: true,
    });
  });

  it('is signed again as often as asked, each time only after the last one is dead', async () => {
    chain.sees = ({ hash }) => (hash === 'hash-of-sig3' ? confirmed : dead());
    const landed = await client.fake
      .send({
        renew: 3,
        sign: async ({ signature, lifetime }) => {
          expect(await lifetime()).toEqual({ blockhash: 'recent' });
          return `sig${signature}`;
        },
      })
      .wait();
    expect(landed.hashes).toEqual(['hash-of-sig1', 'hash-of-sig2', 'hash-of-sig3']);
    expect(chain.sent.map(({ payload }) => payload)).toEqual(['sig1', 'sig2', 'sig3']);
  });

  it('stops when the renewals are used up', async () => {
    chain.sees = dead;
    const transaction = client.fake.send({ renew: 1, sign: ({ signature }) => `sig${signature}` });
    await expect(transaction.wait()).rejects.toMatchObject({ code: 'EXPIRED' });
    expect(chain.sent).toHaveLength(2);
  });

  it('never signs again for a replaced one, since its nonce went to something else', async () => {
    chain.sees = () => ({ state: 'dead', reason: 'REPLACED', message: 'another took its nonce' });
    const sign = vi.fn(() => 'aa');
    await expect(client.fake.send({ renew: 3, sign }).wait()).rejects.toMatchObject({
      code: 'REPLACED',
    });
    expect(sign).toHaveBeenCalledTimes(1);
  });
});

describe('giving up', () => {
  it('abandons, unsafe to retry, and still reports it when it lands later', async () => {
    vi.useFakeTimers();
    chain.sees = () => ({ state: 'pending' });
    const transaction = client.fake.send({ sign: () => 'aa' });
    const gaveUp = transaction.wait().catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(chain.abandonMs + 1_000);
    expect(await gaveUp).toMatchObject({ code: 'TIMEOUT', safeToRetry: false });
    expect(transaction.snapshot.status).toBe('abandoned');

    chain.sees = () => confirmed;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(transaction.snapshot).toMatchObject({ status: 'confirmed', error: null });
  });

  it('does not count time spent waiting on people', async () => {
    vi.useFakeTimers();
    chain.sees = () => ({ state: 'held', stage: 'awaiting_approval' });
    const transaction = client.fake.send({ sign: () => 'aa' });
    await vi.advanceTimersByTimeAsync(chain.abandonMs * 5);
    expect(transaction.snapshot).toMatchObject({
      status: 'broadcasting',
      stage: 'awaiting_approval',
    });
  });
});

describe('finality', () => {
  it('waits past inclusion when asked, and notices a block that was rolled back', async () => {
    chain.sees = () => confirmed;
    const transaction = client.fake.send({ until: 'final', sign: () => 'aa' });
    await until(() => transaction.snapshot.stage === 'included');
    expect(transaction.snapshot).toMatchObject({ status: 'broadcasting', height: '7' });

    chain.sees = () => ({ state: 'missing' });
    await until(() => transaction.snapshot.height === null);
    await until(() => chain.sent.length === 2, 'the resend');

    chain.sees = () => ({ state: 'confirmed', height: 9, final: true });
    await expect(transaction.wait()).resolves.toMatchObject({ height: '9', final: true });
  });
});

describe('a wallet that sends by itself', () => {
  it('tracks the hash it gives', async () => {
    chain.sees = () => confirmed;
    await expect(
      client.fake.send({ send: () => Promise.resolve('0xabc') }).wait(),
    ).resolves.toMatchObject({
      hash: '0xabc',
    });
    expect(chain.sent).toEqual([]);
  });

  it('knows a refusal in the wallet, however deep the SDK wrapped it, from a lost answer', async () => {
    const refused = new Error('send failed', {
      cause: Object.assign(new Error('no'), { code: 4001 }),
    });
    await expect(
      client.fake.send({ send: () => Promise.reject(refused) }).wait(),
    ).rejects.toMatchObject({ code: 'SIGN_REJECTED', safeToRetry: true });

    const lost = client.fake.send({ send: () => Promise.reject(new Error('the wallet closed')) });
    await expect(lost.wait()).rejects.toMatchObject({ code: 'UNKNOWN_SEND', safeToRetry: false });
    expect(lost.snapshot.status).toBe('abandoned');
  });

  it('follows a speed-up to the hash that landed', async () => {
    chain.sees = () => ({ ...confirmed, hash: '0xfaster' }) as typeof confirmed;
    const landed = await client.fake.send({ send: () => '0xslow' }).wait();
    expect(landed).toMatchObject({ hash: '0xfaster', hashes: ['0xslow', '0xfaster'] });
  });
});

describe('after a restart', () => {
  it('looks before it sends again, and finds the one that landed meanwhile', async () => {
    chain.onBroadcast = () => new Promise(() => {});
    client.fake.send({ id: 't1', sign: () => 'aa' });
    await until(() => chain.sent.length === 1);
    client.close();

    const later = new FakeChain();
    later.sees = () => confirmed;
    const next = connect({ chain: later });
    await next.ready;
    await expect(next.transactions.get('t1')!.wait()).resolves.toMatchObject({
      hash: 'hash-of-aa',
    });
    expect(later.sent).toEqual([]);
  });

  it('sends the same bytes when the crash came between writing and sending', async () => {
    chain.onBroadcast = () => new Promise(() => {});
    client.fake.send({ id: 't1', sign: () => 'aa' });
    await until(() => chain.sent.length === 1);
    client.close();

    const later = new FakeChain();
    later.onBroadcast = () => {
      later.sees = () => confirmed;
      return Promise.resolve({});
    };
    const next = connect({ chain: later });
    await next.ready;
    await next.transactions.get('t1')!.wait();
    expect(later.sent).toEqual([{ payload: 'aa', attempt: 2 }]);
  });

  it('knows an unsigned one was never sent, and that a wallet may have sent one', async () => {
    client.fake.send({ id: 'signing', sign: () => new Promise<string>(() => {}) });
    client.fake.send({ id: 'in-wallet', send: () => new Promise<string>(() => {}) });
    await until(() => client.transactions.get('in-wallet')!.snapshot.status === 'signing');
    await vi.waitFor(async () => expect((await stored('in-wallet')).signatures).toBe(1));
    client.close();

    const next = connect();
    await next.ready;
    await expect(next.transactions.get('signing')!.wait()).rejects.toMatchObject({
      code: 'INTERRUPTED',
      safeToRetry: true,
    });
    await expect(next.transactions.get('in-wallet')!.wait()).rejects.toMatchObject({
      code: 'UNKNOWN_SEND',
      safeToRetry: false,
    });
  });
});

describe('the list', () => {
  it('is newest first, tells listeners, and forgets the oldest finished ones', async () => {
    chain.sees = () => confirmed;
    const small = connect({ keep: 2 });
    const changes: string[] = [];
    small.transactions.subscribe(({ id, status }) => changes.push(`${id} ${status}`));
    for (const id of ['a', 'b', 'c']) {
      await small.fake.send({ id, sign: () => id }).wait();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(small.transactions.all().map(({ id }) => id)).toEqual(['c', 'b']);
    expect(changes).toContain('c confirmed');
    await vi.waitFor(async () => expect(await storage.read('a')).toBeNull());
  });
});
