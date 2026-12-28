import type { Chain } from '../domain/chain.js';
import type { DispatchError } from '../domain/errors.js';
import type { Purchase, PurchaseOutcome } from '../domain/purchase.js';
import type { SenderRef } from '../domain/sender.js';
import { compareNewestFirst } from './dispatch-store.js';
import type {
  ListedPurchase,
  NewPurchase,
  PromisedAmount,
  PurchaseListQuery,
  PurchaseStore,
} from './purchase-store.js';

/** The fake ADR-0011 calls for: same interface as PostgresPurchaseStore, no I/O. */
export class InMemoryPurchaseStore implements PurchaseStore {
  private readonly purchases = new Map<string, Purchase>();
  private readonly checked = new Map<string, number>();
  private checks = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  create(input: NewPurchase): Promise<Purchase> {
    const existing = this.purchases.get(input.id);
    if (existing) return Promise.resolve(existing);
    const purchase: Purchase = {
      ...input,
      status: 'queued',
      validBefore: null,
      signature: null,
      askedAtBlock: null,
      transactionHash: null,
      error: null,
      createdAt: this.now(),
      signedAt: null,
      resolvedAt: null,
    };
    this.purchases.set(input.id, purchase);
    return Promise.resolve(purchase);
  }

  get(id: string): Promise<Purchase | null> {
    return Promise.resolve(this.purchases.get(id) ?? null);
  }

  list({ after, limit, status, senders }: PurchaseListQuery): Promise<ListedPurchase[]> {
    const listed = [...this.purchases.values()]
      .filter((p) => status === undefined || p.status === status)
      .filter((p) => !senders || senders.some((sender) => isPaidBy(p, sender)))
      .map((purchase) => ({
        purchase,
        cursor: { createdAt: purchase.createdAt.toISOString(), id: purchase.id },
      }))
      .sort((a, b) => compareNewestFirst(a.cursor, b.cursor))
      .filter(({ cursor }) => !after || compareNewestFirst(after, cursor) < 0);
    return Promise.resolve(listed.slice(0, limit));
  }

  listQueued(sender: SenderRef, limit: number): Promise<Purchase[]> {
    return Promise.resolve(
      [...this.purchases.values()]
        .filter((p) => p.status === 'queued' && isPaidBy(p, sender))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, limit),
    );
  }

  markAsked(asked: readonly { id: string; validBefore: Date; atBlock: string }[]): Promise<void> {
    for (const { id, validBefore, atBlock } of asked) {
      this.update(id, 'queued', { validBefore, askedAtBlock: atBlock });
    }
    return Promise.resolve();
  }

  recordAttempt(id: string, error: DispatchError): Promise<void> {
    this.update(id, 'queued', { error });
    return Promise.resolve();
  }

  markSigned(id: string, signature: string): Promise<void> {
    this.update(id, 'queued', {
      status: 'signed',
      signature,
      error: null,
      signedAt: this.now(),
    });
    return Promise.resolve();
  }

  markFailed(id: string, error: DispatchError): Promise<void> {
    this.update(id, 'queued', { status: 'failed', error, resolvedAt: this.now() });
    return Promise.resolve();
  }

  listSigned(chains: readonly Chain[], limit: number): Promise<Purchase[]> {
    const due = [...this.purchases.values()]
      .filter((p) => p.status === 'signed' && chains.includes(p.chain))
      .sort((a, b) => (this.checked.get(a.id) ?? 0) - (this.checked.get(b.id) ?? 0))
      .slice(0, limit);
    this.checks += 1;
    for (const { id } of due) this.checked.set(id, this.checks);
    return Promise.resolve(due);
  }

  settle(id: string, outcome: PurchaseOutcome): Promise<void> {
    this.update(id, 'signed', { ...outcome, signature: null, resolvedAt: this.now() });
    return Promise.resolve();
  }

  promised(sender: SenderRef, except: readonly string[] = []): Promise<PromisedAmount[]> {
    const totals = new Map<string, bigint>();
    for (const p of this.purchases.values()) {
      const open = p.status === 'signed' || (p.status === 'queued' && p.validBefore !== null);
      if (!open || !isPaidBy(p, sender) || except.includes(p.id)) continue;
      totals.set(p.asset, (totals.get(p.asset) ?? 0n) + BigInt(p.amount));
    }
    return Promise.resolve([...totals].map(([asset, amount]) => ({ asset, amount })));
  }

  private update(id: string, from: Purchase['status'], patch: Partial<Purchase>): void {
    const purchase = this.purchases.get(id);
    if (purchase?.status === from) this.purchases.set(id, { ...purchase, ...patch });
  }
}

function isPaidBy(purchase: Purchase, sender: SenderRef): boolean {
  return purchase.chain === sender.chain && purchase.senderAddress === sender.address;
}
