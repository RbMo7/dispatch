import { generateKeyPairSync, randomBytes, sign as nodeSign, type KeyObject } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import bs58 from 'bs58';
import {
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  parseAbi,
  parseTransaction,
  serializeTransaction,
  toHex,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
} from 'viem';
import { privateKeyToAccount, sign as evmSign } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { KeyBackend } from './backends/key-backend.js';
import type { EvmReader, SolanaReader } from './chain-reader.js';
import { lookupKey, parseSignerConfig } from './config.js';
import { PAYMENT_LIST_TYPE } from './payment-list.js';
import { PaymentRecord } from './payment-record.js';
import { evaluatePolicy } from './policy.js';
import { createSignerServer, type AuditRecord } from './server.js';
import { SignedPayments, type ListUse } from './signed-payments.js';

const START = 1_800_000_000;
const DAY = 86_400;
const TOKEN = 'test-token';
const BASE = 'eip155:84532';
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';

const spki = (key: KeyObject) => key.export({ format: 'der', type: 'spki' }).toString('base64');
const company = generateKeyPairSync('ed25519');
const stranger = generateKeyPairSync('ed25519');

const evmKey: Hex = `0x${randomBytes(32).toString('hex')}`;
const evm = privateKeyToAccount(evmKey).address;
const sol = Keypair.generate();
const memberKey = Keypair.generate();
const executorKey: Hex = `0x${randomBytes(32).toString('hex')}`;
const executor = privateKeyToAccount(executorKey).address;
const safe: Address = '0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe';
const multisig = Keypair.generate().publicKey;
const vault = Keypair.generate().publicKey;

const alice: Address = '0x00000000000000000000000000000000000A11cE';
const mallory = getAddress('0x00000000000000000000000000000000badbad00');
const usdc: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const bob = Keypair.generate().publicKey;
const eve = Keypair.generate().publicKey;
const mint = Keypair.generate().publicKey;

type Payment = { recipient: string; asset: string; amount: string };
type Claims = Record<string, unknown>;

