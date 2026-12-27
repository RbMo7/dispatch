import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { registryFromConfig } from '../asset-registry/configured-assets.js';
import { ChainRegistry } from '../chain-registry/chain-registry.js';
import { StubChainHandler } from '../chain-handler/stub-chain-handler.js';
import { FakeApproval } from '../chain-handler/test-support/fake-approval.js';
import type { SenderAddress, SenderName } from '../domain/sender.js';
import { InMemoryDispatchStore } from '../repository/in-memory-dispatch-store.js';

const SENDER = '0xAbCdEf0000000000000000000000000000000001';
const ENGINE_KEY = '0xabcdef0000000000000000000000000000000002';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const ALICE = '0x00000000000000000000000000000000000a11ce';
const DAY = 86_400;

const company = generateKeyPairSync('ed25519');
const stranger = generateKeyPairSync('ed25519');
const spki = (key: KeyObject) => key.export({ format: 'der', type: 'spki' }).toString('base64');
const nowSeconds = () => Math.floor(Date.now() / 1000);

const claims = (more: Record<string, unknown> = {}) => ({
  jti: 'payout-1',
  iat: nowSeconds(),
  exp: nowSeconds() + DAY,
  network: 'eip155:84532',
  sender: SENDER,
  payments: [
    { recipient: ALICE, asset: USDC, amount: '5' },
    { recipient: ALICE, asset: 'ETH', amount: '7' },
  ],
  ...more,
});

