import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';

import bs58 from 'bs58';
import { keccak256, parseTransaction, serializeTransaction, toHex } from 'viem';

import { CURVES, type Curve, type KeyBackend } from './backends/key-backend.js';
import { lookupKey, type AddressEntry } from './config.js';
import { evaluatePolicy, evaluateSafeTransactionPolicy } from './policy.js';
import { parseSafeTransaction, safeSignature, safeTransactionDigest } from './safe-transaction.js';
import type { SignedPayments, SignedPaymentsDecision } from './signed-payments.js';

/** A configured address with the backend holding its key. */
export type KeyringEntry = { entry: AddressEntry; backend: KeyBackend };

/** Keyed by `lookupKey`. */
export type Keyring = ReadonlyMap<string, KeyringEntry>;

/**
 * `refused` is a policy refusal (403); `not-yet` a payment that may be asked
 * for again later, and `already-sent` one the chain already has (both 409,
 * ADR-0070); `rejected` a request the Signer would never
 * sign (400, 401, 404); `failed` the Signer's own failure; `read` a policy
 * read (ADR-0055) that was answered, with no signature made.
 */
export type AuditDecision =
  'signed' | 'read' | 'refused' | 'not-yet' | 'already-sent' | 'rejected' | 'failed';

export type AuditRecord = {
  time: string;
  address?: string | undefined;
  chain?: string | undefined;
  /** The id the chain will know the signed transaction by: its EVM hash, or its Solana signature. */
  transactionId?: string | undefined;
  /** Present only on a Safe transaction request (ADR-0052), with the Safe and the nonce the request named. */
  kind?: 'safeTransaction' | 'policy-read' | undefined;
  safe?: string | undefined;
  safeNonce?: string | undefined;
  /** ADR-0070: the payment lists it paid from, and which payments of each. */
  paymentLists?: { id: string; items: number[] }[] | undefined;
  decision: AuditDecision;
  status: number;
  reason?: string | undefined;
};

function decisionFor({ status, kind, body }: Outcome): AuditDecision {
  if (status === 200) return kind === 'policy-read' ? 'read' : 'signed';
  if (status === 403) return 'refused';
  if (status === 409) return body.transactionId === undefined ? 'not-yet' : 'already-sent';
  return status < 500 ? 'rejected' : 'failed';
}

