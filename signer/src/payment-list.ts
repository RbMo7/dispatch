import { createHash, type KeyObject } from 'node:crypto';

import type { Curve } from './backends/key-backend.js';
import {
  isRecord,
  parseAddress,
  parseBaseUnits,
  readSignedList,
  type SignedList,
} from './signed-list.js';

/**
 * ADR-0070: the payments a company's own system asked for. Its id is the
 * Dispatch's Idempotency Key, and a payment is paid once per id.
 */
export type PaymentList = SignedList & {
  payments: ListedPayment[];
  /** Of `payments` alone, so the same id can never be used again for other payments. */
  digest: string;
};

export type ListedPayment = {
  /** Lowercase on EVM. On Solana the wallet, never a token account. */
  recipient: string;
  /** Token contract (lowercase) or mint; absent for the native coin. */
  token?: string;
  amount: bigint;
};

export const PAYMENT_LIST_TYPE = 'dispatch-payments+jwt';

/** What a list calls the native coin, as the API does. */
const NATIVE_ASSET: Record<Curve, string> = { secp256k1: 'ETH', ed25519: 'SOL' };

function parsePayment(curve: Curve, value: unknown, index: number): ListedPayment | string {
  const at = `payments[${index}]`;
  if (!isRecord(value)) return `${at} is not an object`;
  const recipient = parseAddress(curve, value.recipient);
  if (recipient === undefined) return `${at}.recipient is not an address`;
  const amount = parseBaseUnits(value.amount);
  if (amount === undefined) {
    return `${at}.amount is not a whole number of base units, as a string`;
  }
  if (value.asset === NATIVE_ASSET[curve]) return { recipient, amount };
  const token = parseAddress(curve, value.asset);
  if (token === undefined) {
    return `${at}.asset is neither ${NATIVE_ASSET[curve]} nor a token address`;
  }
  return { recipient, token, amount };
}

/** Checks a list's signature against `keys` and reads it. Returns the problem as a message. */
export function readPaymentList(
  curve: Curve,
  jws: string,
  keys: readonly KeyObject[],
): PaymentList | string {
  const read = readSignedList(curve, jws, {
    type: PAYMENT_LIST_TYPE,
    rule: 'requireSignedPayments',
    keys,
  });
  if (typeof read === 'string') return read;
  const { payments } = read.claims;
  if (!Array.isArray(payments) || payments.length === 0) return 'it lists no payments';

  const listed: ListedPayment[] = [];
  for (const [index, value] of payments.entries()) {
    const payment = parsePayment(curve, value, index);
    if (typeof payment === 'string') return payment;
    listed.push(payment);
  }
  return {
    ...read.list,
    payments: listed,
    digest: createHash('sha256')
      .update(listed.map((p) => `${p.recipient} ${p.token ?? ''} ${p.amount}`).join('\n'))
      .digest('hex'),
  };
}
