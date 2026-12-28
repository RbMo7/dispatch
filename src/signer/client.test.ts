import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SignerClient, type SignRequest } from './client.js';
import { purchaseDigest, type PurchaseRequest } from './purchase.js';
import { safeTransactionHash, type SafeTransaction } from './safe-transaction.js';

const request: SignRequest = {
  chain: 'base',
  curve: 'secp256k1',
  address: 'addr-1',
  unsignedTransaction: 'dW5zaWduZWQ=',
};

function respondWith(response: Response) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('SignerClient', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('POSTs the request with its bearer token to <signerUrl>/sign and returns the signature', async () => {
    const fetchMock = respondWith(
      new Response(JSON.stringify({ signature: 'c2ln' }), { status: 200 }),
    );

    const result = await new SignerClient('http://signer.local', 'tok-1').requestSignature(request);

    expect(result).toEqual({ ok: true, value: { signature: 'c2ln' } });
    expect(fetchMock).toHaveBeenCalledWith(
      new URL('/sign', 'http://signer.local'),
      expect.objectContaining({
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer tok-1' },
        body: JSON.stringify(request),
      }),
    );
  });

  it('sends no authorization header when no token is configured', async () => {
    const fetchMock = respondWith(
      new Response(JSON.stringify({ signature: 'c2ln' }), { status: 200 }),
    );

    await new SignerClient('http://signer.local', undefined).requestSignature(request);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ headers: { 'content-type': 'application/json' } }),
    );
  });

  it('returns a SIGNER_UNREACHABLE DispatchError when the signer can’t be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')));

    const result = await new SignerClient('http://signer.local', 'tok-1').requestSignature(request);

    expect(!result.ok && result.error).toEqual({
      code: 'SIGNER_UNREACHABLE',
      message: 'failed to reach signer at http://signer.local',
      chainDetail: 'connect ECONNREFUSED',
    });
  });

  it('maps a 403 carrying the Signer’s { error, reason } to SIGNER_REFUSED with the reason', async () => {
    const body = { error: 'policy', reason: 'destination 0xabc is not allowed' };
    respondWith(new Response(JSON.stringify(body), { status: 403 }));

    const result = await new SignerClient('http://signer.local', 'tok-1').requestSignature(request);

    expect(!result.ok && result.error).toEqual({
      code: 'SIGNER_REFUSED',
      message: 'signer refused: destination 0xabc is not allowed',
      chainDetail: body,
    });
  });

  it.each([
    ['not yet', 'SIGNER_NOT_YET'],
    ['already sent', 'ALREADY_SENT'],
  ])('maps a 409 "%s" to %s with the reason (ADR-0070)', async (error, code) => {
    respondWith(new Response(JSON.stringify({ error, reason: '0xabc' }), { status: 409 }));

    const result = await new SignerClient('http://signer.local', 'tok-1').requestSignature(request);

    expect(!result.ok && result.error).toEqual({ code, message: 'signer: 0xabc' });
  });

  it.each([
    [
      'a 409 that is not the Signer’s own',
      new Response(JSON.stringify({ error: 'conflict', reason: 'y' }), { status: 409 }),
    ],
    [
      'a 409 naming something every object has',
      new Response(JSON.stringify({ error: 'constructor', reason: 'y' }), { status: 409 }),
    ],
    [
      'a 401 (wrong or missing token)',
      new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }),
    ],
    [
      'a 403 with an HTML body (a proxy or WAF)',
      new Response('<html>Forbidden</html>', { status: 403 }),
    ],
    [
      'a 403 whose JSON lacks a reason',
      new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }),
    ],
    ['a 500', new Response('boom', { status: 500 })],
    [
      'a 503 with a refusal-shaped body',
      new Response(JSON.stringify({ error: 'x', reason: 'y' }), { status: 503 }),
    ],
    ['a 2xx with an unparsable body', new Response('not json', { status: 200 })],
  ])('maps %s to SIGNER_UNREACHABLE', async (_, response) => {
    respondWith(response);

    const result = await new SignerClient('http://signer.local', 'tok-1').requestSignature(request);

    expect(!result.ok && result.error.code).toBe('SIGNER_UNREACHABLE');
  });
});

