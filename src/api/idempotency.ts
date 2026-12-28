import { isDeepStrictEqual } from 'node:util';

import type { BulkCallRequest } from '../chain-handler/chain-handler.js';
import type { Chain } from '../domain/chain.js';
import type { Dispatch } from '../domain/dispatch.js';
import type { Purchase } from '../domain/purchase.js';
import { readSignedPayments } from './signed-payments.js';

/** What a Managed Dispatch request says about the payments themselves. */
export type ManagedRequest = {
  chain: Chain;
  sender?: string;
  retryPolicy?: boolean;
  items?: Record<string, unknown>[];
  signedPayments?: string;
  bulkCall?: BulkCallRequest;
};

/**
 * ADR-0021: whether `request` asks for what `stored` already does, so its
 * Idempotency Key marks a repeat and not a second use of the key. A setting
 * the request leaves out is not compared: its default may have changed since,
 * and answering with the stored Dispatch never pays twice.
 */
export function isRepeatOf(
  stored: Dispatch,
  request: ManagedRequest,
  senderName: (chain: Chain, address: string) => string | null,
): boolean {
  const { chain, sender, retryPolicy, signedPayments, bulkCall } = request;
  if (chain !== stored.chain) return false;
  if (retryPolicy !== undefined && retryPolicy !== stored.retryPolicy) return false;
  if (
    sender !== undefined &&
    stored.senderAddress !== null &&
    senderName(chain, stored.senderAddress) !== sender
  ) {
    return false;
  }
  if (!sameBulkCall(stored.bulkCall, bulkCall)) return false;
  if (signedPayments !== undefined || stored.signedPayments !== null) {
    return sameSignedList(signedPayments, stored.signedPayments);
  }
  const items = request.items ?? [];
  return (
    items.length === stored.items.length &&
    stored.items.every(({ call, payment }, index) => {
      const { type, ...rest } = items[index]!;
      if (payment === null) return type === 'call' && isDeepStrictEqual(rest, call);
      const { recipient, asset, amount } = rest;
      return type === 'payment' && isDeepStrictEqual({ recipient, asset, amount }, payment);
    })
  );
}

/**
 * A caller that signs on every attempt sends the same payments with a new
 * `iat`, so the times are not compared. Told that its key was used for
 * something else, it could sign the same payments under a new id.
 */
function sameSignedList(requested: string | undefined, stored: string | null): boolean {
  if (requested === stored) return true;
  if (requested === undefined || stored === null) return false;
  const [a, b] = [readSignedPayments(requested), readSignedPayments(stored)];
  if (!a.ok || !b.ok) return false;
  const what = ({ network, sender, payments }: typeof a.value) => ({ network, sender, payments });
  return isDeepStrictEqual(what(a.value), what(b.value));
}

/** The stored one has its aggregator checksummed and its defaults filled in. */
function sameBulkCall(
  stored: Dispatch['bulkCall'],
  requested: BulkCallRequest | undefined,
): boolean {
  if (stored === null || requested === undefined) return stored === null && requested === undefined;
  const { aggregator, maxBatchSize, allowFailure } = requested;
  return (
    aggregator.toLowerCase() === stored.aggregator.toLowerCase() &&
    (maxBatchSize ?? stored.maxBatchSize) === stored.maxBatchSize &&
    (allowFailure ?? stored.allowFailure) === stored.allowFailure
  );
}

/** What a purchase request says about who is paid, how much, and what for. */
export type PurchaseRequest = {
  chain: Chain;
  sender?: string;
  paymentRequirements: { network: string; amount: string; asset: string; payTo: string };
  resource?: string;
};

/**
 * The same rule for a purchase (ADR-0071). The seller list and the seller's
 * time limit are not compared: a caller may renew the one between two attempts
 * and the seller may restate the other, and it is the same payment.
 */
export function isRepeatPurchase(
  stored: Purchase,
  request: PurchaseRequest,
  senderName: (chain: Chain, address: string) => string | null,
): boolean {
  const { chain, sender, paymentRequirements: price, resource } = request;
  return (
    chain === stored.chain &&
    (sender === undefined || senderName(chain, stored.senderAddress) === sender) &&
    (resource === undefined || resource === stored.resource) &&
    price.network === stored.network &&
    price.asset.toLowerCase() === stored.asset.toLowerCase() &&
    price.payTo.toLowerCase() === stored.payTo.toLowerCase() &&
    price.amount.replace(/^0+(?=\d)/, '') === stored.amount
  );
}

/** The `409` for a key that already stands for something else. `created` names what. */
export function keyReused(key: string, created: string) {
  return {
    code: 'IDEMPOTENCY_KEY_REUSED',
    message: `the Idempotency-Key "${key}" already created ${created} from a different request, so nothing new was created. If this is a new payment, send it with a new key`,
  };
}
