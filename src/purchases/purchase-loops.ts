import type { Logger } from 'pino';

import type { ListenForChanges } from '../asset-registry/watch.js';
import type { PurchaseFlow, PurchaseSender } from './purchase-flow.js';

/** The channel a trigger on `purchases` notifies for every new one (migration 0031). */
export const PURCHASES_CHANNEL = 'purchases';

/** How long a signing loop sleeps when nothing wakes it: the fallback for a lost notification, and the retry after a failed try. */
export const PURCHASE_POLL_MS = 2_000;
/** How often the worker asks the chain what became of signed purchases. Base's `safe` block is under a minute behind, so faster would learn nothing. */
export const PURCHASE_SETTLE_MS = 5_000;

/** Wakes one waiting loop. A ring while the loop is busy is kept, so it goes round once more. */
export class Bell {
  private rung = false;
  private wake: (() => void) | undefined;

  ring(): void {
    this.rung = true;
    this.wake?.();
  }

  async wait(ms: number): Promise<void> {
    if (!this.rung) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = undefined;
    }
    this.rung = false;
  }
}

/**
 * ADR-0071: signs one Sender's purchases on a loop of their own, so a slow
 * payout never holds up a buyer that is waiting for its answer.
 */
export async function purchaseSigningLoop(deps: {
  flow: Pick<PurchaseFlow, 'signQueued'>;
  sender: PurchaseSender;
  bell: Pick<Bell, 'wait'>;
  limit: number;
  isRunning: () => boolean;
  logger: Logger;
}): Promise<void> {
  const { flow, sender, bell, limit, isRunning, logger } = deps;
  while (isRunning()) {
    let more = false;
    try {
      more = await flow.signQueued(sender, limit);
    } catch (cause) {
      logger.error({ err: cause, sender: sender.ref.address }, 'purchase signing tick failed');
    }
    if (isRunning() && !more) await bell.wait(PURCHASE_POLL_MS);
  }
}

export async function purchaseSettlingLoop(deps: {
  flow: Pick<PurchaseFlow, 'settleSigned'>;
  limit: number;
  isRunning: () => boolean;
  logger: Logger;
  sleep: (ms: number) => Promise<void>;
}): Promise<void> {
  const { flow, limit, isRunning, logger, sleep } = deps;
  while (isRunning()) {
    try {
      await flow.settleSigned(limit);
    } catch (cause) {
      logger.error({ err: cause }, 'purchase settling tick failed');
    }
    if (isRunning()) await sleep(PURCHASE_SETTLE_MS);
  }
}

/**
 * Everything the worker does for purchases: a signing loop per Sender that can
 * buy, and one loop that learns what became of what was signed. `listen` rings
 * for every new purchase, since a buyer is waiting for it, and each time it
 * reconnects, since what was missed is lost.
 */
export async function purchaseLoops(deps: {
  flow: Pick<PurchaseFlow, 'signQueued' | 'settleSigned'>;
  senders: readonly PurchaseSender[];
  listen: ListenForChanges;
  signLimit: number;
  settleLimit: number;
  isRunning: () => boolean;
  logger: Logger;
  sleep: (ms: number) => Promise<void>;
}): Promise<void> {
  const { flow, senders, listen, signLimit, settleLimit, isRunning, logger, sleep } = deps;
  const buyers = senders
    .filter((sender) => sender.handler.purchases)
    .map((sender) => ({ sender, bell: new Bell() }));
  if (buyers.length === 0) return;
  await listen(() => buyers.forEach(({ bell }) => bell.ring())).catch((cause: unknown) => {
    logger.warn({ err: cause }, 'cannot listen for new purchases; looking for them on a timer');
  });
  await Promise.all([
    ...buyers.map(({ sender, bell }) =>
      purchaseSigningLoop({ flow, sender, bell, limit: signLimit, isRunning, logger }),
    ),
    purchaseSettlingLoop({ flow, limit: settleLimit, isRunning, logger, sleep }),
  ]);
}