describe('SignerClient.signSafeTransaction (ADR-0052)', () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const safeTransaction: SafeTransaction = {
    safe: '0x84Ac281B68de095f6227050F56C74d93d294e609',
    chainId: 84532,
    to: '0x1111111111111111111111111111111111111111',
    value: '1000000000000000',
    data: '0x',
    operation: 0,
    safeTxGas: '0',
    baseGas: '0',
    gasPrice: '0',
    gasToken: '0x0000000000000000000000000000000000000000',
    refundReceiver: '0x0000000000000000000000000000000000000000',
    nonce: '0',
  };
  const safeRequest = { chain: 'base' as const, address: account.address, safeTransaction };
  /** The Safe 1.4.1 reference hash of `safeTransaction` from the #79 spike, not computed by the code under test. */
  const referenceHash = '0xfd11475aa4e3a78acc2033b01fb4fcce98e1f948f4faf7563b73e3853443300e';

  const base64Of = (hex: string) => Buffer.from(hex.slice(2), 'hex').toString('base64');
  const signedResponse = (signature: string) =>
    new Response(JSON.stringify({ signature: base64Of(signature) }), { status: 200 });
  const client = () => new SignerClient('http://signer.local', 'tok-1');

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('hashes the transaction as Safe does', () => {
    expect(safeTransactionHash(safeTransaction)).toBe(referenceHash);
  });

  it('sends the safeTransaction kind with the bearer token and returns the verified 0x signature', async () => {
    const signature = await account.sign({ hash: referenceHash });
    const fetchMock = respondWith(signedResponse(signature));

    const result = await client().signSafeTransaction(safeRequest);

    expect(result).toEqual({ ok: true, value: signature });
    expect(fetchMock).toHaveBeenCalledWith(
      new URL('/sign', 'http://signer.local'),
      expect.objectContaining({
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer tok-1' },
        body: JSON.stringify({
          kind: 'safeTransaction',
          chain: 'base',
          curve: 'secp256k1',
          address: account.address,
          safeTransaction,
        }),
      }),
    );
  });

  it('rejects a signature from another key as SIGNER_UNREACHABLE, naming both addresses', async () => {
    const stranger = privateKeyToAccount(generatePrivateKey());
    respondWith(signedResponse(await stranger.sign({ hash: referenceHash })));

    const result = await client().signSafeTransaction(safeRequest);

    expect(!result.ok && result.error).toEqual({
      code: 'SIGNER_UNREACHABLE',
      message: `signer returned a signature for ${stranger.address}, expected ${account.address}`,
    });
  });

  it('rejects a signature over a different transaction', async () => {
    const other = safeTransactionHash({ ...safeTransaction, nonce: '1' });
    respondWith(signedResponse(await account.sign({ hash: other })));

    const result = await client().signSafeTransaction(safeRequest);

    expect(!result.ok && result.error.code).toBe('SIGNER_UNREACHABLE');
  });

  it('rejects a signature whose v is 0 or 1, which the Transaction Service refuses', async () => {
    const signature = await account.sign({ hash: referenceHash });
    const lowV = `${signature.slice(0, 130)}${signature.endsWith('1c') ? '01' : '00'}`;
    respondWith(signedResponse(lowV));

    const result = await client().signSafeTransaction(safeRequest);

    expect(!result.ok && result.error.message).toMatch(/v 27 or 28/);
  });

  it('rejects a signature of the wrong length', async () => {
    respondWith(signedResponse('0x1234'));

    const result = await client().signSafeTransaction(safeRequest);

    expect(!result.ok && result.error.code).toBe('SIGNER_UNREACHABLE');
  });

  it('maps a 403 carrying the Signer’s { error, reason } to SIGNER_REFUSED with the reason', async () => {
    const body = { error: 'policy refused', reason: 'the policy has no allowedSafe' };
    respondWith(new Response(JSON.stringify(body), { status: 403 }));

    const result = await client().signSafeTransaction(safeRequest);

    expect(!result.ok && result.error).toEqual({
      code: 'SIGNER_REFUSED',
      message: 'signer refused: the policy has no allowedSafe',
      chainDetail: body,
    });
  });

  it.each([
    ['a 400 (an old Signer that does not know the kind)', new Response('{}', { status: 400 })],
    ['a 401', new Response('{}', { status: 401 })],
    ['a 403 from a proxy', new Response('<html>Forbidden</html>', { status: 403 })],
    ['a 500', new Response('boom', { status: 500 })],
  ])('maps %s to SIGNER_UNREACHABLE', async (_, response) => {
    respondWith(response);

    const result = await client().signSafeTransaction(safeRequest);

    expect(!result.ok && result.error.code).toBe('SIGNER_UNREACHABLE');
  });

  it('returns SIGNER_UNREACHABLE when the signer can’t be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')));

    const result = await client().signSafeTransaction(safeRequest);

    expect(!result.ok && result.error.code).toBe('SIGNER_UNREACHABLE');
  });
});

