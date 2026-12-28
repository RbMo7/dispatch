import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { DispatchItem } from '../domain/call.js';
import type { SenderAddress, SenderRef } from '../domain/sender.js';
import type { Transaction } from '../domain/transaction.js';
import type { DispatchStore } from './dispatch-store.js';

const item: DispatchItem<'base'> = {
  call: { to: '0xabc', data: '0x', value: '0' },
  payment: null,
};
const BUMP = { signedBytes: 'b2', hash: 'h2' };
const REASON = { code: 'NONCE_ALREADY_USED' as const, message: 'Nonce 7 was taken' };

/** What every write that touches several Transactions promises: all of it, or none (ADR-0037, ADR-0041, ADR-0072). */
export function runVersionsConformanceSuite(makeStore: () => DispatchStore): void {
  async function bundle(store: DispatchStore, size = 2, hash = `h-${randomUUID()}`) {
    const dispatch = await store.createDispatch({
      chain: 'base',
      idempotencyKey: randomUUID(),
      items: Array.from({ length: size }, () => item),
      retryPolicy: true,
    });
    const rows = await store.createTransactions(
      dispatch.items.map((_, callIndex) => ({
        dispatchId: dispatch.id,
        callIndex,
        chain: 'base' as const,
        signedBytes: 'b1',
        hash,
      })),
    );
    return { dispatch, rows, ids: rows.map((t) => t.id) };
  }
  const statusById = async (store: DispatchStore, dispatchId: string) =>
    new Map((await store.listTransactions(dispatchId)).map((t) => [t.id, t.status]));
  const pick = (statuses: Map<string, Transaction['status']>, ids: string[]) =>
    ids.map((id) => statuses.get(id));

  describe('versions of a Call, written together', () => {
    it('replaces every member of a bundle, in the order asked for', async () => {
      const store = makeStore();
      const { dispatch, ids } = await bundle(store, 3);
      const reversed = [...ids].reverse();

      const replacements = await store.replaceTransactions(reversed, BUMP);

      expect(replacements?.map((t) => t.replacesTransactionId)).toEqual(reversed);
      expect(replacements?.map((t) => t.callIndex)).toEqual([2, 1, 0]);
      expect(replacements?.every((t) => t.status === 'PENDING' && t.feeBumpAttempts === 1)).toBe(
        true,
      );
      expect(pick(await statusById(store, dispatch.id), ids)).toEqual(Array(3).fill('REPLACED'));
      expect((await store.listReplacedVersions(dispatch.id, 1)).map((t) => t.id)).toEqual([ids[1]]);
    });

    it('drops dead predecessors with the reason, and their older versions with none', async () => {
      const store = makeStore();
      const { dispatch, ids } = await bundle(store, 1);
      const [bumped] = (await store.replaceTransactions(ids, BUMP))!;

      await store.replaceTransactions(
        [bumped!.id],
        { signedBytes: 'b3', hash: 'h3' },
        { reason: REASON, olderVersionIds: ids },
      );

      const rows = await store.listTransactions(dispatch.id);
      expect(rows.find((t) => t.id === bumped!.id)).toMatchObject({
        status: 'DROPPED',
        error: REASON,
      });
      expect(rows.find((t) => t.id === ids[0])).toMatchObject({ status: 'DROPPED', error: null });
      expect(rows.filter((t) => t.status === 'PENDING').map((t) => t.hash)).toEqual(['h3']);
    });

    it('changes nothing when any member is no longer PENDING', async () => {
      const store = makeStore();
      const { dispatch, ids } = await bundle(store);
      await store.markConfirmed(ids[1]!);

      expect(await store.replaceTransactions(ids, BUMP)).toBeNull();

      expect(await store.listTransactions(dispatch.id)).toHaveLength(2);
      expect(pick(await statusById(store, dispatch.id), ids)).toEqual(['PENDING', 'CONFIRMED']);
    });

    it('lets only one of two writers replace the same Transactions', async () => {
      const store = makeStore();
      const { dispatch, ids } = await bundle(store);

      const results = await Promise.all([
        store.replaceTransactions(ids, BUMP, {}),
        store.replaceTransactions([...ids].reverse(), { signedBytes: 'b3', hash: 'h3' }, {}),
      ]);

      expect(results.filter((r) => r === null)).toHaveLength(1);
      expect(
        (await store.listTransactions(dispatch.id)).filter((t) => t.status === 'PENDING'),
      ).toHaveLength(2);
    });

    it('undoes a refused bump for every member', async () => {
      const store = makeStore();
      const { dispatch, ids } = await bundle(store);
      const bumped = (await store.replaceTransactions(ids, BUMP))!.map((t) => t.id);

      await store.undoReplacements(bumped);

      const statuses = await statusById(store, dispatch.id);
      expect(pick(statuses, ids)).toEqual(['PENDING', 'PENDING']);
      expect(pick(statuses, bumped)).toEqual(['DROPPED', 'DROPPED']);
    });

    it('settles one version and drops the others, then reopens them together', async () => {
      const store = makeStore();
      const { dispatch, ids } = await bundle(store);
      const bumped = (await store.replaceTransactions(ids, BUMP))!.map((t) => t.id);

      await store.markConfirmed(ids[0]!, [bumped[0]!]);
      await store.markFailed(ids[1]!, REASON, [bumped[1]!]);
      let statuses = await statusById(store, dispatch.id);
      expect(pick(statuses, [...ids, ...bumped])).toEqual([
        'CONFIRMED',
        'FAILED',
        'DROPPED',
        'DROPPED',
      ]);

      await store.reopenTransactions(ids, bumped);
      statuses = await statusById(store, dispatch.id);
      expect(pick(statuses, [...ids, ...bumped])).toEqual([
        'PENDING',
        'PENDING',
        'REPLACED',
        'REPLACED',
      ]);
      const reopened = (await store.listTransactions(dispatch.id)).filter((t) =>
        ids.includes(t.id),
      );
      for (const row of reopened) {
        expect(row).toMatchObject({ error: null, confirmedAt: null, failedAt: null });
      }
    });
  });

  describe('re-check queues rotate (#21)', () => {
    it.each(['ABANDONED', 'CONFIRMED'] as const)(
      '%s: pages through all of them',
      async (status) => {
        const store = makeStore();
        const since = new Date();
        const { ids } = await bundle(store, 5);
        for (const id of ids) {
          if (status === 'ABANDONED') await store.markAbandoned(id);
          else await store.markConfirmed(id);
        }
        const next = async (uncheckedSince?: Date) =>
          (status === 'ABANDONED'
            ? await store.listAbandonedTransactions(['base'], 2, new Date(0), uncheckedSince)
            : await store.listRecentlyConfirmedTransactions('base', 2, new Date(0), uncheckedSince)
          ).map((t) => t.id);

        const pages = [await next(since), await next(since), await next(since)];
        expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
        expect(new Set(pages.flat())).toEqual(new Set(ids));
        expect(await next(since)).toEqual([]);

        // With no cutoff it starts over, longest unchecked first.
        expect(new Set(await next())).toEqual(new Set(pages[0]));
      },
    );
  });

  describe('a Dispatch an outage put back in the queue (ADR-0072)', () => {
    const sender: SenderRef = { chain: 'base', address: '0xpayer' as SenderAddress };
    async function claimed(store: DispatchStore) {
      await store.createDispatch({
        chain: 'base',
        idempotencyKey: randomUUID(),
        items: [item],
        retryPolicy: false,
        senderAddress: sender.address,
      });
      const [dispatch] = await store.claimQueuedFor(sender, 1);
      return dispatch!;
    }

    it('is not claimed while it waits', async () => {
      const store = makeStore();
      const { id } = await claimed(store);

      await store.requeueUnsent(id, new Date(Date.now() + 60_000));

      expect((await store.getDispatch(id))?.status).toBe('queued');
      expect(await store.claimQueuedFor(sender, 10)).toEqual([]);
      expect(await store.claimQueued(['base'], 10)).toEqual([]);
    });

    it('is claimed again after its wait, keeping when it was first claimed', async () => {
      const store = makeStore();
      const { id, firstClaimedAt } = await claimed(store);

      await store.requeueUnsent(id, new Date(Date.now() - 1));

      const [again] = await store.claimQueuedFor(sender, 10);
      expect(again).toMatchObject({ id, firstClaimedAt, status: 'broadcasting' });
      expect(firstClaimedAt).not.toBeNull();
    });

    it('stays claimed when any of its Transactions is written down', async () => {
      const store = makeStore();
      const { id } = await claimed(store);
      await store.createTransaction({
        dispatchId: id,
        callIndex: 0,
        chain: 'base',
        signedBytes: 'b1',
        hash: 'h1',
      });

      await store.requeueUnsent(id, new Date(0));

      expect((await store.getDispatch(id))?.status).toBe('broadcasting');
      expect(await store.claimQueuedFor(sender, 10)).toEqual([]);
    });
  });
}
