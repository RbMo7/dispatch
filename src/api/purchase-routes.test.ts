import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app.js';
import { registryFromConfig } from '../asset-registry/configured-assets.js';
import type { PurchaseCapability } from '../chain-handler/chain-handler.js';
import { StubChainHandler } from '../chain-handler/stub-chain-handler.js';
import { FakeApproval } from '../chain-handler/test-support/fake-approval.js';
import { ChainRegistry } from '../chain-registry/chain-registry.js';
import type { SenderAddress, SenderName } from '../domain/sender.js';
import { logger } from '../logger.js';
import { SellerListIssuer } from '../purchases/test-support/seller-lists.js';
import { InMemoryDispatchStore } from '../repository/in-memory-dispatch-store.js';
import { purchaseNonce } from '../signer/purchase.js';

const AGENTS = '0xaB18956b2fbB62e952021B700A28666127439366' as SenderAddress;
const PAYOUTS = '0x00000000000000000000000000000000000b0b00' as SenderAddress;
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const SELLER = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const STRANGER = '0x00000000000000000000000000000000000a11ce';
const DAY = 86_400;
const SIGNATURE = `0x${'ab'.repeat(65)}`;
const VALID_BEFORE = new Date('2027-01-04T10:01:00.000Z');

const company = new SellerListIssuer();
const nowSeconds = () => Math.floor(Date.now() / 1000);
const claims = (more: Record<string, unknown> = {}) => ({
  jti: 'sellers-2027-01',
  iat: nowSeconds(),
  exp: nowSeconds() + DAY,
  network: 'eip155:84532',
  sender: AGENTS,
  sellers: [
    { name: 'Weather API', payTo: SELLER, asset: USDC, maxPerPayment: '10000', maxTotal: '500000' },
  ],
  ...more,
});
const price = (more: Record<string, unknown> = {}) => ({
  scheme: 'exact',
  network: 'eip155:84532',
  amount: '10000',
  asset: USDC,
  payTo: SELLER,
  maxTimeoutSeconds: 60,
  extra: { name: 'USDC', version: '2' },
  ...more,
});
const order = (more: Record<string, unknown> = {}) => ({
  chain: 'base',
  sender: 'agents',
  x402Version: 2,
  paymentRequirements: price(),
  sellerList: company.sign(claims()),
  resource: 'https://api.example.com/premium-data',
  ...more,
});

/** The API never calls any of this: only that it is there matters. */
const purchases: PurchaseCapability = {
  readFunds: () => Promise.reject(new Error('the API reads no funds')),
  sign: () => Promise.reject(new Error('the API never signs')),
  readOutcomes: () => Promise.reject(new Error('the API follows no purchase')),
  contractOf: () => undefined,
};

type View = Record<string, unknown> & { purchaseId: string; status: string };

async function setup(
  options: {
    key?: 'buys' | 'no-list' | 'unread';
    multisig?: boolean;
    cannotBuy?: boolean;
    waitMs?: number;
    /** Plays the worker: runs as soon as a purchase is stored. */
    worker?: (store: InMemoryDispatchStore, id: string) => Promise<void>;
  } = {},
) {
  const { key = 'buys', worker } = options;
  const store = new InMemoryDispatchStore();
  if (worker) {
    const create = store.purchases.create.bind(store.purchases);
    store.purchases.create = async (input) => {
      const created = await create(input);
      setTimeout(() => void worker(store, input.id), 20);
      return created;
    };
  }
  const handler = new StubChainHandler();
  if (!options.cannotBuy) Object.assign(handler, { purchases });
  if (options.multisig) Object.assign(handler, { approval: new FakeApproval<'base'>() });
  if (key !== 'unread') {
    await store.recordSignerKey({
      chain: 'base',
      address: AGENTS,
      read: {
        pins: {
          address: AGENTS,
          curve: 'secp256k1',
          ...(key === 'buys' ? { allowSignedSellers: [company.publicKey] } : {}),
        },
      },
      readAt: new Date(),
    });
  }
  const app = buildApp({
    store,
    chainRegistry: ChainRegistry.fromSenders([
      {
        chain: 'base',
        name: 'payouts' as SenderName,
        address: PAYOUTS,
        isDefault: true,
        handler: new StubChainHandler(),
      },
      { chain: 'base', name: 'agents' as SenderName, address: AGENTS, isDefault: false, handler },
    ]),
    authToken: 'test-token',
    defaultRetryPolicy: false,
    assets: registryFromConfig({ base: `USDC:${USDC}:6` }),
    readToken: {},
    networkIdOf: () => 'eip155:84532',
    listSenders: () => Promise.resolve([]),
    readSetup: () => Promise.reject(new Error('not read in this test')),
    purchaseWaitMs: options.waitMs ?? 0,
  });
  const headers = { authorization: 'Bearer test-token' };
  const post = async (payload: Record<string, unknown> = order(), id: string | null = 'inv-1') => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/purchases',
      headers: { ...headers, ...(id === null ? {} : { 'idempotency-key': id }) },
      payload,
    });
    return { status: response.statusCode, body: response.json<View>() };
  };
  const get = async (path: string, token = 'test-token') => {
    const response = await app.inject({
      method: 'GET',
      url: `/v1/purchases${path}`,
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: response.statusCode, body: response.json<View>() };
  };
  return { app, store, post, get };
}

