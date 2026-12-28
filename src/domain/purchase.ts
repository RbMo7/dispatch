import type { Chain } from './chain.js';
import type { DispatchError } from './errors.js';
import type { SenderAddress } from './sender.js';

export const PURCHASE_STATUSES = ['queued', 'signed', 'settled', 'expired', 'failed'] as const;

/**
 * ADR-0071. `queued`: stored, not signed yet. `signed`: the seller can take the
 * money until `validBefore`. The rest are final: `settled`, the seller took it;
 * `expired`, it did not and no longer can; `failed`, it was never signed.
 */
export type PurchaseStatus = (typeof PURCHASE_STATUSES)[number];

/**
 * One x402 payment. The Signer signs it, the seller's facilitator sends it, and
 * the engine only tracks it: never a Dispatch, since the engine sends nothing.
 */
export type Purchase = {
  /** The caller's Idempotency-Key. The payment's nonce on the chain is made from it, so it is paid at most once. */
  id: string;
  chain: Chain;
  senderAddress: SenderAddress;
  status: PurchaseStatus;
  /** CAIP-2, as the seller named it. */
  network: string;
  /** The token's contract. Checksummed, as `payTo` is. */
  asset: string;
  payTo: string;
  /** Base units. */
  amount: string;
  maxTimeoutSeconds: number;
  /** The Signed Seller List, as submitted. */
  sellerList: string;
  /** What is being bought, for people. It only tells a repeated request from another purchase. */
  resource: string | null;
  /** From then on the seller can no longer take it. Null until the Signer is asked. */
  validBefore: Date | null;
  /** Whoever holds it can claim what was bought, so it is dropped once the purchase is final. */
  signature: string | null;
  /** The chain's block when the Signer was asked: the seller cannot have taken it any earlier. */
  askedAtBlock: string | null;
  /** The seller's transaction. Null until it is settled, and after that if it could not be found. */
  transactionHash: string | null;
  /** Why it failed; while `queued`, what stopped the last try. */
  error: DispatchError | null;
  createdAt: Date;
  signedAt: Date | null;
  /** When the engine learned the final status. */
  resolvedAt: Date | null;
};

/** How a `signed` purchase ended. */
export type PurchaseOutcome =
  { status: 'settled'; transactionHash: string | null } | { status: 'expired' };

/** How long a purchase may wait to be signed. A worker back from an outage must not spend a list's caps for callers that gave up. */
export const PURCHASE_QUEUE_MS = 60_000;
