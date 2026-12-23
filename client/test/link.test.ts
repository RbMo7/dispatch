import { afterEach, describe, expect, it } from 'vitest';

import { Refused, RpcError, TransportError } from '../src/errors.js';
import { gather, Link } from '../src/link.js';
import { rpcServer, type Answer, type RpcServer } from './support/rpc-server.js';

const servers: RpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const echo = (call: { method: string; params?: unknown }): Answer => ({
  result: [call.method, call.params],
});

async function node(answer = echo): Promise<RpcServer> {
  const server = await rpcServer(answer);
  servers.push(server);
  return server;
}

const many = (link: Link, count: number) =>
  Promise.all(
    Array.from({ length: count }, (_, i) => link.request({ method: 'get', params: [i] })),
  );

describe('batching and sharing', () => {
  it('puts calls made together in one HTTP request, and gives each its own answer', async () => {
    const server = await node();
    const link = new Link(server.url);
    const answers = await many(link, 50);
    expect(answers[31]).toEqual(['get', [31]]);
    expect(server.requests).toHaveLength(1);
  });

  it('asks once for equal calls in flight, and again once they are answered', async () => {
    const server = await node();
    const link = new Link(server.url);
    const same = () => link.request({ method: 'height' });
    await Promise.all([same(), same(), same()]);
    expect(server.requests.flat()).toHaveLength(1);
    expect(link.stats).toMatchObject({ calls: 3, shared: 2 });
    await same();
    expect(server.requests.flat()).toHaveLength(2);
  });

  it('sends one call bare, for nodes that take no arrays', async () => {
    const server = await node();
    await new Link(server.url).request({ method: 'height' });
    expect(server.arrays).toEqual([false]);
  });

  it.each([
    ['an error object', 200, '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"no"}}'],
    [
      'a 500 that says so',
      500,
      '{"message":"Batch of more than 3 requests are not allowed","code":31}',
    ],
    ['a 413', 413, 'too large'],
    [
      'a one-entry array',
      200,
      '[{"jsonrpc":"2.0","id":null,"error":{"code":-32014,"message":"max"}}]',
    ],
  ])(
    'finds the batch size a node will take when it refuses with %s',
    async (_name, status, body) => {
      const server = await node();
      server.refuse = (calls) => (calls.length > 3 ? { status, body } : undefined);
      const link = new Link(server.url);
      expect((await many(link, 20))[19]).toEqual(['get', [19]]);
      const learning = server.requests.length;
      await many(link, 9);
      // It remembers: nothing over the size is tried again.
      expect(server.requests.slice(learning).every((calls) => calls.length <= 3)).toBe(true);
    },
  );

  it('asks again only for the calls a rate limit turned away', async () => {
    const server = await node();
    let limited = true;
    server.answer = (call) =>
      limited && (call.params as number[])[0] === 2
        ? ((limited = false), { error: { code: -32005, message: 'limit exceeded' } })
        : echo(call);
    const answers = await many(new Link(server.url), 5);
    expect(answers[2]).toEqual(['get', [2]]);
    expect(server.requests.map((calls) => calls.length)).toEqual([5, 1]);
  });

  it('passes the node’s own error on, without asking anyone else', async () => {
    const [first, second] = [await node(), await node()];
    first.answer = () => ({ error: { code: 3, message: 'execution reverted', data: '0x08' } });
    const link = new Link([first.url, second.url]);
    const error = await link.request({ method: 'call' }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ code: 3, data: '0x08' });
    expect(second.requests).toEqual([]);
  });
});

describe('several endpoints', () => {
  it('moves to the next when one fails, and leaves a failing one alone for a while', async () => {
    const [bad, good] = [await node(), await node()];
    bad.refuse = () => ({ status: 503, body: 'down' });
    const link = new Link([bad.url, good.url], { hedge: false });
    for (let i = 0; i < 6; i++) await link.request({ method: 'get', params: [i] });
    expect(good.requests).toHaveLength(6);
    expect(bad.requests).toHaveLength(3);
  });

  it('takes the faster answer when one is slow, and stops asking the slow one first', async () => {
    const [slow, fast] = [await node(), await node()];
    const link = new Link([slow.url, fast.url]);
    for (let i = 0; i < 30; i++) await link.request({ method: 'get', params: [i] });
    slow.delayMs = 2_000;
    const startedAt = Date.now();
    await link.request({ method: 'late' });
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(link.stats.hedged).toBe(1);
  });

  it('never doubles more than about a tenth of the reads', async () => {
    const [slow, other] = [await node(), await node()];
    slow.delayMs = other.delayMs = 60;
    const link = new Link([slow.url, other.url]);
    // Teaches it to expect an answer at once, so every later read looks slow.
    (link as unknown as { endpoints: { latency: number }[] }).endpoints.forEach(
      (e) => (e.latency = 1),
    );
    for (let i = 0; i < 20; i++) {
      await link.request({ method: 'get', params: [i] });
      (link as unknown as { endpoints: { latency: number }[] }).endpoints.forEach(
        (e) => (e.latency = 1),
      );
    }
    expect(link.stats.hedged).toBeLessThanOrEqual(3);
  });

  it('gives up with a TransportError when nobody answers', async () => {
    const link = new Link('http://127.0.0.1:1', { retries: 1 });
    await expect(link.request({ method: 'height' })).rejects.toBeInstanceOf(TransportError);
  });

  it('does not wait past its timeout', async () => {
    const server = await node();
    server.delayMs = 5_000;
    const link = new Link(server.url, { timeoutMs: 50, retries: 0 });
    await expect(link.request({ method: 'height' })).rejects.toThrow('no answer in 50 ms');
  });
});

describe('everywhere', () => {
  const send = (link: Link) =>
    link.everywhere(async (endpoint) => {
      try {
        return await endpoint.request<unknown>({ method: 'send' });
      } catch (cause) {
        throw cause instanceof RpcError ? new Refused(cause.message) : cause;
      }
    });
  const refuse = (): Answer => ({ error: { code: -32000, message: 'nonce too low' } });

  it('reaches every endpoint, and one that takes it is enough', async () => {
    const [refusing, taking] = [await node(refuse), await node()];
    taking.delayMs = 30;
    await expect(send(new Link([refusing.url, taking.url]))).resolves.toEqual(['send', null]);
    expect(refusing.requests).toHaveLength(1);
  });

  it('is refused only when every endpoint refused', async () => {
    const [one, two] = [await node(refuse), await node(refuse)];
    await expect(send(new Link([one.url, two.url]))).rejects.toBeInstanceOf(Refused);
    // One that did not answer may have passed the bytes on.
    two.refuse = () => ({ status: 502, body: '' });
    await expect(send(new Link([one.url, two.url]))).rejects.toBeInstanceOf(TransportError);
  });
});

describe('gather', () => {
  it('joins single lookups into calls of at most the size given, one place per key', async () => {
    const loads: string[][] = [];
    const lookup = gather<string, string>(3, (keys) => {
      loads.push(keys);
      return Promise.resolve(keys.map((key) => key.toUpperCase()));
    });
    expect(await Promise.all(['a', 'b', 'a', 'c', 'd'].map(lookup))).toEqual([
      'A',
      'B',
      'A',
      'C',
      'D',
    ]);
    expect(loads).toEqual([['a', 'b', 'c'], ['d']]);
  });
});
