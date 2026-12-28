import type { DispatchItem } from './call.js';
import type { Chain } from './chain.js';
import type { SenderAddress } from './sender.js';

/** Lowercase to mirror the wire enum pinned in docs/openapi.yaml verbatim. `cancelled` (ADR-0056) and `held` (ADR-0058) are stored, like `queued` and `broadcasting`; the rest are derived. */
export type DispatchStatus =
  'queued' | 'held' | 'broadcasting' | 'confirmed' | 'failed' | 'partial' | 'cancelled';

/** docs/openapi.yaml's per-item status, also a Relay Dispatch's top-level one: adds `abandoned` and `awaiting_approval`, never `partial`. A Relay Dispatch is never `held`. */
export type ItemStatus =
  | 'queued'
  | 'held'
  | 'awaiting_approval'
  | 'broadcasting'
  | 'confirmed'
  | 'failed'
  | 'abandoned'
  | 'cancelled';

/**
 * A Dispatch's items are always Call, paired with the Payment each came
 * from where one exists (ADR-0018/ADR-0024's DispatchItem) — a Payment
 * submitted on the wire is translated into a Call at the API layer before
 * a Dispatch is ever formed, so nothing downstream needs a special case for
 * where an item came from, except the Funding Check reading `payment` back
 * out. Parameterized over C so a Dispatch's `chain` and its items' Call
 * shape can never disagree: `Dispatch<'solana'>`'s items carry SolanaCall,
 * never EvmCall.
 */
export type Dispatch<C extends Chain = Chain> = {
  id: string;
  chain: C;
  /** Required on every Dispatch (ADR-0021) — a plain unique string, scoped globally. */
  idempotencyKey: string;
  items: DispatchItem<C>[];
  status: DispatchStatus;
  /**
   * Whether the Coordinator may fee-bump a stuck transaction instead of
   * marking it ABANDONED after its chain-aware timeout (ADR-0003/0004).
   * Defaults off; already resolved (request value or the operator's global
   * default) by the time a Dispatch is created — the Coordinator just
   * reads it.
   */
  retryPolicy: boolean;
  /** #11 (ADR-0038): opted into Bulk Call — items go out as `aggregate3Value` chunks through this caller-named aggregator. Null for the default one-transaction-per-item mode. */
  bulkCall: BulkCall | null;
  /** ADR-0070: the signed payment list its items came from, exactly as submitted (a compact JWS), for the Signer to check. Null for a Dispatch submitted as `items`. */
  signedPayments: string | null;
  createdAt: Date;
  /** #20: when a worker last claimed it; re-stamped as a heartbeat while it sends, and on a reclaim. While `queued` after an outage: the earliest time it may be claimed again (ADR-0072). */
  claimedAt: Date | null;
  /** #169: when a worker first claimed it, never re-stamped: the timeline's `claimed`. */
  firstClaimedAt: Date | null;
  /** ADR-0056: set exactly when `status` is `cancelled`. */
  cancelledAt: Date | null;
  /**
   * ADR-0060: the Sender that pays, its identity. Null only while stored
   * without one (from before named Senders, or a caller that named none):
   * its chain's default Sender takes it over before it is ever claimed.
   */
  senderAddress: SenderAddress | null;
};

/** #11 (ADR-0038): a request's Bulk Call opt-in, as resolved at the API edge (`maxBatchSize` already defaulted and bounded). */
export type BulkCall = {
  aggregator: string;
  maxBatchSize: number;
  /**
   * #11 amendment (ADR-0038): false (the default) — any failing item
   * reverts its whole chunk, and every item in it is reported FAILED from
   * the receipt alone, no trace needed. true — each item succeeds or fails
   * on its own, which is only visible in a trace (needs a tracing RPC).
   * Off by default: a newcomer never gets a silently partial batch.
   */
  allowFailure: boolean;
};
