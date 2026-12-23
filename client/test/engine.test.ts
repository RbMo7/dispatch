import { describe, expect, it } from 'vitest';

import { createClient } from '../src/client.js';
import { engine } from '../src/engine.js';
import { fakeNode } from './support/fake-node.js';

const payment = {
  chain: 'base',
  items: [{ type: 'payment', recipient: '0xb0b', asset: 'USDC', amount: '1000000' }],
} as const;

/** An engine that gives each status in turn, then stays on the last. */
function engineThat(
  statuses: object[],
  reply: { status: number; body: unknown } = { status: 202, body: { dispatchId: 'd1' } },
) {
  const headers: Headers[] = [];
  let at = 0;
  const node = fakeNode({
    rest: (path) =>
      path === '/v1/dispatch' ? reply : statuses[Math.min(at++, statuses.length - 1)],
  });
  const client = createClient({
    chains: {
      money: engine({
        url: 'http://engine.invalid',
        token: 'secret',
        pollMs: 1,
        fetch: (input, init) => {
          headers.push(new Headers(init?.headers));
          return node.fetch(input, init);
        },
      }),
    },
  });
  return { client, node, headers };
}

describe('the engine as a chain', () => {
  it('sends a request under its id, and follows it through an approval', async () => {
    const { client, node, headers } = engineThat([
      { status: 'queued', items: [{ status: 'awaiting_approval' }] },
      { status: 'broadcast', items: [{ status: 'broadcast', transactionHash: '0x1' }] },
      { status: 'confirmed', items: [{ status: 'confirmed', transactionHash: '0x1' }] },
    ]);
    const stages: (string | null)[] = [];
    const sent = client.money.send({ id: 'invoice-42', request: payment });
    sent.subscribe(({ stage }) => stages.push(stage));
    expect(await sent.wait()).toMatchObject({ status: 'confirmed', hash: 'd1', final: true });
    expect(stages).toContain('awaiting_approval');
    expect(headers[0]!.get('idempotency-key')).toBe('invoice-42');
    expect(headers[0]!.get('authorization')).toBe('Bearer secret');
    expect(JSON.parse(node.asked[0]!.body)).toEqual(payment);
    expect(node.asked.filter(({ path }) => path === '/v1/dispatch')).toHaveLength(1);
  });

  it.each([
    [
      'refused',
      [],
      { status: 400, body: { code: 'UNKNOWN_ASSET', message: 'no such asset' } },
      'REFUSED',
      true,
    ],
    [
      'every item failed',
      [
        {
          status: 'failed',
          items: [{ status: 'failed', error: { code: 'REVERTED', message: 'no' } }],
        },
      ],
      undefined,
      'REVERTED',
      true,
    ],
    ['cancelled', [{ status: 'cancelled', items: [] }], undefined, 'CANCELLED', true],
    [
      'some items landed',
      [{ status: 'partial', items: [{ status: 'confirmed' }, { status: 'failed' }] }],
      undefined,
      'PARTIAL',
      false,
    ],
    [
      'an item may still land',
      [{ status: 'failed', items: [{ status: 'abandoned' }] }],
      undefined,
      'TIMEOUT',
      false,
    ],
  ] as const)(
    '%s: says whether it is safe to send again',
    async (_what, statuses, reply, code, safeToRetry) => {
      const { client } = engineThat([...statuses], reply);
      await expect(client.money.send({ request: payment }).wait()).rejects.toMatchObject({
        code,
        safeToRetry,
      });
      client.close();
    },
  );
});