function jws(claims: Claims, key = company.privateKey, header: Claims = {}): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${part({ alg: 'EdDSA', typ: PAYMENT_LIST_TYPE, ...header })}.${part(claims)}`;
  return `${body}.${nodeSign(null, Buffer.from(body), key).toString('base64url')}`;
}

let now = START;
let nextId = 0;
const claimsFor = (
  network: string,
  sender: string,
  payments: Payment[],
  more: Claims = {},
): Claims => ({
  jti: `payout-${++nextId}`,
  iat: now,
  exp: now + DAY,
  network,
  sender,
  payments,
  ...more,
});
const baseList = (payments: Payment[], more?: Claims) => jws(claimsFor(BASE, evm, payments, more));
const solList = (payments: Payment[], more?: Claims) =>
  jws(claimsFor(DEVNET, sol.publicKey.toBase58(), payments, more));

/** The chains as the Signer reads them. */
let settledNonce: number;
let landed: Set<string>;
let height: number;
let chainDown: boolean;
const answer = <T>(value: () => T) =>
  chainDown
    ? Promise.reject(new Error('https://rpc.example/secret-key'))
    : Promise.resolve(value());
const evmReader: EvmReader = {
  chainId: () => answer(() => 84532),
  settledNonce: () => answer(() => settledNonce),
  hasReceipt: (hash) => answer(() => landed.has(hash)),
};
const solanaReader: SolanaReader = {
  network: () => Promise.resolve(DEVNET),
  blockHeight: () => answer(() => height),
  hasSeen: (signature) => answer(() => landed.has(signature)),
};

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
let highS = false;
const backend: KeyBackend = {
  name: 'test',
  address: () => Promise.reject(new Error('not used')),
  sign: async (curve, ref, payload) => {
    if (curve === 'ed25519') {
      const seed = (ref === 'sol' ? sol : memberKey).secretKey.slice(0, 32);
      const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
      const { createPrivateKey } = await import('node:crypto');
      return nodeSign(
        null,
        payload,
        createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' }),
      );
    }
    const {
      r,
      s,
      yParity = 0,
    } = await evmSign({
      hash: toHex(payload),
      privateKey: ref === 'evm' ? evmKey : executorKey,
    });
    const flip = highS && BigInt(s) <= SECP256K1_N / 2n;
    return Buffer.concat([
      Buffer.from(r.slice(2).padStart(64, '0'), 'hex'),
      Buffer.from(
        (flip ? SECP256K1_N - BigInt(s) : BigInt(s)).toString(16).padStart(64, '0'),
        'hex',
      ),
      Buffer.from([flip ? 1 - yParity : yParity]),
    ]);
  },
} as KeyBackend;

const rule = { requireSignedPayments: [spki(company.publicKey)] };
const config = parseSignerConfig({
  [evm]: {
    curve: 'secp256k1',
    backend: 'keyfile',
    keyRef: 'evm',
    policy: { ...rule, chainIds: [84532], maxFeePerTransaction: '1000000000000000' },
  },
  [sol.publicKey.toBase58()]: {
    curve: 'ed25519',
    backend: 'keyfile',
    keyRef: 'sol',
    policy: { ...rule, maxFeePerTransaction: '100000' },
  },
  [memberKey.publicKey.toBase58()]: {
    curve: 'ed25519',
    backend: 'keyfile',
    keyRef: 'member',
    policy: {
      ...rule,
      maxFeePerTransaction: '100000',
      allowedMultisig: multisig.toBase58(),
      allowSpendingLimit: true,
    },
  },
  [executor]: {
    curve: 'secp256k1',
    backend: 'keyfile',
    keyRef: 'executor',
    policy: {
      ...rule,
      maxFeePerTransaction: '1000000000000000',
      chainIds: [84532],
      allowedSafe: safe,
      allowSpendingLimit: true,
    },
  },
});

let recordFile: string;
let record: PaymentRecord;
let server: ReturnType<typeof createSignerServer>;
let url: string;
let audit: AuditRecord[];

async function start(): Promise<void> {
  record = new PaymentRecord(recordFile, () => now);
  audit = [];
  server = createSignerServer({
    keyring: new Map(
      [...config.values()].map((entry) => [
        lookupKey(entry.curve, entry.address),
        { entry, backend },
      ]),
    ),
    authToken: TOKEN,
    signedPayments: new SignedPayments({
      record,
      evm: evmReader,
      solana: solanaReader,
      now: () => now,
    }),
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
  settledNonce = 0;
  landed = new Set();
  height = 1_000;
  chainDown = false;
  highS = false;
  recordFile = path.join(mkdtempSync(path.join(tmpdir(), 'signer-record-')), 'record.sqlite');
  await start();
  now = START;
});
afterEach(stop);

type Answer = {
  status: number;
  reason?: string;
  error?: string;
  signature?: string;
  transactionId?: string;
};
async function ask(
  curve: 'secp256k1' | 'ed25519',
  address: string,
  unsigned: Uint8Array,
  paymentLists?: ListUse[],
): Promise<Answer> {
  const response = await fetch(`${url}/sign`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({
      chain: curve === 'secp256k1' ? 'base' : 'solana',
      curve,
      address,
      unsignedTransaction: Buffer.from(unsigned).toString('base64'),
      ...(paymentLists ? { paymentLists } : {}),
    }),
  });
  return { status: response.status, ...((await response.json()) as object) };
}

const evmTx = (fields: Partial<TransactionSerializableEIP1559>) =>
  Buffer.from(
    serializeTransaction({
      type: 'eip1559',
      chainId: 84532,
      nonce: 7,
      to: alice,
      gas: 60_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000n,
      ...fields,
    }).slice(2),
    'hex',
  );
const askBase = (fields: Partial<TransactionSerializableEIP1559>, lists?: ListUse[]) =>
  ask('secp256k1', evm, evmTx(fields), lists);
const erc20 = (to: Address, amount: bigint) => ({
  to: usdc,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] }),
});
const eth = (recipient: string, amount: string): Payment => ({ recipient, asset: 'ETH', amount });

const refused = (reason: RegExp) => ({
  status: 403,
  error: 'policy refused',
  reason: expect.stringMatching(reason) as string,
});
const notYet = (reason: RegExp) => ({
  status: 409,
  error: 'not yet',
  reason: expect.stringMatching(reason) as string,
});
const alreadySent = (transactionId: string | undefined) => ({
  status: 409,
  error: 'already sent',
  reason: `it was already sent as ${transactionId}`,
  transactionId,
});
const signed = { status: 200, signature: expect.any(String) as string };

describe('Base: a hacked engine asks for payments', () => {
  const list = () => baseList([eth(alice, '1000'), { recipient: alice, asset: usdc, amount: '5' }]);

  it('signs a payment that is on the list, and records which one', async () => {
    const jws = list();
    expect(await askBase({ value: 1000n }, [{ list: jws, items: [0] }])).toEqual(signed);
    expect(await askBase({ ...erc20(alice, 5n), nonce: 8 }, [{ list: jws, items: [1] }])).toEqual(
      signed,
    );
    expect(audit.map((line) => [line.decision, line.paymentLists?.[0]?.items])).toEqual([
      ['signed', [0]],
      ['signed', [1]],
    ]);
  });

  it.each<[string, Partial<TransactionSerializableEIP1559>, number, RegExp]>([
    [
      'a stranger',
      { to: mallory, value: 1000n },
      0,
      /does not pay 1000 of the native coin to 0x0+a11ce/,
    ],
    ['another amount', { value: 1001n }, 0, /does not pay 1000/],
    ['a stranger, in tokens', erc20(mallory, 5n), 1, /does not pay 5 of 0x036c/],
    ['another token', { ...erc20(alice, 5n), to: mallory }, 1, /does not pay 5 of 0x036c/],
    ['ETH beside the tokens', { ...erc20(alice, 5n), value: 1n }, 1, /sends ETH along/],
    [
      'an approval',
      {
        to: usdc,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [mallory, 5n] }),
      },
      1,
      /it calls approve/,
    ],
    [
      'an unknown call',
      { to: usdc, data: '0xdeadbeef' },
      1,
      /0xdeadbeef on .* which is not a payment/,
    ],
    [
      'bytes after a transfer',
      { to: usdc, data: `${erc20(alice, 5n).data}00` },
      1,
      /not canonically encoded|not a payment/,
    ],
    [
      'an access list',
      { value: 1000n, accessList: [{ address: mallory, storageKeys: [] }] },
      0,
      /access list/,
    ],
    [
      'a huge fee',
      { value: 1000n, maxFeePerGas: 10n ** 12n },
      0,
      /network fee of up to 60000000000000000 exceeds maxFeePerTransaction/,
    ],
  ])('refuses %s', async (_what, fields, item, reason) => {
    expect(await askBase(fields, [{ list: list(), items: [item] }])).toEqual(refused(reason));
  });

  it('refuses a payment with no list, and one the list does not have', async () => {
    expect(await askBase({ value: 1000n })).toEqual(refused(/without a signed payment list/));
    expect(await askBase({ value: 1000n }, [])).toEqual(refused(/non-empty array/));
    expect(await askBase({ value: 1000n }, [{ list: list(), items: [2] }])).toEqual(
      refused(/has no payment 2/),
    );
    expect(await askBase({ value: 1000n }, [{ list: list(), items: [0, 0] }])).toEqual(
      refused(/each once/),
    );
    expect(await askBase({ value: 1000n }, [{ list: list(), items: [0, 1] }])).toEqual(
      refused(/does not pay 5 of/),
    );
  });

  it('refuses a deployment and another transaction type', async () => {
    const bytes = serializeTransaction({
      type: 'eip1559',
      chainId: 84532,
      nonce: 1,
      data: '0x60',
      gas: 1n,
      maxFeePerGas: 1n,
    });
    const use = [{ list: list(), items: [0] }];
    expect(await ask('secp256k1', evm, Buffer.from(bytes.slice(2), 'hex'), use)).toEqual(
      refused(/deploys a contract/),
    );
    const legacy = serializeTransaction({
      type: 'legacy',
      chainId: 84532,
      nonce: 1,
      to: alice,
      value: 1000n,
      gas: 21_000n,
      gasPrice: 1n,
    });
    expect(await ask('secp256k1', evm, Buffer.from(legacy.slice(2), 'hex'), use)).toEqual(
      refused(/legacy is not a payment/),
    );
  });

  describe('the same payment again', () => {
    let use: ListUse[];
    beforeEach(async () => {
      use = [{ list: list(), items: [0] }];
      expect(await askBase({ value: 1000n }, use)).toEqual(signed);
    });

    it('signs a raised fee at the same nonce: only one of the two can land', async () => {
      expect(await askBase({ value: 1000n, maxFeePerGas: 3_000_000_000n }, use)).toEqual(signed);
    });

    it('does not sign it at another nonce while the first can still land', async () => {
      settledNonce = 7;
      expect(await askBase({ value: 1000n, nonce: 8 }, use)).toEqual(
        notYet(/signed for the same payment, can still land/),
      );
      expect(audit.at(-1)).toMatchObject({ decision: 'not-yet', status: 409 });
    });

    it('does not sign it at another nonce once the first has landed', async () => {
      settledNonce = 8;
      landed.add(audit[0]?.transactionId ?? '');
      expect(await askBase({ value: 1000n, nonce: 8 }, use)).toEqual(
        alreadySent(audit[0]?.transactionId),
      );
      expect(audit.at(-1)).toMatchObject({ decision: 'already-sent', status: 409 });
    });

    it('signs it at another nonce once something else settled at the first one', async () => {
      settledNonce = 8;
      expect(await askBase({ value: 1000n, nonce: 8 }, use)).toEqual(signed);
    });

    it('checks every version signed at the taken nonce, a fee bump too', async () => {
      expect(await askBase({ value: 1000n, maxFeePerGas: 3_000_000_000n }, use)).toEqual(signed);
      settledNonce = 8;
      landed.add(audit[1]?.transactionId ?? '');
      expect(await askBase({ value: 1000n, nonce: 8 }, use)).toEqual(
        alreadySent(audit[1]?.transactionId),
      );
    });

    it('calls the list expired only once the first can no longer land', async () => {
      now = START + 2 * DAY;
      expect(await askBase({ value: 1000n, nonce: 8 }, use)).toEqual(notYet(/can still land/));
      settledNonce = 8;
      expect(await askBase({ value: 1000n, nonce: 8 }, use)).toEqual(refused(/expired at/));
    });

    it('refuses to guess when it cannot read the chain, and does not repeat the RPC URL', async () => {
      chainDown = true;
      const answer = await askBase({ value: 1000n, nonce: 8 }, use);
      expect(answer).toEqual(notYet(/could not read Base/));
      expect(JSON.stringify(answer)).not.toContain('secret-key');
    });

    it('remembers across a restart', async () => {
      await stop();
      await start();
      expect(await askBase({ value: 1000n, nonce: 8 }, use)).toEqual(notYet(/can still land/));
    });

    it('will not take the same id for other payments, but takes it with a later expiry', async () => {
      const claims = claimsFor(BASE, evm, [eth(alice, '1000')], { jti: 'twice' });
      expect(
        await askBase({ value: 1000n, nonce: 20 }, [{ list: jws(claims), items: [0] }]),
      ).toEqual(signed);
      const other = jws({ ...claims, payments: [eth(alice, '2000')] });
      expect(await askBase({ value: 2000n, nonce: 21 }, [{ list: other, items: [0] }])).toEqual(
        refused(/id was already used for other payments/),
      );
      const later = jws({ ...claims, exp: START + 2 * DAY });
      expect(await askBase({ value: 1000n, nonce: 21 }, [{ list: later, items: [0] }])).toEqual(
        notYet(/can still land/),
      );
    });
  });

  it('signs one of two requests that race for the same payment', async () => {
    const use = [{ list: list(), items: [0] }];
    const answers = await Promise.all(
      [1, 2, 3, 4].map((nonce) => askBase({ value: 1000n, nonce }, use)),
    );
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409, 409]);
  });

  it('pays two equal payments twice, and no more', async () => {
    const twice = baseList([eth(alice, '9'), eth(alice, '9')]);
    expect(await askBase({ value: 9n, nonce: 1 }, [{ list: twice, items: [0] }])).toEqual(signed);
    expect(await askBase({ value: 9n, nonce: 2 }, [{ list: twice, items: [1] }])).toEqual(signed);
    expect(await askBase({ value: 9n, nonce: 3 }, [{ list: twice, items: [1] }])).toEqual(
      notYet(/can still land/),
    );
  });

  it('records the hash that can land when the key service answers with a high s', async () => {
    highS = true;
    const use = [{ list: list(), items: [0] }];
    const { signature } = await askBase({ value: 1000n }, use);
    const bytes = Buffer.from(signature ?? '', 'base64');
    const s = BigInt(toHex(bytes.subarray(32, 64)));
    expect(s > SECP256K1_N / 2n).toBe(true);
    const sent = keccak256(
      serializeTransaction(parseTransaction(toHex(evmTx({ value: 1000n }))), {
        r: toHex(bytes.subarray(0, 32)),
        s: toHex(SECP256K1_N - s, { size: 32 }),
        yParity: 1 - (bytes[64] ?? 0),
      }),
    );
    settledNonce = 8;
    landed.add(sent);
    expect(await askBase({ value: 1000n, nonce: 8 }, use)).toEqual(alreadySent(sent));
  });
});

describe('the list itself', () => {
  const payments = [eth(alice, '1000')];
  const askWith = (list: string) => askBase({ value: 1000n }, [{ list, items: [0] }]);
  const claims = (more: Claims = {}) => claimsFor(BASE, evm, payments, more);

  it.each<[string, () => string, RegExp]>([
    [
      'signed by someone else',
      () => jws(claims(), stranger.privateKey),
      /not signed by a key in requireSignedPayments/,
    ],
    [
      'signed for another purpose',
      () => jws(claims(), undefined, { typ: 'JWT' }),
      /typ is not dispatch-payments\+jwt/,
    ],
    [
      'that names no algorithm',
      () => jws(claims(), undefined, { alg: 'none' }),
      /does not name the algorithm EdDSA/,
    ],
    ['that is not a JWS', () => 'hello', /not a compact JWS/],
    [
      'changed after it was signed',
      () => {
        const [header, , signature] = jws(claims()).split('.');
        const payload = Buffer.from(JSON.stringify(claims({ payments: [eth(mallory, '1000')] })));
        return `${header}.${payload.toString('base64url')}.${signature}`;
      },
      /not signed by a key/,
    ],
    [
      'for another chain',
      () => jws(claims({ network: 'eip155:8453' })),
      /is for eip155:8453, not eip155:84532/,
    ],
    [
      'for another sender',
      () => jws(claims({ sender: mallory })),
      /is for the sender 0x0+badbad00/,
    ],
    ['that expired', () => jws(claims({ iat: START - 50, exp: START })), /expired at/],
    ['from the future', () => jws(claims({ iat: START + 6 })), /issued in the future/],
    ['valid for months', () => jws(claims({ exp: START + 31 * DAY })), /longer than 30 days/],
    [
      'older than the record',
      () => jws(claims({ iat: START - 56 })),
      /before the Signer's record began/,
    ],
    ['without an id', () => jws(claims({ jti: undefined })), /jti \(the id\) is missing/],
    ['without times', () => jws(claims({ exp: '1' })), /iat and exp/],
    [
      'with a symbol for a token',
      () => jws(claims({ payments: [{ ...payments[0], asset: 'USDC' }] })),
      /neither ETH nor a token address/,
    ],
    [
      'with a decimal amount',
      () => jws(claims({ payments: [eth(alice, '1.5')] })),
      /whole number of base units/,
    ],
    [
      'with a bad recipient',
      () => jws(claims({ payments: [eth('alice', '1')] })),
      /recipient is not an address/,
    ],
    ['with nothing on it', () => jws(claims({ payments: [] })), /lists no payments/],
  ])('refuses one %s', async (_what, make, reason) => {
    expect(await askWith(make())).toEqual(refused(reason));
  });

  it('forgets a list only long after it expired', async () => {
    const use = [{ list: baseList(payments), items: [0] }];
    expect(await askBase({ value: 1000n }, use)).toEqual(signed);
    const forgotten = () =>
      record.liveFor([
        { payer: `${BASE} ${evm.toLowerCase()}`, listId: `payout-${nextId}`, item: 0 },
      ]).length === 0;
    for (const [days, gone] of [
      [29, false],
      [32, true],
    ] as const) {
      now = START + days * DAY;
      await stop();
      await start();
      expect(forgotten()).toBe(gone);
    }
    expect(await askBase({ value: 1000n, nonce: 9 }, use)).toEqual(refused(/expired/));
  });

  it('a record that was lost refuses every list from before', async () => {
    const use = [{ list: baseList(payments), items: [0] }];
    expect(await askBase({ value: 1000n }, use)).toEqual(signed);
    await stop();
    recordFile = path.join(mkdtempSync(path.join(tmpdir(), 'signer-record-')), 'record.sqlite');
    now = START + 1;
    await start();
    expect(await askBase({ value: 1000n, nonce: 9 }, use)).toEqual(
      refused(/before the Signer's record began/),
    );
  });
});

describe('Solana: a hacked engine asks for payments', () => {
  const ata = (owner: PublicKey, program = TOKEN_PROGRAM_ID) =>
    getAssociatedTokenAddressSync(mint, owner, true, program);
  const pay = (to: PublicKey, lamports: number, from = sol.publicKey) =>
    SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports });
  const payToken = (to: PublicKey, amount: bigint, program = TOKEN_PROGRAM_ID) =>
    createTransferCheckedInstruction(
      ata(sol.publicKey, program),
      mint,
      ata(to, program),
      sol.publicKey,
      amount,
      6,
      [],
      program,
    );
  const openAccount = (owner: PublicKey) =>
    createAssociatedTokenAccountIdempotentInstruction(sol.publicKey, ata(owner), owner, mint);
  const message = (instructions: TransactionInstruction[], feePayer = sol.publicKey) =>
    new Transaction({
      feePayer,
      blockhash: bs58.encode(randomBytes(32)),
      lastValidBlockHeight: 1,
    })
      .add(...instructions)
      .compileMessage()
      .serialize();
  const askSolana = (instructions: TransactionInstruction[], lists?: ListUse[]) =>
    ask('ed25519', sol.publicKey.toBase58(), message(instructions), lists);
  const solPayment = (to: PublicKey, amount: string) => ({
    recipient: to.toBase58(),
    asset: 'SOL',
    amount,
  });
  const tokenPayment = (to: PublicKey, amount: string) => ({
    recipient: to.toBase58(),
    asset: mint.toBase58(),
    amount,
  });
  /** The tip is read just after signing, without holding the answer up. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('signs one transaction that pays from two lists', async () => {
    const one = solList([solPayment(bob, '100'), tokenPayment(bob, '7')]);
    const two = solList([solPayment(eve, '200')]);
    expect(
      await askSolana(
        [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
          pay(bob, 100),
          openAccount(bob),
          payToken(bob, 7n),
          pay(eve, 200),
        ],
        [
          { list: one, items: [0, 1] },
          { list: two, items: [0] },
        ],
      ),
    ).toEqual(signed);
  });

  it('signs a Token-2022 payment', async () => {
    const list = solList([tokenPayment(bob, '7')]);
    expect(
      await askSolana([payToken(bob, 7n, TOKEN_2022_PROGRAM_ID)], [{ list, items: [0] }]),
    ).toEqual(signed);
  });

  it.each<[string, () => TransactionInstruction[], RegExp]>([
    ['a stranger', () => [pay(eve, 100)], /does not pay 100 of the native coin/],
    [
      'a stranger as well',
      () => [pay(bob, 100), pay(eve, 1)],
      /pays 1 of the native coin to .* which is not on the list/,
    ],
    ['another amount', () => [pay(bob, 101)], /does not pay 100/],
    [
      'the payment twice in one transaction',
      () => [pay(bob, 100), pay(bob, 100)],
      /not on the list/,
    ],
    [
      'a token account for a stranger',
      () => [pay(bob, 100), openAccount(eve)],
      /creates the token account .* without paying/,
    ],
    [
      'another program',
      () => [
        pay(bob, 100),
        new TransactionInstruction({ programId: eve, keys: [], data: Buffer.alloc(0) }),
      ],
      /uses program .* other than a payment/,
    ],
    [
      'a durable nonce, which never expires',
      () => [
        SystemProgram.nonceAdvance({ noncePubkey: eve, authorizedPubkey: sol.publicKey }),
        pay(bob, 100),
      ],
      /other than a payment/,
    ],
    [
      'a ComputeBudget instruction the engine never sends',
      () => [
        new TransactionInstruction({
          programId: ComputeBudgetProgram.programId,
          keys: [],
          data: Buffer.from([4, 0, 0, 1, 0]),
        }),
        pay(bob, 100),
      ],
      /ComputeBudget instruction 4/,
    ],
    [
      'a huge fee',
      () => [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }), pay(bob, 100)],
      /network fee of up to 1405000 exceeds/,
    ],
    [
      'no payment',
      () => [ComputeBudgetProgram.setComputeUnitLimit({ units: 1 })],
      /makes no payment/,
    ],
  ])('refuses %s', async (_what, instructions, reason) => {
    const list = solList([solPayment(bob, '100')]);
    expect(await askSolana(instructions(), [{ list, items: [0] }])).toEqual(refused(reason));
  });

  it("refuses a token sent to an account that is not the recipient's own", async () => {
    const list = solList([tokenPayment(bob, '7')]);
    expect(await askSolana([payToken(eve, 7n)], [{ list, items: [0] }])).toEqual(
      refused(/does not pay 7 of/),
    );
  });

  describe('the same payment again', () => {
    let use: ListUse[];
    beforeEach(async () => {
      use = [{ list: solList([solPayment(bob, '100')]), items: [0] }];
      expect(await askSolana([pay(bob, 100)], use)).toEqual(signed);
      await settle();
    });

    it('waits until the first can never land, then signs', async () => {
      height = 1_300;
      expect(await askSolana([pay(bob, 100)], use)).toEqual(notYet(/can still land/));
      height = 1_301;
      expect(await askSolana([pay(bob, 100)], use)).toEqual(signed);
    });

    it('does not sign once the first has landed', async () => {
      height = 9_999;
      landed.add(audit[0]?.transactionId ?? '');
      expect(await askSolana([pay(bob, 100)], use)).toEqual(alreadySent(audit[0]?.transactionId));
    });
  });

  it('starts counting at the first retry when it could not read the chain after signing', async () => {
    const use = [{ list: solList([solPayment(bob, '100')]), items: [0] }];
    chainDown = true;
    expect(await askSolana([pay(bob, 100)], use)).toEqual(signed);
    await settle();
    expect(await askSolana([pay(bob, 100)], use)).toEqual(notYet(/could not read Solana/));
    chainDown = false;
    height = 5_000;
    expect(await askSolana([pay(bob, 100)], use)).toEqual(notYet(/can still land/));
    height = 5_301;
    expect(await askSolana([pay(bob, 100)], use)).toEqual(signed);
  });

  describe('from a Squads spending limit', () => {
    const squads = new PublicKey('SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf');
    const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
    const useLimit = (recipient: PublicKey, amount: bigint) => {
      const data = Buffer.alloc(18);
      Buffer.from('1039827fc1149b86', 'hex').copy(data);
      data.writeBigUInt64LE(amount, 8);
      data.writeUInt8(9, 16);
      return new TransactionInstruction({
        programId: squads,
        keys: [
          ro(multisig),
          { pubkey: memberKey.publicKey, isSigner: true, isWritable: false },
          ro(Keypair.generate().publicKey),
          ro(vault),
          ro(recipient),
          ro(SystemProgram.programId),
          ro(squads),
          ro(squads),
          ro(squads),
          ro(squads),
        ],
        data,
      });
    };
    const propose = new TransactionInstruction({
      programId: squads,
      keys: [ro(multisig)],
      data: Buffer.from('30fa4ea8d0e2dad3', 'hex'),
    });
    const askMember = (instructions: TransactionInstruction[], lists?: ListUse[]) =>
      ask(
        'ed25519',
        memberKey.publicKey.toBase58(),
        message(instructions, memberKey.publicKey),
        lists,
      );
    const vaultList = (sender = vault) =>
      jws(claimsFor(DEVNET, sender.toBase58(), [solPayment(bob, '100')]));

    it('needs a list, for the vault that pays', async () => {
      expect(await askMember([useLimit(bob, 100n)])).toEqual(
        refused(/without a signed payment list/),
      );
      expect(await askMember([useLimit(eve, 100n)], [{ list: vaultList(), items: [0] }])).toEqual(
        refused(/does not pay 100/),
      );
      expect(
        await askMember(
          [useLimit(bob, 100n)],
          [{ list: vaultList(memberKey.publicKey), items: [0] }],
        ),
      ).toEqual(refused(/is for the sender/));
      expect(await askMember([useLimit(bob, 100n)], [{ list: vaultList(), items: [0] }])).toEqual(
        signed,
      );
    });

    it('proposes without one: the Approvers decide', async () => {
      expect(await askMember([propose])).toEqual(signed);
    });

    it('executes an approved proposal without one, with the larger heap an execute needs', async () => {
      const execute = new TransactionInstruction({
        programId: squads,
        keys: [ro(multisig)],
        data: Buffer.from('c208a15799a419ab', 'hex'),
      });
      expect(
        await askMember([
          ComputeBudgetProgram.requestHeapFrame({ bytes: 256 * 1024 }),
          ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
          execute,
        ]),
      ).toEqual(signed);
    });

    it('refuses a proposal hidden beside a listed payment', async () => {
      expect(
        await askMember([useLimit(bob, 100n), propose], [{ list: vaultList(), items: [0] }]),
      ).toEqual(refused(/proposes or executes along with a payment/));
    });
  });
});

describe('Base: from a Safe allowance', () => {
  const module: Address = '0xAA46724893dedD72658219405185Fb0Fc91e091C';
  const abi = parseAbi([
    'function executeAllowanceTransfer(address,address,address,uint96,address,uint96,address,bytes)',
  ]);
  const zero: Address = '0x0000000000000000000000000000000000000000';
  const transfer = (to: Address, amount: bigint) => ({
    to: module,
    data: encodeFunctionData({ abi, args: [safe, usdc, to, amount, zero, 0n, executor, '0x'] }),
  });
  const askExecutor = (fields: Partial<TransactionSerializableEIP1559>, lists?: ListUse[]) =>
    ask('secp256k1', executor, evmTx(fields), lists);

  it('needs a list, for the Safe that pays', async () => {
    const list = jws(
      claimsFor(BASE, getAddress(safe), [{ recipient: alice, asset: usdc, amount: '5' }]),
    );
    expect(await askExecutor(transfer(alice, 5n))).toEqual(
      refused(/without a signed payment list/),
    );
    expect(await askExecutor(transfer(mallory, 5n), [{ list, items: [0] }])).toEqual(
      refused(/does not pay 5/),
    );
    expect(await askExecutor(transfer(alice, 5n), [{ list, items: [0] }])).toEqual(signed);
  });
});

describe('the policy', () => {
  const parse = (policy: Claims) => () =>
    parseSignerConfig({
      [evm]: { curve: 'secp256k1', backend: 'keyfile', keyRef: 'evm', policy },
    });

  it.each<[string, Claims, RegExp]>([
    ['no fee cap', rule, /requireSignedPayments requires policy.maxFeePerTransaction/],
    ['no keys', { ...rule, requireSignedPayments: [] }, /must be a non-empty array/],
    [
      'a key of another kind',
      {
        requireSignedPayments: [spki(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey)],
      },
      /has a bad key/,
    ],
    [
      'a private key',
      {
        requireSignedPayments: [
          company.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
        ],
      },
      /has a bad key/,
    ],
    [
      'a fee that is not a number',
      { ...rule, maxFeePerTransaction: '0.1' },
      /maxFeePerTransaction must be a decimal string/,
    ],
  ])('refuses %s', (_what, policy, problem) => {
    expect(parse(policy)).toThrow(problem);
  });

  it('caps the fee of a key that needs no lists too', () => {
    expect(parse({ maxFeePerTransaction: '1' })).not.toThrow();
    const [entry] = parse({ maxFeePerTransaction: '120000000000000' })().values();
    const decide = (gas: bigint) =>
      evaluatePolicy(entry?.policy ?? {}, 'secp256k1', evmTx({ gas }));
    expect(decide(60_000n)).toEqual({ ok: true });
    expect(decide(60_001n)).toMatchObject({ ok: false });
  });
});