describe('SignerClient.signPurchase (ADR-0071)', () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const purchase: PurchaseRequest = {
    id: 'invoice-1',
    network: 'eip155:84532',
    asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    payTo: '0x00000000000000000000000000000000000a11ce',
    amount: '30',
    validBefore: 1_800_000_060,
    sellerList: 'a.b.c',
  };
  const digest = purchaseDigest(purchase, account.address)!;
  const signedResponse = (signature: string) =>
    new Response(
      JSON.stringify({ signature: Buffer.from(signature.slice(2), 'hex').toString('base64') }),
      { status: 200 },
    );
  const sign = () =>
    new SignerClient('http://signer.local', 'tok-1').signPurchase(account.address, purchase);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the fields, not a hash, and returns the signature once it is the key’s own', async () => {
    const signature = await account.sign({ hash: digest });
    const fetchMock = respondWith(signedResponse(signature));

    expect(await sign()).toEqual({ ok: true, value: signature });
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(url.href).toBe('http://signer.local/sign');
    expect(JSON.parse(init.body as string)).toEqual({
      kind: 'purchase',
      chain: 'base',
      curve: 'secp256k1',
      address: account.address,
      purchase,
    });
  });

  it('says a Signer that does not know the kind must be upgraded', async () => {
    respondWith(
      new Response(JSON.stringify({ error: 'unsupported kind: "purchase"' }), { status: 400 }),
    );

    expect(await sign()).toEqual({
      ok: false,
      error: {
        code: 'SIGNER_REFUSED',
        message: 'this Signer is too old to sign purchases: upgrade it',
      },
    });
  });

  it('takes the Signer’s own 400 and 403 as final', async () => {
    respondWith(new Response(JSON.stringify({ error: 'purchase.id is bad' }), { status: 400 }));
    expect(await sign()).toEqual({
      ok: false,
      error: { code: 'SIGNER_REFUSED', message: 'signer refused: purchase.id is bad' },
    });

    const refusal = { error: 'policy refused', reason: 'over maxTotal' };
    respondWith(new Response(JSON.stringify(refusal), { status: 403 }));
    expect(await sign()).toEqual({
      ok: false,
      error: {
        code: 'SIGNER_REFUSED',
        message: 'signer refused: over maxTotal',
        chainDetail: refusal,
      },
    });
  });

  it.each([
    ['a 400 that is not the Signer’s own', new Response('<html>', { status: 400 })],
    ['a 401', new Response('{}', { status: 401 })],
    ['a 403 from a proxy', new Response('<html>Forbidden</html>', { status: 403 })],
    ['a 500', new Response('boom', { status: 500 })],
  ])('takes %s as no answer, so it is asked again', async (_, response) => {
    respondWith(response);

    expect(await sign()).toMatchObject({ ok: false, error: { code: 'SIGNER_UNREACHABLE' } });
  });

  it('refuses a signature for another purchase, and never repeats it in the error', async () => {
    const other = purchaseDigest({ ...purchase, amount: '31' }, account.address)!;
    const signature = await account.sign({ hash: other });
    respondWith(signedResponse(signature));

    const result = await sign();

    expect(!result.ok && result.error.code).toBe('SIGNER_UNREACHABLE');
    expect(JSON.stringify(result)).not.toContain(signature.slice(2, 66));
  });

  it('asks nothing for a token the Signer signs no purchases in', async () => {
    const fetchMock = respondWith(signedResponse('0x'));

    const result = await new SignerClient('http://signer.local', 'tok-1').signPurchase(
      account.address,
      { ...purchase, network: 'eip155:1' },
    );

    expect(!result.ok && result.error.code).toBe('UNSUPPORTED_PURCHASE');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('SignerClient.readPins (ADR-0055)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const pins = { address: '0xabc', curve: 'secp256k1', allowedSafe: '0xdef', chainIds: [84532] };

  it('GETs /keys/<address>/policy with its bearer token and returns the pins', async () => {
    const fetchMock = respondWith(new Response(JSON.stringify(pins), { status: 200 }));

    const result = await new SignerClient('http://signer.local', 'tok-1').readPins('0xabc');

    expect(result).toEqual({ kind: 'pins', pins });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://signer.local/keys/0xabc/policy',
      expect.objectContaining({ headers: { authorization: 'Bearer tok-1' } }),
    );
  });

  it('returns what the Signer says of a spending limit, and only true counts (ADR-0069)', async () => {
    const read = async (body: object) => {
      respondWith(new Response(JSON.stringify(body), { status: 200 }));
      return new SignerClient('http://signer.local', 'tok').readPins('0xabc');
    };
    const allowed = { ...pins, allowSpendingLimit: true, allowedRecipients: ['0x111'] };

    expect(await read(allowed)).toEqual({ kind: 'pins', pins: allowed });
    expect(await read({ ...pins, allowSpendingLimit: 'true' })).toEqual({ kind: 'pins', pins });
    // A list it cannot read must not look like no list, which means anyone.
    expect(await read({ ...allowed, allowedRecipients: '0x111' })).toMatchObject({
      kind: 'unreachable',
    });
  });

  it('returns whose seller lists the key buys from (ADR-0071)', async () => {
    const buys = { ...pins, requireSignedPayments: ['pay-key'], allowSignedSellers: ['list-key'] };
    respondWith(new Response(JSON.stringify(buys), { status: 200 }));
    expect(await new SignerClient('http://signer.local', 'tok').readPins('0xabc')).toEqual({
      kind: 'pins',
      pins: buys,
    });

    respondWith(new Response(JSON.stringify({ ...buys, allowSignedSellers: 'list-key' })));
    expect(await new SignerClient('http://signer.local', 'tok').readPins('0xabc')).toMatchObject({
      kind: 'unreachable',
    });
  });

  it('reads a key with no pins as pins with none set', async () => {
    respondWith(new Response(JSON.stringify({ address: 'a', curve: 'ed25519' }), { status: 200 }));

    const result = await new SignerClient('http://signer.local', 'tok').readPins('a');

    expect(result).toEqual({ kind: 'pins', pins: { address: 'a', curve: 'ed25519' } });
  });

  it('tells a missing key (the Signer’s own 404 wording) from a Signer without the route', async () => {
    respondWith(
      new Response(
        JSON.stringify({ error: 'no key for address 0xabc on curve secp256k1 or ed25519' }),
        {
          status: 404,
        },
      ),
    );
    expect(await new SignerClient('http://signer.local', 'tok').readPins('0xabc')).toEqual({
      kind: 'no-key',
    });

    respondWith(new Response(JSON.stringify({ error: 'not found' }), { status: 404 }));
    expect(await new SignerClient('http://signer.local', 'tok').readPins('0xabc')).toEqual({
      kind: 'old-signer',
    });
  });

  it.each([
    ['a 401', new Response('{}', { status: 401 })],
    ['a 500', new Response('boom', { status: 500 })],
    ['an unreadable body', new Response('not json', { status: 200 })],
    ['a body without a curve', new Response(JSON.stringify({ address: 'a' }), { status: 200 })],
    [
      'a pin of the wrong type',
      new Response(JSON.stringify({ address: 'a', curve: 'secp256k1', allowedSafe: 5 }), {
        status: 200,
      }),
    ],
  ])('reads %s as unreachable', async (_, response) => {
    respondWith(response);

    const result = await new SignerClient('http://signer.local', 'tok').readPins('0xabc');

    expect(result.kind).toBe('unreachable');
  });

  it('keeps the status of a Signer that refused the token', async () => {
    respondWith(new Response('{}', { status: 401 }));

    const result = await new SignerClient('http://signer.local', 'wrong').readPins('0xabc');

    expect(result).toMatchObject({ kind: 'unreachable', status: 401 });
  });

  it('reads a connection failure as unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')));

    const result = await new SignerClient('http://signer.local', 'tok').readPins('0xabc');

    expect(result.kind).toBe('unreachable');
    expect(result.kind === 'unreachable' && result.message).toContain('ECONNREFUSED');
  });
});