async function signIt(store: InMemoryDispatchStore, id: string) {
  await store.purchases.markAsked([{ id, validBefore: VALID_BEFORE, atBlock: '1' }]);
  await store.purchases.markSigned(id, SIGNATURE);
}

const payload = (id: string) => ({
  signature: SIGNATURE,
  authorization: {
    from: AGENTS,
    to: SELLER,
    value: '10000',
    validAfter: '0',
    validBefore: String(VALID_BEFORE.getTime() / 1000),
    nonce: purchaseNonce(id),
  },
});

describe('POST /v1/purchases (ADR-0071)', () => {
  it('answers with the signed payment in the same request', async () => {
    const { post } = await setup({ worker: signIt, waitMs: 5_000 });

    expect(await post()).toEqual({
      status: 200,
      body: {
        purchaseId: 'inv-1',
        status: 'signed',
        chain: 'base',
        sender: { name: 'agents', address: AGENTS },
        network: 'eip155:84532',
        asset: USDC,
        amount: '10000',
        payTo: SELLER,
        sellerName: 'Weather API',
        sellerListId: 'sellers-2027-01',
        resource: 'https://api.example.com/premium-data',
        createdAt: expect.stringMatching(/Z$/) as string,
        validBefore: VALID_BEFORE.toISOString(),
        transactionHash: null,
        error: null,
        payload: payload('inv-1'),
      },
    });
  });

  it('answers 202 when it is not signed in time, and keeps what stopped the last try to itself', async () => {
    const { store, post, get } = await setup({ waitMs: 150 });
    const { status, body } = await post();
    expect(status).toBe(202);
    expect(body).toMatchObject({ status: 'queued', validBefore: null, error: null });
    expect(body).not.toHaveProperty('payload');

    await store.purchases.recordAttempt('inv-1', { code: 'SIGNER_UNREACHABLE', message: 'down' });
    expect((await get('/inv-1')).body).toMatchObject({ status: 'queued', error: null });
  });

  it('answers with the failure when the Signer refused', async () => {
    const error = { code: 'SIGNER_REFUSED' as const, message: 'signer refused: over maxTotal' };
    const { post } = await setup({
      waitMs: 5_000,
      worker: (store, id) => store.purchases.markFailed(id, error),
    });

    expect(await post()).toMatchObject({ status: 200, body: { status: 'failed', error } });
  });

  it.each<[string, Record<string, unknown>]>([
    ['unchanged', {}],
    [
      'with its list renewed, since expired',
      { sellerList: company.sign(claims({ iat: nowSeconds() - 9, exp: nowSeconds() - 1 })) },
    ],
    [
      'with the seller giving another time limit',
      { paymentRequirements: price({ maxTimeoutSeconds: 90 }) },
    ],
    [
      'spelled another way',
      {
        paymentRequirements: price({
          asset: USDC.toLowerCase(),
          payTo: SELLER.toLowerCase(),
          amount: '0010000',
        }),
      },
    ],
    ['without its Sender and resource', { sender: undefined, resource: undefined }],
  ])('answers a repeat with the same purchase: %s', async (_, more) => {
    const { store, post } = await setup();
    await post();
    await signIt(store, 'inv-1');

    expect(await post(order(more))).toMatchObject({
      status: 200,
      body: { purchaseId: 'inv-1', amount: '10000', payload: payload('inv-1') },
    });
    expect(await store.purchases.list({ after: null, limit: 10 })).toHaveLength(1);
  });

  it.each<[string, Record<string, unknown>]>([
    ['the amount', { paymentRequirements: price({ amount: '9' }) }],
    ['the seller', { paymentRequirements: price({ payTo: PAYOUTS }) }],
    ['the token', { paymentRequirements: price({ asset: SELLER }) }],
    ['the network', { paymentRequirements: price({ network: 'eip155:8453' }) }],
    ['the Sender', { sender: 'payouts' }],
    ['what is bought', { resource: 'https://api.example.com/history' }],
  ])('refuses a used key when %s differs, and never shows the payment', async (_, more) => {
    const { store, post } = await setup();
    await post();
    await signIt(store, 'inv-1');

    expect(await post(order(more))).toEqual({
      status: 409,
      body: {
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: expect.stringContaining('"inv-1" already created a purchase') as string,
      },
    });
    expect(await store.purchases.list({ after: null, limit: 10 })).toHaveLength(1);
  });

  it('refuses the later of two different requests that race for one key', async () => {
    const { store, post } = await setup();
    const [a, b] = await Promise.all([
      post(),
      post(order({ paymentRequirements: price({ amount: '9' }) })),
    ]);

    expect([a.status, b.status].sort()).toEqual([202, 409]);
    expect(await store.purchases.list({ after: null, limit: 10 })).toHaveLength(1);
  });

  it('takes a list it cannot check yet, since the Signer checks it anyway', async () => {
    const { post } = await setup({ key: 'unread' });

    expect((await post()).status).toBe(202);
  });

  it('takes addresses in any case and an amount with leading zeros, in one spelling', async () => {
    const { store, post } = await setup();
    const lower = { asset: USDC.toLowerCase(), payTo: SELLER.toLowerCase(), amount: '0010' };

    expect((await post(order({ paymentRequirements: price(lower) }))).status).toBe(202);

    expect(await store.purchases.get('inv-1')).toMatchObject({
      asset: USDC,
      payTo: SELLER,
      amount: '10',
    });
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['x402 version 1', { x402Version: 1 }, /x402 version 1 is not supported/],
    ['another scheme', { paymentRequirements: price({ scheme: 'upto' }) }, /scheme "upto"/],
    [
      'Permit2',
      { paymentRequirements: price({ extra: { assetTransferMethod: 'permit2' } }) },
      /assetTransferMethod "permit2"/,
    ],
    [
      'another payment flow',
      { paymentRequirements: price({ extra: { paymentFlow: 'escrow' } }) },
      /paymentFlow "escrow"/,
    ],
    [
      'another network',
      { paymentRequirements: price({ network: 'eip155:8453' }) },
      /paid on eip155:8453, and this engine is on eip155:84532/,
    ],
    [
      'another token',
      { paymentRequirements: price({ asset: STRANGER }) },
      /only USDC on Base or Base Sepolia/,
    ],
    [
      'over an hour to take it',
      { paymentRequirements: price({ maxTimeoutSeconds: 3_601 }) },
      /3601 seconds/,
    ],
  ])('refuses %s as unsupported', async (_what, more, message) => {
    const { store, post } = await setup();

    expect(await post(order(more))).toEqual({
      status: 400,
      body: {
        code: 'UNSUPPORTED_PURCHASE',
        message: expect.stringMatching(message) as string,
      },
    });
    expect(await store.purchases.get('inv-1')).toBeNull();
  });

  it.each<[string, () => string, RegExp]>([
    [
      'signed by someone else',
      () => new SellerListIssuer().sign(claims()),
      /not signed by a key the Signer accepts/,
    ],
    [
      'that is a payment list',
      () => company.sign(claims(), { typ: 'dispatch-payments+jwt' }),
      /typ/,
    ],
    ['that is not a JWS', () => 'hello', /not a compact JWS/],
    ['for another Sender', () => company.sign(claims({ sender: PAYOUTS })), /for the sender/],
    [
      'for another network',
      () => company.sign(claims({ network: 'eip155:8453' })),
      /for the network eip155:8453/,
    ],
    [
      'that expired',
      () => company.sign(claims({ iat: nowSeconds() - 9, exp: nowSeconds() - 1 })),
      /it expired at/,
    ],
    ['with no sellers', () => company.sign(claims({ sellers: [] })), /non-empty array/],
    [
      'without this seller',
      () =>
        company.sign(
          claims({
            sellers: [{ payTo: STRANGER, asset: USDC, maxPerPayment: '1', maxTotal: '1' }],
          }),
        ),
      /is not a seller on it/,
    ],
    [
      'with a lower cap',
      () =>
        company.sign(
          claims({
            sellers: [{ payTo: SELLER, asset: USDC, maxPerPayment: '9999', maxTotal: '99999' }],
          }),
        ),
      /10000 is over the seller's maxPerPayment 9999/,
    ],
  ])('refuses a list %s', async (_what, make, message) => {
    const { store, post } = await setup();

    expect(await post(order({ sellerList: make() }))).toEqual({
      status: 400,
      body: { code: 'INVALID_SELLER_LIST', message: expect.stringMatching(message) as string },
    });
    expect(await store.purchases.get('inv-1')).toBeNull();
  });

  it('refuses a Sender that may not buy, and says why', async () => {
    const noList = await setup({ key: 'no-list' });
    expect(await noList.post()).toMatchObject({
      status: 400,
      body: {
        code: 'PURCHASES_NOT_ALLOWED',
        message: expect.stringMatching(/"agents" cannot buy: .*allowSignedSellers/) as string,
      },
    });

    const multisig = await setup({ multisig: true });
    expect(await multisig.post()).toMatchObject({
      status: 400,
      body: {
        code: 'PURCHASES_NOT_ALLOWED',
        message: expect.stringMatching(/multisig/) as string,
      },
    });

    const solana = await setup({ cannotBuy: true });
    expect(await solana.post()).toMatchObject({
      status: 400,
      body: { code: 'UNSUPPORTED_PURCHASE' },
    });
    expect(await solana.post(order({ sender: 'nobody' }))).toMatchObject({
      status: 400,
      body: { code: 'UNKNOWN_SENDER' },
    });
  });

  it.each(['0', '-1', '1.5', '1e3', '', `1${'0'.repeat(78)}`])(
    'refuses the amount "%s"',
    async (amount) => {
      const { post } = await setup();

      expect(await post(order({ paymentRequirements: price({ amount }) }))).toEqual({
        status: 400,
        body: { error: expect.stringMatching(/amount must be a positive whole number/) as string },
      });
    },
  );

  it.each([null, '', 'a/b', 'a b', 'x'.repeat(101), 'é'])(
    'refuses the Idempotency-Key %j',
    async (id) => {
      const { post } = await setup();

      expect((await post(order(), id)).status).toBe(400);
    },
  );
});

