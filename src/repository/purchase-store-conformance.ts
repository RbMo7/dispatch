import { describe, expect, it } from 'vitest';

import type { DispatchError } from '../domain/errors.js';
import type { SenderAddress, SenderRef } from '../domain/sender.js';
import type { NewPurchase, PurchaseStore } from './purchase-store.js';

const AGENTS: SenderRef = {
  chain: 'base',
  address: '0xaB18956b2fbB62e952021B700A28666127439366' as SenderAddress,
};
const PAYOUTS: SenderRef = { chain: 'base', address: '0xPayouts' as SenderAddress };
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const SIGNATURE = `0x${'ab'.repeat(65)}`;
const REFUSED: DispatchError = { code: 'SIGNER_REFUSED', message: 'signer refused: over the cap' };
const VALID_BEFORE = new Date('2027-01-04T10:01:00.000Z');

function purchase(id: string, over: Partial<NewPurchase> = {}): NewPurchase {
  return {
    id,
    chain: AGENTS.chain,
    senderAddress: AGENTS.address,
    network: 'eip155:84532',
    asset: USDC,
    payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
    amount: '10000',
    maxTimeoutSeconds: 60,
    sellerList: 'header.payload.signature',
    resource: 'https://api.example.com/premium-data',
    ...over,
  };
}

