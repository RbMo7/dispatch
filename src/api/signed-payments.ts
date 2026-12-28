import { createPublicKey, verify } from 'node:crypto';

import type { Payment } from '../domain/call.js';
import type { Chain } from '../domain/chain.js';
import { NATIVE_ASSETS } from '../domain/known-asset.js';
import { err, ok, type Result } from '../domain/result.js';
import type { Known } from '../effects/view.js';

/**
 * ADR-0070: the payments a company's own system asked for, signed with a key
 * Dispatch never holds: a compact JWS over Ed25519. The Signer decides whether
 * to pay from it, and repeats every check made here. The API only reads it to
 * know what to pay, and to answer a mistake with a 400 instead of a failed item.
 */
export type SignedPaymentList = {
  id: string;
  issuedAt: Date;
  expiresAt: Date;
  /** CAIP-2. */
  network: string;
  sender: string;
  /** `asset` is `ETH` or `SOL`, or a token's address: a symbol is Dispatch's own name, so a signature over one proves nothing. */
  payments: Payment[];
};

const TYPE = 'dispatch-payments+jwt';
/** The Signer allows a caller's clock to run this far ahead of its own. */
const CLOCK_TOLERANCE_MS = 5_000;
const MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

function parseJson(part: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function isSignedBy(key: string, signed: Buffer, signature: Buffer): boolean {
  try {
    const publicKey = createPublicKey({
      key: Buffer.from(key, 'base64'),
      format: 'der',
      type: 'spki',
    });
    return verify(null, signed, publicKey, signature);
  } catch {
    return false;
  }
}

/** Reads a list, and checks its signature when the Sender's `keys` are known. The error says what is wrong with it. */
export function readSignedPayments(
  jws: string,
  keys?: readonly string[],
): Result<SignedPaymentList, string> {
  const [header = '', payload = '', signature = '', ...rest] = jws.split('.');
  const head = parseJson(header);
  const claims = parseJson(payload);
  if (!head || !claims || signature === '' || rest.length > 0) {
    return err('it is not a compact JWS (header.payload.signature)');
  }
  if (head.alg !== 'EdDSA' || head.typ !== TYPE) {
    return err(`its header must have alg "EdDSA" and typ "${TYPE}"`);
  }
  const signed = Buffer.from(`${header}.${payload}`, 'ascii');
  const bytes = Buffer.from(signature, 'base64url');
  if (keys && !keys.some((key) => isSignedBy(key, signed, bytes))) {
    return err('it is not signed by a key the Signer accepts for this Sender');
  }

  const { jti, iat, exp, network, sender, payments } = claims;
  if (typeof jti !== 'string' || jti === '') return err('jti must be its id, a non-empty string');
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) {
    return err('iat and exp must be whole seconds since 1970');
  }
  if (typeof network !== 'string') return err('network must be a string, such as "eip155:8453"');
  if (typeof sender !== 'string') return err("sender must be the Sender's address");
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
  return ok({
    id: jti,
    issuedAt: new Date((iat as number) * 1000),
    expiresAt: new Date((exp as number) * 1000),
    network,
    sender,
    payments: read,
  });
}

/** What stops this request from using `list`, if anything. `network` and `sender` are checked when known. */
export function signedPaymentsProblem(
  list: SignedPaymentList,
  request: {
    chain: Chain;
    idempotencyKey: string;
    network: string | undefined;
    sender: string | null;
    now: Date;
  },
): string | undefined {
  const { chain, network, sender } = request;
  const now = request.now.getTime();
  const same = (a: string, b: string) =>
    chain === 'base' ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (list.id !== request.idempotencyKey) {
    return `its jti "${list.id}" must equal the Idempotency-Key, so one list is one Dispatch`;
  }
  if (network !== undefined && list.network !== network) {
    return `it is for the network ${list.network}, not ${network}`;
  }
  if (sender !== null && !same(list.sender, sender)) {
    return `it is for the sender ${list.sender}, not ${sender}`;
  }
  if (list.issuedAt.getTime() > now + CLOCK_TOLERANCE_MS) return 'its iat is in the future';
  if (list.expiresAt.getTime() <= now) return `it expired at ${list.expiresAt.toISOString()}`;
  if (list.expiresAt.getTime() - list.issuedAt.getTime() > MAX_LIFETIME_MS) {
    return 'it is valid for longer than 30 days';
  }
  return undefined;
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
