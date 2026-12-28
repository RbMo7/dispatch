import type { Money } from './assets';
import type { DecodedCall, Effects } from './calls';
import type { Chain } from './chains';
import type { ErrorDetail } from './errors';
import type { Hold } from './flagRules';
import type { Status } from './status';

export type Mode = 'managed' | 'relay';

/**
 * The Sender a Managed Dispatch pays from. The address is the identity; `name` is
 * null once no configured Sender has that address any more.
 */
export interface SenderRef {
  name: string | null;
  address: string;
}

/** A row of `GET /v1/dispatches`: what the list, the Overview and the export read. */
export interface DispatchSummary {
  id: string;
  mode: Mode;
  chain: Chain;
  /** Null for a Relay Dispatch, and for one stored before named Senders until the engine assigns it. */
  sender: SenderRef | null;
  status: Status;
  createdAt: Date;
  itemCount: number;
  /** How many items are calls; the rest are payments. Absent from an engine too old to say. */
  callCount?: number;
  /** Per asset, summed over `payment` items. Empty for a Relay Dispatch. */
  totals: Money[];
  /** On a held row: the names of the rules holding it. */
  heldBy?: string[];
  /** On a `failed` Managed Dispatch whose items are all `abandoned`: why, from the first item (#188). */
  abandoned?: Abandoned;
}

export interface Abandoned {
  code: string | null;
  /** With `APPROVAL_TIMEOUT`: the Proposal's deadline. */
  deadlineAt?: Date;
}

/** docs/openapi.yaml's per-item status, also a Relay Dispatch's top-level one. */
export type ItemStatus = Extract<
  Status,
  | 'queued'
  | 'held'
  | 'awaiting_approval'
  | 'broadcasting'
  | 'confirmed'
  | 'failed'
  | 'abandoned'
  | 'cancelled'
>;

export const IN_FLIGHT: ReadonlySet<Status> = new Set<Status>([
  'queued',
  'broadcasting',
  'awaiting_approval',
  'held',
]);

export function inFlight(status: Status): boolean {
  return IN_FLIGHT.has(status);
}

export interface DispatchError {
  code: string;
  message: string;
  /** `INSUFFICIENT_FUNDS`'s shortfall, in the asset's smallest unit. */
  short?: { asset: string; raw: string };
  /** What the error catalogue explains from `chainDetail`. */
  detail?: ErrorDetail;
}

export type ChainRef =
  | { kind: 'squads'; multisig: string; proposal: string; transactionIndex: number }
  | { kind: 'safe'; safe: string; safeTxHash: string; nonce: number };

export type ApprovalState = 'awaiting' | 'approved' | 'approved_after_deadline';

/** Safe has no per-owner rejection, so a Safe owner is only ever approved or pending. */
export type ApproverDecision = 'approved' | 'rejected' | 'pending';

export interface Approver {
  address: string;
  /** The senders file's name for this Approver, or null when it gives none. */
  label: string | null;
  decision: ApproverDecision;
}

export interface Approval {
  state: ApprovalState;
  approvals: number;
  threshold: number;
  /** Approvals still needed. */
  remaining: number;
  /** Everyone who can approve, in the multisig's order. Empty until the engine first reads the Proposal. */
  approvers: Approver[];
  deadline: Date;
  chainRef: ChainRef;
}

interface ItemBase {
  index: number;
  status: ItemStatus;
  transactionHash: string | null;
  error: DispatchError | null;
  /** Present whenever the item's Call belongs to a multisig Proposal. */
  approval: Approval | null;
  /** What its transaction changed, once it confirmed and the worker read it (ADR-0063). */
  effects: Effects | null;
}

export interface PaymentItem extends ItemBase {
  type: 'payment';
  recipient: string;
  asset: string;
  /** Null when the asset is no longer configured, so the engine reports no decimals for it. */
  amount: Money | null;
}

export interface CallItem extends ItemBase {
  type: 'call';
  /** `to` on Base, `programId` on Solana. */
  target: string;
  /** What it does, decoded when the engine read the Dispatch. */
  call: DecodedCall;
}

export type Item = PaymentItem | CallItem;

export function itemTarget(item: Item): string {
  return item.type === 'payment' ? item.recipient : item.target;
}

export function itemAmount(item: Item): Money | null {
  return item.type === 'payment' ? item.amount : null;
}

export function itemAsset(item: Item): string | null {
  return item.type === 'payment' ? item.asset : null;
}

