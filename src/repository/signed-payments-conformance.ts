import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import type { DispatchItem } from '../domain/call.js';
import { CHAINS } from '../domain/chain.js';
import type { DispatchStore } from './dispatch-store.js';

/** ADR-0070: what a store keeps of a signed payment list, and of a payment the Signer says was already sent. */
export function runSignedPaymentsConformanceSuite(makeStore: () => DispatchStore): void {
  const item: DispatchItem<'base'> = {
    call: { to: '0xabc', data: '0x', value: '1' },
    payment: null,
  };

  describe('signed payments (ADR-0070)', () => {
    let store: DispatchStore;
    beforeEach(() => {
      store = makeStore();
    });
    const create = (signedPayments?: string) =>
      store.createDispatch({
        chain: 'base',
        idempotencyKey: randomUUID(),
        items: [item],
        retryPolicy: false,
        ...(signedPayments === undefined ? {} : { signedPayments }),
      });

    it('keeps the list exactly as submitted, and null for a Dispatch without one', async () => {
      const signed = await create('header.payload.signature');
      const plain = await create();

      expect((await store.getDispatch(signed.id))?.signedPayments).toBe('header.payload.signature');
      expect((await store.getDispatch(plain.id))?.signedPayments).toBeNull();
      expect((await store.claimQueued(CHAINS, 10)).map((d) => d.signedPayments).sort()).toEqual([
        'header.payload.signature',
        null,
      ]);
    });

    it('finds a Dispatch by its Idempotency Key', async () => {
      const dispatch = await create('header.payload.signature');

      expect(await store.findDispatchByIdempotencyKey(dispatch.idempotencyKey)).toEqual(dispatch);
      expect(await store.findDispatchByIdempotencyKey('never-used')).toBeNull();
    });

    it('records a Call that was never broadcast as ABANDONED when told to, and never re-watches it', async () => {
      const dispatch = await create('header.payload.signature');
      const error = { code: 'ALREADY_SENT' as const, message: 'already sent as 0xabc' };

      await store.recordCallFailure({
        dispatchId: dispatch.id,
        callIndex: 0,
        chain: 'base',
        error,
        status: 'ABANDONED',
      });

      const [transaction] = await store.listTransactions(dispatch.id);
      expect(transaction).toMatchObject({
        status: 'ABANDONED',
        error,
        hash: null,
        failedAt: null,
        abandonedAt: expect.any(Date) as Date,
      });
      expect(await store.listAbandonedTransactions(CHAINS, 10, new Date(0))).toEqual([]);
    });
  });
}
