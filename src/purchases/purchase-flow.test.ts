import pino from 'pino';
import { encodeFunctionData, erc20Abi, verifyTypedData, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { registryFromConfig } from '../asset-registry/configured-assets.js';
import { BaseChainHandler } from '../chain-handler/base/base-chain-handler.js';
import {
  FAKE_CHAIN_ID,
  FakeBaseChain,
  KeySigner,
} from '../chain-handler/base/test-support/fake-base-chain.js';
import { FakeApproval } from '../chain-handler/test-support/fake-approval.js';
import { Coordinator } from '../coordinator/coordinator.js';
import type { DispatchItem } from '../domain/call.js';
import type { DispatchError } from '../domain/errors.js';
import { err, type Result } from '../domain/result.js';
import type { SenderAddress } from '../domain/sender.js';
import { InMemoryDispatchStore } from '../repository/in-memory-dispatch-store.js';
import { InMemoryNonceHistoryStore } from '../repository/in-memory-nonce-history-store.js';
import type { NewPurchase } from '../repository/purchase-store.js';
import { purchaseNonce, type PurchaseRequest } from '../signer/purchase.js';
import { promisedBy } from './promised.js';
import { PurchaseFlow } from './purchase-flow.js';

const USDC: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const SELLER: Address = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const START = new Date('2027-01-04T10:00:00.000Z');
const DOWN: DispatchError = { code: 'SIGNER_UNREACHABLE', message: 'signer responded with 503' };
const silent = pino({ level: 'silent' });

/** Signs like the real one, unless a test makes it answer otherwise. */
class PurchaseSigner extends KeySigner {
  readonly asked: PurchaseRequest[] = [];
  refusal: DispatchError | undefined;

  override async signPurchase(
    address: Address,
    purchase: PurchaseRequest,
  ): Promise<Result<Hex, DispatchError>> {
    this.asked.push(purchase);
    return this.refusal ? err(this.refusal) : super.signPurchase(address, purchase);
  }
}

/** The real flow, Coordinator and Base handler, on the fake chain and an in-memory store. */
async function engine(balance = 100n) {
  const chain = new FakeBaseChain();
  const signer = new PurchaseSigner();
  let clock = START;
  chain.setTokenBalance(USDC, signer.address, balance);
  const handler = await BaseChainHandler.create({
    rpcUrl: 'http://rpc.invalid',
    chainId: FAKE_CHAIN_ID,
    senderAddress: signer.address,
    signerClient: signer,
    nonceHistoryStore: new InMemoryNonceHistoryStore(),
    assets: registryFromConfig({ base: `USDC:${USDC}:6` }).forChain('base'),
    fetch: chain.fetch,
    logger: silent,
  });
  const store = new InMemoryDispatchStore(() => clock);
  const ref = { chain: 'base' as const, address: signer.address as string as SenderAddress };
  const chainHandlers = new Map([['base' as const, handler]]);
  const flow = new PurchaseFlow({
    store: store.purchases,
    chainHandlers,
    logger: silent,
    now: () => clock,
  });
  const coordinator = new Coordinator({
    store,
    chainHandlers,
    senderAddresses: new Map([['base', signer.address]]),
    abandonmentTimeoutMs: new Map([['base', 15 * 60_000]]),
    now: () => clock,
    logger: silent,
  });

  const buy = (id: string, amount = '30', over: Partial<NewPurchase> = {}) =>
    store.purchases.create({
      id,
      chain: 'base',
      senderAddress: ref.address,
      network: 'eip155:84532',
      asset: USDC,
      payTo: SELLER,
      amount,
      maxTimeoutSeconds: 60,
      sellerList: 'a.b.c',
      resource: null,
      ...over,
    });
  const pay = async (amount: string) => {
    const item: DispatchItem<'base'> = {
      call: {
        to: USDC,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'transfer',
          args: [SELLER, BigInt(amount)],
        }),
        value: '0',
      },
      payment: { recipient: SELLER, asset: 'USDC', amount },
    };
    const { id } = await store.createDispatch({
      chain: 'base',
      idempotencyKey: crypto.randomUUID(),
      items: [item],
      retryPolicy: false,
    });
    await coordinator.processQueuedDispatches(10);
    await coordinator.pollPendingTransactions(50);
    return (await store.listTransactions(id)).at(-1);
  };
  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  /** Moves the chain's `safe` block to the engine's own time. */
  const chainCatchesUp = () => {
    chain.safe = { number: 50n, timestamp: BigInt(Math.floor(clock.getTime() / 1000)) };
  };
  return {
    chain,
    signer,
    store,
    flow,
    handler,
    ref,
    buy,
    pay,
    advance,
    chainCatchesUp,
    coordinator,
    sign: (limit = 20) => flow.signQueued({ ref, handler }, limit),
    read: async (id: string) => (await store.purchases.get(id))!,
    promised: () => promisedBy(store.purchases, handler, ref)('USDC'),
  };
}

