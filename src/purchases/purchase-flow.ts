import type { Logger } from 'pino';

import type { ChainHandler, PurchaseCapability } from '../chain-handler/chain-handler.js';
import type { Chain } from '../domain/chain.js';
import type { DispatchError } from '../domain/errors.js';
import { PURCHASE_QUEUE_MS, type Purchase } from '../domain/purchase.js';
import type { SenderRef } from '../domain/sender.js';
import type { PurchaseStore } from '../repository/purchase-store.js';

/** A Sender that may buy: a plain key, whose handler signs for it. */
export type PurchaseSender = {
  ref: SenderRef;
  handler: Pick<ChainHandler, 'approval' | 'purchases'>;
};

export type PurchaseFlowDeps = {
  store: PurchaseStore;
  /** Per enabled chain, what reads it. Outcomes are read for a Sender no longer configured too. */
  chainHandlers: ReadonlyMap<Chain, Pick<ChainHandler, 'purchases'>>;
  logger: Logger;
  now?: () => Date;
};

/**
 * ADR-0071: takes a purchase from `queued` to signed, and from signed to what
 * became of it. Runs in the worker, the only process that reaches the Signer.
 */
export class PurchaseFlow {
  private readonly store: PurchaseStore;
  private readonly chainHandlers: PurchaseFlowDeps['chainHandlers'];
  private readonly logger: Logger;
  private readonly now: () => Date;

  constructor({ store, chainHandlers, logger, now }: PurchaseFlowDeps) {
    this.store = store;
    this.chainHandlers = chainHandlers;
    this.logger = logger.child({ component: 'purchases' });
    this.now = now ?? (() => new Date());
  }

  /**
   * Signs up to `limit` of `sender`'s queued purchases, oldest first. True when
   * more may be waiting that can be signed at once: never when one was put off,
   * so a Signer that is down is asked again after a pause.
   */
  async signQueued({ ref, handler }: PurchaseSender, limit: number): Promise<boolean> {
    const queued = await this.store.listQueued(ref, limit);
    const oldest = this.now().getTime() - PURCHASE_QUEUE_MS;
    const byAsset = new Map<string, Purchase[]>();
    for (const purchase of queued) {
      if (purchase.createdAt.getTime() <= oldest) {
        await this.fail(purchase, {
          code: 'PURCHASE_TIMED_OUT',
          message: `it was not signed within ${PURCHASE_QUEUE_MS / 1000} seconds, so it never will be`,
          ...(purchase.error ? { chainDetail: { lastError: purchase.error } } : {}),
        });
      } else if (!handler.purchases || handler.approval) {
        await this.fail(purchase, {
          code: 'PURCHASES_NOT_ALLOWED',
          message: 'this Sender cannot buy: only a plain Sender on Base can',
        });
      } else {
        byAsset.set(purchase.asset, [...(byAsset.get(purchase.asset) ?? []), purchase]);
      }
    }
    let allDecided = true;
    for (const [asset, purchases] of byAsset) {
      const chain = handler.purchases as PurchaseCapability;
      allDecided = (await this.signAffordable(ref, chain, asset, purchases)) && allDecided;
    }
    return allDecided && queued.length === limit;
  }

  /** Looks at up to `limit` signed purchases, those left longest first, and ends the ones the chain has a final answer for. */
  async settleSigned(limit: number): Promise<void> {
    const signed = await this.store.listSigned([...this.chainHandlers.keys()], limit);
    const byChain = new Map<Chain, Purchase[]>();
    for (const purchase of signed) {
      byChain.set(purchase.chain, [...(byChain.get(purchase.chain) ?? []), purchase]);
    }
    for (const [chain, purchases] of byChain) {
      const outcomes = await this.chainHandlers.get(chain)?.purchases?.readOutcomes(purchases);
      if (!outcomes?.ok) {
        this.logger.warn(
          { chain, error: outcomes?.error },
          'could not read what became of purchases',
        );
        continue;
      }
      for (const [index, purchase] of purchases.entries()) {
        const outcome = outcomes.value[index];
        if (!outcome) continue;
        await this.store.settle(purchase.id, outcome);
        this.logger.info({ purchaseId: purchase.id, ...outcome }, 'purchase ended');
      }
    }
  }

  /**
   * One balance for the batch, less what is already promised, handed out in
   * order as the Funding Check does (ADR-0068). A purchase counts as promised
   * from before the Signer is asked, so a payout checked meanwhile sees it.
   * False when any was put off.
   */
  private async signAffordable(
    sender: SenderRef,
    chain: PurchaseCapability,
    asset: string,
    purchases: readonly Purchase[],
  ): Promise<boolean> {
    const funds = await chain.readFunds(sender.address, asset);
    if (!funds.ok) {
      for (const purchase of purchases) await this.putOff(purchase, funds.error);
      return false;
    }
    const { balance, atBlock } = funds.value;
    const elsewhere = await this.store.promised(
      sender,
      purchases.map((purchase) => purchase.id),
    );
    let promised = elsewhere.find((entry) => entry.asset === asset)?.amount ?? 0n;

    const nowSeconds = Math.floor(this.now().getTime() / 1000);
    const asked: Purchase[] = [];
    for (const purchase of purchases) {
      const short = promised + BigInt(purchase.amount) - balance;
      if (short > 0n) {
        await this.fail(purchase, {
          code: 'INSUFFICIENT_FUNDS',
          message: 'the Sender does not hold enough on top of what it has already promised',
          chainDetail: {
            asset,
            short: short.toString(),
            balance: balance.toString(),
            promised: promised.toString(),
          },
        });
        continue;
      }
      promised += BigInt(purchase.amount);
      const validBefore = new Date((nowSeconds + purchase.maxTimeoutSeconds) * 1000);
      asked.push({ ...purchase, validBefore });
    }
    await this.store.markAsked(
      asked.map(({ id, validBefore }) => ({ id, validBefore: validBefore as Date, atBlock })),
    );
    const decided = await Promise.all(asked.map((purchase) => this.sign(chain, purchase)));
    return decided.every(Boolean);
  }

  /** False when the Signer gave no answer, so it is worth asking again. */
  private async sign(chain: PurchaseCapability, purchase: Purchase): Promise<boolean> {
    const signed = await chain.sign(purchase);
    if (signed.ok) {
      await this.store.markSigned(purchase.id, signed.value);
      this.logger.info({ purchaseId: purchase.id }, 'purchase signed');
      return true;
    }
    if (signed.error.code === 'SIGNER_UNREACHABLE') {
      await this.putOff(purchase, signed.error);
      return false;
    }
    await this.fail(purchase, signed.error);
    return true;
  }

  private async putOff({ id }: Purchase, error: DispatchError): Promise<void> {
    this.logger.warn({ purchaseId: id, error }, 'purchase not signed yet; tried again shortly');
    await this.store.recordAttempt(id, error);
  }

  private async fail({ id }: Purchase, error: DispatchError): Promise<void> {
    this.logger.warn({ purchaseId: id, error }, 'purchase failed');
    await this.store.markFailed(id, error);
  }
}
