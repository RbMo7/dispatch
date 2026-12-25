import { generateKeyPairSync, randomBytes, sign as nodeSign, type KeyObject } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  concatHex,
  encodeAbiParameters,
  erc20Abi,
  encodeFunctionData,
  keccak256,
  recoverAddress,
  serializeTransaction,
  stringToBytes,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { KeyBackend } from './backends/key-backend.js';
import { createKeyfileBackend } from './backends/keyfile.js';
import { encryptKey, writeKeyFile } from './backends/keystore.js';
import { createLocalBackend } from './backends/local.js';
import { lookupKey, parseSignerConfig } from './config.js';
import { PAYMENT_LIST_TYPE } from './payment-list.js';
import { PaymentRecord } from './payment-record.js';
import { Purchases } from './purchases.js';
import { SELLER_LIST_TYPE } from './seller-list.js';
import { createSignerServer, type AuditRecord } from './server.js';
import { SignedPayments } from './signed-payments.js';

const START = 1_800_000_000;
const HOUR = 3_600;
const DAY = 86_400;
const TOKEN = 'test-token';

const BASE = {
  network: 'eip155:8453',
  chainId: 8453,
  usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  /** Read from the contract on 2026-12-25, as is the type hash below. */
  separator: '0x02fa7265e7c5d81118673727957699e4d68f74cd74b7db77da710fe8a2c7834f',
} as const;
const SEPOLIA = {
  network: 'eip155:84532',
  chainId: 84532,
  usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  separator: '0x71f17a3b2ff373b803d70a5a07c046c1a2bc8e89c09ef722fcb047abe94c9818',
} as const;
const TRANSFER_WITH_AUTHORIZATION_TYPEHASH =
  '0x7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a2267';

const spki = (key: KeyObject) => key.export({ format: 'der', type: 'spki' }).toString('base64');
const company = generateKeyPairSync('ed25519');
const stranger = generateKeyPairSync('ed25519');

const newKey = () => {
  const key = randomBytes(32);
  return { key, address: privateKeyToAccount(toHex(key)).address };
};
const keys = {
  buyer: newKey(),
  narrow: newKey(),
  elsewhere: newKey(),
  paysOnly: newKey(),
  noPolicy: newKey(),
};
const { buyer, narrow, elsewhere, paysOnly, noPolicy } = keys;

const seller: Address = '0x5E11e25E11E25e11e25E11E25e11E25E11e25e11'.toLowerCase() as Address;
const other: Address = '0x00000000000000000000000000000000000a11ce';
const mallory: Address = '0x00000000000000000000000000000000badbad00';

const dir = mkdtempSync(path.join(tmpdir(), 'signer-purchases-'));
const keyfile = path.join(dir, 'keys.json');
writeFileSync(
  keyfile,
  JSON.stringify({
    secp256k1: Object.fromEntries(
      Object.entries(keys).map(([name, { key }]) => [name, key.toString('hex')]),
    ),
    ed25519: {},
  }),
);
const keystore = mkdtempSync(path.join(tmpdir(), 'signer-purchases-keystore-'));
for (const [name, { key }] of Object.entries(keys)) {
  writeKeyFile(keystore, name, encryptKey('secp256k1', key, 'passphrase', 2 ** 10));
}
const keyfileBackend = createKeyfileBackend(keyfile, () => {});

const lists = {
  requireSignedPayments: [spki(company.publicKey)],
  maxFeePerTransaction: '1000000000000000',
};
const buys = { ...lists, allowSignedSellers: [spki(company.publicKey)] };
const entry = (keyRef: string, policy?: Record<string, unknown>) => ({
  curve: 'secp256k1',
  backend: 'keyfile',
  keyRef,
  ...(policy ? { policy } : {}),
});
const config = parseSignerConfig({
  [buyer.address]: entry('buyer', buys),
  [narrow.address]: entry('narrow', {
    ...buys,
    chainIds: [84532],
    allowedDestinations: [SEPOLIA.usdc],
    maxTokenPerTransaction: { [SEPOLIA.usdc]: '30' },
  }),
  [elsewhere.address]: entry('elsewhere', { ...buys, allowedDestinations: [other] }),
  [paysOnly.address]: entry('paysOnly', lists),
  [noPolicy.address]: entry('noPolicy'),
});

