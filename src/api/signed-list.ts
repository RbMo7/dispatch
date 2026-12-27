import { createPublicKey, verify } from 'node:crypto';

import type { Chain } from '../domain/chain.js';
import { err, ok, type Result } from '../domain/result.js';

/**
 * What a signed payment list (ADR-0070) and a signed seller list (ADR-0071)
 * share: a compact JWS over Ed25519, signed by the company's own system with a
 * key Dispatch never holds. The Signer decides, and repeats every check made
 * here. The API only reads a list to answer a mistake with a 400 instead of a
 * failure later.
 */
export type SignedList = {
  id: string;
  issuedAt: Date;
  expiresAt: Date;
  /** CAIP-2. */
  network: string;
  sender: string;
};

/** The Signer allows a caller's clock to run this far ahead of its own. */
const CLOCK_TOLERANCE_MS = 5_000;
const MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

const COMPACT_JWS = /^([\w-]+)\.([\w-]+)\.([\w-]+)$/;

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

/** Reads what every list has, and checks its signature when the Sender's `keys` are known. The error says what is wrong with it. */
export function readSignedList(
  jws: string,
  type: string,
  keys?: readonly string[],
): Result<{ list: SignedList; claims: Record<string, unknown> }, string> {
  const [, header = '', payload = '', signature = ''] = COMPACT_JWS.exec(jws) ?? [];
  const head = parseJson(header);
  const claims = parseJson(payload);
  if (!head || !claims) return err('it is not a compact JWS (header.payload.signature)');
  if (head.alg !== 'EdDSA' || head.typ !== type) {
    return err(`its header must have alg "EdDSA" and typ "${type}"`);
  }
  const signed = Buffer.from(`${header}.${payload}`, 'ascii');
  const bytes = Buffer.from(signature, 'base64url');
  if (keys && !keys.some((key) => isSignedBy(key, signed, bytes))) {
    return err('it is not signed by a key the Signer accepts for this Sender');
  }

  const { jti, iat, exp, network, sender } = claims;
  if (typeof jti !== 'string' || jti === '') return err('jti must be its id, a non-empty string');
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) {
    return err('iat and exp must be whole seconds since 1970');
  }
  if (typeof network !== 'string') return err('network must be a string, such as "eip155:8453"');
  if (typeof sender !== 'string') return err("sender must be the Sender's address");
  return ok({
    list: {
      id: jti,
      issuedAt: new Date((iat as number) * 1000),
      expiresAt: new Date((exp as number) * 1000),
      network,
      sender,
    },
    claims,
  });
}

/** What stops this request from using `list`, if anything. `network` and `sender` are checked when known. */
export function signedListProblem(
  list: SignedList,
  request: { chain: Chain; network: string | undefined; sender: string | null; now: Date },
): string | undefined {
  const { chain, network, sender } = request;
  const now = request.now.getTime();
  const same = (a: string, b: string) =>
    chain === 'base' ? a.toLowerCase() === b.toLowerCase() : a === b;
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
