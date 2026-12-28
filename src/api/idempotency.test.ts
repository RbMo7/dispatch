import { describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { registryFromConfig } from '../asset-registry/configured-assets.js';
import { StubChainHandler } from '../chain-handler/stub-chain-handler.js';
import { ChainRegistry } from '../chain-registry/chain-registry.js';
import { ok } from '../domain/result.js';
import { InMemoryDispatchStore } from '../repository/in-memory-dispatch-store.js';

const AGGREGATOR = '0xcA11bde05977b3631167028862bE2a173976CA11';
const pay = (amount: string, extra: Record<string, unknown> = {}) => ({
  type: 'payment',
  recipient: '0xalice',
  asset: 'ETH',
  amount,
  ...extra,
});
const call = (data: string) => ({ type: 'call', to: '0xabc', data, value: '0' });

async function setup(options: { defaultRetryPolicy?: boolean } = {}) {
  const store = new InMemoryDispatchStore();
  const handler = Object.assign(new StubChainHandler(), {
    validateBulkCall: (request: { maxBatchSize?: number; allowFailure?: boolean }) =>
      Promise.resolve(
        ok({
          bulkCall: {
            aggregator: AGGREGATOR,
            maxBatchSize: request.maxBatchSize ?? 200,
            allowFailure: request.allowFailure ?? false,
          },
          fundedBy: [null],
        }),
      ),
  });
  const chainRegistry = await ChainRegistry.load(['base', 'solana'], {
    base: () => Promise.resolve(handler),
    solana: () => Promise.resolve(new StubChainHandler() as never),
  });
  const appWith = (defaultRetryPolicy: boolean) =>
    buildApp({
      store,
      chainRegistry,
      authToken: 'test-token',
      defaultRetryPolicy,
      assets: registryFromConfig(),
      readToken: {},
      listSenders: () => Promise.resolve([]),
      readSetup: () => Promise.reject(new Error('not read in this test')),
    });
  const app = appWith(options.defaultRetryPolicy ?? false);
  const post = async (payload: Record<string, unknown>, to = app) => {
    const response = await to.inject({
      method: 'POST',
      url: '/v1/dispatch',
      headers: { authorization: 'Bearer test-token', 'idempotency-key': 'invoice-1' },
      payload: { chain: 'base', ...payload },
    });
    return { status: response.statusCode, body: response.json<Record<string, string>>() };
  };
  return { store, post, appWith };
}

describe('an Idempotency-Key used again (ADR-0021)', () => {
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['the amount', { items: [pay('1')] }, { items: [pay('2')] }],
    ['the recipient', { items: [pay('1')] }, { items: [pay('1', { recipient: '0xbob' })] }],
    ['one more item', { items: [pay('1')] }, { items: [pay('1'), pay('1')] }],
    ['the order', { items: [pay('1'), pay('2')] }, { items: [pay('2'), pay('1')] }],
    ['the call data', { items: [call('0x01')] }, { items: [call('0x02')] }],
    ['a call instead', { items: [pay('1')] }, { items: [call('0x')] }],
    ['the chain', { items: [pay('1')] }, { items: [pay('1')], chain: 'solana' }],
    ['Retry Policy', { items: [pay('1')] }, { items: [pay('1')], retryPolicy: true }],
    [
      'Bulk Call',
      { items: [pay('1')] },
      { items: [pay('1')], bulkCall: { aggregator: AGGREGATOR } },
    ],
    [
      'the batch size',
      { items: [pay('1')], bulkCall: { aggregator: AGGREGATOR } },
      { items: [pay('1')], bulkCall: { aggregator: AGGREGATOR, maxBatchSize: 5 } },
    ],
    ['a signed list', { items: [pay('1')] }, { signedPayments: 'a.b.c' }],
    [
      'the relayed bytes',
      { mode: 'relay', signedTransaction: 'one' },
      { mode: 'relay', signedTransaction: 'two' },
    ],
  ])('is refused when the request differs in %s, and nothing is created', async (_, a, b) => {
    const { store, post } = await setup();
    const first = await post(a);
    expect(first.status).toBe(202);

    const second = await post(b);

    expect(second).toEqual({
      status: 409,
      body: {
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: expect.stringContaining(first.body.dispatchId!) as string,
      },
    });
    expect((await store.listDispatches({ limit: 10, after: null })).length).toBe(1);
  });

  it.each<[string, Record<string, unknown>]>([
    ['payments and calls', { items: [pay('1'), call('0x01')], retryPolicy: true }],
    [
      'a Bulk Call, its aggregator in another letter case',
      { items: [pay('1')], bulkCall: { aggregator: AGGREGATOR.toLowerCase(), maxBatchSize: 5 } },
    ],
    ['a Relay Dispatch', { mode: 'relay', signedTransaction: 'one' }],
  ])('answers the same request with the Dispatch it created: %s', async (_, request) => {
    const { post } = await setup();
    const first = await post(request);

    expect(first.status).toBe(202);
    expect(await post(request)).toEqual(first);
  });

  it('still knows a repeat after the default Retry Policy changed', async () => {
    const { post, appWith } = await setup({ defaultRetryPolicy: false });
    const first = await post({ items: [pay('1')] });

    expect(await post({ items: [pay('1')] }, appWith(true))).toEqual(first);
  });

  it('lets one of two different requests win when they arrive together', async () => {
    const { store, post } = await setup();

    const answers = await Promise.all([post({ items: [pay('1')] }), post({ items: [pay('2')] })]);

    expect(answers.map(({ status }) => status).sort()).toEqual([202, 409]);
    expect((await store.listDispatches({ limit: 10, after: null })).length).toBe(1);
  });
});