describe('GET /v1/purchases (ADR-0071)', () => {
  it('gives the signed payment on the single read only, and only while it is signed', async () => {
    const { store, post, get } = await setup();
    await post();
    await signIt(store, 'inv-1');

    expect((await get('/inv-1')).body).toMatchObject({
      status: 'signed',
      payload: payload('inv-1'),
    });
    const list = await get('');
    expect(list.body.purchases).toMatchObject([{ purchaseId: 'inv-1', status: 'signed' }]);
    expect(JSON.stringify(list.body)).not.toContain(SIGNATURE);

    await store.purchases.settle('inv-1', { status: 'settled', transactionHash: '0xabc' });
    const settled = (await get('/inv-1')).body;
    expect(settled).toMatchObject({ status: 'settled', transactionHash: '0xabc' });
    expect(settled).not.toHaveProperty('payload');
  });

  it('pages newest first, and filters by status and Sender', async () => {
    const { store, post, get } = await setup();
    for (const id of ['inv-1', 'inv-2', 'inv-3']) await post(order(), id);
    await signIt(store, 'inv-2');
    const ids = (body: View) => (body.purchases as View[]).map((purchase) => purchase.purchaseId);

    const first = await get('?limit=2');
    expect(ids(first.body)).toEqual(['inv-3', 'inv-2']);
    const second = await get(`?limit=2&cursor=${String(first.body.nextCursor)}`);
    expect(ids(second.body)).toEqual(['inv-1']);
    expect(second.body.nextCursor).toBeNull();

    expect(ids((await get('?status=signed')).body)).toEqual(['inv-2']);
    expect(ids((await get('?sender=agents')).body)).toHaveLength(3);
    expect(ids((await get('?sender=payouts')).body)).toEqual([]);
  });

  it('refuses a cursor, a status or a Sender it does not know', async () => {
    const { get } = await setup();

    expect((await get('?cursor=abc')).status).toBe(400);
    expect((await get('?status=paid')).status).toBe(400);
    expect((await get('?sender=nobody')).body).toMatchObject({ code: 'UNKNOWN_SENDER' });
    expect((await get('/unknown')).status).toBe(404);
  });

  it('needs the token on every route', async () => {
    const { app, get } = await setup();

    expect((await get('', 'wrong')).status).toBe(401);
    expect((await get('/inv-1', 'wrong')).status).toBe(401);
    const post = await app.inject({ method: 'POST', url: '/v1/purchases', payload: order() });
    expect(post.statusCode).toBe(401);
  });
});

it('never logs the signed payment or the list it was bought with', async () => {
  const stream = (logger as unknown as Record<symbol, { write: (line: string) => void }>)[
    pino.symbols.streamSym
  ]!;
  const write = vi.spyOn(stream, 'write');
  const { store, post, get } = await setup({ worker: signIt, waitMs: 5_000 });
  const wanted = order();
  await post(wanted);
  await get('/inv-1');
  await get('');
  expect((await store.purchases.get('inv-1'))?.signature).toBe(SIGNATURE);

  const log = write.mock.calls.join('\n');
  write.mockRestore();
  expect(log).toContain('/v1/purchases');
  expect(log).not.toContain(SIGNATURE.slice(2));
  expect(log).not.toContain(wanted.sellerList);
});
