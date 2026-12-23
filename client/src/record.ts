import type { Expiry, Json } from './chain.js';
import type { TransactionFailure } from './errors.js';

/**
 * - `signing`: waiting for `sign` or the wallet.
 * - `broadcasting`: written down, and sent or about to be. It may land.
 * - `confirmed`: landed and worked.
 * - `failed`: did not happen. `error.safeToRetry` says whether sending again is certain not to pay twice.
 * - `abandoned`: stopped waiting with no answer. It may still land, so check before sending again.
 *
 * The same words, meaning the same things, as an item of a Dispatch.
 */
export type TransactionStatus = 'signing' | 'broadcasting' | 'confirmed' | 'failed' | 'abandoned';

/** What the app sees. A new object each time something changes. */
export type TransactionSnapshot = {
  readonly id: string;
  /** The name the chain has in `createClient`. */
  readonly chain: string;
  readonly status: TransactionStatus;
  /** The hash to show. When a wallet speeds a transaction up, this becomes the one that landed. */
  readonly hash: string | null;
  /** Every hash it has had, oldest first. */
  readonly hashes: readonly string[];
  /** The block it landed in, as a decimal string. */
  readonly height: string | null;
  /** The chain can no longer undo it. */
  readonly final: boolean;
  readonly error: TransactionFailure | null;
  /** Finer than `status`, when there is something to say: `queued`, `held`, `awaiting_approval`, `included`. */
  readonly stage: string | null;
  /** What the chain reported beyond this, such as each item of a Dispatch. */
  readonly detail: unknown;
  /** Whatever the caller attached: an order id, a label for a toast. */
  readonly meta: Json;
  /** How many times the bytes were sent. */
  readonly attempts: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

/** What is written down. Holds the signed bytes, so a restart can send them again. */
export type TransactionRecord = {
  v: 1;
  id: string;
  chain: string;
  /** Who sends: the client (`sign`), or a wallet that signs and sends by itself (`send`). Decides what an interrupted one may have done. */
  mode: 'sign' | 'send';
  status: TransactionStatus;
  hash: string | null;
  hashes: string[];
  payload: string | null;
  expires: Expiry | null;
  note: Json;
  height: string | null;
  final: boolean;
  error: TransactionFailure | null;
  stage: string | null;
  detail: unknown;
  meta: Json;
  attempts: number;
  /** How many times it was signed. */
  signatures: number;
  until: 'included' | 'final';
  createdAt: number;
  updatedAt: number;
  /** When the current bytes were first sent. The wait for an answer counts from here. */
  sentAt: number | null;
};

export function snapshotOf(record: TransactionRecord): TransactionSnapshot {
  const { id, chain, status, hash, hashes, height, final, error, stage, detail, meta } = record;
  const { attempts, createdAt, updatedAt } = record;
  return Object.freeze({
    id,
    chain,
    status,
    hash,
    hashes: [...hashes],
    height,
    final,
    error,
    stage,
    detail,
    meta,
    attempts,
    createdAt,
    updatedAt,
  });
}