export type ItemFilter = 'all' | ItemStatus;

/** A Base nonce another sender used first, and the one the engine sent the Call again with; null where the engine did not say. */
export interface TakenNonce {
  nonce: number | null;
  resentNonce: number | null;
}

/** A Base version's EIP-1559 fees, in wei. */
export interface Fee {
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
}

/** A Bulk Call's aggregator and settings (ADR-0038). */
export interface BulkCallSettings {
  aggregator: string;
  /** The contract registry's label for the aggregator, if it has one. */
  label: string | null;
  maxBatchSize: number;
  allowFailure: boolean;
}

/** `GET /v1/dispatch/:id?include=timeline`'s entries, oldest first (docs/openapi.yaml). */
export type TimelineEntry =
  | { kind: 'created' | 'claimed' | 'cancelled'; at: Date }
  | {
      kind: 'written';
      at: Date;
      hash: string;
      items: number[];
      replaces: string | null;
      /** Base: the fees this version was signed with; null where the engine did not say. */
      fee?: Fee | null;
    }
  | { kind: 'sent'; at: Date; hash: string; items: number[] }
  | { kind: 'attempt'; at: Date; hash: string; items: number[]; error: DispatchError | null }
  | { kind: 'replaced'; at: Date; hash: string; items: number[]; by: string | null }
  | {
      kind: 'dropped';
      at: Date;
      hash: string;
      items: number[];
      by: string | null;
      /** Set when another sender used this version's nonce, so the engine sent it again as `by` (ADR-0064). */
      taken: TakenNonce | null;
    }
  | { kind: 'confirmed'; at: Date; hash: string | null; items: number[] }
  | {
      kind: 'failed' | 'abandoned';
      at: Date;
      hash: string | null;
      items: number[];
      error: DispatchError | null;
    }
  | { kind: 'proposal_created'; at: Date; proposalId: string; chainRef: ChainRef; items: number[] }
  | {
      kind: 'proposal_approval';
      /** Null while the Proposal is still open: the counts are only as last read. */
      at: Date | null;
      proposalId: string;
      state: ApprovalState;
      approvals: number;
      threshold: number;
    }
  | { kind: 'proposal_timed_out'; at: Date; proposalId: string }
  | {
      kind: 'proposal_resolved';
      at: Date;
      proposalId: string;
      outcome: 'executed' | 'rejected' | 'failed';
    };

/** One kind of timeline entry; an intersection, so kinds sharing a variant narrow too. */
export type EntryOf<K extends TimelineEntry['kind']> = TimelineEntry & { kind: K };

export interface ManagedDetail {
  mode: 'managed';
  id: string;
  chain: Chain;
  sender: SenderRef | null;
  createdAt: Date;
  status: Status;
  items: Item[];
  timeline: TimelineEntry[];
  /** Why it was held, on a Dispatch that ever was: it stays after a release or a cancel. */
  hold: Hold | null;
  cancellation?: Cancellation | null;
  /** Whether the engine may fee-bump a stuck transaction; absent from an engine too old to say. */
  retryPolicy?: boolean;
  /** Only on a Bulk Call. */
  bulkCall?: BulkCallSettings | null;
  /** Only on a Dispatch sent as a signed payment list (ADR-0070). */
  signedPayments?: { issuedAt: Date; expiresAt: Date } | null;
}

export interface RelayDetail {
  mode: 'relay';
  id: string;
  chain: Chain;
  createdAt: Date;
  status: ItemStatus;
  transactionHash: string | null;
  error: DispatchError | null;
  timeline: TimelineEntry[];
  cancellation?: Cancellation | null;
  /** Read from the signed bytes: who signed, what it calls or pays, and the native value it moves. */
  signer?: string | null;
  target?: string | null;
  value?: Money | null;
}

/** Who cancelled a cancelled Dispatch, when and why. */
export interface Cancellation {
  at: Date;
  tokenKind: 'auth' | 'operator';
  reason: string | null;
}

export type DispatchDetail = ManagedDetail | RelayDetail;

/** A Dispatch as the pane shows it: its list row, as the detail alone gives it, plus its items and timeline. */
export interface LoadedDispatch {
  summary: DispatchSummary;
  detail: DispatchDetail;
}

/** Marks the call a Relay item stands for: its caller signed it, and the engine reads only its target. */
export const RELAY_DECODER = 'relay';

