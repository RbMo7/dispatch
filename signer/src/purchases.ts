import type { Address } from 'viem';

import type { PaymentRecord } from './payment-record.js';
import { checkPolicy, type Policy } from './policy.js';
import { purchaseDigest, purchaseToken, type Purchase } from './purchase.js';
import { readSellerList } from './seller-list.js';
import { CLOCK_TOLERANCE_SECONDS, checkListTime } from './signed-list.js';

/** The longest a seller may be given to take the money. */
export const MAX_VALIDITY_SECONDS = 60 * 60;

export type PurchaseDecision =
  | { ok: false; reason: string }
  | {
      ok: true;
      /** What to sign. */
      digest: Uint8Array;
      sellerListId: string;
      /** Writes the purchase down. A reason: another one took the room meanwhile, and the signature must not leave. */
      commit(): string | undefined;
    };

export type PurchasesDeps = {
  record: PaymentRecord;
  /** Seconds since 1970. */
  now?: () => number;
};

/**
 * ADR-0071: signs an x402 purchase only for a seller the company's own system
 * listed, within the caps it set. Needs no read of the chain: the nonce makes
 * each purchase land once, and the record keeps the totals.
 */
export class Purchases {
  private readonly record: PaymentRecord;
  private readonly now: () => number;

  constructor({ record, now }: PurchasesDeps) {
    this.record = record;
    this.now = now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** `from` is the address being signed for, and `keys` its policy's `allowSignedSellers`. */
  check(
    purchase: Purchase & { sellerList: string },
    from: Address,
    policy: Policy,
    keys: NonNullable<Policy['allowSignedSellers']>,
  ): PurchaseDecision {
    const refuse = (reason: string) => ({ ok: false as const, reason });
    const { network, asset, payTo, amount, validBefore } = purchase;
    const sender = from.toLowerCase() as Address;

    const token = purchaseToken(purchase);
    if (!token) {
      return refuse(
        `a purchase is signed only in USDC on Base and Base Sepolia, not in ${asset} on ${network}`,
      );
    }
    const allowed = checkPolicy(policy, {
      chainId: token.chainId,
      destinations: [asset],
      createsContract: false,
      native: 0n,
      tokens: new Map([[asset, amount]]),
      uncountedTokenMoves: [],
    });
    if (!allowed.ok) return allowed;

    const list = readSellerList(purchase.sellerList, [...keys.values()]);
    if (typeof list === 'string') return refuse(`the seller list is not valid: ${list}`);
    const inList = (reason: string) => refuse(`seller list ${list.id}: ${reason}`);
    if (list.network !== network) return inList(`it is for ${list.network}, not ${network}`);
    if (list.sender !== sender) {
      return inList(`it is for the sender ${list.sender}, not ${sender}`);
    }
    const seller = list.sellers.find((s) => s.payTo === payTo && s.asset === asset);
    if (!seller) return inList(`${payTo} is not a seller on it for ${asset}`);
    if (amount > seller.maxPerPayment) {
      return inList(`${amount} exceeds the seller's maxPerPayment ${seller.maxPerPayment}`);
    }

    const entry = {
      payer: `${network} ${sender}`,
      id: purchase.id,
      list,
      payTo,
      asset,
      amount,
      maxTotal: seller.maxTotal,
      validBefore,
    };
    const problem = this.record.purchaseProblem(entry);
    if (problem !== undefined) return inList(problem);

    const now = this.now();
    if (validBefore <= now) return refuse('validBefore has passed');
    if (validBefore > now + MAX_VALIDITY_SECONDS + CLOCK_TOLERANCE_SECONDS) {
      return refuse('validBefore is more than an hour ahead');
    }
    const age = checkListTime(list, now, this.record.notBefore, 'how much of it was already spent');
    if (age !== undefined) return inList(age);

    return {
      ok: true,
      digest: purchaseDigest(purchase, token, sender),
      sellerListId: list.id,
      commit: () => {
        const raced = this.record.commitPurchase(entry);
        return raced === undefined ? undefined : `seller list ${list.id}: ${raced}`;
      },
    };
  }
}