/** What a request came to, before it is answered and audited. */
type Outcome = {
  status: number;
  body: Record<string, unknown>;
  address?: string;
  chain?: string;
  transactionId?: string;
  kind?: 'safeTransaction' | 'policy-read';
  safe?: string;
  safeNonce?: string;
  paymentLists?: { id: string; items: number[] }[];
};

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isCurve(value: unknown): value is Curve {
  return CURVES.includes(value as Curve);
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/**
 * The EVM transaction hash once `signature` (r || s || recovery) is applied.
 * A backend may answer with a high s, which no node accepts (EIP-2); the
 * engine sends its low twin, so that one is hashed. The payment record looks
 * the transaction up by this hash (ADR-0070), so it must be the one that lands.
 */
function evmTransactionHash(
  transaction: ReturnType<typeof parseTransaction>,
  signature: Uint8Array,
): string {
  const s = BigInt(toHex(signature.subarray(32, 64)));
  const yParity = signature[64] ?? 0;
  const high = s > SECP256K1_N / 2n;
  return keccak256(
    serializeTransaction(transaction, {
      r: toHex(signature.subarray(0, 32)),
      s: toHex(high ? SECP256K1_N - s : s, { size: 32 }),
      yParity: high ? 1 - yParity : yParity,
    }),
  );
}

async function handleSign(
  req: IncomingMessage,
  keyring: Keyring,
  signedPayments: SignedPayments | undefined,
): Promise<Outcome> {
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return { status: 400, body: { error: 'invalid JSON body' } };
  }
  if (typeof body !== 'object' || body === null) {
    return { status: 400, body: { error: 'the body must be a JSON object' } };
  }

  const { kind, chain, curve, address, unsignedTransaction, paymentLists } = body as Record<
    string,
    unknown
  >;
  const known = {
    ...(typeof address === 'string' ? { address } : {}),
    ...(typeof chain === 'string' ? { chain } : {}),
  };
  const reject = (status: number, error: string): Outcome => ({
    status,
    body: { error },
    ...known,
  });

  if (kind === 'safeTransaction')
    return handleSafeTransaction(body as Record<string, unknown>, keyring);
  if (kind !== undefined) return reject(400, `unsupported kind: ${JSON.stringify(kind)}`);

  if (!isCurve(curve)) return reject(400, `unsupported curve: ${String(curve)}`);
  if (typeof unsignedTransaction !== 'string')
    return reject(400, 'unsignedTransaction is required');
  if (typeof address !== 'string') return reject(400, 'address is required');

  const key = keyring.get(lookupKey(curve, address));
  if (!key || key.entry.curve !== curve) {
    return reject(404, `no key for address ${address} on curve ${curve}`);
  }

  const unsigned = Buffer.from(unsignedTransaction, 'base64');
  if (key.entry.policy) {
    const decision = evaluatePolicy(key.entry.policy, curve, unsigned, key.entry.address);
    if (!decision.ok) {
      return { status: 403, body: { error: 'policy refused', reason: decision.reason }, ...known };
    }
  }
  const keys = key.entry.policy?.requireSignedPayments;
  let payment: SignedPaymentsDecision = { kind: 'not-a-payment' };
  if (keys) {
    if (!signedPayments) return reject(500, 'requireSignedPayments is set but nothing checks it');
    payment = await signedPayments.check({
      curve,
      unsigned,
      signer: curve === 'secp256k1' ? key.entry.address.toLowerCase() : key.entry.address,
      keys: [...keys.values()],
      multisigKey:
        key.entry.policy?.allowedSafe !== undefined ||
        key.entry.policy?.allowedMultisig !== undefined,
      paymentLists,
    });
    if (payment.kind === 'refused') {
      return { status: 403, body: { error: 'policy refused', reason: payment.reason }, ...known };
    }
    if (payment.kind === 'not-yet') return notYet(payment.reason, known);
    if (payment.kind === 'already-sent') {
      const { reason, transactionId } = payment;
      return { status: 409, body: { error: 'already sent', reason, transactionId }, ...known };
    }
  }
  // Parsed before signing, so a signed EVM transaction always has a hash to audit.
  let evmTransaction: ReturnType<typeof parseTransaction> | undefined;
  if (curve === 'secp256k1') {
    try {
      evmTransaction = parseTransaction(toHex(unsigned));
    } catch (cause) {
      return reject(400, `unsignedTransaction is not an EVM transaction: ${errorMessage(cause)}`);
    }
  }

  let signature: Uint8Array;
  try {
    const payload = curve === 'secp256k1' ? keccak256(unsigned, 'bytes') : unsigned;
    signature = await key.backend.sign(curve, key.entry.keyRef, payload);
  } catch (cause) {
    return reject(500, `signing failed: ${errorMessage(cause)}`);
  }

  const transactionId = evmTransaction
    ? evmTransactionHash(evmTransaction, signature)
    : bs58.encode(signature);
  const signed: Outcome = {
    status: 200,
    body: { signature: Buffer.from(signature).toString('base64') },
    ...known,
    transactionId,
  };
  if (payment.kind !== 'allowed') return signed;
  // Written down before it leaves: a signature the record does not know could be paid twice.
  if (!payment.commit(transactionId)) {
    return notYet('another transaction for the same payment was signed meanwhile', known);
  }
  return { ...signed, paymentLists: payment.lists };
}

/** ADR-0070: nothing was signed, and asking again later may succeed. */
function notYet(reason: string, known: Partial<Outcome>): Outcome {
  return { ...known, status: 409, body: { error: 'not yet', reason } };
}

const POLICY_ROUTE = /^\/keys\/([^/]+)\/policy$/;

/**
 * ADR-0055: what a key is pinned to, and nothing else. The engine reads it
 * at startup to check its Multisig Sender's key is pinned to the right
 * multisig or Safe; no other part of the policy, and nothing about the key,
 * ever leaves the Signer through here.
 */
function handlePolicyRead(rawAddress: string, keyring: Keyring): Outcome {
  let address: string;
  try {
    address = decodeURIComponent(rawAddress);
  } catch {
    return {
      status: 400,
      body: { error: 'the address is not valid URL encoding' },
      kind: 'policy-read',
    };
  }
  const known = { kind: 'policy-read' as const, address };
  // An EVM and a Solana address can't be the same string, so the address alone names the key.
  const key = CURVES.map((curve) => keyring.get(lookupKey(curve, address))).find(
    (found) => found !== undefined,
  );
  if (!key) {
    return {
      status: 404,
      body: { error: `no key for address ${address} on curve ${CURVES.join(' or ')}` },
      ...known,
    };
  }
  const { policy } = key.entry;
  return {
    status: 200,
    body: {
      address: key.entry.address,
      curve: key.entry.curve,
      ...(policy?.chainIds ? { chainIds: [...policy.chainIds].sort((a, b) => a - b) } : {}),
      ...(policy?.allowedSafe ? { allowedSafe: policy.allowedSafe } : {}),
      ...(policy?.allowedMultisig ? { allowedMultisig: policy.allowedMultisig } : {}),
      ...(policy?.allowSpendingLimit ? { allowSpendingLimit: true } : {}),
      ...(policy?.allowedRecipients
        ? { allowedRecipients: [...policy.allowedRecipients].sort() }
        : {}),
      ...(policy?.maxFeePerTransaction === undefined
        ? {}
        : { maxFeePerTransaction: policy.maxFeePerTransaction.toString() }),
      ...(policy?.requireSignedPayments
        ? { requireSignedPayments: [...policy.requireSignedPayments.keys()].sort() }
        : {}),
    },
    ...known,
  };
}