function jws(
  payload: Record<string, unknown> = claims(),
  key = company.privateKey,
  header: Record<string, unknown> = {},
): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${part({ alg: 'EdDSA', typ: 'dispatch-payments+jwt', ...header })}.${part(payload)}`;
  return `${body}.${sign(null, Buffer.from(body), key).toString('base64url')}`;
}

async function setup(options: { rule?: boolean; multisig?: boolean } = {}) {
  const store = new InMemoryDispatchStore();
  const handler = new StubChainHandler();
  if (options.multisig) {
    const approval = new FakeApproval<'base'>();
    approval.proposerAddress = ENGINE_KEY;
    Object.assign(handler, { approval });
  }
  if (options.rule !== false) {
    const address = options.multisig ? ENGINE_KEY : SENDER;
    await store.recordSignerKey({
      chain: 'base',
      address,
      read: {
        pins: { address, curve: 'secp256k1', requireSignedPayments: [spki(company.publicKey)] },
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
        address: SENDER as SenderAddress,
        isDefault: true,
        handler,
      },
    ]),
    authToken: 'test-token',
    defaultRetryPolicy: false,
    assets: registryFromConfig({ base: `USDC:${USDC}:6` }),
    readToken: {},
    networkIdOf: () => 'eip155:84532',
    listSenders: () => Promise.resolve([]),
    readSetup: () => Promise.reject(new Error('not read in this test')),
  });
  const headers = { authorization: 'Bearer test-token' };
  const post = async (payload: Record<string, unknown>, key = 'payout-1') => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/dispatch',
      headers: { ...headers, 'idempotency-key': key },
      payload: { chain: 'base', ...payload },
    });
    return { status: response.statusCode, body: response.json<Record<string, string>>() };
  };
  const get = async (id: string | undefined) =>
    (await app.inject({ method: 'GET', url: `/v1/dispatch/${id}`, headers })).json<{
      signedPayments?: unknown;
      items: unknown[];
    }>();
  return { store, post, get };
}

const invalid = (message: RegExp) => ({
  status: 400,
  body: {
    code: 'INVALID_SIGNED_PAYMENTS',
    message: expect.stringMatching(message) as string,
  },
});

describe('signedPayments on POST /v1/dispatch (ADR-0070)', () => {
  it('pays the items on the list, in its order, and keeps the list for the Signer', async () => {
    const { store, post, get } = await setup();
    const list = jws();

    const { status, body } = await post({ signedPayments: list });

    expect(status).toBe(202);
    const dispatch = await store.getDispatch(body.dispatchId ?? '');
    expect(dispatch?.signedPayments).toBe(list);
    expect(dispatch?.items.map((item) => item.payment)).toEqual([
      { recipient: ALICE, asset: 'USDC', amount: '5' },
      { recipient: ALICE, asset: 'ETH', amount: '7' },
    ]);
    expect(await get(body.dispatchId)).toMatchObject({
      signedPayments: {
        issuedAt: expect.stringMatching(/Z$/) as string,
        expiresAt: expect.stringMatching(/Z$/) as string,
      },
      items: [{ type: 'payment', asset: 'USDC', amount: '5' }, { asset: 'ETH' }],
    });
  });

  it('takes a list for a Sender that does not need one yet, so callers can switch first', async () => {
    const { post } = await setup({ rule: false });

    expect((await post({ signedPayments: jws() })).status).toBe(202);
    expect(
      (
        await post(
          { items: [{ type: 'payment', recipient: ALICE, asset: 'ETH', amount: '1' }] },
          'plain',
        )
      ).status,
    ).toBe(202);
  });

  it('refuses an unsigned request to a Sender that needs a list', async () => {
    const { post } = await setup();
    const items = [
      { type: 'payment', recipient: ALICE, asset: 'ETH', amount: '1' },
      { type: 'call', to: ALICE, data: '0x', value: '1' },
    ];

    for (const item of items) {
      expect(await post({ items: [item] })).toEqual({
        status: 400,
        body: {
          code: 'SIGNED_PAYMENTS_REQUIRED',
          message:
            'the Sender "payouts" pays only from a signed payment list: send signedPayments instead of items',
        },
      });
    }
  });

  it('lets a Multisig Sender take an unsigned request: its Approvers decide', async () => {
    const { post } = await setup({ multisig: true });
    const items = [{ type: 'payment', recipient: ALICE, asset: 'ETH', amount: '1' }];

    expect((await post({ items }, 'unsigned')).status).toBe(202);
    expect((await post({ signedPayments: jws() })).status).toBe(202);
    expect(await post({ signedPayments: jws(claims(), stranger.privateKey) }, 'payout-1b')).toEqual(
      invalid(/not signed by a key/),
    );
  });

  it.each<[string, () => string, RegExp]>([
    [
      'signed by someone else',
      () => jws(claims(), stranger.privateKey),
      /not signed by a key the Signer accepts/,
    ],
    ['that is not a JWS', () => 'hello', /not a compact JWS/],
    [
      'of another type',
      () => jws(claims(), undefined, { typ: 'JWT' }),
      /typ "dispatch-payments\+jwt"/,
    ],
    [
      'under another id',
      () => jws(claims({ jti: 'other' })),
      /jti "other" must equal the Idempotency-Key/,
    ],
    [
      'for another network',
      () => jws(claims({ network: 'eip155:8453' })),
      /for the network eip155:8453, not eip155:84532/,
    ],
    ['for another Sender', () => jws(claims({ sender: ALICE })), /for the sender 0x0+a11ce/],
    [
      'that expired',
      () => jws(claims({ iat: nowSeconds() - 9, exp: nowSeconds() - 1 })),
      /it expired at/,
    ],
    ['from the future', () => jws(claims({ iat: nowSeconds() + 60 })), /iat is in the future/],
    [
      'valid for months',
      () => jws(claims({ exp: nowSeconds() + 31 * DAY })),
      /longer than 30 days/,
    ],
    ['with no payments', () => jws(claims({ payments: [] })), /payments must be a non-empty array/],
    [
      'with a decimal amount',
      () => jws(claims({ payments: [{ recipient: ALICE, asset: 'ETH', amount: '0.1' }] })),
      /payments\[0\]\.amount must be a whole number/,
    ],
  ])('refuses a list %s', async (_what, make, message) => {
    const { store, post } = await setup();

    expect(await post({ signedPayments: make() })).toEqual(invalid(message));
    expect(await store.findDispatchByIdempotencyKey('payout-1')).toBeNull();
  });

  it.each(['USDC', ALICE])('refuses the asset %s, which is no enabled token', async (asset) => {
    const { post } = await setup();
    const list = jws(claims({ payments: [{ recipient: ALICE, asset, amount: '1' }] }));

    expect(await post({ signedPayments: list })).toMatchObject({
      status: 400,
      body: { code: 'UNKNOWN_ASSET' },
    });
  });

  it('answers a repeat with its first Dispatch, even once the list expired', async () => {
    const { store, post } = await setup();
    const expired = jws(claims({ iat: nowSeconds() - 9, exp: nowSeconds() - 1 }));
    const first = await store.createDispatch({
      chain: 'base',
      idempotencyKey: 'payout-1',
      items: [],
      retryPolicy: false,
      signedPayments: expired,
    });

    expect(await post({ signedPayments: expired })).toEqual({
      status: 202,
      body: { dispatchId: first.id, status: 'queued' },
    });
  });

  it('answers the same payments signed again with the Dispatch the first list made', async () => {
    const { store, post } = await setup();
    const first = await post({ signedPayments: jws(claims({ iat: nowSeconds() - 9 })) });
    expect(first.status).toBe(202);

    expect(await post({ signedPayments: jws() })).toEqual(first);

    const other = claims({ payments: [{ recipient: ALICE, asset: 'ETH', amount: '8' }] });
    expect(await post({ signedPayments: jws(other) })).toMatchObject({
      status: 409,
      body: { code: 'IDEMPOTENCY_KEY_REUSED' },
    });
    expect((await store.listDispatches({ limit: 10, after: null })).length).toBe(1);
  });

  it('refuses a list beside items, a Bulk Call or a signed transaction', async () => {
    const { post } = await setup();
    const signedPayments = jws();
    const items = [{ type: 'payment', recipient: ALICE, asset: 'ETH', amount: '1' }];

    for (const extra of [{ items }, { bulkCall: { aggregator: ALICE } }]) {
      expect(await post({ signedPayments, ...extra })).toEqual({
        status: 400,
        body: { error: 'signedPayments takes the place of items, and has no Bulk Call mode' },
      });
    }
    expect(await post({ signedPayments, mode: 'relay', signedTransaction: '0x' })).toMatchObject({
      status: 400,
    });
  });
});
