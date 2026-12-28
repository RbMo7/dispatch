import { describe, expect, it } from 'vitest';

import { CANONICAL_MULTICALL3 } from '../chain-handler/base/bulk-call.js';
import { STUCK_AFTER_MS, engine, payment } from './test-support/base-engine.js';

const BULK = { aggregator: CANONICAL_MULTICALL3, maxBatchSize: 50, allowFailure: false };

describe('a reorg after a fee bump settled (ADR-0037)', () => {
  it.each([
    ['the original lands after the bump is reorged out', 0],
    ['the bump lands after the original is reorged out', 1],
  ])('%s: paid once, and reported', async (_name, landsAt) => {
    const { chain, coordinator, submit, statuses, store, advance } = await engine();
    chain.mineOnSend = false;
    const { recipient, item } = payment(1001);
    const dispatch = await submit([item], { retryPolicy: true });
    await coordinator.processQueuedDispatches(10);
    advance(STUCK_AFTER_MS);
    await coordinator.pollPendingTransactions(50);
    const versions = chain.sent.map((t) => t.hash);
    expect(versions).toHaveLength(2);
    const lands = versions[landsAt]!;
    const first = versions[1 - landsAt]!;

    // Whichever version is not the one pooled now takes its place, as another node's pool would have it.
    chain.mineAll();
    if (chain.mined[0]?.hash !== first) {
      chain.reorg(versions[1]!, first);
      chain.mineAll();
    }
    await coordinator.pollPendingTransactions(50);
    expect(await statuses(dispatch.id)).toEqual(['CONFIRMED']);

    chain.reorg(first, lands);
    chain.mineAll();
    chain.mineOnSend = true;
    await coordinator.recheckRecentlyConfirmedTransactions(20);
    for (let minute = 0; minute < 8; minute++) {
      advance(STUCK_AFTER_MS);
      await coordinator.pollPendingTransactions(50);
    }

    expect(chain.paidTo(recipient)).toHaveLength(1);
    expect(await statuses(dispatch.id)).toEqual(['CONFIRMED']);
    const confirmed = (await store.listTransactions(dispatch.id)).filter(
      (t) => t.status === 'CONFIRMED',
    );
    expect(confirmed.map((t) => t.hash)).toEqual([lands]);
  });

  it('reopens every Call of a bundle together', async () => {
    const { chain, coordinator, submit, statuses, advance } = await engine();
    chain.mineOnSend = false;
    const items = [payment(1).item, payment(2).item, payment(3).item];
    const dispatch = await submit(items, { retryPolicy: true, bulkCall: BULK });
    await coordinator.processQueuedDispatches(10);
    advance(STUCK_AFTER_MS);
    await coordinator.pollPendingTransactions(50);
    const [original, bump] = chain.sent.map((t) => t.hash);
    chain.mineAll();
    await coordinator.pollPendingTransactions(50);
    expect(await statuses(dispatch.id)).toEqual(['CONFIRMED', 'CONFIRMED', 'CONFIRMED']);

    chain.reorg(bump!, original!);
    await coordinator.recheckRecentlyConfirmedTransactions(1);
    expect(await statuses(dispatch.id)).toEqual(['PENDING', 'PENDING', 'PENDING']);

    chain.mineAll();
    await coordinator.pollPendingTransactions(50);
    expect(await statuses(dispatch.id)).toEqual(['CONFIRMED', 'CONFIRMED', 'CONFIRMED']);
    expect(chain.paidTo(BULK.aggregator)).toHaveLength(1);
  });
});

describe('a database error while a bundle is sent again (ADR-0064)', () => {
  it('sends the bundle once', async () => {
    const { chain, signer, coordinator, store, submit, statuses, advance } = await engine();
    chain.mineOnSend = false;
    const items = [payment(1).item, payment(2).item, payment(3).item];
    const dispatch = await submit(items, { bulkCall: BULK });
    await coordinator.processQueuedDispatches(10);
    chain.outsiderSends(signer.address);
    chain.mineOnSend = true;

    const write = store.replaceTransactions.bind(store);
    let writes = 0;
    store.replaceTransactions = (...args) =>
      ++writes === 1 ? Promise.reject(new Error('connection lost')) : write(...args);

    for (let minute = 0; minute < 8; minute++) {
      advance(STUCK_AFTER_MS);
      await coordinator.pollPendingTransactions(50).catch(() => {});
    }

    expect(writes).toBe(2);
    expect(chain.paidTo(BULK.aggregator)).toHaveLength(1);
    expect(await statuses(dispatch.id)).toEqual(['CONFIRMED', 'CONFIRMED', 'CONFIRMED']);
  });
});

describe('re-checking more Transactions than one page holds', () => {
  it('checks every abandoned one again, not only the first page', async () => {
    const { chain, coordinator, submit, statuses, advance } = await engine();
    chain.mineOnSend = false;
    const payments = Array.from({ length: 45 }, (_, i) => payment(1000 + i));
    const dispatch = await submit(payments.map((p) => p.item));
    await coordinator.processQueuedDispatches(10);
    advance(15 * 60_000);
    await coordinator.pollPendingTransactions(50);
    expect(new Set(await statuses(dispatch.id))).toEqual(new Set(['ABANDONED']));

    // Nothing lands for the first pages, so only rotating reaches the rest.
    for (let pass = 0; pass < 3; pass++) {
      advance(5 * 60_000);
      await coordinator.rewatchAbandonedTransactions(20);
    }
    chain.mineAll();
    const since = new Date('2026-11-01T01:00:00Z');
    advance(60 * 60_000);
    const more = [];
    for (let page = 0; page < 3; page++) {
      more.push(await coordinator.rewatchAbandonedTransactions(20, since));
    }

    expect(more).toEqual([true, true, false]);
    expect(new Set(await statuses(dispatch.id))).toEqual(new Set(['CONFIRMED']));
  });
});
