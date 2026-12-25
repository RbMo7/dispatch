import { createPublicKey, verify, type KeyObject } from 'node:crypto';

import bs58 from 'bs58';
import { isAddress } from 'viem';

import type { Curve } from './backends/key-backend.js';

/**
 * What a payment list (ADR-0070) and a seller list (ADR-0071) share: a compact
 * JWS (`header.payload.signature`) over Ed25519, signed by the company's own
 * system with a key Dispatch never holds, so any JWT library can make one.
 */
export type SignedList = {
  /** The caller's own id for the list. */
  id: string;
  issuedAt: number;
  expiresAt: number;
  /** CAIP-2: `eip155:8453`, or `solana:` and the first 32 characters of the genesis hash. */
  network: string;
  /** What pays: the plain key, the Safe or the Squads vault. Lowercase on EVM. */
  sender: string;
};

/** The longest a list may be valid. It bounds how long the Signer must remember what it signed. */
export const MAX_LIFETIME_SECONDS = 30 * 24 * 60 * 60;

/** How far ahead of the Signer's clock another machine's may run. */
export const CLOCK_TOLERANCE_SECONDS = 5;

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

export function isRecord(value: unknown): value is Record<string, unknown> {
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

export function parseAddress(curve: Curve, value: unknown): string | undefined {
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

/** A whole number of base units. JSON numbers can't hold wei, so it is a decimal string. */
export function parseBaseUnits(value: unknown): bigint | undefined {
  return typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : undefined;
}

export type ListKind = {
  /** The JWS `typ`: a signature made for anything else can never pass as this kind of list (RFC 8725, 3.11). */
  type: string;
  /** The policy rule that names `keys`, for the message. */
  rule: string;
  keys: readonly KeyObject[];
};

/**
 * Checks a list's signature and reads what every list has, leaving the rest of
 * its claims to the caller. Returns the problem as a message. Says nothing
 * about time: `checkListTime` does.
 */
export function readSignedList(
  curve: Curve,
  jws: string,
  { type, rule, keys }: ListKind,
): { list: SignedList; claims: Record<string, unknown> } | string {
  const [header, payload, signature, ...rest] = jws.split('.');
  if (!header || !payload || !signature || rest.length > 0) {
    return 'it is not a compact JWS (header.payload.signature)';
  }
  const head = parseJson(header);
  if (head?.alg !== 'EdDSA') return 'its header does not name the algorithm EdDSA';
  if (head.typ !== type) return `its header's typ is not ${type}`;

  const signed = Buffer.from(`${header}.${payload}`, 'ascii');
  const bytes = Buffer.from(signature, 'base64url');
  if (!keys.some((key) => verify(null, signed, key, bytes))) {
    return `it is not signed by a key in ${rule}`;
  }

  const claims = parseJson(payload);
  if (!claims) return 'its payload is not a JSON object';
  const { jti, iat, exp, network, sender } = claims;
  if (typeof jti !== 'string' || jti === '') return 'its jti (the id) is missing';
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) {
    return 'its iat and exp must both be whole seconds since 1970';
  }
  if (typeof network !== 'string') return 'its network is missing';
  const payer = parseAddress(curve, sender);
  if (payer === undefined) return 'its sender is not an address';
  return {
    list: {
      id: jti,
      issuedAt: iat as number,
      expiresAt: exp as number,
      network,
      sender: payer,
    },
    claims,
  };
}

/**
 * Whether a list may be used now. `notBefore` is when the Signer's record
 * began: it cannot vouch for an older list, and `unknown` says what about it.
 */
export function checkListTime(
  list: Pick<SignedList, 'issuedAt' | 'expiresAt'>,
  now: number,
  notBefore: number,
  unknown = 'whether it was already paid',
): string | undefined {
  if (list.issuedAt > now + CLOCK_TOLERANCE_SECONDS) {
    return "it was issued in the future, by the Signer's clock";
  }
  if (list.expiresAt <= now) return `it expired at ${iso(list.expiresAt)}`;
  if (list.expiresAt - list.issuedAt > MAX_LIFETIME_SECONDS) {
    return 'it is valid for longer than 30 days';
  }
  if (list.issuedAt < notBefore) {
    return `it was issued before the Signer's record began at ${iso(notBefore)}, so ${unknown} is unknown; sign it again under a new id once you have checked`;
  }
  return undefined;
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}