type Claims = Record<string, unknown>;

function jws(claims: Claims, key = company.privateKey, typ = SELLER_LIST_TYPE): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${part({ alg: 'EdDSA', typ })}.${part(claims)}`;
  return `${body}.${nodeSign(null, Buffer.from(body), key).toString('base64url')}`;
}

let now = START;
const listed = (more: Claims = {}) => ({
  payTo: seller,
  asset: SEPOLIA.usdc,
  maxPerPayment: '100',
  maxTotal: '250',
  ...more,
});
const claims = (more: Claims = {}): Claims => ({
  jti: 'sellers-1',
  iat: now,
  exp: now + DAY,
  network: SEPOLIA.network,
  sender: buyer.address,
  sellers: [listed()],
  ...more,
});
const list = (more?: Claims) => jws(claims(more));

const purchase = (more: Claims = {}): Claims => ({
  id: 'p-1',
  network: SEPOLIA.network,
  asset: SEPOLIA.usdc,
  payTo: seller,
  amount: '100',
  validBefore: now + 60,
  sellerList: list(),
  ...more,
});

let recordFile: string;
let record: PaymentRecord;
let server: ReturnType<typeof createSignerServer>;
let url: string;
let audit: AuditRecord[];
let backend: KeyBackend;

async function start(): Promise<void> {
  record = new PaymentRecord(recordFile, () => now);
  audit = [];
  server = createSignerServer({
    keyring: new Map(
      [...config.values()].map((e) => [lookupKey(e.curve, e.address), { entry: e, backend }]),
    ),
    authToken: TOKEN,
    signedPayments: new SignedPayments({ record, now: () => now }),
    purchases: new Purchases({ record, now: () => now }),
    audit: (line) => audit.push(JSON.parse(line) as AuditRecord),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function stop(): Promise<void> {
  await new Promise((resolve) => server.close(resolve));
  record.close();
}

beforeEach(async () => {
  now = START - 60;
  backend = keyfileBackend;
  recordFile = path.join(mkdtempSync(path.join(tmpdir(), 'signer-record-')), 'record.sqlite');
  await start();
  now = START;
});
afterEach(stop);

type Answer = { status: number; reason?: string; error?: string; signature?: string };
async function post(body: Claims): Promise<Answer> {
  const response = await fetch(`${url}/sign`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ chain: 'base', curve: 'secp256k1', ...body }),
  });
  return { status: response.status, ...((await response.json()) as object) };
}
const buy = (more?: Claims, address: string = buyer.address) =>
  post({ kind: 'purchase', address, purchase: purchase(more) });

const signed = { status: 200, signature: expect.any(String) as string };
const refused = (reason: RegExp) => ({
  status: 403,
  error: 'policy refused',
  reason: expect.stringMatching(reason) as string,
});

/** The hash the token checks, put together from what its contract says and nothing of the Signer's. */
function digestOnChain(
  { separator }: { separator: Hex },
  {
    from,
    to = seller,
    value = 100n,
    validBefore = BigInt(START + 60),
    id = 'p-1',
  }: {
    from: Address;
    to?: Address;
    value?: bigint;
    validBefore?: bigint;
    id?: string;
  },
): Hex {
  const struct = keccak256(
    encodeAbiParameters(
      (['bytes32', 'address', 'address', 'uint256', 'uint256', 'uint256', 'bytes32'] as const).map(
        (type) => ({ type }),
      ),
      [
        TRANSFER_WITH_AUTHORIZATION_TYPEHASH,
        from,
        to,
        value,
        0n,
        validBefore,
        keccak256(stringToBytes(`dispatch-purchase ${id}`)),
      ],
    ),
  );
  return keccak256(concatHex(['0x1901', separator, struct]));
}
const bytes = (answer: Answer) => Buffer.from(answer.signature ?? '', 'base64');

const HALF_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n / 2n;

describe.each<[string, () => KeyBackend]>([
  ['keyfile', () => keyfileBackend],
  ['local', () => createLocalBackend(keystore, 'passphrase', () => {})],
])('a purchase signed on the %s backend (ADR-0071)', (_, make) => {
  it.each([
    ['Base', BASE],
    ['Base Sepolia', SEPOLIA],
  ])('is what USDC on %s takes: 65 bytes, a low s, and v of 27 or 28', async (_name, chain) => {
    await stop();
    backend = make();
    await start();

    // More than one, so that both values of v come up.
    for (let i = 0; i < 8; i++) {
      const id = `p-${i}`;
      const answer = await buy({
        id,
        network: chain.network,
        asset: chain.usdc,
        amount: '10',
        sellerList: list({ network: chain.network, sellers: [listed({ asset: chain.usdc })] }),
      });
      expect(answer).toEqual(signed);
      const signature = bytes(answer);
      expect(signature).toHaveLength(65);
      expect([27, 28]).toContain(signature[64]);
      expect(BigInt(toHex(signature.subarray(32, 64))) <= HALF_N).toBe(true);
      const hash = digestOnChain(chain, { from: buyer.address, value: 10n, id });
      expect(await recoverAddress({ hash, signature: toHex(signature) })).toBe(buyer.address);
    }
  });
});

describe('who may be bought from (ADR-0071)', () => {
  it('signs for a listed seller up to the cap on one payment', async () => {
    expect(await buy({ amount: '101' })).toEqual(refused(/101 exceeds .*maxPerPayment 100/));
    expect(await buy({ amount: '100' })).toEqual(signed);
  });

  it('reads addresses in any case', async () => {
    const upper = (address: string) => `0x${address.slice(2).toUpperCase()}`;
    expect(
      await buy({
        payTo: upper(seller),
        asset: upper(SEPOLIA.usdc),
        sellerList: list({ sender: upper(buyer.address) }),
      }),
    ).toEqual(signed);
  });

  it.each<[string, () => Claims, RegExp]>([
    ['a seller not on the list', () => ({ payTo: mallory }), /badbad00 is not a seller on it/],
    [
      'a token the seller is not listed for',
      () => ({ sellerList: list({ sellers: [listed({ asset: other })] }) }),
      /is not a seller on it for 0x036cbd/,
    ],
    [
      'a token other than USDC, even a listed one',
      () => ({ asset: other, sellerList: list({ sellers: [listed({ asset: other })] }) }),
      /only in USDC on Base and Base Sepolia/,
    ],
    [
      "another network's USDC",
      () => ({ network: BASE.network }),
      /only in USDC on Base and Base Sepolia/,
    ],
    [
      'a list for another network',
      () => ({ sellerList: list({ network: BASE.network }) }),
      /it is for eip155:8453, not eip155:84532/,
    ],
    [
      'a list for another Sender',
      () => ({ sellerList: list({ sender: narrow.address }) }),
      /it is for the sender/,
    ],
    [
      'a list signed by someone else',
      () => ({ sellerList: jws(claims(), stranger.privateKey) }),
      /not signed by a key in allowSignedSellers/,
    ],
    [
      'a list changed after it was signed',
      () => {
        const [header, , signature] = list().split('.');
        const changed = claims({ sellers: [listed({ payTo: mallory })] });
        const body = Buffer.from(JSON.stringify(changed)).toString('base64url');
        return { payTo: mallory, sellerList: `${header}.${body}.${signature}` };
      },
      /not signed by a key in allowSignedSellers/,
    ],
    [
      'a payment list in place of a seller list',
      () => ({ sellerList: jws(claims(), company.privateKey, PAYMENT_LIST_TYPE) }),
      /typ is not dispatch-sellers\+jwt/,
    ],
    ['no list at all', () => ({ sellerList: '' }), /not a compact JWS/],
    ['an empty list', () => ({ sellerList: list({ sellers: [] }) }), /it lists no sellers/],
    [
      'a seller listed twice',
      () => ({ sellerList: list({ sellers: [listed(), listed({ maxTotal: '9999' })] }) }),
      /sellers\[1\] lists .* twice/,
    ],
    [
      'a cap written as a number',
      () => ({ sellerList: list({ sellers: [listed({ maxTotal: 250 })] }) }),
      /sellers\[0\]\.maxTotal is not a whole number/,
    ],
    [
      'an expired list',
      () => ({ sellerList: list({ iat: START - 30, exp: START }) }),
      /it expired at/,
    ],
    [
      'a list valid for more than 30 days',
      () => ({ sellerList: list({ exp: START + 31 * DAY }) }),
      /longer than 30 days/,
    ],
    [
      'a list issued before the record began',
      () => ({ sellerList: list({ iat: START - DAY }) }),
      /before the Signer's record began .* how much of it was already spent is unknown/,
    ],
    ['a validBefore that has passed', () => ({ validBefore: START }), /validBefore has passed/],
    [
      'a validBefore more than an hour ahead',
      () => ({ validBefore: START + HOUR + 6 }),
      /more than an hour ahead/,
    ],
  ])('refuses %s', async (_, more, reason) => {
    expect(await buy(more())).toEqual(refused(reason));
    // A refusal takes nothing from the caps.
    expect(await buy({ id: 'a' })).toEqual(signed);
    expect(await buy({ id: 'b' })).toEqual(signed);
  });

  it('refuses a seller list in place of a payment list', async () => {
    const answer = await post({
      address: buyer.address,
      unsignedTransaction: Buffer.from(
        serializeTransaction({
          type: 'eip1559',
          chainId: SEPOLIA.chainId,
          to: SEPOLIA.usdc,
          gas: 60_000n,
          maxFeePerGas: 1n,
          maxPriorityFeePerGas: 1n,
          data: encodeFunctionData({
            abi: erc20Abi,
            functionName: 'transfer',
            args: [seller, 100n],
          }),
        }).slice(2),
        'hex',
      ).toString('base64'),
      paymentLists: [{ list: list(), items: [0] }],
    });
    expect(answer).toEqual(refused(/typ is not/));
  });

  it.each([
    ['a policy without the rule', paysOnly.address],
    ['no policy at all', noPolicy.address],
  ])('refuses every purchase for a key with %s', async (_, address) => {
    expect(await buy({ sellerList: list({ sender: address }) }, address)).toEqual(
      refused(/no allowSignedSellers in its policy/),
    );
  });

  it("holds a purchase to the key's other rules too", async () => {
    const from = (more: Claims, network: string = SEPOLIA.network, asset: string = SEPOLIA.usdc) =>
      buy(
        {
          network,
          asset,
          sellerList: list({ network, sender: narrow.address, sellers: [listed({ asset })] }),
          ...more,
        },
        narrow.address,
      );
    expect(await from({ amount: '31' })).toEqual(refused(/exceeds maxTokenPerTransaction 30/));
    expect(await from({ amount: '30' })).toEqual(signed);
    expect(await from({ amount: '30' }, BASE.network, BASE.usdc)).toEqual(
      refused(/chain id 8453 is not in chainIds/),
    );
  });

  it('refuses a token contract outside allowedDestinations', async () => {
    const sellerList = list({ sender: elsewhere.address });
    expect(await buy({ sellerList }, elsewhere.address)).toEqual(
      refused(/destination 0x036cbd\w+ is not in allowedDestinations/),
    );
  });
});

describe('what a list may spend in all (ADR-0071)', () => {
  it('stops at maxTotal, exactly', async () => {
    expect(await buy({ id: 'a' })).toEqual(signed);
    expect(await buy({ id: 'b' })).toEqual(signed);
    expect(await buy({ id: 'c', amount: '51' })).toEqual(
      refused(/51 on top of the 200 already signed for exceeds the seller's maxTotal 250/),
    );
    expect(await buy({ id: 'c', amount: '50' })).toEqual(signed);
    expect(await buy({ id: 'd', amount: '1' })).toEqual(refused(/maxTotal/));
  });

  it('counts the same purchase once, however often it is signed', async () => {
    const first = await buy({ id: 'a' });
    for (let i = 0; i < 5; i++) expect(await buy({ id: 'a' })).toEqual(signed);
    now += 30;
    // A later deadline makes another signature, over the nonce that is paid only once.
    const later = await buy({ id: 'a', validBefore: now + 60, sellerList: list({ iat: START }) });
    expect(later).toEqual(signed);
    const hash = digestOnChain(SEPOLIA, {
      from: buyer.address,
      validBefore: BigInt(now + 60),
      id: 'a',
    });
    expect(await recoverAddress({ hash, signature: toHex(bytes(later)) })).toBe(buyer.address);
    expect(later.signature).not.toBe(first.signature);

    expect(await buy({ id: 'b' })).toEqual(signed);
    expect(await buy({ id: 'c', amount: '50' })).toEqual(signed);
    // Signing it again still works once the total is used up.
    expect(await buy({ id: 'a' })).toEqual(signed);
  });

  it.each<[string, Claims]>([
    ['amount', { amount: '99' }],
    ['seller', { payTo: other }],
    ['list', { sellerList: 'another' }],
  ])('refuses a used purchase id with another %s', async (_, more) => {
    const sellers = [listed(), listed({ payTo: other })];
    const both = (jti: string) => list({ jti, sellers });
    expect(await buy({ sellerList: both('one') })).toEqual(signed);
    const again = more.sellerList ? { sellerList: both('two') } : { sellerList: both('one') };
    expect(await buy({ ...more, ...again })).toEqual(
      refused(/purchase id "p-1" was already used for another purchase/),
    );
  });

  it('keeps one total for each seller, list and Sender', async () => {
    const sellers = [listed({ maxTotal: '100' }), listed({ payTo: other, maxTotal: '100' })];
    const one = { sellerList: list({ sellers }) };
    expect(await buy({ id: 'a', ...one })).toEqual(signed);
    expect(await buy({ id: 'b', ...one })).toEqual(refused(/maxTotal 100/));
    expect(await buy({ id: 'c', payTo: other, ...one })).toEqual(signed);
    const two = { sellerList: list({ jti: 'sellers-2', sellers }) };
    expect(await buy({ id: 'd', ...two })).toEqual(signed);
    const theirs = { sellerList: list({ sender: narrow.address, sellers }), amount: '30' };
    expect(await buy({ id: 'a', ...theirs }, narrow.address)).toEqual(signed);
  });

  it('refuses a list id used again for other sellers or caps, but not for a later expiry', async () => {
    expect(await buy({ id: 'a' })).toEqual(signed);
    const raised = list({ sellers: [listed({ maxTotal: '9999' })] });
    expect(await buy({ id: 'b', sellerList: raised })).toEqual(
      refused(/its id was already used for other sellers or caps/),
    );
    expect(await buy({ id: 'b', sellerList: list({ exp: START + 2 * DAY }) })).toEqual(signed);
    expect(await buy({ id: 'c', amount: '51' })).toEqual(refused(/200 already signed for/));
  });

  it('signs for no more than maxTotal when many ask at once', async () => {
    // Every request is decided before any signature is back, so only the commit can stop them.
    let release: () => void = () => {};
    let waiting = 0;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await stop();
    backend = {
      ...keyfileBackend,
      sign: async (...args) => {
        waiting += 1;
        if (waiting === 6) release();
        await gate;
        return keyfileBackend.sign(...args);
      },
    };
    await start();

    const answers = await Promise.all(
      ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => buy({ id, amount: '100' })),
    );
    expect(waiting).toBe(6);
    expect(answers.filter(({ status }) => status === 200)).toHaveLength(2);
    expect(answers.filter(({ status }) => status === 403)).toHaveLength(4);
    for (const answer of answers) expect('signature' in answer).toBe(answer.status === 200);
  });

  it('remembers across a restart', async () => {
    expect(await buy({ id: 'a' })).toEqual(signed);
    expect(await buy({ id: 'b' })).toEqual(signed);
    await stop();
    await start();
    expect(await buy({ id: 'c' })).toEqual(refused(/200 already signed for/));
    expect(await buy({ id: 'a', amount: '10' })).toEqual(refused(/already used/));
  });

  it('forgets a list only long after it expired', async () => {
    expect(await buy({ id: 'a' })).toEqual(signed);
    const kept = () =>
      record.purchaseProblem({
        payer: `${SEPOLIA.network} ${buyer.address.toLowerCase()}`,
        id: 'a',
        list: { id: 'sellers-1', digest: 'another', expiresAt: 0 },
        payTo: seller,
        asset: SEPOLIA.usdc.toLowerCase(),
        amount: 1n,
        maxTotal: 1n,
        validBefore: 0,
      });
    await stop();
    now = START + 30 * DAY;
    await start();
    expect(kept()).toMatch(/already used/);
    await stop();
    now = START + 32 * DAY;
    await start();
    expect(kept()).toBeUndefined();
  });

  it('lets no signature out when it cannot write the purchase down', async () => {
    await stop();
    backend = {
      ...keyfileBackend,
      sign: async (...args) => {
        const signature = await keyfileBackend.sign(...args);
        record.close();
        return signature;
      },
    };
    await start();
    const answer = await buy();
    expect(answer.status).toBe(500);
    expect(answer).not.toHaveProperty('signature');
    record = new PaymentRecord(recordFile, () => now);
  });
});

describe('the purchase request (ADR-0071)', () => {
  it.each<[string, Claims, RegExp]>([
    ['id', { id: '' }, /purchase\.id/],
    ['network', { network: 84532 }, /purchase\.network/],
    ['asset', { asset: 'USDC' }, /purchase\.asset/],
    ['payTo', { payTo: 'seller.example' }, /purchase\.payTo/],
    ['amount', { amount: 100 }, /purchase\.amount/],
    ['amount', { amount: '0' }, /purchase\.amount/],
    ['amount', { amount: '-5' }, /purchase\.amount/],
    ['amount', { amount: (2n ** 256n).toString() }, /purchase\.amount/],
    ['validBefore', { validBefore: '1800000060' }, /purchase\.validBefore/],
    ['validBefore', { validBefore: 1.5 }, /purchase\.validBefore/],
    ['sellerList', { sellerList: undefined }, /purchase\.sellerList/],
  ])('answers 400 to a bad %s: %j', async (_, more, error) => {
    expect(await buy(more)).toEqual({
      status: 400,
      error: expect.stringMatching(error) as string,
    });
  });

  it('answers 400 without a purchase, without an address, and on the other curve', async () => {
    const body = { kind: 'purchase', address: buyer.address, purchase: purchase() };
    expect((await post({ ...body, purchase: undefined })).status).toBe(400);
    expect((await post({ ...body, address: undefined })).status).toBe(400);
    expect((await post({ ...body, curve: 'ed25519' })).status).toBe(400);
  });

  it('answers 404 for a key it does not hold', async () => {
    expect((await buy({}, mallory)).status).toBe(404);
  });

  it('writes each one to the audit log, without the list itself', async () => {
    const sellerList = list();
    await buy({ sellerList });
    await buy({ id: 'p-2', amount: '101', sellerList });
    const asked = { network: SEPOLIA.network, payTo: seller, asset: SEPOLIA.usdc.toLowerCase() };

    expect(audit).toEqual([
      expect.objectContaining({
        kind: 'purchase',
        address: buyer.address,
        chain: 'base',
        decision: 'signed',
        purchase: { id: 'p-1', amount: '100', ...asked, sellerList: 'sellers-1' },
      }),
      expect.objectContaining({
        kind: 'purchase',
        address: buyer.address,
        purchase: { id: 'p-2', amount: '101', ...asked },
      }),
    ]);
    expect(audit[1]?.decision).not.toBe('signed');
    for (const line of audit) {
      expect(line).not.toHaveProperty('transactionId');
      expect(JSON.stringify(line)).not.toContain(sellerList);
    }
  });
});

describe('allowSignedSellers in the config (ADR-0071)', () => {
  const parse =
    (policy: Claims, curve = 'secp256k1', address: string = buyer.address) =>
    () =>
      parseSignerConfig({ [address]: { curve, backend: 'keyfile', keyRef: 'x', policy } });

  it('is accepted beside requireSignedPayments', () => {
    expect(parse(buys)).not.toThrow();
  });

  it.each<[string, Claims, RegExp]>([
    [
      'no requireSignedPayments',
      { allowSignedSellers: buys.allowSignedSellers },
      /allowSignedSellers requires policy.requireSignedPayments/,
    ],
    ['no keys', { ...buys, allowSignedSellers: [] }, /allowSignedSellers must be a non-empty/],
    [
      'a key of another kind',
      {
        ...buys,
        allowSignedSellers: [spki(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey)],
      },
      /allowSignedSellers has a bad key/,
    ],
    [
      'allowedSafe',
      { ...buys, chainIds: [84532], allowedSafe: other },
      /allowSignedSellers cannot be combined with policy.allowedSafe/,
    ],
  ])('is refused with %s', (_, policy, problem) => {
    expect(parse(policy)).toThrow(problem);
  });

  it('is refused on a Solana key', () => {
    expect(parse(buys, 'ed25519', '3fJt3SpG7iWcYfo2MnP8b1LaP3eBhzZ57zHBxWSPWoZe')).toThrow(
      /allowSignedSellers applies only to secp256k1/,
    );
  });
});
