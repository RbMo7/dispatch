import type { Chain } from '../domain/chain.js';
import type { DispatchError } from '../domain/errors.js';
import type { Purchase, PurchaseOutcome, PurchaseStatus } from '../domain/purchase.js';
import type { SenderRef } from '../domain/sender.js';

export type NewPurchase = Pick<
  Purchase,
  | 'id'
  | 'chain'
  | 'senderAddress'
  | 'network'
  | 'asset'
  | 'payTo'
  | 'amount'
  | 'maxTimeoutSeconds'
  | 'sellerList'
  | 'resource'
>;

/** Where a page of purchases ends, newest first: as `DispatchCursor`, with a purchase's own id. */
export type PurchaseCursor = { createdAt: string; id: string };

export type PurchaseListQuery = {
  after: PurchaseCursor | null;
  limit: number;
  status?: PurchaseStatus;
  /** Only purchases one of these pays for. */
  senders?: readonly SenderRef[];
};

export type ListedPurchase = { purchase: Purchase; cursor: PurchaseCursor };

/** What a Sender has promised in one token, by its contract. */
export type PromisedAmount = { asset: string; amount: bigint };

/**
 * ADR-0071: x402 purchases, reached as `DispatchStore.purchases`. Each step
 * forward is conditional on the status before it, so a late write never
 * reopens a purchase that is final.
 */
export interface PurchaseStore {
  /** Idempotent create (ADR-0021): an id already used returns its purchase as it is, whatever `input` says. */
  create(input: NewPurchase): Promise<Purchase>;
  get(id: string): Promise<Purchase | null>;
  list(query: PurchaseListQuery): Promise<ListedPurchase[]>;

  /** Up to `limit` of `sender`'s `queued` purchases, oldest first. */
  listQueued(sender: SenderRef, limit: number): Promise<Purchase[]>;
  /**
   * Written before the Signer is asked, so a crash after its answer leaves
   * nothing signed that `promised` does not count. Asking again overwrites it:
   * an answer that was never written down was never given to anyone.
   */
  markAsked(asked: readonly { id: string; validBefore: Date; atBlock: string }[]): Promise<void>;
  /** The last try did not get it signed, but another may: it stays `queued`. */
  recordAttempt(id: string, error: DispatchError): Promise<void>;
  markSigned(id: string, signature: string): Promise<void>;
  markFailed(id: string, error: DispatchError): Promise<void>;

  /** Up to `limit` `signed` purchases on `chains`, least recently checked first, stamping each as checked. */
  listSigned(chains: readonly Chain[], limit: number): Promise<Purchase[]>;
  /** Ends a `signed` purchase and drops its signature. */
  settle(id: string, outcome: PurchaseOutcome): Promise<void>;

  /**
   * What `sender`'s balance still has to cover: its `signed` purchases, and any
   * the Signer has been asked for. `except` leaves out these ids.
   */
  promised(sender: SenderRef, except?: readonly string[]): Promise<PromisedAmount[]>;
}