/** ADR-0071: the same against both stores. */
export function runPurchaseStoreConformanceSuite(makeStore: () => PurchaseStore): void {
  const sign = async (store: PurchaseStore, id: string) => {
    await store.markAsked([{ id, validBefore: VALID_BEFORE, atBlock: '100' }]);
    await store.markSigned(id, SIGNATURE);
  };

  describe('purchases (ADR-0071)', () => {
    it('stores a purchase as queued and reads it back', async () => {
      const store = makeStore();

      const created = await store.create(purchase('p-1'));

      expect(created).toEqual({
        ...purchase('p-1'),
        status: 'queued',
        validBefore: null,
        signature: null,
        askedAtBlock: null,
        transactionHash: null,
        error: null,
        createdAt: expect.any(Date) as Date,
        signedAt: null,
        resolvedAt: null,
      });
      expect(await store.get('p-1')).toEqual(created);
      expect(await store.get('p-2')).toBeNull();
    });

    it('returns the first purchase for an id already used, whatever the second one says', async () => {
      const store = makeStore();
      await store.create(purchase('p-1'));

      const again = await store.create(purchase('p-1', { amount: '99999', payTo: '0xstranger' }));

      expect(again).toMatchObject({ amount: '10000', payTo: purchase('p-1').payTo });
    });

    it('queues each Sender’s purchases apart, oldest first', async () => {
      const store = makeStore();
      await store.create(purchase('first'));
      await tick();
      await store.create(purchase('second'));
      await store.create(purchase('other', { senderAddress: PAYOUTS.address }));

      const ids = async (sender: SenderRef, limit = 10) =>
        (await store.listQueued(sender, limit)).map((p) => p.id);

      expect(await ids(AGENTS)).toEqual(['first', 'second']);
      expect(await ids(AGENTS, 1)).toEqual(['first']);
      expect(await ids(PAYOUTS)).toEqual(['other']);
    });

    it('keeps the signature only while the purchase is signed', async () => {
      const store = makeStore();
      await store.create(purchase('taken'));
      await store.create(purchase('left'));
      await sign(store, 'taken');
      await sign(store, 'left');
      expect(await store.get('taken')).toMatchObject({
        status: 'signed',
        signature: SIGNATURE,
        validBefore: VALID_BEFORE,
        askedAtBlock: '100',
        signedAt: expect.any(Date) as Date,
      });

      await store.settle('taken', { status: 'settled', transactionHash: '0xhash' });
      await store.settle('left', { status: 'expired' });

      expect(await store.get('taken')).toMatchObject({
        status: 'settled',
        signature: null,
        transactionHash: '0xhash',
        resolvedAt: expect.any(Date) as Date,
      });
      expect(await store.get('left')).toMatchObject({
        status: 'expired',
        signature: null,
        transactionHash: null,
      });
    });

    it('keeps why the last try failed while queued, and forgets it once signed', async () => {
      const store = makeStore();
      await store.create(purchase('p-1'));
      const down: DispatchError = {
        code: 'SIGNER_UNREACHABLE',
        message: 'signer responded with 500',
      };

      await store.recordAttempt('p-1', down);
      expect(await store.get('p-1')).toMatchObject({ status: 'queued', error: down });

      await sign(store, 'p-1');
      expect(await store.get('p-1')).toMatchObject({ status: 'signed', error: null });
    });

    it('never moves a purchase that is already final', async () => {
      const store = makeStore();
      await store.create(purchase('failed'));
      await store.markFailed('failed', REFUSED);
      await store.create(purchase('settled'));
      await sign(store, 'settled');
      await store.settle('settled', { status: 'settled', transactionHash: '0xhash' });

      for (const id of ['failed', 'settled']) {
        const before = await store.get(id);
        await sign(store, id);
        await store.recordAttempt(id, REFUSED);
        await store.markFailed(id, REFUSED);
        await store.settle(id, { status: 'expired' });
        expect(await store.get(id)).toEqual(before);
      }
    });

    it('promises what is signed and what the Signer was asked for, and nothing else', async () => {
      const store = makeStore();
      const other = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
      await store.create(purchase('waiting', { amount: '1' }));
      await store.create(purchase('asked', { amount: '20' }));
      await store.markAsked([{ id: 'asked', validBefore: VALID_BEFORE, atBlock: '100' }]);
      await store.create(purchase('signed', { amount: '300' }));
      await sign(store, 'signed');
      await store.create(purchase('other token', { amount: '4000', asset: other }));
      await sign(store, 'other token');
      await store.create(purchase('failed', { amount: '50000' }));
      await store.markAsked([{ id: 'failed', validBefore: VALID_BEFORE, atBlock: '100' }]);
      await store.markFailed('failed', REFUSED);
      await store.create(purchase('settled', { amount: '600000' }));
      await sign(store, 'settled');
      await store.settle('settled', { status: 'settled', transactionHash: null });
      await store.create(purchase('another Sender', { senderAddress: PAYOUTS.address }));
      await sign(store, 'another Sender');

      const promised = async (except?: string[]) =>
        Object.fromEntries(
          (await store.promised(AGENTS, except)).map(({ asset, amount }) => [asset, amount]),
        );

      expect(await promised()).toEqual({ [USDC]: 320n, [other]: 4000n });
      expect(await promised(['asked', 'other token'])).toEqual({ [USDC]: 300n });
    });

    it('adds amounts up exactly, however large', async () => {
      const store = makeStore();
      const huge = 2n ** 255n;
      for (const id of ['a', 'b']) {
        await store.create(purchase(id, { amount: huge.toString() }));
        await sign(store, id);
      }

      expect(await store.promised(AGENTS)).toEqual([{ asset: USDC, amount: huge * 2n }]);
    });

    it('takes turns through the signed purchases of the chains asked for', async () => {
      const store = makeStore();
      for (const id of ['a', 'b', 'c']) {
        await store.create(purchase(id));
        await sign(store, id);
        await tick();
      }
      await store.create(purchase('queued'));

      const seen = [];
      for (let i = 0; i < 3; i++) {
        seen.push(...(await store.listSigned(['base'], 1)).map((p) => p.id));
        await tick();
      }

      expect(seen).toEqual(['a', 'b', 'c']);
      expect(await store.listSigned(['solana'], 10)).toEqual([]);
      expect(await store.listSigned([], 10)).toEqual([]);
    });

    it('pages newest first, by status and by Sender', async () => {
      const store = makeStore();
      for (const id of ['a', 'b', 'c']) {
        await store.create(purchase(id));
        await tick();
      }
      await store.create(purchase('d', { senderAddress: PAYOUTS.address }));
      await store.markFailed('b', REFUSED);
      const ids = async (query: Partial<Parameters<PurchaseStore['list']>[0]>) =>
        (await store.list({ after: null, limit: 10, ...query })).map((l) => l.purchase.id);

      expect(await ids({})).toEqual(['d', 'c', 'b', 'a']);
      expect(await ids({ status: 'queued' })).toEqual(['d', 'c', 'a']);
      expect(await ids({ senders: [AGENTS] })).toEqual(['c', 'b', 'a']);
      expect(await ids({ senders: [] })).toEqual([]);

      const [, last] = await store.list({ after: null, limit: 2 });
      expect(last?.purchase.id).toBe('c');
      expect(await ids({ after: last?.cursor ?? null })).toEqual(['b', 'a']);
    });
  });
}

/** Rows written in the same millisecond have no order of their own. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 3));
}