describe('signing a purchase (ADR-0071)', () => {
  it('has the Signer sign it, good for as long as the seller asked from now', async () => {
    const { buy, sign, read, signer } = await engine();
    await buy('p-1');

    expect(await sign()).toBe(false);

    const { status, signature, validBefore, askedAtBlock } = await read('p-1');
    expect(status).toBe('signed');
    expect(validBefore).toEqual(new Date(START.getTime() + 60_000));
    expect(askedAtBlock).toBe('1');
    // What a seller's facilitator checks before it sends the payment.
    expect(
      await verifyTypedData({
        address: signer.address,
        domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC },
        types: {
          TransferWithAuthorization: [
            { name: 'from', type: 'address' },
            { name: 'to', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'validAfter', type: 'uint256' },
            { name: 'validBefore', type: 'uint256' },
            { name: 'nonce', type: 'bytes32' },
          ],
        },
        primaryType: 'TransferWithAuthorization',
        message: {
          from: signer.address,
          to: SELLER,
          value: 30n,
          validAfter: 0n,
          validBefore: BigInt(START.getTime() / 1000 + 60),
          nonce: purchaseNonce('p-1'),
        },
        signature: signature as Hex,
      }),
    ).toBe(true);
  });

  it('hands one balance out in order, less what is already promised', async () => {
    const { buy, sign, read, advance, signer } = await engine(100n);
    await buy('p-0', '40');
    await sign();
    advance(1_000);
    for (const [id, amount] of [
      ['p-1', '50'],
      ['p-2', '30'],
      ['p-3', '10'],
    ] as const) {
      await buy(id, amount);
      advance(1);
    }

    await sign();

    expect((await read('p-1')).status).toBe('signed');
    expect(await read('p-2')).toMatchObject({
      status: 'failed',
      error: {
        code: 'INSUFFICIENT_FUNDS',
        chainDetail: { asset: USDC, short: '20', balance: '100', promised: '90' },
      },
    });
    expect((await read('p-3')).status).toBe('signed');
    expect(signer.asked.map((purchase) => purchase.id)).toEqual(['p-0', 'p-1', 'p-3']);
  });

  it('keeps a purchase queued while the Signer is down, and signs it when it is back', async () => {
    const { buy, sign, read, advance, signer } = await engine();
    signer.refusal = DOWN;
    await buy('p-1');

    expect(await sign(1)).toBe(false);
    expect(await read('p-1')).toMatchObject({ status: 'queued', error: DOWN });

    signer.refusal = undefined;
    advance(10_000);
    await sign();
    expect(await read('p-1')).toMatchObject({
      status: 'signed',
      error: null,
      validBefore: new Date(START.getTime() + 70_000),
    });
  });

  it('fails a purchase nobody signed within 60 seconds, without asking again', async () => {
    const { buy, sign, read, advance, signer, promised } = await engine();
    signer.refusal = DOWN;
    await buy('p-1');
    await sign();
    signer.refusal = undefined;
    advance(60_000);

    await sign();

    expect(await read('p-1')).toMatchObject({
      status: 'failed',
      error: { code: 'PURCHASE_TIMED_OUT', chainDetail: { lastError: DOWN } },
    });
    expect(signer.asked).toHaveLength(1);
    expect(await promised()).toBe(0n);
  });

  it("fails a purchase the Signer refuses, with the Signer's reason", async () => {
    const { buy, sign, read, signer } = await engine();
    signer.refusal = { code: 'SIGNER_REFUSED', message: 'signer refused: over maxTotal' };
    await buy('p-1');

    await sign();
    await sign();

    expect(await read('p-1')).toMatchObject({ status: 'failed', error: signer.refusal });
    expect(signer.asked).toHaveLength(1);
  });

  it('keeps a purchase queued while the balance cannot be read', async () => {
    const { buy, handler, ref, flow, read, signer } = await engine();
    const down: DispatchError = { code: 'RPC_UNAVAILABLE', message: 'down' };
    const { purchases } = handler;
    await buy('p-1');

    await flow.signQueued(
      {
        ref,
        handler: {
          purchases: {
            readFunds: () => Promise.resolve(err(down)),
            sign: (purchase) => purchases.sign(purchase),
            readOutcomes: (checks) => purchases.readOutcomes(checks),
            contractOf: (symbol) => purchases.contractOf(symbol),
          },
        },
      },
      20,
    );

    expect(await read('p-1')).toMatchObject({ status: 'queued', validBefore: null, error: down });
    expect(signer.asked).toEqual([]);
  });

  it('asks for the same purchase again after a crash before the answer was written', async () => {
    const { store, buy, sign, read, promised, signer, advance } = await engine();
    await buy('p-1');
    const markSigned = store.purchases.markSigned.bind(store.purchases);
    store.purchases.markSigned = () => Promise.reject(new Error('the process died'));
    await expect(sign()).rejects.toThrow('the process died');
    expect(await read('p-1')).toMatchObject({ status: 'queued', signature: null });
    // A payout checked in between must not spend it.
    expect(await promised()).toBe(30n);

    store.purchases.markSigned = markSigned;
    advance(5_000);
    await sign();

    expect((await read('p-1')).status).toBe('signed');
    expect(await promised()).toBe(30n);
    const [first, second] = signer.asked;
    expect(second).toEqual({ ...first, validBefore: first!.validBefore + 5 });
  });

  it('refuses to buy for a multisig, whose key moves no money', async () => {
    const { buy, flow, handler, ref, read, signer } = await engine();
    await buy('p-1');

    await flow.signQueued(
      { ref, handler: { purchases: handler.purchases, approval: new FakeApproval<'base'>() } },
      20,
    );

    expect(await read('p-1')).toMatchObject({
      status: 'failed',
      error: { code: 'PURCHASES_NOT_ALLOWED' },
    });
    expect(signer.asked).toEqual([]);
  });

  it('says when more can be signed at once', async () => {
    const { buy, sign } = await engine();
    for (const id of ['p-1', 'p-2', 'p-3']) await buy(id, '1');

    expect(await sign(2)).toBe(true);
    expect(await sign(2)).toBe(false);
  });
});

