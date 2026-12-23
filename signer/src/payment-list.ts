import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';

import bs58 from 'bs58';
import { isAddress } from 'viem';

import type { Curve } from './backends/key-backend.js';

/**
 * ADR-0070: the payments a company's own system asked for, signed with a key
 * Dispatch never holds. A compact JWS (`header.payload.signature`) over
 * Ed25519, so any JWT library can make one.
 */
export type PaymentList = {
  /** The caller's own id for the list: the Dispatch's Idempotency Key. A payment is paid once per id. */
  id: string;
  issuedAt: number;
  expiresAt: number;
  /** CAIP-2: `eip155:8453`, or `solana:` and the first 32 characters of the genesis hash. */
  network: string;
  /** What pays: the plain key, the Safe or the Squads vault. Lowercase on EVM. */
  sender: string;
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

/** The JWS `typ`: a signature made for anything else can never pass as a payment list (RFC 8725, 3.11). */
export const PAYMENT_LIST_TYPE = 'dispatch-payments+jwt';

/** The longest a list may be valid. It bounds how long the Signer must remember what it signed. */
export const MAX_LIFETIME_SECONDS = 30 * 24 * 60 * 60;

/** How far ahead of the Signer's clock a list may be issued. */
export const CLOCK_TOLERANCE_SECONDS = 5;

/** What a list calls the native coin, as the API does. */
const NATIVE_ASSET: Record<Curve, string> = { secp256k1: 'ETH', ed25519: 'SOL' };

/**
 * Reads a public key as `openssl pkey -pubout` prints it, without the BEGIN
 * and END lines: the base64 of an Ed25519 SubjectPublicKeyInfo.
 */
export function parseListKey(value: unknown): KeyObject | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(value)) return undefined;
  try {
    const key = createPublicKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? key : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(part: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function parseAddress(curve: Curve, value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (curve === 'secp256k1') {
    return isAddress(value, { strict: false }) ? value.toLowerCase() : undefined;
  }
  try {
    return bs58.decode(value).length === 32 ? value : undefined;
  } catch {
    return undefined;
  }
}

function parsePayment(curve: Curve, value: unknown, index: number): ListedPayment | string {
  const at = `payments[${index}]`;
  if (!isRecord(value)) return `${at} is not an object`;
  const recipient = parseAddress(curve, value.recipient);
  if (recipient === undefined) return `${at}.recipient is not an address`;
  if (typeof value.amount !== 'string' || !/^\d+$/.test(value.amount)) {
    return `${at}.amount is not a whole number of base units, as a string`;
  }
  const amount = BigInt(value.amount);
  if (value.asset === NATIVE_ASSET[curve]) return { recipient, amount };
  const token = parseAddress(curve, value.asset);
  if (token === undefined) {
    return `${at}.asset is neither ${NATIVE_ASSET[curve]} nor a token address`;
  }
  return { recipient, token, amount };
}

/**
 * Checks a list's signature against `keys` and reads it. Returns the problem
 * as a message. Says nothing about time: `checkListTime` does.
 */
export function readPaymentList(
  curve: Curve,
  jws: string,
  keys: readonly KeyObject[],
): PaymentList | string {
  const [header, payload, signature, ...rest] = jws.split('.');
  if (!header || !payload || !signature || rest.length > 0) {
    return 'it is not a compact JWS (header.payload.signature)';
  }
  const head = parseJson(header);
  if (head?.alg !== 'EdDSA') return 'its header does not name the algorithm EdDSA';
  if (head.typ !== PAYMENT_LIST_TYPE) return `its header's typ is not ${PAYMENT_LIST_TYPE}`;

  const signed = Buffer.from(`${header}.${payload}`, 'ascii');
  const bytes = Buffer.from(signature, 'base64url');
  if (!keys.some((key) => verify(null, signed, key, bytes))) {
    return 'it is not signed by a key in requireSignedPayments';
  }

  const claims = parseJson(payload);
  if (!claims) return 'its payload is not a JSON object';
  const { jti, iat, exp, network, sender, payments } = claims;
  if (typeof jti !== 'string' || jti === '') return 'its jti (the id) is missing';
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) {
    return 'its iat and exp must both be whole seconds since 1970';
  }
  if (typeof network !== 'string') return 'its network is missing';
  const payer = parseAddress(curve, sender);
  if (payer === undefined) return 'its sender is not an address';
  if (!Array.isArray(payments) || payments.length === 0) return 'it lists no payments';

  const listed: ListedPayment[] = [];
  for (const [index, value] of payments.entries()) {
    const payment = parsePayment(curve, value, index);
    if (typeof payment === 'string') return payment;
    listed.push(payment);
  }
  return {
    id: jti,
    issuedAt: iat as number,
    expiresAt: exp as number,
    network,
    sender: payer,
    payments: listed,
    digest: createHash('sha256')
      .update(listed.map((p) => `${p.recipient} ${p.token ?? ''} ${p.amount}`).join('\n'))
      .digest('hex'),
  };
}

/** Whether a list may be used now. `notBefore` is when the Signer's record began: it cannot vouch for an older list. */
export function checkListTime(
  list: Pick<PaymentList, 'issuedAt' | 'expiresAt'>,
  now: number,
  notBefore: number,
): string | undefined {
  if (list.issuedAt > now + CLOCK_TOLERANCE_SECONDS) {
    return "it was issued in the future, by the Signer's clock";
  }
  if (list.expiresAt <= now) return `it expired at ${iso(list.expiresAt)}`;
  if (list.expiresAt - list.issuedAt > MAX_LIFETIME_SECONDS) {
    return 'it is valid for longer than 30 days';
  }
  if (list.issuedAt < notBefore) {
    return `it was issued before the Signer's record began at ${iso(notBefore)}, so whether it was already paid is unknown; sign it again under a new id once you have checked`;
  }
  return undefined;
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}
