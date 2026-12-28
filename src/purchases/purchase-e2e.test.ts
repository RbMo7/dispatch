import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import pino from 'pino';
import postgres from 'postgres';
import { recoverAddress, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PaymentRecord } from '../../signer/src/payment-record.js';
import { buildSigner } from '../../signer/src/startup.js';
import { buildApp } from '../app.js';
import { registryFromConfig } from '../asset-registry/configured-assets.js';
import { BaseChainHandler } from '../chain-handler/base/base-chain-handler.js';
import {
  FAKE_CHAIN_ID,
  FakeBaseChain,
} from '../chain-handler/base/test-support/fake-base-chain.js';
import { ChainRegistry } from '../chain-registry/chain-registry.js';
import { config } from '../config.js';
import { Coordinator } from '../coordinator/coordinator.js';
import type { Database } from '../db/client.js';
import * as schema from '../db/schema.js';
import type { SenderAddress, SenderName } from '../domain/sender.js';
import { InMemoryNonceHistoryStore } from '../repository/in-memory-nonce-history-store.js';
import { PostgresDispatchStore } from '../repository/postgres-dispatch-store.js';
import { readSignerKeys } from '../signer-keys-loop.js';
import { SignerClient } from '../signer/client.js';
import { purchaseDigest } from '../signer/purchase.js';
import { PurchaseFlow } from './purchase-flow.js';
import { purchaseLoops, PURCHASES_CHANNEL } from './purchase-loops.js';
import { SellerListIssuer } from './test-support/seller-lists.js';

const API_TOKEN = 'test-token';
const NETWORK = `eip155:${FAKE_CHAIN_ID}`;
const USDC: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const SELLER: Address = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const DAY = 86_400;

type PurchaseBody = {
  status: string;
  amount: string;
  error: { code: string; message: string } | null;
  payload?: { signature: Hex; authorization: Record<string, string> };
};
type AuditLine = { decision: string; kind?: string; purchase?: { id: string } };

const company = new SellerListIssuer();
const key = toHex(randomBytes(32));
const buyer = privateKeyToAddress(key);
const seconds = () => Math.floor(Date.now() / 1000);

const listClaims = (more: Record<string, unknown>) => ({
  jti: `list-${randomUUID()}`,
  iat: seconds(),
  exp: seconds() + DAY,
  network: NETWORK,
  sender: buyer,
  ...more,
});
const sellerList = (maxTotal = '1000000') =>
  company.sign(
    listClaims({
      sellers: [
        { name: 'Weather API', payTo: SELLER, asset: USDC, maxPerPayment: '10000', maxTotal },
      ],
    }),
  );

/**
 * ADR-0071 offline, with everything real but the chain: the API, the worker's
 * loops, Postgres and its notifications, and the Signer over HTTP with its
 * policy and its record.
 */