/**
 * ADR-0052: a Safe transaction, signed as the EIP-712 digest the Safe
 * contract checks. The Signer hashes the fields itself rather than being
 * handed a digest, so it never signs a hash it can't read.
 */
async function handleSafeTransaction(
  body: Record<string, unknown>,
  keyring: Keyring,
): Promise<Outcome> {
  const { chain, curve, address, safeTransaction } = body;
  const parsed = parseSafeTransaction(safeTransaction);
  const known = {
    kind: 'safeTransaction' as const,
    ...(typeof address === 'string' ? { address } : {}),
    ...(typeof chain === 'string' ? { chain } : {}),
    ...(typeof parsed === 'object'
      ? { safe: parsed.safe, safeNonce: parsed.nonce.toString() }
      : {}),
  };
  const reject = (status: number, error: string): Outcome => ({
    status,
    body: { error },
    ...known,
  });

  if (curve !== 'secp256k1') {
    return reject(400, `a Safe transaction is signed on secp256k1, not ${String(curve)}`);
  }
  if (typeof address !== 'string') return reject(400, 'address is required');
  if (typeof parsed === 'string') return reject(400, parsed);

  const key = keyring.get(lookupKey(curve, address));
  if (!key || key.entry.curve !== curve) {
    return reject(404, `no key for address ${address} on curve ${curve}`);
  }
  if (key.entry.policy) {
    const decision = evaluateSafeTransactionPolicy(key.entry.policy, parsed);
    if (!decision.ok) {
      return { status: 403, body: { error: 'policy refused', reason: decision.reason }, ...known };
    }
  }

  const digest = safeTransactionDigest(parsed);
  let signature: Uint8Array;
  try {
    // The same digest primitive as an EVM transaction; only `v` differs.
    signature = safeSignature(await key.backend.sign(curve, key.entry.keyRef, digest));
  } catch (cause) {
    return reject(500, `signing failed: ${errorMessage(cause)}`);
  }
  return {
    status: 200,
    body: { signature: Buffer.from(signature).toString('base64') },
    ...known,
    transactionId: toHex(digest),
  };
}

/** Constant-time, so a wrong token's response time says nothing about how much of it matched. */
function carriesToken(header: string | undefined, expected: Buffer): boolean {
  const given = Buffer.from(header ?? '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export type SignerServerOptions = {
  keyring: Keyring;
  authToken: string;
  /** ADR-0070: checks the keys with `requireSignedPayments`. Without it they sign nothing. */
  signedPayments?: SignedPayments | undefined;
  /** Receives one JSON line per request. Defaults to stdout, kept apart from everything else on stderr. */
  audit?: (line: string) => void;
};

/**
 * The Signer's HTTP surface: the one `/sign` route from ADR-0046's
 * contract, behind a bearer token, with every request audited. Refuses to
 * construct without a token, so the Signer can't start open to anything
 * that reaches it.
 */
export function createSignerServer({
  keyring,
  authToken,
  signedPayments,
  audit = (line) => process.stdout.write(`${line}\n`),
}: SignerServerOptions) {
  if (authToken === '') {
    throw new Error(
      'SIGNER_AUTH_TOKEN is required: the Signer refuses to start without a bearer token (ADR-0046)',
    );
  }
  const expected = Buffer.from(`Bearer ${authToken}`);

  async function answer(req: IncomingMessage): Promise<Outcome> {
    const policyRoute = req.method === 'GET' ? POLICY_ROUTE.exec(req.url ?? '') : null;
    if (!policyRoute && (req.method !== 'POST' || req.url !== '/sign')) {
      return { status: 404, body: { error: 'not found' } };
    }
    if (!carriesToken(req.headers.authorization, expected)) {
      return { status: 401, body: { error: 'missing or wrong bearer token' } };
    }
    try {
      if (policyRoute) return handlePolicyRead(policyRoute[1] ?? '', keyring);
      return await handleSign(req, keyring, signedPayments);
    } catch (cause) {
      return { status: 500, body: { error: `signing failed: ${errorMessage(cause)}` } };
    }
  }

  return createServer((req, res) => {
    void answer(req).then((outcome) => {
      const { status, body, address, chain, transactionId, kind, safe, safeNonce, paymentLists } =
        outcome;
      // Audited before answering, so no signature leaves without its line.
      // A policy refusal's own reason says more than its `error`.
      const reason = body.reason ?? body.error;
      const record: AuditRecord = {
        time: new Date().toISOString(),
        address,
        chain,
        transactionId,
        kind,
        safe,
        safeNonce,
        paymentLists,
        decision: decisionFor(outcome),
        status,
        reason: typeof reason === 'string' ? reason : undefined,
      };
      audit(JSON.stringify(record));
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
}
