import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SenderAddress } from '../domain/sender.js';
import type { PurchaseSender } from './purchase-flow.js';
import {
  Bell,
  PURCHASE_POLL_MS,
  PURCHASE_SETTLE_MS,
  purchaseSettlingLoop,
  purchaseSigningLoop,
} from './purchase-loops.js';

const logger = pino({ level: 'silent' });
const sender: PurchaseSender = {
  ref: { chain: 'base', address: '0xBuyer' as SenderAddress },
  handler: {},
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Bell', () => {
  it('ends a wait at once, or when its time is up', async () => {
    const bell = new Bell();
    const done = vi.fn();

    void bell.wait(1_000).then(done);
    bell.ring();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(1);

    void bell.wait(1_000).then(done);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledTimes(2);
  });

  it('keeps a ring that came while nobody waited, once', async () => {
    const bell = new Bell();
    const done = vi.fn();
    bell.ring();
    bell.ring();

    void bell.wait(1_000).then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledTimes(1);

    void bell.wait(1_000).then(done);
    await vi.advanceTimersByTimeAsync(500);
    expect(done).toHaveBeenCalledTimes(1);
  });
});

describe('purchaseSigningLoop (ADR-0071)', () => {
  function run(signQueued: () => Promise<boolean>) {
    let running = true;
    const bell = new Bell();
    const flow = { signQueued: vi.fn(signQueued) };
    const ended = purchaseSigningLoop({
      flow,
      sender,
      bell,
      limit: 20,
      isRunning: () => running,
      logger,
    });
    const stop = async () => {
      running = false;
      bell.ring();
      await ended;
    };
    return { bell, flow, stop };
  }

  it('looks when the bell rings, and otherwise every two seconds', async () => {
    const { bell, flow, stop } = run(() => Promise.resolve(false));
    await vi.advanceTimersByTimeAsync(0);
    expect(flow.signQueued).toHaveBeenCalledTimes(1);
    expect(flow.signQueued).toHaveBeenCalledWith(sender, 20);

    bell.ring();
    await vi.advanceTimersByTimeAsync(0);
    expect(flow.signQueued).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(PURCHASE_POLL_MS);
    expect(flow.signQueued).toHaveBeenCalledTimes(3);
    await stop();
  });

  it('goes round again at once while there is more', async () => {
    const left = [true, true, false];
    const { flow, stop } = run(() => Promise.resolve(left.shift() ?? false));

    await vi.advanceTimersByTimeAsync(0);

    expect(flow.signQueued).toHaveBeenCalledTimes(3);
    await stop();
  });

  it('survives a tick that throws, after a pause', async () => {
    const { flow, stop } = run(() => Promise.reject(new Error('database down')));
    await vi.advanceTimersByTimeAsync(PURCHASE_POLL_MS - 1);
    expect(flow.signQueued).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(flow.signQueued).toHaveBeenCalledTimes(2);
    await stop();
  });
});

describe('purchaseSettlingLoop (ADR-0071)', () => {
  it('looks every five seconds, and survives a tick that throws', async () => {
    let running = true;
    const flow = {
      settleSigned: vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(undefined),
    };
    const ended = purchaseSettlingLoop({
      flow,
      limit: 50,
      isRunning: () => running,
      logger,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });

    await vi.advanceTimersByTimeAsync(PURCHASE_SETTLE_MS);
    expect(flow.settleSigned).toHaveBeenCalledTimes(2);
    expect(flow.settleSigned).toHaveBeenCalledWith(50);

    running = false;
    await vi.advanceTimersByTimeAsync(PURCHASE_SETTLE_MS);
    await ended;
  });
});