describe('following a signed purchase (ADR-0071)', () => {
  it('settles it and drops the signature, whichever way it ends', async () => {
    const { chain, buy, sign, read, flow, ref, advance, chainCatchesUp } = await engine();
    await buy('taken');
    await buy('ignored');
    await sign();
    const transactionHash = chain.takeAuthorization(ref.address, purchaseNonce('taken'), 40n);

    advance(30_000);
    chainCatchesUp();
    await flow.settleSigned(50);
    expect(await read('taken')).toMatchObject({
      status: 'settled',
      transactionHash,
      signature: null,
    });
    expect((await read('ignored')).status).toBe('signed');

    advance(30_000);
    chainCatchesUp();
    await flow.settleSigned(50);
    expect(await read('ignored')).toMatchObject({
      status: 'expired',
      transactionHash: null,
      signature: null,
    });
  });

  it("uses none of the Sender's nonces and is no foreign activity (ADR-0064)", async () => {
    const { chain, buy, sign, flow, store, ref, pay, coordinator, chainCatchesUp } = await engine();
    await buy('p-1');
    await sign();
    chain.takeAuthorization(ref.address, purchaseNonce('p-1'), 40n);
    chainCatchesUp();
    await flow.settleSigned(50);
    await coordinator.pollPendingTransactions(50);

    expect(chain.nonceOf(ref.address)).toBe(0);
    expect((await pay('10'))?.status).toBe('CONFIRMED');
    expect(chain.nonceOf(ref.address)).toBe(1);
    expect(await store.foreignActivity(ref, new Date(0))).toBeNull();
  });
});

describe('a payout beside a purchase (ADR-0024, ADR-0071)', () => {
  it('cannot spend what a purchase has promised, and can once that has expired', async () => {
    const { buy, sign, pay, flow, advance, chainCatchesUp, promised } = await engine(100n);
    await buy('p-1', '30');
    await sign();
    expect(await promised()).toBe(30n);

    expect(await pay('80')).toMatchObject({
      status: 'FAILED',
      error: { code: 'INSUFFICIENT_FUNDS', chainDetail: { promised: '30' } },
    });
    expect((await pay('70'))?.status).toBe('CONFIRMED');

    advance(60_000);
    chainCatchesUp();
    await flow.settleSigned(50);
    expect(await promised()).toBe(0n);
    expect((await pay('80'))?.status).toBe('CONFIRMED');
  });

  it('is told nothing of purchases when none are open', async () => {
    const { pay } = await engine(100n);

    const failed = await pay('101');

    expect(failed?.error?.code).toBe('INSUFFICIENT_FUNDS');
    expect(failed?.error?.chainDetail).not.toHaveProperty('promised');
  });
});