describe('buying from an x402 API, end to end', () => {
  // A database of its own: the store tests truncate the shared one while they run.
  const name = `dispatch_purchases_${randomUUID().slice(0, 8)}`;
  const databaseUrl = Object.assign(new URL(config.databaseUrl), { pathname: `/${name}` }).href;
  const admin = postgres(config.databaseUrl, { max: 1, onnotice: () => {} });
  const client = postgres(databaseUrl, { onnotice: () => {} });
  const db: Database = drizzle(client, { schema });

  const chain = new FakeBaseChain();
  const audit: AuditLine[] = [];
  const logged: string[] = [];
  const servers: Server[] = [];
  const store = new PostgresDispatchStore(db);
  const logger = pino({ level: 'trace' }, { write: (line: string) => logged.push(line) });
  /** Holds back the engine's own sends while it is set. */
  let sendGate: Promise<void> | undefined;
  let handler: BaseChainHandler;
  let coordinator: Coordinator;
  let app: ReturnType<typeof buildApp>;
  let worker: { stop: () => Promise<void> };

  const listen = async (server: Server) => {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  /** The Signer reads the chain from an address of its own (ADR-0070). */
  const serveChain: RequestListener = (request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += String(chunk)));
    request.on('end', () => {
      void chain
        .fetch('', { body })
        .then((answer) => answer.text())
        .then((text) => response.writeHead(200, { 'content-type': 'application/json' }).end(text));
    });
  };

  const startWorker = () => {
    let running = true;
    let wake = () => {};
    const ended = purchaseLoops({
      flow: new PurchaseFlow({
        store: store.purchases,
        chainHandlers: new Map([['base', handler]]),
        logger,
      }),
      senders: coordinator.senders,
      listen: async (onChange) => {
        wake = onChange;
        return client.listen(PURCHASES_CHANNEL, onChange, onChange);
      },
      signLimit: 20,
      settleLimit: 50,
      isRunning: () => running,
      logger,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 50)),
    });
    return {
      stop: async () => {
        running = false;
        wake();
        await ended;
      },
    };
  };

  beforeAll(async () => {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    await migrate(db, { migrationsFolder: 'drizzle' });

    const dir = mkdtempSync(path.join(tmpdir(), 'purchase-e2e-'));
    const file = (base: string, content: unknown) => {
      const at = path.join(dir, base);
      writeFileSync(at, JSON.stringify(content));
      return at;
    };
    const record = path.join(dir, 'record.sqlite');
    // A record started just now vouches for no list issued in the same seconds.
    new PaymentRecord(record, () => seconds() - 3_600).close();
    const token = randomBytes(16).toString('hex');
    const signerUrl = await listen(
      await buildSigner(
        {
          SIGNER_CONFIG: file('signer.config.json', {
            [buyer]: {
              curve: 'secp256k1',
              backend: 'keyfile',
              keyRef: 'agents',
              policy: {
                chainIds: [FAKE_CHAIN_ID],
                requireSignedPayments: [company.publicKey],
                allowSignedSellers: [company.publicKey],
                maxFeePerTransaction: '1000000000000000',
              },
            },
          }),
          SIGNER_KEYFILE: file('keys.json', { secp256k1: { agents: key.slice(2) }, ed25519: {} }),
          SIGNER_AUTH_TOKEN: token,
          SIGNER_RECORD: record,
          SIGNER_BASE_RPC_URL: await listen(createServer(serveChain)),
        },
        (line) => audit.push(JSON.parse(line) as AuditLine),
      ),
    );
    const signerClient = new SignerClient(signerUrl, token);

    chain.setTokenBalance(USDC, buyer, 1_000_000n);
    const assets = registryFromConfig({ base: `USDC:${USDC}:6` });
    handler = await BaseChainHandler.create({
      rpcUrl: 'http://rpc.invalid',
      chainId: FAKE_CHAIN_ID,
      senderAddress: buyer,
      signerClient,
      nonceHistoryStore: new InMemoryNonceHistoryStore(),
      assets: assets.forChain('base'),
      fetch: async (input, init) => {
        if ((init?.body as string).includes('eth_sendRawTransaction')) await sendGate;
        return chain.fetch(input, init);
      },
      logger,
    });
    const address = buyer as string as SenderAddress;
    coordinator = new Coordinator({
      store,
      chainHandlers: new Map([['base', handler]]),
      senderAddresses: new Map([['base', buyer]]),
      abandonmentTimeoutMs: new Map([['base', 15 * 60_000]]),
      logger,
    });
    await readSignerKeys({
      keys: [{ chain: 'base', address: buyer }],
      readPins: (asked) => signerClient.readPins(asked),
      store,
      now: () => new Date(),
      logger,
    });
    app = buildApp({
      store,
      chainRegistry: ChainRegistry.fromSenders([
        { chain: 'base', name: 'agents' as SenderName, address, isDefault: true, handler },
      ]),
      authToken: API_TOKEN,
      defaultRetryPolicy: false,
      assets,
      readToken: {},
      networkIdOf: () => NETWORK,
      listSenders: () => Promise.resolve([]),
      readSetup: () => Promise.reject(new Error('not read in this test')),
    });
    worker = startWorker();
  }, 30_000);

  afterAll(async () => {
    await worker?.stop();
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
    await client.end({ timeout: 1 });
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
  });

  const post = async (url: string, id: string, payload: Record<string, unknown>) => {
    const response = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${API_TOKEN}`, 'idempotency-key': id },
      payload,
    });
    return { status: response.statusCode, body: response.json<unknown>() };
  };
  const buy = async (id: string, { list = sellerList(), amount = '10000' } = {}) => {
    const { status, body } = await post('/v1/purchases', id, {
      chain: 'base',
      x402Version: 2,
      paymentRequirements: {
        scheme: 'exact',
        network: NETWORK,
        amount,
        asset: USDC,
        payTo: SELLER,
        maxTimeoutSeconds: 60,
      },
      sellerList: list,
    });
    return { status, body: body as PurchaseBody };
  };
  const signatures = (id: string) =>
    audit.filter((line) => line.purchase?.id === id && line.decision === 'signed').length;

  it('returns a payment the seller can take, in one request, and settles it once taken', async () => {
    const { status, body } = await buy('order-1');

    expect(status).toBe(200);
    expect(body).toMatchObject({ status: 'signed', amount: '10000', error: null });
    const { signature, authorization } = body.payload!;
    expect(authorization).toMatchObject({ from: buyer, to: SELLER, value: '10000' });
    const hash = purchaseDigest(
      {
        id: 'order-1',
        network: NETWORK,
        asset: USDC,
        payTo: SELLER,
        amount: '10000',
        validBefore: Number(authorization.validBefore),
        sellerList: '',
      },
      buyer,
    )!;
    expect(await recoverAddress({ hash, signature })).toBe(buyer);

    const transactionHash = chain.takeAuthorization(buyer, authorization.nonce as Hex, 1n);
    await expect
      .poll(() => store.purchases.get('order-1'), { timeout: 5_000 })
      .toMatchObject({ status: 'settled', transactionHash, signature: null });
    expect(logged.join('\n')).not.toContain(signature.slice(2));
  });

  it('gives a repeated id its purchase, and never a signature for another price', async () => {
    const first = await buy('order-2');
    const again = await buy('order-2');
    const cheaper = await buy('order-2', { amount: '1' });

    expect(again).toEqual(first);
    expect(cheaper).toMatchObject({ status: 409, body: { code: 'IDEMPOTENCY_KEY_REUSED' } });
    expect(signatures('order-2')).toBe(1);
  });

  it('is not held up by a payout of the same Sender that is slow to send', async () => {
    const id = randomUUID();
    const signedPayments = company.sign(
      listClaims({ jti: id, payments: [{ recipient: SELLER, asset: USDC, amount: '5' }] }),
      { typ: 'dispatch-payments+jwt' },
    );
    let release = () => {};
    sendGate = new Promise((resolve) => (release = resolve));
    const { status, body } = await post('/v1/dispatch', id, { chain: 'base', signedPayments });
    expect({ status, body }).toMatchObject({ status: 202 });
    let sent = false;
    const sending = coordinator.processQueuedDispatches(10).then(() => (sent = true));

    try {
      await expect
        .poll(() => audit.some((line) => line.decision === 'signed' && line.kind === undefined), {
          timeout: 5_000,
        })
        .toBe(true);
      expect((await buy('order-3')).body.status).toBe('signed');
      expect(sent).toBe(false);
    } finally {
      release();
      sendGate = undefined;
    }
    await sending;
    await coordinator.pollPendingTransactions(10);
    const { dispatchId } = body as { dispatchId: string };
    expect((await store.listTransactions(dispatchId)).map((t) => t.status)).toEqual(['CONFIRMED']);
  });

  it('recovers a purchase the Signer signed before a crash, and counts it once', async () => {
    // Room for this purchase and nothing more.
    const list = sellerList('10000');
    await worker.stop();
    const created = await store.purchases.create({
      id: 'order-4',
      chain: 'base',
      senderAddress: buyer as string as SenderAddress,
      network: NETWORK,
      asset: USDC,
      payTo: SELLER,
      amount: '10000',
      maxTimeoutSeconds: 60,
      sellerList: list,
      resource: null,
    });
    const validBefore = new Date((seconds() + 30) * 1000);
    await store.purchases.markAsked([{ id: 'order-4', validBefore, atBlock: '1' }]);
    const lost = await handler.purchases.sign({ ...created, validBefore });
    expect(lost.ok).toBe(true);

    worker = startWorker();
    expect((await buy('order-4')).body.status).toBe('signed');
    expect(signatures('order-4')).toBe(2);

    const { body } = await buy('order-5', { list, amount: '1' });
    expect(body).toMatchObject({
      status: 'failed',
      error: { code: 'SIGNER_REFUSED', message: expect.stringMatching(/maxTotal/) as string },
    });
  });
});
