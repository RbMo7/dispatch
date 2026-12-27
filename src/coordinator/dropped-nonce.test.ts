import { describe, expect, it } from 'vitest';

import { STUCK_AFTER_MS, engine, payment } from './test-support/base-engine.js';

const RECOVERED = /^the network dropped transactions at these nonces/;

type Engine = Awaited<ReturnType<typeof engine>>;

async function poll({ advance, coordinator }: Engine, minutes: number): Promise<void> {
  for (let i = 0; i < minutes; i++) {
    advance(STUCK_AFTER_MS);
    await coordinator.pollPendingTransactions(50);
  }
}

/** Sends `count` payments that never land, and polls until the engine abandons them. */
async function abandoned(e: Engine, count: number) {
  e.chain.mineOnSend = false;
  const payments = Array.from({ length: count }, (_, i) => payment(100 + i));
  const dispatch = await e.submit(payments.map((p) => p.item));
  await e.coordinator.processQueuedDispatches(10);
  await poll(e, 16);
  expect(new Set(await e.statuses(dispatch.id))).toEqual(new Set(['ABANDONED']));
  return { dispatch, payments };
}

describe('a transaction the network dropped (ADR-0039)', () => {
  it('no longer blocks the wallet: later payments take its nonce and land', async () => {
    const e = await engine();
    const first = await abandoned(e, 1);
    e.chain.drop(e.signer.address);
    e.chain.mineOnSend = true;
    await poll(e, 2);

    const later = [payment(2), payment(3)];
    const dispatch = await e.submit(later.map((p) => p.item));
    await e.coordinator.processQueuedDispatches(10);
    await poll(e, 1);

    expect(await e.statuses(dispatch.id)).toEqual(['CONFIRMED', 'CONFIRMED']);
    for (const { recipient } of later) expect(e.chain.paidTo(recipient)).toHaveLength(1);
    expect(await e.statuses(first.dispatch.id)).toEqual(['ABANDONED']);
    expect(e.warnings.filter((w) => RECOVERED.test(w))).toHaveLength(1);
  });

  it('frees payments already waiting behind it, once another payment fills the gap', async () => {
    const e = await engine();
    await abandoned(e, 1);
    e.chain.drop(e.signer.address);
    e.chain.mineOnSend = true;
    const waiting = payment(2);
    const behind = await e.submit([waiting.item]);
    await e.coordinator.processQueuedDispatches(10);
    await poll(e, 2);
    expect(await e.statuses(behind.id)).toEqual(['PENDING']);

    const filler = await e.submit([payment(3).item]);
    await e.coordinator.processQueuedDispatches(10);
    await poll(e, 1);

    expect(await e.statuses(filler.id)).toEqual(['CONFIRMED']);
    expect(await e.statuses(behind.id)).toEqual(['CONFIRMED']);
    expect(e.chain.paidTo(waiting.recipient)).toHaveLength(1);
  });

  it('takes back every dropped nonce at once, but not one the network still has', async () => {
    const e = await engine();
    const { dispatch, payments } = await abandoned(e, 5);
    for (const nonce of [0, 1, 3]) e.chain.drop(e.signer.address, nonce);
    e.chain.mineOnSend = true;
    await poll(e, 2);

    const later = [payment(1), payment(2), payment(3)];
    const next = await e.submit(later.map((p) => p.item));
    await e.coordinator.processQueuedDispatches(10);
    await poll(e, 1);
    await e.coordinator.rewatchAbandonedTransactions(20);

    expect(await e.statuses(next.id)).toEqual(['CONFIRMED', 'CONFIRMED', 'CONFIRMED']);
    expect(await e.statuses(dispatch.id)).toEqual([
      'ABANDONED',
      'ABANDONED',
      'CONFIRMED',
      'ABANDONED',
      'CONFIRMED',
    ]);
    expect(payments.map((p) => e.chain.paidTo(p.recipient).length)).toEqual([0, 0, 1, 0, 1]);
  });

  it('pays the later payment once, and the dropped one never, when the dropped one comes back late', async () => {
    const e = await engine();
    const first = await abandoned(e, 1);
    const [dropped] = e.chain.sent;
    e.chain.drop(e.signer.address);
    await poll(e, 2);
    e.chain.mineOnSend = true;
    // Another node still had it, and it lands before the payment that was given its nonce.
    let landed = false;
    e.chain.beforeSend = () => {
      if (landed) return;
      landed = true;
      e.chain.land(dropped!.hash);
    };

    const later = payment(2);
    const dispatch = await e.submit([later.item]);
    await e.coordinator.processQueuedDispatches(10);
    await poll(e, 2);
    await e.coordinator.rewatchAbandonedTransactions(20);

    expect(await e.statuses(dispatch.id)).toEqual(['CONFIRMED']);
    expect(await e.statuses(first.dispatch.id)).toEqual(['CONFIRMED']);
    expect(e.chain.paidTo(later.recipient)).toHaveLength(1);
    expect(e.chain.paidTo(first.payments[0]!.recipient)).toHaveLength(1);
    expect(await e.store.foreignActivity(e.sender, new Date(0))).toBeNull();
  });

  it('leaves a nonce alone while its transaction is still pending', async () => {
    const e = await engine();
    e.chain.mineOnSend = false;
    const dispatch = await e.submit([payment(1).item], { retryPolicy: true });
    await e.coordinator.processQueuedDispatches(10);
    await poll(e, 1);
    // The chain forgets it, and refuses it from now on: still PENDING, so its nonce is still its own.
    e.chain.drop(e.signer.address);
    e.chain.refuseSends = 'transaction underpriced';
    await poll(e, 4);

    expect(await e.statuses(dispatch.id)).toEqual(['PENDING']);
    expect(e.warnings.filter((w) => RECOVERED.test(w))).toEqual([]);
  });

  it('gives the nonce back when the payment cannot be written down', async () => {
    const e = await engine();
    const write = e.store.createTransactions.bind(e.store);
    e.store.createTransactions = () => Promise.reject(new Error('connection lost'));
    await e.submit([payment(1).item]);
    await expect(e.coordinator.processQueuedDispatches(10)).rejects.toThrow('connection lost');
    e.store.createTransactions = write;

    const dispatch = await e.submit([payment(2).item]);
    await e.coordinator.processQueuedDispatches(10);
    await poll(e, 1);

    expect(await e.statuses(dispatch.id)).toEqual(['CONFIRMED']);
  });
});