/**
 * A Relay Dispatch's one transaction as an item, for the Items tab: a payment
 * of its native value when it moves any, else a call to its target. Null when
 * the engine did not read the bytes (one from before it did).
 */
export function relayItem(detail: RelayDetail): Item | null {
  if (!detail.target) return null;
  const base = {
    index: 0,
    status: detail.status,
    transactionHash: detail.transactionHash,
    error: detail.error,
    approval: null,
    effects: null,
  };
  const value = detail.value;
  if (value && BigInt(value.raw) > 0n) {
    return {
      ...base,
      type: 'payment',
      recipient: detail.target,
      asset: value.asset,
      amount: value,
    };
  }
  return {
    ...base,
    type: 'call',
    target: detail.target,
    call: {
      target: detail.target,
      label: null,
      decoded: true,
      decoder: RELAY_DECODER,
      function: null,
      args: [],
      selector: null,
      data: null,
      value: null,
      calls: [],
    },
  };
}

/** The list row for a Dispatch, from its detail: `totals` sums the `payment` items the engine reports decimals for. */
export function summaryOf(detail: DispatchDetail): DispatchSummary {
  const { id, mode, chain, status, createdAt } = detail;
  if (detail.mode === 'relay')
    return { id, mode, chain, sender: null, status, createdAt, itemCount: 1, totals: [] };
  const totals = new Map<string, Money>();
  for (const item of detail.items) {
    const amount = itemAmount(item);
    if (!amount) continue;
    const sum = totals.get(amount.asset);
    totals.set(
      amount.asset,
      sum ? { ...sum, raw: (BigInt(sum.raw) + BigInt(amount.raw)).toString() } : amount,
    );
  }
  return {
    id,
    mode,
    chain,
    sender: detail.sender,
    status,
    createdAt,
    itemCount: detail.items.length,
    callCount: detail.items.filter((item) => item.type === 'call').length,
    totals: [...totals.values()],
    ...(status === 'failed' && abandonedOf(detail.items)),
  };
}

/** #188: the reason every item was abandoned, the first item's; nothing when any item ended otherwise. */
function abandonedOf(items: readonly Item[]): { abandoned?: Abandoned } {
  const [first] = items;
  if (!first || items.some((item) => item.status !== 'abandoned')) return {};
  const deadlineAt = first.error?.detail?.deadlineAt;
  return { abandoned: { code: first.error?.code ?? null, ...(deadlineAt && { deadlineAt }) } };
}

/**
 * #188: the status a Dispatch shows. The wire reads `failed` when every item is
 * `abandoned`, but the engine only stopped waiting: a Proposal past its deadline
 * is still open, and a transaction may still land. Or it sent nothing, because
 * the chain already has the payment. So it shows as Abandoned, never in the red
 * of a failure, with a note on what to check.
 */
export function shownStatus(summary: Pick<DispatchSummary, 'status' | 'abandoned'>): {
  status: Status;
  note: string | null;
} {
  if (summary.status !== 'failed' || !summary.abandoned) {
    return { status: summary.status, note: null };
  }
  return {
    status: 'abandoned',
    note:
      summary.abandoned.code === 'APPROVAL_TIMEOUT'
        ? 'Deadline passed, Proposal still open'
        : summary.abandoned.code === 'ALREADY_SENT'
          ? 'The chain already has a transaction for it'
          : 'The engine stopped waiting, it may still land',
  };
}

const count = new Intl.NumberFormat('en-US');

const counted = (n: number, noun: string) => `${count.format(n)} ${noun}${n === 1 ? '' : 's'}`;

/**
 * The engine stores no label, so a Dispatch is named by what it carries:
 * "37 payments", "3 calls", "1 payment, 1 call".
 */
export function dispatchName(
  summary: Pick<DispatchSummary, 'mode' | 'itemCount' | 'totals' | 'callCount'>,
) {
  if (summary.mode === 'relay') return 'Relay transaction';
  const n = summary.itemCount;
  if (summary.callCount === undefined) {
    return counted(n, summary.totals.length > 0 ? 'payment' : 'item');
  }
  const calls = summary.callCount;
  const payments = n - calls;
  if (payments === 0) return counted(calls, 'call');
  if (calls === 0) return counted(payments, 'payment');
  return `${counted(payments, 'payment')}, ${counted(calls, 'call')}`;
}

/** Ids are UUIDs; the list and pane show the first block, as the board does. */
export function shortId(id: string): string {
  return id.slice(0, 8);
}
