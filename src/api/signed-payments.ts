import type { Payment } from '../domain/call.js';
import type { Chain } from '../domain/chain.js';
import { NATIVE_ASSETS } from '../domain/known-asset.js';
import { err, ok, type Result } from '../domain/result.js';
import type { Known } from '../effects/view.js';
import { readSignedList, signedListProblem, type SignedList } from './signed-list.js';

/** ADR-0070: the payments a company's own system asked for. The API reads it to know what to pay. */
export type SignedPaymentList = SignedList & {
  /** `asset` is `ETH` or `SOL`, or a token's address: a symbol is Dispatch's own name, so a signature over one proves nothing. */
  payments: Payment[];
};

const TYPE = 'dispatch-payments+jwt';

/** Reads a list, and checks its signature when the Sender's `keys` are known. The error says what is wrong with it. */
export function readSignedPayments(
  jws: string,
  keys?: readonly string[],
): Result<SignedPaymentList, string> {
  const signed = readSignedList(jws, TYPE, keys);
  if (!signed.ok) return signed;
  const { payments } = signed.value.claims;
  if (!Array.isArray(payments) || payments.length === 0) {
    return err('payments must be a non-empty array');
  }
  const read: Payment[] = [];
  for (const [index, payment] of (payments as unknown[]).entries()) {
    const { recipient, asset, amount } = (payment ?? {}) as Record<string, unknown>;
    if (typeof recipient !== 'string' || typeof asset !== 'string' || typeof amount !== 'string') {
      return err(`payments[${index}] needs recipient, asset and amount, all strings`);
    }
    if (!/^\d+$/.test(amount)) {
      return err(`payments[${index}].amount must be a whole number of base units`);
    }
    read.push({ recipient, asset, amount });
  }
  return ok({ ...signed.value.list, payments: read });
}

/** What stops this request from using `list`, if anything. `network` and `sender` are checked when known. */
export function signedPaymentsProblem(
  list: SignedPaymentList,
  request: Parameters<typeof signedListProblem>[1] & { idempotencyKey: string },
): string | undefined {
  if (list.id !== request.idempotencyKey) {
    return `its jti "${list.id}" must equal the Idempotency-Key, so one list is one Dispatch`;
  }
  return signedListProblem(list, request);
}

/** `payment` with its asset under the symbol the rest of the engine knows it by, or null for a token that cannot be paid. */
export function withAssetSymbol(
  chain: Chain,
  payment: Payment,
  assetAt: Known['assetAt'],
): Payment | null {
  if (payment.asset === NATIVE_ASSETS[chain].symbol) return payment;
  const asset = assetAt(chain, payment.asset);
  return asset?.enabled && asset.kind !== 'native' ? { ...payment, asset: asset.symbol } : null;
}
