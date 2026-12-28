import type { Logger } from 'pino';

import type {
  AllowanceCapability,
  ApprovalCapability,
  Balance,
  BundleSlotStatus,
  ChainHandler,
  PreparedTransaction,
  UnsignedTransaction,
} from '../chain-handler/chain-handler.js';
import type { Call } from '../domain/call.js';
import { CHAINS, type Chain } from '../domain/chain.js';
import type { Dispatch } from '../domain/dispatch.js';
import type { DispatchError, DispatchErrorCode } from '../domain/errors.js';
import type { RelayDispatch } from '../domain/relay-dispatch.js';
import { err, ok, type Result } from '../domain/result.js';
import type { Transaction } from '../domain/transaction.js';
import { logger as defaultLogger } from '../logger.js';
import type { AssetAmount } from '../domain/proposal.js';
import { senderKey, type SenderAddress, type SenderRef } from '../domain/sender.js';
import { promisedBy } from '../purchases/promised.js';
import type { CommittedHolder, DispatchStore } from '../repository/dispatch-store.js';
import type { PaymentListUse } from '../signer/client.js';
import { AllowanceBook } from './allowance-book.js';
import { ApprovalFlow, DEFAULT_APPROVAL_REWATCH_WINDOW_MS } from './approval-flow.js';
import type { CoordinatorSender } from './coordinator-sender.js';
import { decideTakenNonce, type VersionRead } from './taken-nonce.js';
import { writeDown } from './write-down.js';

export type { CoordinatorSender } from './coordinator-sender.js';

/** relay-dispatch issue 01: a bounded retry of `broadcast`'s identical bytes on a transient send failure — never a fee-bump, never a new signature (ADR-0005). */
const RELAY_BROADCAST_MAX_ATTEMPTS = 3;
const RELAY_BROADCAST_RETRY_BASE_DELAY_MS = 250;

/**
 * issue 10 (ADR-0004/CONTEXT.md's ABANDONED entry): how long after being
 * marked ABANDONED a Transaction is still worth a low-frequency re-check —
 * "bounded window," not forever. A caller who resent a payment after
 * seeing ABANDONED has, by this point, long since made their own decision;
 * re-watching indefinitely would just be spending RPC calls confirming a
 * fact nobody's still waiting to learn. 24 hours comfortably covers "the
 * transaction was actually still in some mempool and eventually got
 * included," the scenario ADR-0004 exists for, without watching forever.
 */
const DEFAULT_ABANDONED_REWATCH_WINDOW_MS = 24 * 60 * 60 * 1000;

/** ADR-0042: how many times a Call whose transaction provably expired is resubmitted before it is reported FAILED. */
const MAX_EXPIRY_RESUBMISSIONS = 3;

/**
 * Fee-bump failures that end bumping for good: the Call's attempts go to
 * the cap and the original stays tracked, rebroadcast and abandoned as with
 * Retry Policy off. Every other failure counts one attempt and is retried.
 */
const BUMPING_STOPS_ON: Partial<Record<DispatchErrorCode, string>> = {
  /** #9 (ADR-0037): some version already landed. */
  NONCE_ALREADY_USED: 'nonce already used on-chain — some version landed',
  /** ADR-0046: the Signer refused the replacement on purpose; the original may still land. */
  SIGNER_REFUSED: 'the Signer refused the replacement',
  /** ADR-0070: the chain has a transaction for these payments; the original may well be it. */
  ALREADY_SENT: 'the Signer says the chain already has a transaction for these payments',
};

/** #20 (ADR-0041): how long a claim may stay `broadcasting` with unsent items before another tick resumes it. */
const STALE_CLAIM_MS = 5 * 60 * 1000;

/**
 * ADR-0072: how long a Dispatch nothing was sent for waits out an outage
 * before it fails, and the shortest and longest time between tries. In
 * between, each wait is as long as the outage has lasted so far.
 */
const OUTAGE_LIMIT_MS = 60 * 60 * 1000;
const OUTAGE_RETRY_MIN_MS = 15 * 1000;
const OUTAGE_RETRY_MAX_MS = 5 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * #20 (ADR-0041): the send may have reached the node — or it's already
 * pooled — so the Transaction stays PENDING for polling and rebroadcast to
 * resolve. Never a FAILED.
 */
function isAmbiguousBroadcastFailure(error: DispatchError): boolean {
  return error.code === 'RPC_UNAVAILABLE' || error.code === 'ALREADY_KNOWN';
}

/** Only a send-layer hiccup is worth retrying with identical bytes — a genuine on-chain rejection (CHAIN_REJECTED) never becomes true by resending the exact same bytes again. */
function isTransientBroadcastFailure(error: DispatchError): boolean {
  return error.code === 'RPC_UNAVAILABLE';
}

/** A (Dispatch, callIndex) pointer to one Call — the Funding Check's own grouping unit, and issue 13's bundling grouping unit. */
type CallRef = { dispatch: Dispatch; callIndex: number };

/** ADR-0070: the signed payment lists these Calls came from, for the Signer to check; undefined when they came from none. */
function paymentListsOf(refs: readonly CallRef[]): PaymentListUse[] | undefined {
  const uses = new Map<string, PaymentListUse>();
  for (const { dispatch, callIndex } of refs) {
    if (dispatch.signedPayments === null) continue;
    const use = uses.get(dispatch.id) ?? { list: dispatch.signedPayments, items: [] };
    use.items.push(callIndex);
    uses.set(dispatch.id, use);
  }
  return uses.size > 0 ? [...uses.values()] : undefined;
}

/** ADR-0069: a Call to pay from the allowance, and the limit it was planned against. */
type AllowanceRef = CallRef & { limitId: string };

/** ADR-0069: the limit each of a Dispatch's Calls is paid from, by callIndex, for each Dispatch that skips approval. */
type AllowanceRoutes = Map<string, string[]>;

/**
 * The key that signs, pays fees for and owns the nonce of everything `sender`
 * sends: its own, or for a Multisig Sender the engine's key, since a vault or
 * Safe never signs (ADR-0049, ADR-0051).
 */
function signingAddress(sender: CoordinatorSender): string {
  return sender.handler.approval?.proposerAddress ?? sender.ref.address;
}

/** What one Dispatch needs from one payer in one asset (ADR-0068). */
type FundingRequirement = {
  /** Who holds the funds, when not the Sender (#11). */
  fundedBy: string | null;
  asset: string;
  required: bigint;
  /** ADR-0054, a Multisig Sender only: which of its two balances this requirement is paid from. */
  holder?: CommittedHolder;
};

/** A control character, not a real asset symbol, so an asset name can never collide with the delimiter. */
function requirementKey(fundedBy: string | null, asset: string): string {
  return `${fundedBy ?? ''}\u0000${asset}`;
}

export type StuckHandlingConfig = { stuckAfterMs: number; maxFeeBumps: number };

export type CoordinatorDeps = {
  store: DispatchStore;
  /**
   * Populated by the chain registry (issue 07, `ChainRegistry.handlers`). Its
   * keys are the enabled chains: the Coordinator only ever loads work for these
   * (#57). Each is also the handler for work that belongs to no configured
   * Sender: a Relay Dispatch, or a Sender removed from the configuration.
   */
  chainHandlers: ReadonlyMap<Chain, ChainHandler>;
  /** ADR-0060: every Sender the engine executes for, each with its own handler. Takes precedence over `senderAddresses`. */
  senders?: readonly CoordinatorSender[];
  /** The single-Sender shape: one Sender per chain, paying from this address with that chain's `chainHandlers` handler. */
  senderAddresses?: Map<Chain, string>;
  /** The chain-aware ABANDONED timeout (ADR-0004) — how long a still-PENDING transaction may wait, with Retry Policy off, before the Coordinator stops watching it. */
  abandonmentTimeoutMs: Map<Chain, number>;
  /** issue 10: how long after being marked ABANDONED a Transaction is still eligible for the low-frequency re-watch (see rewatchAbandonedTransactions). Defaults to DEFAULT_ABANDONED_REWATCH_WINDOW_MS. */
  abandonedRewatchWindowMs?: number;
  /**
   * base-chain-handler issue 07: how long after being marked CONFIRMED a
   * Transaction stays eligible for the reorg safety net's low-frequency
   * re-check (see recheckRecentlyConfirmedTransactions) — a fixed,
   * chain-agnostic proxy for "past the point a reorg is credible," rather
   * than any chain-specific "safe head" concept the Coordinator would
   * otherwise need to know about. A chain simply absent from this map
   * (e.g. 'solana', whose own getStatus commitment levels already cover
   * this) is never re-checked at all — defaults to an empty map.
   */
  reorgRecheckWindowMs?: Map<Chain, number>;
  /**
   * #9 (ADR-0037): the chains that opt into stuck-transaction handling, and
   * how. A transaction still PENDING `stuckAfterMs` after its latest
   * broadcast is fee-bumped (Managed Dispatch, Retry Policy on, a handler
   * with `prepareReplacement`, fewer than `maxFeeBumps` attempts so far) or
   * otherwise rebroadcast as identical bytes. A chain absent here (e.g.
   * 'solana') is never touched. Defaults to an empty map.
   */
  stuckHandling?: Map<Chain, StuckHandlingConfig>;
  /** ADR-0054/0053: how long a Multisig Sender's Proposal waits for approval before its Calls are abandoned. Defaults to 72 hours; only read for a chain whose handler has an `approval` capability. */
  approvalDeadlineMs?: number;
  /** ADR-0053: how long a timed-out Proposal still counts as committed in the Funding Check (the watch window). Defaults to 30 days; only read for a chain whose handler has an `approval` capability. */
  approvalRewatchWindowMs?: number;
  /** Per-chain override of `approvalRewatchWindowMs` for the single-Sender shape (`SOLANA_…` / `BASE_APPROVAL_REWATCH_WINDOW_MS`). */
  approvalRewatchWindowMsByChain?: Map<Chain, number>;
  /** Per-chain override of `approvalDeadlineMs` for the single-Sender shape (`SOLANA_…` / `BASE_APPROVAL_DEADLINE_MS`). */
  approvalDeadlineMsByChain?: Map<Chain, number>;
  /** Injectable so the ABANDONED timeout is testable without real sleeps. */
  now?: () => Date;
  /** Injectable so relay-dispatch issue 01's broadcast-retry backoff is testable without real sleeps. */
  sleep?: (ms: number) => Promise<void>;
  /** Defaults to the shared app logger (src/logger.ts) under a `component: 'coordinator'` binding. Injectable so tests/tools can point it elsewhere. */
  logger?: Logger;
};

/**
 * The orchestration core (ADR-0009, CONTEXT.md): claims queued Managed
 * Dispatch work and drives it through validate/prepare/sign/broadcast, then
 * separately polls what's already broadcast to advance it to a terminal
 * state — applying Retry Policy and the chain-aware ABANDONED timeout
 * (ADR-0003/0004) along the way. Holds no chain-specific knowledge at all;
 * everything chain-specific stays behind the ChainHandler interface
 * (issue 05) it's given.
 */
export class Coordinator {
  private readonly store: DispatchStore;
  private readonly chainHandlers: ReadonlyMap<Chain, ChainHandler>;
  private readonly enabledChains: Chain[];
  /** ADR-0060: the units of execution. */
  readonly senders: readonly CoordinatorSender[];
  private readonly senderByKey: ReadonlyMap<string, CoordinatorSender>;
  private readonly defaultSenders: ReadonlyMap<Chain, CoordinatorSender>;
  private readonly abandonmentTimeoutMs: Map<Chain, number>;
  private readonly abandonedRewatchWindowMs: number;
  private readonly approvalRewatchWindowMs: number;
  private readonly reorgRecheckWindowMs: Map<Chain, number>;
  private readonly stuckHandling: Map<Chain, StuckHandlingConfig>;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: Logger;
  /** ADR-0054: the chain-neutral multisig state machine; only ever touched for a chain whose handler has `.approval`. */
  private readonly approvalFlow: ApprovalFlow;
  /** #20 review: Dispatches this Coordinator is processing right now — never reclaimed out from under itself. */
  private readonly inFlight = new Set<string>();
  /** ADR-0072: Dispatches an outage kept from being sent in the batch being processed, and when to try each again. */
  private readonly postponed = new Map<string, Date>();
  /** #11: one bundle trace per hash per poll tick — cleared at the start of every tick. */
  private bundleStatusCache = new Map<string, Promise<Result<BundleSlotStatus[], DispatchError>>>();

  constructor(deps: CoordinatorDeps) {
    this.store = deps.store;
    this.chainHandlers = deps.chainHandlers;
    this.enabledChains = [...deps.chainHandlers.keys()];
    this.senders = (deps.senders ?? singleSenders(deps)).filter((sender) =>
      deps.chainHandlers.has(sender.ref.chain),
    );
    this.senderByKey = new Map(this.senders.map((sender) => [senderKey(sender.ref), sender]));
    this.defaultSenders = new Map(
      this.senders.filter((sender) => sender.isDefault).map((sender) => [sender.ref.chain, sender]),
    );
    this.abandonmentTimeoutMs = deps.abandonmentTimeoutMs;
    this.abandonedRewatchWindowMs =
      deps.abandonedRewatchWindowMs ?? DEFAULT_ABANDONED_REWATCH_WINDOW_MS;
    this.approvalRewatchWindowMs =
      deps.approvalRewatchWindowMs ?? DEFAULT_APPROVAL_REWATCH_WINDOW_MS;
    this.reorgRecheckWindowMs = deps.reorgRecheckWindowMs ?? new Map<Chain, number>();
    this.stuckHandling = deps.stuckHandling ?? new Map<Chain, StuckHandlingConfig>();
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? sleep;
    this.logger = (deps.logger ?? defaultLogger).child({ component: 'coordinator' });
    this.approvalFlow = new ApprovalFlow({
      store: this.store,
      senders: this.senders,
      now: this.now,
      logger: this.logger,
      approvalDeadlineMs: deps.approvalDeadlineMs,
      approvalRewatchWindowMs: this.approvalRewatchWindowMs,
    });
  }

  /**
   * Claims up to `limit` queued Dispatches per Sender, every Sender at once
   * (ADR-0060), and processes each Sender's claim on its own: see
   * `processQueuedDispatchesFor`. The worker runs one loop per Sender
   * instead, so a slow Sender never delays the next claim of another.
   */
  async processQueuedDispatches(limit: number): Promise<void> {
    await Promise.all(
      this.senders.map((sender) => this.processQueuedDispatchesFor(sender.ref, limit)),
    );
  }

  /**
   * Claims up to `limit` of `ref`'s queued Dispatches, runs the Funding Check
   * (ADR-0024) across the whole claimed batch, then drives each remaining
   * Call through validate/prepare/sign/broadcast — all of one Sender
   * (ADR-0060), so a bundle never mixes Senders — bundled wherever the Chain
   * Handler's own `prepare()` chooses to bundle them (issue 10/ADR-0006).
   * Bundling here is same-tick opportunistic only (solana-chain-handler
   * issue 13): only Calls this one claim already gathered are ever grouped
   * together — nothing waits across ticks hoping more arrive. A
   * `validateCall` failure only ever fails its own Call; once several Calls
   * share one real transaction, a `prepare`/`sign`/`broadcast` failure fails
   * all of them together, since they genuinely share one broadcast outcome
   * (see `processSenderBatch`). Every outcome is persisted either way.
   */
  async processQueuedDispatchesFor(ref: SenderRef, limit: number): Promise<void> {
    const sender = this.requireSender(ref);
    // ADR-0060: a Dispatch stored with no Sender is the default Sender's before anyone claims it.
    if (sender.isDefault) await this.store.assignUnassignedDispatches(sender.ref);
    const dispatches = await this.store.claimQueuedFor(sender.ref, limit);
    if (dispatches.length === 0) {
      this.logger.debug({ limit, sender: ref.address }, 'no queued dispatches to claim');
    } else {
      this.logger.info(
        {
          count: dispatches.length,
          chain: ref.chain,
          sender: ref.address,
          dispatchIds: dispatches.map((d) => d.id),
        },
        'claimed queued dispatches',
      );
      for (const dispatch of dispatches) this.inFlight.add(dispatch.id);
      try {
        await this.processClaimedDispatches(sender, dispatches);
        await this.requeuePostponed(dispatches);
      } finally {
        this.release(dispatches);
      }
    }
    // ADR-0054: Calls left UNPROPOSED (a full slot, an unreachable Signer) are retried every tick.
    await this.approvalFlow.proposeUnproposed(sender);
  }

  /**
   * ADR-0054: watches up to `limit` Proposals whose next check is due —
   * executing the approved, failing the rejected, abandoning the undecided
   * (ADR-0053). Touches nothing for a chain without an approval capability.
   */
  async watchProposals(limit: number): Promise<void> {
    await this.approvalFlow.watch(limit);
  }

  /**
   * ADR-0060: gives every Dispatch stored with no Sender (from before named
   * Senders) to its chain's default Sender. Idempotent; the worker runs it
   * once at startup, before anything in flight is restored or resumed.
   */
  async assignUnassignedDispatches(): Promise<void> {
    for (const sender of this.defaultSenders.values()) {
      const assigned = await this.store.assignUnassignedDispatches(sender.ref);
      if (assigned > 0) {
        this.logger.info(
          { chain: sender.ref.chain, sender: sender.ref.address, assigned },
          "assigned Dispatches stored with no Sender to their chain's default Sender",
        );
      }
    }
  }

  /**
   * ADR-0072: whether `dispatch`, stopped by `error` before anything of it was
   * sent, is tried again rather than failed: only an outage (the chain's RPC
   * or the Signer did not answer), and only for OUTAGE_LIMIT_MS since it was
   * first claimed. The caller then records nothing for it.
   */
  private postpone(dispatch: Dispatch, error: DispatchError): boolean {
    if (error.code !== 'RPC_UNAVAILABLE' && error.code !== 'SIGNER_UNREACHABLE') return false;
    const now = this.now().getTime();
    const waited = now - (dispatch.firstClaimedAt ?? dispatch.createdAt).getTime();
    if (waited >= OUTAGE_LIMIT_MS) return false;
    const wait = Math.min(Math.max(waited, OUTAGE_RETRY_MIN_MS), OUTAGE_RETRY_MAX_MS);
    this.postponed.set(dispatch.id, new Date(now + wait));
    this.logger.warn(
      { dispatchId: dispatch.id, chain: dispatch.chain, error, retryInMs: wait },
      'outage before anything was sent; this dispatch is tried again',
    );
    return true;
  }

  /**
   * Once every Call of `dispatches` is dealt with: puts the postponed ones
   * back in the queue. One with a Call already sent stays claimed instead, and
   * its other Calls resume when the claim goes stale (`reclaimStaleClaims`).
   */
  private async requeuePostponed(dispatches: readonly Dispatch[]): Promise<void> {
    for (const { id } of dispatches) {
      const retryAt = this.postponed.get(id);
      if (retryAt) await this.store.requeueUnsent(id, retryAt);
    }
  }

  private release(dispatches: readonly Dispatch[]): void {
    for (const { id } of dispatches) {
      this.inFlight.delete(id);
      this.postponed.delete(id);
    }
  }

  private async processClaimedDispatches(
    sender: CoordinatorSender,
    dispatches: Dispatch[],
  ): Promise<void> {
    const { failedKeys, routes } = await this.runFundingCheck(sender, dispatches);

    const items: CallRef[] = [];
    const fromAllowance: AllowanceRef[] = [];
    for (const dispatch of dispatches) {
      const limitIds = routes.get(dispatch.id);
      for (let callIndex = 0; callIndex < dispatch.items.length; callIndex++) {
        if (failedKeys.has(callKey(dispatch.id, callIndex))) continue;
        const limitId = limitIds?.[callIndex];
        if (limitId === undefined) items.push({ dispatch, callIndex });
        else fromAllowance.push({ dispatch, callIndex, limitId });
      }
    }
    if (items.length > 0) {
      // Before the allowance payments, which can take a while to confirm: this only writes rows down.
      if (sender.handler.approval) await this.approvalFlow.admit(sender, items);
      else await this.processSenderBatch(sender, items);
    }
    if (fromAllowance.length > 0) await this.payFromAllowance(sender, fromAllowance);
  }

  /**
   * ADR-0069: what is left of `sender`'s allowance, or null when it has none
   * turned on or its limits cannot be read. Null always means approval: an
   * unreadable limit is never guessed at, and never fails a payment.
   * `except` are Transactions about to be replaced, which must not count
   * against their own replacement.
   */
  private async openAllowanceBook(
    sender: CoordinatorSender,
    except: ReadonlySet<string> = new Set(),
  ): Promise<Result<AllowanceBook, DispatchError> | null> {
    const allowance = sender.handler.approval?.allowance;
    if (!allowance) return null;
    const inFlight: Call[] = [];
    for (const transaction of await this.store.listAllowanceInFlight(sender.ref)) {
      if (except.has(transaction.id)) continue;
      const dispatch = await this.store.getDispatch(transaction.dispatchId);
      const call = dispatch?.items[transaction.callIndex]?.call;
      if (call) inFlight.push(call);
    }
    return AllowanceBook.open(allowance, inFlight);
  }

  /**
   * ADR-0070: whether the Signer signs `sender`'s allowance payments only from
   * a signed list, by what the worker last read of its key. Only saves asking:
   * the Signer refuses an unlisted one either way, and it goes to approval.
   */
  private async paysFromListsOnly(sender: CoordinatorSender): Promise<boolean> {
    const key = await this.store.getSignerKey(sender.ref.chain, signingAddress(sender));
    return key !== null && 'pins' in key.read && key.read.pins.requireSignedPayments !== undefined;
  }

  /**
   * ADR-0069: pays Calls the allowance covers, as ordinary Transactions
   * signed by the engine's key, with no Proposal. Each Dispatch is prepared on
   * its own, so one the chain would refuse never holds up another. Until a
   * Transaction is written down nothing has been sent, so whatever goes wrong
   * before that point sends the Calls to approval instead of failing them.
   */
  private async payFromAllowance(sender: CoordinatorSender, refs: AllowanceRef[]): Promise<void> {
    const { handler } = sender;
    const { chain } = sender.ref;
    const allowance = handler.approval?.allowance;
    if (!allowance) throw new Error(`Sender ${sender.ref.address} has no allowance to pay from`);

    const byDispatch = new Map<string, (AllowanceRef & { call: Call })[]>();
    for (const ref of refs) {
      const item = ref.dispatch.items[ref.callIndex];
      if (!item) continue;
      const validation = await handler.validateCall(item.call);
      if (!validation.ok) {
        this.logger.warn(
          { dispatchId: ref.dispatch.id, callIndex: ref.callIndex, error: validation.error },
          'call failed validateCall',
        );
        await this.store.recordCallFailure({
          dispatchId: ref.dispatch.id,
          callIndex: ref.callIndex,
          chain,
          error: validation.error,
        });
        continue;
      }
      const group = byDispatch.get(ref.dispatch.id) ?? [];
      group.push({ ...ref, call: item.call });
      byDispatch.set(ref.dispatch.id, group);
    }

    const chunks: { prepared: PreparedTransaction; members: CallRef[] }[] = [];
    for (const [dispatchId, group] of byDispatch) {
      await this.store.touchClaims([dispatchId]);
      const prepared = await allowance.prepare(
        group.map(({ call, limitId }) => ({ call, limitId })),
      );
      if (prepared.ok) {
        chunks.push(...chunksOf(prepared.value, group, chain));
        continue;
      }
      this.logger.warn(
        { dispatchId, chain, sender: sender.ref.address, error: prepared.error },
        'the allowance could not pay this Dispatch; nothing was sent, so it goes to approval',
      );
      await this.approvalFlow.admit(sender, group);
    }
    await inPool(chunks, handler.maxConcurrentSends, (chunk) =>
      this.processChunk(sender, chunk.prepared, chunk.members),
    );
  }

  /**
   * issue 13 (solana-chain-handler): validates every still-eligible Call
   * individually first — an invalid Call never rides along in a bundle with
   * valid ones — then hands every Call that passed to a single `prepare()`
   * call together, letting the Chain Handler decide how (or whether) to
   * chunk them into real transactions. `PreparedTransaction.unsignedTransaction`
   * is this interface's own opaque grouping key (ADR-0027): a Chain Handler
   * that bundles ties several Calls to byte-identical `unsignedTransaction`
   * bytes for whatever shares one real transaction, so grouping by that
   * value — without ever decoding it — is exactly how the Coordinator
   * recovers which Calls ended up sharing one broadcast.
   */
  private async processSenderBatch(sender: CoordinatorSender, items: CallRef[]): Promise<void> {
    const { handler } = sender;
    const { chain } = sender.ref;
    const valid: (CallRef & { call: Call })[] = [];
    for (const { dispatch, callIndex } of items) {
      const item = dispatch.items[callIndex];
      if (!item) continue;
      const log = this.logger.child({ dispatchId: dispatch.id, callIndex, chain });

      const validation = await handler.validateCall(item.call);
      if (!validation.ok) {
        log.warn({ stage: 'validateCall', error: validation.error }, 'call failed');
        await this.store.recordCallFailure({
          dispatchId: dispatch.id,
          callIndex,
          chain,
          error: validation.error,
        });
        continue;
      }
      valid.push({ dispatch, callIndex, call: item.call });
    }
    if (valid.length === 0) return;

    // #11 (ADR-0038): a Bulk Dispatch is prepared on its own, with its
    // bulkCall — its chunks must never mix with other requests' items.
    // ADR-0070: so is a signed payment list, or one the Signer refuses
    // (expired, say) would fail every Dispatch bundled with it.
    // ADR-0072: and one tried again after an outage, or a Call the RPC times
    // out on every time would keep every Dispatch bundled with it waiting.
    // Everything else is prepared together, as before.
    const groups = new Map<string, (CallRef & { call: Call })[]>();
    for (const v of valid) {
      const { id, bulkCall, signedPayments } = v.dispatch;
      const key = bulkCall || signedPayments !== null || isRetry(v.dispatch) ? id : '';
      const group = groups.get(key);
      if (group) group.push(v);
      else groups.set(key, [v]);
    }
    const chunks: { prepared: PreparedTransaction; members: CallRef[] }[] = [];
    for (const group of groups.values()) chunks.push(...(await this.prepareGroup(sender, group)));
    await inPool(chunks, handler.maxConcurrentSends, (chunk) =>
      this.processChunk(sender, chunk.prepared, chunk.members),
    );
  }

  /** The transactions that make `valid`'s Calls. None when they cannot be prepared: then each Call is recorded as failed. */
  private async prepareGroup(
    sender: CoordinatorSender,
    valid: (CallRef & { call: Call })[],
  ): Promise<{ prepared: PreparedTransaction; members: CallRef[] }[]> {
    const { handler } = sender;
    const { chain, address: senderAddress } = sender.ref;
    const bulkCall = valid[0]?.dispatch.bulkCall;
    const calls = valid.map((v) => v.call);
    const prepareResult = bulkCall
      ? await handler.prepare(calls, senderAddress, { bulkCall })
      : await handler.prepare(calls, senderAddress);
    if (!prepareResult.ok) {
      this.logger.warn(
        { chain, count: valid.length, error: prepareResult.error },
        'prepare failed for a claimed batch of calls',
      );
      await this.failUnsent(valid, chain, prepareResult.error);
      return [];
    }
    return chunksOf(prepareResult.value, valid, chain);
  }

  /** Records `error` for Calls that were never sent, except those an outage only postpones. */
  private async failUnsent(
    refs: readonly CallRef[],
    chain: Chain,
    error: DispatchError,
  ): Promise<void> {
    for (const { dispatch, callIndex } of refs) {
      if (this.postpone(dispatch, error)) continue;
      await this.store.recordCallFailure({ dispatchId: dispatch.id, callIndex, chain, error });
    }
  }

  /**
   * Signs and broadcasts exactly once per real transaction — never once per
   * contributing Call — then fans the single resulting hash (or failure)
   * back out to every Call that shares it, giving each its own Transaction
   * row (CONTEXT.md: an Attempt/Transaction is about signed bytes, not
   * about which Calls happened to ride along in it).
   */
  private async processChunk(
    sender: CoordinatorSender,
    prepared: PreparedTransaction,
    members: CallRef[],
  ): Promise<void> {
    const { handler } = sender;
    const { chain } = sender.ref;
    const senderAddress = signingAddress(sender);
    const log = this.logger.child({
      chain,
      sender: sender.ref.address,
      bundleSize: members.length,
    });
    // #20 review: a heartbeat — this claim is alive, however slow the batch.
    await this.store.touchClaims([...new Set(members.map(({ dispatch }) => dispatch.id))]);

    const signResult = await handler.sign(prepared, senderAddress, paymentListsOf(members));
    if (!signResult.ok && signResult.error.code === 'SIGNER_NOT_YET') {
      // ADR-0070: nothing was signed, and an earlier transaction may still pay these. Not written
      // down, so the claim goes stale and they are asked for again (`reclaimStaleClaims`).
      log.info({ stage: 'sign', error: signResult.error }, 'not signed yet; asked for again later');
      return;
    }
    if (!signResult.ok && signResult.error.code === 'ALREADY_SENT') {
      // ADR-0070: the chain has a transaction for these that this database does not, e.g. after a
      // restored backup. FAILED would tell the caller nobody was paid.
      log.warn({ stage: 'sign', error: signResult.error }, 'call(s) already sent; abandoned');
      for (const { dispatch, callIndex } of members) {
        await this.store.recordCallFailure({
          dispatchId: dispatch.id,
          callIndex,
          chain,
          error: signResult.error,
          status: 'ABANDONED',
        });
      }
      return;
    }
    if (!signResult.ok && handler.approval) {
      // ADR-0069: an allowance payment the Signer would not sign was never sent, so people decide on it instead.
      log.warn(
        { stage: 'sign', error: signResult.error },
        'an allowance payment was not signed; nothing was sent, so its calls go to approval',
      );
      await this.approvalFlow.admit(sender, members);
      return;
    }
    if (!signResult.ok) {
      log.warn({ stage: 'sign', error: signResult.error }, 'call(s) not signed');
      await this.failUnsent(members, chain, signResult.error);
      return;
    }

    // #20 (ADR-0041): write every member's Transaction down *before*
    // sending, under the hash the chain will report — so a crash or an
    // ambiguous failure after this point can never lose track of a
    // transaction that may land.
    const hashResult = handler.transactionHash(signResult.value);
    if (!hashResult.ok) {
      log.warn({ stage: 'transactionHash', error: hashResult.error }, 'call(s) failed');
      handler.discard?.(signResult.value);
      for (const { dispatch, callIndex } of members) {
        await this.store.recordCallFailure({
          dispatchId: dispatch.id,
          callIndex,
          chain,
          error: hashResult.error,
        });
      }
      return;
    }
    // One atomic write for every member: a crash can never leave a bundle half-recorded.
    const noted = await writeDown(handler, signResult.value, () =>
      this.store.createTransactions(
        members.map(({ dispatch, callIndex }) => ({
          dispatchId: dispatch.id,
          callIndex,
          chain,
          signedBytes: signResult.value,
          hash: hashResult.value,
        })),
      ),
    );

    const broadcastResult = await handler.broadcast(signResult.value);
    if (!broadcastResult.ok) {
      if (isAmbiguousBroadcastFailure(broadcastResult.error)) {
        // It may have reached the node: stays PENDING — polling, Base's
        // rebroadcast of the identical bytes, and abandonment resolve it.
        log.warn(
          { stage: 'broadcast', error: broadcastResult.error },
          'broadcast ambiguous — left PENDING',
        );
        return;
      }
      if (
        broadcastResult.error.code === 'NONCE_ALREADY_USED' &&
        handler.prepareResend !== undefined
      ) {
        await this.resolveTakenNonce(noted, false, log);
        return;
      }
      log.warn({ stage: 'broadcast', error: broadcastResult.error }, 'call(s) failed');
      for (const row of noted) await this.store.markFailed(row.id, broadcastResult.error);
      return;
    }

    log.info({ hash: broadcastResult.value.hash }, 'call(s) broadcast succeeded');
    for (const row of noted) {
      await this.store.recordSent(row.id, broadcastResult.value.hash, broadcastResult.value.sentAt);
    }
  }

  /**
   * The Funding Check (ADR-0024, ADR-0068): admits the claimed Dispatches
   * one at a time, in claim order, before any of their Calls are
   * prepared/signed/broadcast. Each Dispatch's requirement per payer and
   * asset comes from its items' original Payments (ADR-0028's DispatchItem),
   * never from decoding an opaque Call, plus what sending it costs
   * (ADR-0043). A `call`-type item (no Payment) adds nothing of its own: the
   * caller owns that data, not the engine (ADR-0018).
   *
   * A Dispatch fits when, for every requirement, what the Dispatches already
   * admitted from this batch use plus what it needs is within the balance
   * (less what open Proposals and signed x402 purchases hold back, ADR-0053,
   * ADR-0071). One that fits is admitted and its amounts count against the
   * next; one that doesn't fails whole, every item with the same
   * `INSUFFICIENT_FUNDS` naming the first short requirement, and the check
   * goes on to the next Dispatch. So one oversized Dispatch never fails the
   * small ones claimed with it (#132).
   *
   * Each balance is read once per batch. A read that fails, or a cost that
   * cannot be estimated, holds back every Dispatch that needs it, since an
   * unverifiable balance is exactly the "discover it one Call at a time"
   * outcome this check exists to prevent: an outage postpones it (ADR-0072),
   * anything else fails it. Returns which (dispatchId, callIndex) pairs were
   * held back either way, so the caller skips them.
   *
   * ADR-0069: for a Multisig Sender with an allowance it also decides, in the
   * same claim order, which Dispatches the allowance pays. The two belong
   * together: the route changes what sending costs, and a Dispatch that fails
   * here must not use up any of the allowance.
   */
  private async runFundingCheck(
    sender: CoordinatorSender,
    dispatches: Dispatch[],
  ): Promise<{ failedKeys: Set<string>; routes: AllowanceRoutes }> {
    const { handler } = sender;
    const { chain, address: senderAddress } = sender.ref;
    const approval = handler.approval;
    const failedKeys = new Set<string>();

    const balanceCache = new Map<string, Promise<Result<Balance, DispatchError>>>();
    const balanceOf = (address: string, asset: string) => {
      const key = `${address}\u0000${asset}`;
      let cached = balanceCache.get(key);
      if (!cached) {
        cached = handler.getBalance(address, asset);
        balanceCache.set(key, cached);
      }
      return cached;
    };

    // ADR-0053/0054: what this Sender's open Proposals already hold back, read once per holder per check.
    const committedCache = new Map<CommittedHolder, Promise<AssetAmount[]>>();
    const committedFor = (holder: CommittedHolder) => {
      let cached = committedCache.get(holder);
      if (!cached) {
        const window = sender.approvalRewatchWindowMs ?? this.approvalRewatchWindowMs;
        const timedOutSince = new Date(this.now().getTime() - window);
        cached = this.store.listCommitted(chain, holder, timedOutSince, senderAddress);
        committedCache.set(holder, cached);
      }
      return cached;
    };

    const promisedIn = promisedBy(this.store.purchases, handler, sender.ref);

    /** What the Dispatches admitted so far use, per requirement key. */
    const admitted = new Map<string, bigint>();

    const routes: AllowanceRoutes = new Map();
    const book = await this.openAllowanceBook(sender);
    const listsOnly = book !== null && (await this.paysFromListsOnly(sender));
    if (book && !book.ok) {
      this.logger.warn(
        { chain, sender: senderAddress, error: book.error },
        'the allowance could not be read; this batch goes to approval',
      );
    }

    for (const dispatch of dispatches) {
      const refs = dispatch.items.map((_item, callIndex) => ({ dispatch, callIndex }));
      const calls = dispatch.items.map((item) => item.call);
      const unlisted = listsOnly && dispatch.signedPayments === null;
      const plan = book?.ok && !unlisted ? book.value.plan(calls) : null;
      if (plan && !plan.fits) {
        this.logger.info(
          { chain, sender: senderAddress, dispatchId: dispatch.id, reason: plan.reason },
          'dispatch does not fit the allowance; it goes to approval',
        );
      }
      const requirements = await this.fundingRequirements(sender, dispatch, plan?.fits === true);
      if (!requirements.ok) {
        this.logger.warn(
          { chain, sender: senderAddress, dispatchId: dispatch.id, error: requirements.error },
          'funding check: networkCost failed, holding the dispatch back',
        );
        await this.failFundingItems(refs, requirements.error, failedKeys);
        continue;
      }

      let failure: DispatchError | null = null;
      for (const [key, { fundedBy, asset, required, holder }] of requirements.value) {
        // A Multisig Sender's payments come out of the vault or Safe, less what open Proposals already hold.
        const committedHolder: CommittedHolder | null = approval
          ? (holder ?? (fundedBy === null ? 'sender' : null))
          : null;
        const address = fundedBy ?? senderAddress;

        const balanceResult = await balanceOf(address, asset);
        if (!balanceResult.ok) {
          this.logger.warn(
            { chain, sender: senderAddress, asset, error: balanceResult.error },
            'funding check: getBalance failed, holding the dispatch back',
          );
          failure = balanceResult.error;
          break;
        }

        const committed = committedHolder
          ? BigInt(
              (await committedFor(committedHolder)).find((c) => c.asset === asset)?.amount ?? '0',
            )
          : 0n;
        const promised = fundedBy === null ? await promisedIn(asset) : 0n;
        const available = BigInt(balanceResult.value.amount) - committed - promised;
        const before = admitted.get(key) ?? 0n;
        if (before + required > available) {
          const short = (before + required - available).toString();
          this.logger.warn(
            {
              chain,
              sender: senderAddress,
              dispatchId: dispatch.id,
              asset,
              required: required.toString(),
              admitted: before.toString(),
              available: available.toString(),
              committed: committed.toString(),
              promised: promised.toString(),
              short,
            },
            'funding check: insufficient balance, failing the dispatch',
          );
          failure = {
            code: 'INSUFFICIENT_FUNDS',
            message: `insufficient ${asset} balance`,
            chainDetail:
              approval && committedHolder
                ? {
                    asset,
                    short,
                    holder: approval.holders[committedHolder],
                    address,
                    committed: committed.toString(),
                  }
                : fundedBy
                  ? { asset, short, fundedBy }
                  : { asset, short, ...(promised > 0n ? { promised: promised.toString() } : {}) },
          };
          break;
        }
      }

      if (failure) {
        await this.failFundingItems(refs, failure, failedKeys);
        continue;
      }
      for (const [key, { required }] of requirements.value) {
        admitted.set(key, (admitted.get(key) ?? 0n) + required);
      }
      if (book?.ok && plan?.fits) {
        book.value.take(calls, plan.limitIds);
        routes.set(dispatch.id, plan.limitIds);
      }
    }

    return { failedKeys, routes };
  }

  /**
   * One Dispatch's requirements, keyed by payer and asset: its payments, then
   * what sending its Calls costs, estimated for this Dispatch alone. Bundling
   * across Dispatches can make the sum of these estimates over-ask, which
   * ADR-0043 allows; it never under-asks.
   */
  private async fundingRequirements(
    sender: CoordinatorSender,
    dispatch: Dispatch,
    /** ADR-0069: the allowance pays it, so it costs a plain send, not a Proposal and its execution. */
    fromAllowance: boolean,
  ): Promise<Result<Map<string, FundingRequirement>, DispatchError>> {
    const { handler } = sender;
    const approval = handler.approval;
    const requirements = new Map<string, FundingRequirement>();

    for (const item of dispatch.items) {
      if (!item.payment) continue;
      const { asset, amount } = item.payment;
      // #11: a Bulk Call ERC-20 item spends its aggregator's balance, not the Sender's.
      const fundedBy = item.fundedBy ?? null;
      const key = requirementKey(fundedBy, asset);
      const existing = requirements.get(key);
      if (existing) existing.required += BigInt(amount);
      else requirements.set(key, { fundedBy, asset, required: BigInt(amount) });
    }

    // #40 (ADR-0043): what sending costs beyond the payments themselves (fees, rent), in the native asset.
    // ADR-0054: a Multisig Sender's cost is paid by the proposer key (member key or executor), not the vault or Safe.
    if (approval || handler.networkCost) {
      const calls = dispatch.items.map((item) => item.call);
      const cost = approval
        ? await estimateMultisigCost(approval, calls, sender.ref.address, fromAllowance)
        : await handler.networkCost?.(calls, sender.ref.address);
      if (cost && !cost.ok) return err(cost.error);
      if (cost) {
        const fundedBy = approval ? approval.proposerAddress : null;
        const key = requirementKey(fundedBy, cost.value.asset);
        const existing = requirements.get(key);
        requirements.set(key, {
          fundedBy,
          asset: cost.value.asset,
          required: (existing?.required ?? 0n) + BigInt(cost.value.amount),
          ...(approval ? { holder: 'proposer' as const } : {}),
        });
      }
    }

    return ok(requirements);
  }

  /** Records the same failure reason for every (dispatch, callIndex) a Funding Check requirement covers, unless an outage only postpones it, and marks each skipped in the caller's main processing loop. */
  private async failFundingItems(
    items: CallRef[],
    error: DispatchError,
    failedKeys: Set<string>,
  ): Promise<void> {
    for (const { dispatch, callIndex } of items) {
      if (failedKeys.has(callKey(dispatch.id, callIndex))) continue; // already failed by another requirement
      await this.failUnsent([{ dispatch, callIndex }], dispatch.chain, error);
      failedKeys.add(callKey(dispatch.id, callIndex));
    }
  }

  /**
   * relay-dispatch issue 01: claims up to `limit` queued RelayDispatches and
   * broadcasts each one's already-signed bytes exactly once — no
   * validateCall/prepare/sign step, nothing to build or sign, it already
   * arrived signed (ADR-0005/ADR-0031). No Funding Check either (nothing
   * here is the engine's own money) and no senderAddress (broadcast doesn't
   * need one). `pollPendingTransactions` below then tracks the resulting
   * Transaction to a terminal state exactly like a Managed Dispatch one.
   */
  /**
   * #20 (ADR-0041): resumes work a crashed worker claimed but never
   * finished. Only items with no Transaction are processed again — and
   * since nothing is ever sent without its Transaction written down first,
   * such an item was never sent, so this can't pay twice. Reclaimed items
   * skip the Funding Check (it ran at the original claim).
   */
  async reclaimStaleClaims(limit: number): Promise<void> {
    const claimedBefore = new Date(this.now().getTime() - STALE_CLAIM_MS);
    // A claim from before named Senders (or by a store call that named none) still needs its Sender.
    await this.assignUnassignedDispatches();

    for (const dispatch of await this.store.reclaimStaleDispatches(
      this.enabledChains,
      claimedBefore,
      limit,
    )) {
      if (this.inFlight.has(dispatch.id)) continue; // merely slow, not crashed: this Coordinator is still on it
      const sender = this.senderOfDispatch(dispatch);
      if (!sender) {
        this.logger.warn(
          { dispatchId: dispatch.id, chain: dispatch.chain, sender: dispatch.senderAddress },
          'a stale claim belongs to a Sender that is no longer configured; it resumes once that Sender is configured again',
        );
        continue;
      }
      const sent = new Set(
        (await this.store.listTransactions(dispatch.id)).map((t) => t.callIndex),
      );
      const unsent = dispatch.items
        .map((_, callIndex) => ({ dispatch, callIndex }))
        .filter(({ callIndex }) => !sent.has(callIndex));
      this.logger.warn(
        { dispatchId: dispatch.id, unsent: unsent.length },
        'reclaiming a stale claim',
      );
      this.inFlight.add(dispatch.id);
      try {
        if (sender.handler.approval) {
          await this.resumeMultisigCalls(sender, unsent);
        } else {
          await this.processSenderBatch(sender, unsent);
        }
        await this.requeuePostponed([dispatch]);
      } finally {
        this.release([dispatch]);
      }
    }

    for (const relayDispatch of await this.store.reclaimStaleRelayDispatches(
      this.enabledChains,
      claimedBefore,
      limit,
    )) {
      this.logger.warn(
        { relayDispatchId: relayDispatch.id },
        'reclaiming a stale relay dispatch claim',
      );
      await this.processRelayDispatch(relayDispatch);
    }
  }

  /**
   * ADR-0054, ADR-0069: a reclaimed Dispatch's unsent Calls, routed again from
   * what the allowance has left now. The ones that crashed worker did send are
   * written down, so they are neither here nor paid twice.
   */
  private async resumeMultisigCalls(sender: CoordinatorSender, unsent: CallRef[]): Promise<void> {
    const book = await this.openAllowanceBook(sender);
    const unlisted =
      unsent.some(({ dispatch }) => dispatch.signedPayments === null) &&
      (await this.paysFromListsOnly(sender));
    const calls = unsent.map(({ dispatch, callIndex }) => dispatch.items[callIndex]!.call);
    const plan = book?.ok && !unlisted ? book.value.plan(calls) : null;
    if (plan?.fits) {
      await this.payFromAllowance(
        sender,
        unsent.map((ref, i) => ({ ...ref, limitId: plan.limitIds[i]! })),
      );
    } else {
      await this.approvalFlow.admit(sender, unsent);
    }
  }

  /**
   * #20 review (ADR-0041): once, at worker start — hands each Chain
   * Handler that keeps an in-memory nonce counter the signed bytes of every
   * Transaction still in flight on its chain, so a restart never hands out
   * a nonce one of them (possibly written down but never sent) holds.
   */
  async restoreReservations(): Promise<void> {
    for (const chain of this.enabledChains) {
      for (const [handler, signed] of await this.inFlightByHandler(chain)) {
        if (!handler.restoreInFlight) continue;
        await handler.restoreInFlight(signed);
        this.logger.info(
          { chain: handler.chain, restored: signed.length },
          'restored handler state from in-flight transactions',
        );
      }
    }
  }

  /** The signed bytes of everything still in flight on `chain`, under the handler that sent each. Every handler of the chain is there. */
  private async inFlightByHandler(chain: Chain): Promise<Map<ChainHandler, string[]>> {
    const chainHandler = this.requireChainHandler(chain);
    const signedByHandler = new Map<ChainHandler, string[]>([[chainHandler, []]]);
    const add = (handler: ChainHandler, signed: string): void => {
      signedByHandler.set(handler, [...(signedByHandler.get(handler) ?? []), signed]);
    };
    for (const sender of this.senders.filter((s) => s.ref.chain === chain)) {
      signedByHandler.set(sender.handler, []);
    }
    // ADR-0060: each Sender's handler gets only its own Sender's transactions.
    for (const transaction of await this.store.listUnsettledTransactions(chain)) {
      if (transaction.signedBytes) add(await this.handlerFor(transaction), transaction.signedBytes);
    }
    // ADR-0054: a propose transaction written down but maybe never sent holds a nonce too.
    for (const proposal of await this.unsettledProposals(chain)) {
      const sender = this.senderByKey.get(
        senderKey({ chain, address: proposal.senderAddress as SenderAddress }),
      );
      if (proposal.proposeSignedBytes)
        add(sender?.handler ?? chainHandler, proposal.proposeSignedBytes);
    }
    return signedByHandler;
  }

  /** `chain`'s Proposals that are not yet settled (`noted`, `open` or `executing`). */
  private async unsettledProposals(chain: Chain) {
    if (!this.senders.some((s) => s.ref.chain === chain && s.handler.approval)) return [];
    // Postgres's timestamptz stops at year 294276; JavaScript's latest Date is past it.
    const farFuture = new Date('9999-12-31T00:00:00.000Z');
    const proposals = await this.store.listProposalsDue([chain], farFuture, 10_000);
    return proposals.filter((p) => ['noted', 'open', 'executing'].includes(p.phase));
  }

  /**
   * #57: work on a chain that is not enabled is never loaded, so it waits
   * silently. This names each such chain and how much is waiting, so an
   * operator can see why it isn't moving.
   */
  async reportWorkOnDisabledChains(): Promise<void> {
    const disabled = CHAINS.filter((chain) => !this.chainHandlers.has(chain));
    if (disabled.length === 0) return;
    for (const [chain, waiting] of await this.store.countWaitingWork(disabled)) {
      this.logger.warn(
        { chain, waiting },
        'work is waiting on a chain that is not enabled; it resumes once the chain is enabled again',
      );
    }
  }

  async processQueuedRelayDispatches(limit: number): Promise<void> {
    const relayDispatches = await this.store.claimQueuedRelayDispatches(this.enabledChains, limit);
    if (relayDispatches.length === 0) {
      this.logger.debug({ limit }, 'no queued relay dispatches to claim');
      return;
    }
    this.logger.info(
      { count: relayDispatches.length, relayDispatchIds: relayDispatches.map((r) => r.id) },
      'claimed queued relay dispatches',
    );

    for (const relayDispatch of relayDispatches) {
      await this.processRelayDispatch(relayDispatch);
    }
  }

  private async processRelayDispatch(relayDispatch: RelayDispatch): Promise<void> {
    const handler = this.requireChainHandler(relayDispatch.chain);
    const log = this.logger.child({
      relayDispatchId: relayDispatch.id,
      chain: relayDispatch.chain,
    });

    // #20 (ADR-0041): written down (and linked) before it is ever sent.
    const hashResult = handler.transactionHash(relayDispatch.signedTransaction);
    if (!hashResult.ok) {
      log.warn({ error: hashResult.error }, 'relay dispatch hash failed');
      const failed = await this.store.recordCallFailure({
        dispatchId: relayDispatch.id,
        callIndex: 0,
        chain: relayDispatch.chain,
        error: hashResult.error,
      });
      await this.store.setRelayDispatchTransaction(relayDispatch.id, failed.id);
      return;
    }
    const transaction = await this.store.createTransaction({
      dispatchId: relayDispatch.id,
      callIndex: 0,
      chain: relayDispatch.chain,
      signedBytes: relayDispatch.signedTransaction,
      hash: hashResult.value,
    });
    await this.store.setRelayDispatchTransaction(relayDispatch.id, transaction.id);

    let broadcastResult: Awaited<ReturnType<ChainHandler['broadcast']>> | undefined;
    // Once any attempt may have reached the node, a later refusal can mean
    // "it already arrived" ("already known", "nonce too low").
    let sawAmbiguous = false;
    for (let attempt = 0; attempt < RELAY_BROADCAST_MAX_ATTEMPTS; attempt++) {
      log.debug({ attempt }, 'broadcasting relay dispatch');
      broadcastResult = await handler.broadcast(relayDispatch.signedTransaction);
      if (broadcastResult.ok) break;
      if (isAmbiguousBroadcastFailure(broadcastResult.error)) sawAmbiguous = true;
      if (
        attempt === RELAY_BROADCAST_MAX_ATTEMPTS - 1 ||
        !isTransientBroadcastFailure(broadcastResult.error)
      ) {
        break;
      }
      log.warn(
        { attempt, error: broadcastResult.error },
        'transient relay dispatch broadcast failure, retrying with identical bytes',
      );
      await this.sleep(RELAY_BROADCAST_RETRY_BASE_DELAY_MS * 2 ** attempt);
    }

    if (broadcastResult?.ok === true) {
      log.info({ hash: broadcastResult.value.hash }, 'relay dispatch broadcast succeeded');
      await this.store.recordSent(
        transaction.id,
        broadcastResult.value.hash,
        broadcastResult.value.sentAt,
      );
      return;
    }
    const error = broadcastResult?.error ?? {
      code: 'RPC_UNAVAILABLE' as const,
      message: 'broadcast was never attempted',
    };
    if (sawAmbiguous || isAmbiguousBroadcastFailure(error)) {
      log.warn({ error }, 'relay dispatch broadcast ambiguous — left PENDING');
      return;
    }
    log.warn({ error }, 'relay dispatch broadcast failed');
    await this.store.markFailed(transaction.id, error);
  }

  /**
   * Advances up to `limit` still-PENDING Transactions: checks on-chain
   * status via the Chain Handler, and — with Retry Policy off — marks one
   * ABANDONED once it's been PENDING longer than its chain's timeout. That
   * timeout applies even when the status check itself fails (e.g. RPC
   * unavailable) — elapsed time is all ADR-0004 measures, so a chain having
   * connectivity trouble must not silently suppress abandonment forever.
   * #9 (ADR-0037): on a chain opted into `stuckHandling`, a transaction pending
   * past `stuckAfterMs` is fee-bumped or rebroadcast first (see
   * handleIfStuck), and Retry Policy on suppresses abandonment only while
   * it can still be bumped.
   */
  async pollPendingTransactions(limit: number): Promise<void> {
    this.bundleStatusCache.clear();
    const pending = await this.store.listPendingTransactions(this.enabledChains, limit);
    this.logger.debug({ count: pending.length, limit }, 'polling pending transactions');

    // A bundled broadcast's member rows share one hash: once one of them
    // has been bumped/rebroadcast (for all of them), the rest of this
    // tick's stale copies must not act on that hash again.
    const handledHashes = new Set<string>();
    const expired = new Map<ChainHandler, Transaction[]>();
    for (const transaction of pending) {
      if (transaction.hash && handledHashes.has(transaction.hash)) continue;
      const outcome = await this.resolvePendingTransaction(transaction);
      if (outcome === 'expired') {
        const handler = await this.handlerFor(transaction);
        expired.set(handler, [...(expired.get(handler) ?? []), transaction]);
      }
      if (outcome && transaction.hash) handledHashes.add(transaction.hash);
    }

    // ADR-0042, mainnet review: each resubmission's send can wait out a
    // whole validity window, so they share their Sender's send pool
    // (ADR-0044, ADR-0060), every Sender's at once, rather than stalling the
    // tick one by one.
    await Promise.all(
      [...expired].map(([handler, transactions]) =>
        inPool(transactions, handler.maxConcurrentSends, (transaction) =>
          this.resubmitExpired(transaction, this.transactionLogger(transaction)),
        ),
      ),
    );
    await this.watchNonces();
  }

  /** What each Sender's chain shows about its nonces. Never fails the poll: a failed read is tried again on the next pass. */
  private async watchNonces(): Promise<void> {
    await Promise.all(
      this.senders.map(async (sender) => {
        const log = this.logger.child({ chain: sender.ref.chain, sender: sender.ref.address });
        try {
          await this.detectForeignNonces(sender, log);
          await this.recoverNonces(sender, log);
        } catch (cause) {
          log.warn({ err: cause }, "could not check this Sender's nonces");
        }
      }),
    );
  }

  /** #172 (ADR-0064): records the nonces a plain Sender's chain shows another sender used. */
  private async detectForeignNonces(sender: CoordinatorSender, log: Logger): Promise<void> {
    if (!sender.handler.foreignNonces || sender.handler.approval) return;
    const found = await sender.handler.foreignNonces();
    if (found.ok) await this.recordForeignNonces(sender, found.value);
    else log.debug({ error: found.error }, 'could not check for another sender');
  }

  /** ADR-0039: takes back the nonces of transactions the network dropped, which every later one waits behind. */
  private async recoverNonces(sender: CoordinatorSender, log: Logger): Promise<void> {
    if (!sender.handler.recoverNonces) return;
    const recovered = await sender.handler.recoverNonces(
      async () => (await this.inFlightByHandler(sender.ref.chain)).get(sender.handler) ?? [],
    );
    if (!recovered.ok) {
      log.debug({ error: recovered.error }, 'could not check for dropped nonces');
    } else if (recovered.value.length > 0) {
      log.warn(
        { nonces: recovered.value },
        'the network dropped transactions at these nonces; the next payments use them again',
      );
    }
  }

  /** Warns once for each run of consecutive nonces not seen before. */
  private async recordForeignNonces(sender: CoordinatorSender, nonces: number[]): Promise<void> {
    if (nonces.length === 0) return;
    const added = await this.store.recordForeignNonces(sender.ref, nonces, this.now());
    for (const [first, last] of consecutiveRuns(added)) {
      this.logger.warn(
        {
          chain: sender.ref.chain,
          sender: sender.ref.address,
          nonces: [first, last],
          count: last - first + 1,
        },
        `another sender used this Sender's wallet: ${first === last ? `nonce ${first} was` : `nonces ${first} to ${last} were`} not sent by this engine. Only this engine may send from a Sender`,
      );
    }
  }

  /**
   * issue 10 (ADR-0004/CONTEXT.md): "the engine keeps a low-frequency
   * background check running for [an ABANDONED transaction], for a
   * bounded window, and reports if it does [confirm]." Deliberately a
   * separate method from pollPendingTransactions, not a second branch
   * inside it — the whole point is a genuinely different (much slower)
   * cadence, which the caller controls simply by calling this less often,
   * not by any state this method itself has to track. A transaction
   * whose abandonedAt has aged out of the bounded window is silently
   * excluded by the store query below and never looked at again — that's
   * not a bug, it's "stopped watching" finally meaning it. Checks up to
   * `limit`, longest unchecked first, and returns whether there may be more:
   * passing `uncheckedSince` lets the caller page through them all once.
   */
  async rewatchAbandonedTransactions(limit: number, uncheckedSince?: Date): Promise<boolean> {
    const notAbandonedBefore = new Date(this.now().getTime() - this.abandonedRewatchWindowMs);
    this.bundleStatusCache.clear();
    const abandoned = await this.store.listAbandonedTransactions(
      this.enabledChains,
      limit,
      notAbandonedBefore,
      uncheckedSince,
    );
    this.logger.debug({ count: abandoned.length, limit }, 'rewatching abandoned transactions');

    for (const transaction of abandoned) {
      await this.resolveAbandonedTransaction(transaction);
    }
    return abandoned.length === limit;
  }

  /**
   * base-chain-handler issue 07: a pure background safety net for a chain
   * (today, only 'base') whose `getStatus` reports CONFIRMED before real
   * finality, trading speed for a small reorg window — never gates or
   * delays the initial CONFIRMED report itself (a wholly separate method,
   * never called from processChainBatch/resolvePendingTransaction). Chains
   * absent from `reorgRecheckWindowMs` (e.g. 'solana', whose own commitment
   * levels already cover this) are never touched by this loop at all. A
   * Transaction whose `confirmedAt` has aged past its own chain's window is
   * silently excluded from `listRecentlyConfirmedTransactions` below and
   * never looked at again — same "stopped watching, finally meaning it"
   * discipline as `rewatchAbandonedTransactions`, and pages the same way.
   */
  async recheckRecentlyConfirmedTransactions(
    limit: number,
    uncheckedSince?: Date,
  ): Promise<boolean> {
    let more = false;
    for (const [chain, windowMs] of this.reorgRecheckWindowMs) {
      const notConfirmedBefore = new Date(this.now().getTime() - windowMs);
      const confirmed = await this.store.listRecentlyConfirmedTransactions(
        chain,
        limit,
        notConfirmedBefore,
        uncheckedSince,
      );
      this.logger.debug(
        { chain, count: confirmed.length, limit },
        'rechecking recently confirmed transactions',
      );

      // A bundle's Transactions are reopened together, so the rest of this page's copies of them are stale.
      const reopened = new Set<string>();
      for (const transaction of confirmed) {
        if (transaction.hash && reopened.has(transaction.hash)) continue;
        const gone = await this.recheckConfirmedTransaction(transaction);
        if (gone && transaction.hash) reopened.add(transaction.hash);
      }
      more ||= confirmed.length === limit;
    }
    return more;
  }

  /**
   * Re-asks `getStatus` for a hash already persisted as CONFIRMED — the
   * exact same call `tryResolveByStatus` makes for a PENDING one, just
   * aimed at a different starting state. Still CONFIRMED: nothing to do,
   * it'll simply age out of the window above eventually. Now FAILED: a
   * genuine, if rare, possibility after a reorg re-orders execution: marks
   * it failed for real. No longer found at all (`getStatus` reports
   * PENDING again): the receipt is gone — reopens it back to PENDING so it
   * re-enters the normal poll/abandonment lifecycle rather than being left
   * silently, permanently wrong. A `getStatus` failure (e.g. RPC hiccup)
   * is not evidence of a reorg and leaves the Transaction untouched — the
   * next cadence tries again. Returns whether it was reopened.
   */
  private async recheckConfirmedTransaction(transaction: Transaction): Promise<boolean> {
    if (!transaction.hash) {
      throw new Error(`Transaction ${transaction.id} is CONFIRMED but has no hash.`);
    }
    const log = this.transactionLogger(transaction).child({ reorgRecheck: true });
    const handler = await this.handlerFor(transaction);
    const statusResult = await handler.getStatus(transaction.hash);

    if (!statusResult.ok) {
      log.warn({ error: statusResult.error }, 'reorg recheck: status check failed, leaving as-is');
      return false;
    }
    if (statusResult.value === 'CONFIRMED') {
      log.debug('reorg recheck: still confirmed');
      return false;
    }
    if (statusResult.value === 'FAILED') {
      if (transaction.proposalId) {
        // ADR-0053: a proposal whose execute was reorged out may be executable again, so never FAILED.
        await this.approvalFlow.abandonAfterReorg(transaction);
        return false;
      }
      log.warn('reorg recheck: now reports failed after a reorg — marking failed');
      await this.store.markFailed(transaction.id, {
        code: 'CHAIN_REJECTED',
        message: `${transaction.chain} reported this transaction as failed on reorg re-check`,
      });
      return false;
    }

    // statusResult.value === 'PENDING': the receipt this handler once
    // reported is no longer found — a reorg dropped it.
    log.warn('reorg recheck: receipt no longer found — reopening');
    await this.reopenAfterReorg(handler, transaction.hash);
    return true;
  }

  /**
   * ADR-0037: a reorg took back the receipt of `hash`, so everything it settled
   * is open again: every Call of its bundle, failed ones included, and each
   * Call's other versions at the same nonce, which may land in its place.
   */
  private async reopenAfterReorg(handler: ChainHandler, hash: string): Promise<void> {
    const settled = (await this.store.listTransactionsByHash(hash)).filter(
      (t) => t.status === 'CONFIRMED' || (t.status === 'FAILED' && t.proposalId === null),
    );
    const dropped: string[] = [];
    const byDispatch = new Map<string, Promise<Transaction[]>>();
    for (const { dispatchId, callIndex, signedBytes } of settled) {
      const nonce = signedBytes ? handler.nonceOf?.(signedBytes) : undefined;
      if (nonce === undefined) continue;
      const rows = byDispatch.get(dispatchId) ?? this.store.listTransactions(dispatchId);
      byDispatch.set(dispatchId, rows);
      for (const other of await rows) {
        if (
          other.callIndex === callIndex &&
          other.status === 'DROPPED' &&
          other.signedBytes &&
          handler.nonceOf?.(other.signedBytes) === nonce
        ) {
          dropped.push(other.id);
        }
      }
    }
    await this.store.reopenTransactions(
      settled.map((t) => t.id),
      dropped,
    );
  }

  /** Returns whether stuck handling acted on this transaction's hash, or `'expired'` for the caller to resubmit — either way its bundled siblings skip it this tick. */
  private async resolvePendingTransaction(transaction: Transaction): Promise<boolean | 'expired'> {
    const log = this.transactionLogger(transaction);
    const resolved = await this.tryResolveVersions(transaction, log);
    if (resolved === 'expired') return 'expired';
    if (resolved) return false;

    const stuck = await this.handleIfStuck(transaction, log);
    if (stuck === 'superseded') return true; // a newer version, or a settled one, carries it from here

    // Either still PENDING on-chain, or the status check itself failed (e.g.
    // RPC unavailable) — either way, fall through to the ABANDONED timeout.
    // That timeout is a pure elapsed-time decision (ADR-0004: "the engine
    // stopped watching without a definitive outcome"), so it must not be
    // gated behind a successful status check — a chain having connectivity
    // trouble is exactly a case where the engine should eventually stop
    // watching, not one where the timeout silently never fires.
    await this.maybeAbandon(transaction, log);
    return stuck === 'handled';
  }

  /**
   * #9 (ADR-0037): acts on a transaction still PENDING `stuckAfterMs` after
   * its latest broadcast, on a chain opted into `stuckHandling`. Bumps it when it
   * can still be bumped; otherwise (Retry Policy off, a Relay Dispatch, the
   * cap reached, or a bump attempt that just failed) rebroadcasts its
   * identical bytes — free, and a no-op for the chain if it already has
   * them. A `NONCE_ALREADY_USED` bump failure means some version already
   * landed, or another sender took the nonce: stop bumping, and let
   * resolution or the rebroadcast's answer (ADR-0064) settle it.
   */
  private async handleIfStuck(
    transaction: Transaction,
    log: Logger,
  ): Promise<'none' | 'superseded' | 'handled'> {
    const config = this.stuckHandling.get(transaction.chain);
    const lastSentAt = transaction.lastBroadcastAt ?? transaction.broadcastAt;
    if (!config || !lastSentAt) return 'none';
    if (this.now().getTime() - lastSentAt.getTime() < config.stuckAfterMs) return 'none';

    const sender = await this.senderOfTransaction(transaction);
    if (
      sender &&
      this.canStillBump(transaction, sender) &&
      (await this.retryPolicyFor(transaction))
    ) {
      const outcome = await this.bump(transaction, sender, config, log);
      if (outcome !== 'failed') return outcome;
    }
    return (await this.rebroadcast(transaction, log)) ? 'superseded' : 'handled';
  }

  /**
   * Whether this transaction's chain can bump it, its Sender is configured
   * (only its own key can sign a replacement) and its Call hasn't used up its
   * bump attempts — Retry Policy aside.
   */
  private canStillBump(transaction: Transaction, sender: CoordinatorSender | undefined): boolean {
    const config = this.stuckHandling.get(transaction.chain);
    return (
      config !== undefined &&
      sender?.handler.prepareReplacement !== undefined &&
      transaction.feeBumpAttempts < config.maxFeeBumps
    );
  }

  private async bump(
    transaction: Transaction,
    sender: CoordinatorSender,
    config: StuckHandlingConfig,
    log: Logger,
  ): Promise<'superseded' | 'handled' | 'failed'> {
    const { hash, signedBytes } = this.requireBroadcast(transaction);
    const { handler } = sender;
    const senderAddress = signingAddress(sender);
    const members = await this.pendingMembersOf(hash);
    const recordAttempts = async (feeBumpAttempts: number) => {
      for (const member of members) await this.store.setFeeBumpAttempts(member.id, feeBumpAttempts);
    };

    const stopBumping = async (error: DispatchError): Promise<boolean> => {
      const reason = BUMPING_STOPS_ON[error.code];
      if (reason === undefined) return false;
      log.info({ error }, `fee-bump: ${reason}, bumping stops`);
      await recordAttempts(config.maxFeeBumps);
      return true;
    };

    const prepared = await handler.prepareReplacement!(signedBytes, senderAddress);
    const signed = prepared.ok
      ? await handler.sign(prepared.value, senderAddress, await this.paymentListsFor(members))
      : prepared;
    if (!signed.ok && (await stopBumping(signed.error))) return 'handled';
    const replacementHash = signed.ok ? handler.transactionHash(signed.value) : signed;
    if (!signed.ok || !replacementHash.ok) {
      const error = !replacementHash.ok ? replacementHash.error : undefined;
      log.warn(
        { error, feeBumpAttempts: transaction.feeBumpAttempts + 1 },
        'fee-bump attempt failed — counted against the cap, retried next time it is stuck',
      );
      await recordAttempts(transaction.feeBumpAttempts + 1);
      return 'failed';
    }

    // #20 (ADR-0041): the replacement is written down before it is sent, for every member in one step.
    const replacements = await this.store.replaceTransactions(
      members.map((m) => m.id),
      { signedBytes: signed.value, hash: replacementHash.value },
    );
    if (!replacements) {
      log.warn('fee-bump: already replaced or settled elsewhere — nothing sent');
      return 'superseded';
    }
    const broadcast = await handler.broadcast(signed.value);
    if (broadcast.ok) {
      log.info(
        { replacementHash: broadcast.value.hash },
        'fee-bump: replacement broadcast at the same nonce',
      );
      for (const replacement of replacements)
        await this.store.recordSent(replacement.id, broadcast.value.hash, broadcast.value.sentAt);
      return 'superseded';
    }
    if (isAmbiguousBroadcastFailure(broadcast.error)) {
      // It may have reached the node (or is already pooled): the replacement stays written down, PENDING.
      log.warn(
        { error: broadcast.error },
        'fee-bump: replacement broadcast ambiguous — left PENDING',
      );
      return 'superseded';
    }
    // Definitely refused: undo it, so the original is the live version again.
    await this.store.undoReplacements(replacements.map((r) => r.id));
    if (await stopBumping(broadcast.error)) return 'handled';
    log.warn(
      { error: broadcast.error, feeBumpAttempts: transaction.feeBumpAttempts + 1 },
      'fee-bump attempt failed — counted against the cap, retried next time it is stuck',
    );
    await recordAttempts(transaction.feeBumpAttempts + 1);
    return 'failed';
  }

  /**
   * ADR-0042: this transaction provably can never land, so its Calls are
   * resubmitted as a new Transaction — every PENDING row sharing the hash
   * together, since a bundle expires as one. The Calls are re-prepared
   * from the Dispatch, and each new Transaction is written down before it
   * is sent (ADR-0041). The dead predecessor is DROPPED at once. A Relay
   * Dispatch (no key) or a Call out of resubmissions is FAILED instead.
   */
  private async resubmitExpired(transaction: Transaction, log: Logger): Promise<void> {
    const { hash } = this.requireBroadcast(transaction);
    const chain = transaction.chain;
    const members = await this.pendingMembersOf(hash);
    // ADR-0054: an execute transaction is rebuilt by the approval capability, not from the Dispatch's items.
    if (members.some((m) => m.proposalId !== null)) {
      await this.approvalFlow.resubmitExpiredExecution(members, MAX_EXPIRY_RESUBMISSIONS, log);
      return;
    }
    // ADR-0060: a bundle never mixes Senders, so the first member's Sender re-signs them all.
    const sender = await this.senderOfTransaction(transaction);
    const refs: { member: Transaction; call: Call }[] = [];
    for (const member of members) {
      const call = (await this.store.getDispatch(member.dispatchId))?.items[member.callIndex]?.call;
      // No Dispatch: a Relay Dispatch — only its own signer could re-sign it. No Sender: one no longer configured.
      if (!call || !sender || member.feeBumpAttempts >= MAX_EXPIRY_RESUBMISSIONS) {
        log.warn(
          { transactionId: member.id, resubmissions: member.feeBumpAttempts },
          'expired transaction not resubmitted — failed',
        );
        await this.store.markFailed(member.id, expiredError(chain));
        continue;
      }
      refs.push({ member, call });
    }
    if (refs.length === 0 || !sender) return;

    const { handler } = sender;
    const senderAddress = signingAddress(sender);
    const calls = refs.map((r) => r.call);
    const prepared = handler.approval
      ? await this.prepareFromAllowance(sender, calls, new Set(members.map((m) => m.id)))
      : await handler.prepare(calls, senderAddress);
    if (!prepared.ok && handler.approval && prepared.error.code === 'RPC_UNAVAILABLE') {
      // ADR-0069: the original can't land, so nothing is lost by asking the chain again next tick.
      log.warn(
        { error: prepared.error },
        'allowance unreadable — still pending, retried next tick',
      );
      return;
    }
    if (!prepared.ok) {
      log.warn({ error: prepared.error }, 'resubmission prepare failed — failed');
      for (const { member } of refs) await this.store.markFailed(member.id, prepared.error);
      return;
    }

    const expired = refs.map((r) => r.member);
    for (const chunk of chunksOf(prepared.value, expired, chain)) {
      const signed = await handler.sign(
        chunk.prepared,
        senderAddress,
        await this.paymentListsFor(chunk.members),
      );
      if (!signed.ok && signed.error.code === 'SIGNER_REFUSED') {
        // ADR-0046: refused on purpose, so retrying cannot help, and the original can never land.
        log.warn({ error: signed.error }, 'resubmission refused by the Signer — failed');
        for (const member of chunk.members) await this.store.markFailed(member.id, signed.error);
        continue;
      }
      if (!signed.ok && signed.error.code === 'ALREADY_SENT') {
        await this.abandonAlreadySent(chunk.members, signed.error, log);
        continue;
      }
      const newHash = signed.ok ? handler.transactionHash(signed.value) : signed;
      if (!signed.ok || !newHash.ok) {
        // The original can't land, so nothing is lost: retried next tick.
        log.warn(
          { error: newHash.ok ? undefined : newHash.error },
          'resubmission signing failed — still pending, retried next tick',
        );
        continue;
      }

      // ADR-0041: written down before it is sent. The expired original is dead.
      const replacements = await this.store.replaceTransactions(
        chunk.members.map((m) => m.id),
        { signedBytes: signed.value, hash: newHash.value },
        {},
      );
      if (!replacements) {
        log.warn('resubmission: already replaced or settled elsewhere — nothing sent');
        continue;
      }
      const broadcast = await handler.broadcast(signed.value);
      if (broadcast.ok) {
        log.info({ resubmittedHash: broadcast.value.hash }, 'expired transaction resubmitted');
        for (const replacement of replacements)
          await this.store.recordSent(replacement.id, broadcast.value.hash, broadcast.value.sentAt);
      } else if (isAmbiguousBroadcastFailure(broadcast.error)) {
        log.warn({ error: broadcast.error }, 'resubmission broadcast ambiguous — left PENDING');
      } else {
        log.warn({ error: broadcast.error }, 'resubmission refused — failed');
        for (const replacement of replacements)
          await this.store.markFailed(replacement.id, broadcast.error);
      }
    }
  }

  /**
   * ADR-0069: allowance payments whose transaction expired, built again if the
   * allowance still covers them. If it no longer does they fail: nothing was
   * paid, so the caller may send them again and have them approved.
   */
  private async prepareFromAllowance(
    sender: CoordinatorSender,
    calls: Call[],
    replacing: ReadonlySet<string>,
  ): Promise<Result<PreparedTransaction[], DispatchError>> {
    const book = await this.openAllowanceBook(sender, replacing);
    if (book && !book.ok) return book;
    const plan = book?.value.plan(calls);
    const allowance = sender.handler.approval?.allowance;
    if (!allowance || !plan?.fits) {
      return err({
        code: 'CHAIN_REJECTED',
        message: `the payment expired unpaid and the allowance no longer covers it (${plan && !plan.fits ? plan.reason : 'the allowance is turned off'}); send it again to have it approved`,
      });
    }
    return allowance.prepare(calls.map((call, i) => ({ call, limitId: plan.limitIds[i]! })));
  }

  /** Returns whether the rebroadcast's answer took the transaction out of PENDING (ADR-0064). */
  private async rebroadcast(transaction: Transaction, log: Logger): Promise<boolean> {
    const { hash, signedBytes } = this.requireBroadcast(transaction);
    const result = await (await this.handlerFor(transaction)).broadcast(signedBytes);
    // A refused resend — e.g. "already known", or "nonce too low" once some
    // version landed — is never evidence against the transaction on its own
    // (resolution/timeout decide), but it's still recorded as an Attempt:
    // that's what restarts the stuck clock, so a stuck transaction is
    // resent once per stuckAfterMs, never once per tick.
    if (result.ok) log.debug('rebroadcast identical bytes');
    else log.info({ error: result.error }, 'rebroadcast not accepted — still pending');
    const members = await this.pendingMembersOf(hash);
    for (const member of members) {
      await this.store.recordBroadcast(
        member.id,
        result.ok ? result.value.hash : hash,
        result.ok ? undefined : result.error,
      );
    }
    if (result.ok || result.error.code !== 'NONCE_ALREADY_USED') return false;
    const polled = members.find((m) => m.id === transaction.id) ?? transaction;
    return this.resolveTakenNonce([polled, ...members.filter((m) => m !== polled)], true, log);
  }

  /**
   * ADR-0064: the node answered "nonce too low" for `members`, the PENDING
   * rows sharing one hash, the first being the one polled. Reads a receipt
   * for every version of the Call, and only once none can have landed sends
   * the same Calls again at a fresh nonce. Returns whether the rows stopped
   * being PENDING.
   */
  private async resolveTakenNonce(
    members: Transaction[],
    everSent: boolean,
    log: Logger,
  ): Promise<boolean> {
    const [latest] = members;
    if (!latest || members.some((m) => m.proposalId !== null)) return false;
    const sender = await this.senderOfTransaction(latest);
    if (!sender?.handler.prepareResend) return false;
    const { handler } = sender;

    const versions = await this.versionsOf(latest);
    const reads = await Promise.all(
      versions.map(async (version): Promise<VersionRead> => {
        const status = await handler.getStatus(this.requireBroadcast(version).hash);
        if (!status.ok) return 'unreadable';
        return status.value === 'CONFIRMED' || status.value === 'FAILED' ? 'landed' : 'no_receipt';
      }),
    );
    const resends = (await this.store.listTransactions(latest.dispatchId)).filter(
      (t) => t.callIndex === latest.callIndex && isTakenNonceDrop(t),
    ).length;
    const answers = everSent
      ? (await this.store.listAttempts(latest.dispatchId)).filter(
          (a) => a.transactionId === latest.id && a.error?.code === 'NONCE_ALREADY_USED',
        ).length
      : 1;
    const decision = decideTakenNonce({ everSent, answers, versions: reads, resends });
    log.info({ decision, versions: reads, answers, resends }, 'nonce too low: decided');

    if (decision === 'confirmed' || decision === 'wait') return false;
    if (decision === 'fail') {
      for (const member of members) {
        await this.store.markFailed(member.id, takenNonceLimitError(resends));
      }
      return true;
    }
    return this.resendTakenNonce(members, sender, log);
  }

  /** ADR-0064: the same Calls at a fresh nonce, as a new Transaction written down before it is sent (ADR-0041). */
  private async resendTakenNonce(
    members: Transaction[],
    sender: CoordinatorSender,
    log: Logger,
  ): Promise<boolean> {
    const { handler } = sender;
    const senderAddress = signingAddress(sender);
    const [latest] = members;
    if (!latest || !handler.prepareResend) return false;
    const { signedBytes } = this.requireBroadcast(latest);

    const reprice = await this.retryPolicyFor(latest);
    const prepared = await handler.prepareResend(signedBytes, senderAddress, { reprice });
    const signed = prepared.ok
      ? await handler.sign(prepared.value, senderAddress, await this.paymentListsFor(members))
      : prepared;
    if (!signed.ok && signed.error.code === 'SIGNER_REFUSED') {
      // ADR-0046: refused on purpose, and the original can never land.
      log.warn({ error: signed.error }, 'resend refused by the Signer — failed');
      for (const member of members) await this.store.markFailed(member.id, signed.error);
      return true;
    }
    if (!signed.ok && signed.error.code === 'ALREADY_SENT') {
      await this.abandonAlreadySent(members, signed.error, log);
      return true;
    }
    const hash = signed.ok ? handler.transactionHash(signed.value) : signed;
    if (!signed.ok || !hash.ok) {
      if (signed.ok) handler.discard?.(signed.value);
      // The original can't land, so nothing is lost: the next "nonce too low" tries again.
      log.warn({ error: hash.ok ? undefined : hash.error }, 'resend not signed — still pending');
      return false;
    }

    const takenNonce = handler.nonceOf?.(signedBytes);
    const resentNonce = handler.nonceOf?.(signed.value);
    // Fee-bump versions at the taken nonce can never land either.
    const older = await Promise.all(
      members.map((m) => this.store.listReplacedVersions(m.dispatchId, m.callIndex)),
    );
    const replacements = await writeDown(handler, signed.value, () =>
      this.store.replaceTransactions(
        members.map((m) => m.id),
        { signedBytes: signed.value, hash: hash.value },
        {
          reason: takenNonceDrop(takenNonce, resentNonce),
          olderVersionIds: older.flat().map((version) => version.id),
        },
      ),
    );
    if (!replacements) {
      log.warn('resend: already replaced or settled elsewhere — nothing sent');
      return true;
    }

    const broadcast = await handler.broadcast(signed.value);
    if (broadcast.ok) {
      log.info(
        { takenNonce, resentNonce, resentHash: broadcast.value.hash },
        'nonce taken by another sender — sent again at a fresh nonce',
      );
      for (const replacement of replacements)
        await this.store.recordSent(replacement.id, broadcast.value.hash, broadcast.value.sentAt);
    } else if (broadcast.error.code === 'NONCE_ALREADY_USED') {
      await this.resolveTakenNonce(replacements, false, log);
    } else if (isAmbiguousBroadcastFailure(broadcast.error)) {
      log.warn({ error: broadcast.error }, 'resend broadcast ambiguous — left PENDING');
    } else {
      log.warn({ error: broadcast.error }, 'resend refused — failed');
      for (const replacement of replacements)
        await this.store.markFailed(replacement.id, broadcast.error);
    }
    return true;
  }

  /**
   * ADR-0070: the chain has a transaction for these payments, so they are never
   * sent again, and never FAILED, which would tell the caller nobody was paid.
   * The error names the transaction, and the re-watch still confirms this one
   * if it turns out to be the same.
   */
  private async abandonAlreadySent(
    members: readonly Transaction[],
    error: DispatchError,
    log: Logger,
  ): Promise<void> {
    log.warn({ error }, 'already sent; abandoned instead of sent again');
    for (const member of members) await this.store.markAbandoned(member.id, error);
  }

  /** ADR-0070: the signed payment lists the Calls of `members` came from. */
  private async paymentListsFor(
    members: readonly Transaction[],
  ): Promise<PaymentListUse[] | undefined> {
    const refs: CallRef[] = [];
    for (const { dispatchId, callIndex } of members) {
      const dispatch = await this.store.getDispatch(dispatchId);
      if (dispatch) refs.push({ dispatch, callIndex });
    }
    return paymentListsOf(refs);
  }

  /** Every still-PENDING Transaction sharing `hash` — several when one bundled broadcast covered several Calls. */
  private async pendingMembersOf(hash: string): Promise<Transaction[]> {
    return (await this.store.listTransactionsByHash(hash)).filter((t) => t.status === 'PENDING');
  }

  private requireBroadcast(transaction: Transaction): { hash: string; signedBytes: string } {
    if (!transaction.hash || !transaction.signedBytes) {
      throw new Error(`Transaction ${transaction.id} is PENDING but was never broadcast.`);
    }
    return { hash: transaction.hash, signedBytes: transaction.signedBytes };
  }

  /**
   * issue 10: the exact same CONFIRMED/FAILED resolution a still-PENDING
   * Transaction gets, applied identically to an already-ABANDONED one
   * being re-watched — "reports if it does [confirm]" (CONTEXT.md) means
   * exactly this: update the Transaction's own status, so the next poll
   * of GET /v1/dispatch/:id tells the truth. No new event/webhook concept
   * needed (ADR-0023 defers those anyway); polling is already how every
   * other status change gets reported. If it's neither, it simply stays
   * ABANDONED — never re-abandoned, never re-timed-out — until either the
   * next low-frequency check resolves it or the bounded window excludes
   * it from being checked at all.
   */
  private async resolveAbandonedTransaction(transaction: Transaction): Promise<void> {
    const log = this.transactionLogger(transaction).child({ rewatch: true });
    const resolved = await this.tryResolveVersions(transaction, log);
    if (resolved === 'expired') {
      // ADR-0070: another transaction holds this payment, so this one expiring says nothing about it.
      if (transaction.error?.code === 'ALREADY_SENT') return;
      // ADR-0030: provably never landed. Too late to resubmit an abandoned Call.
      await this.store.markFailed(transaction.id, expiredError(transaction.chain));
      log.info('previously-ABANDONED transaction provably expired');
    } else if (resolved) {
      log.info('previously-ABANDONED transaction resolved after all');
    }
  }

  private transactionLogger(transaction: Transaction): Logger {
    return this.logger.child({
      transactionId: transaction.id,
      hash: transaction.hash,
      chain: transaction.chain,
    });
  }

  /**
   * Shared by resolvePendingTransaction and resolveAbandonedTransaction:
   * checks on-chain status and, if it's now definitive, persists it and
   * returns true. Returns false for anything still unresolved (genuinely
   * PENDING on-chain, or the status check itself failed) — each caller
   * decides what "still unresolved" means for its own transaction (start
   * the ABANDONED clock; or, for one already ABANDONED, nothing at all).
   * #9 (ADR-0037): a fee-bumped Call has several versions at one nonce and
   * any of them may be the one that lands, so every REPLACED ancestor is
   * checked too; whichever reports a definitive outcome settles the Call
   * and the others become DROPPED. ADR-0042: `'expired'` when nothing
   * settled and the latest version provably can never land.
   */
  private async tryResolveVersions(
    transaction: Transaction,
    log: Logger,
  ): Promise<boolean | 'expired'> {
    const versions = await this.versionsOf(transaction);

    let latestExpired = false;
    for (const version of versions) {
      const others = versions.filter((other) => other.id !== version.id).map((other) => other.id);
      const settled = await this.tryResolveByStatus(version, others, log);
      if (settled === 'expired') {
        if (version.id === transaction.id) latestExpired = true;
        continue;
      }
      if (settled) return true;
    }
    return latestExpired ? 'expired' : false;
  }

  /** A Call's live version and every fee-bump version it replaced (ADR-0037): any of them may be the one that lands. */
  private async versionsOf(transaction: Transaction): Promise<Transaction[]> {
    return [
      transaction,
      ...(await this.store.listReplacedVersions(transaction.dispatchId, transaction.callIndex)),
    ];
  }

  /** `others` are the Call's other versions, dropped in the same step that settles this one. */
  private async tryResolveByStatus(
    transaction: Transaction,
    others: string[],
    log: Logger,
  ): Promise<boolean | 'expired'> {
    if (!transaction.hash) {
      throw new Error(
        `Transaction ${transaction.id} has no hash — only a broadcast Transaction should ever reach status resolution.`,
      );
    }

    const handler = await this.handlerFor(transaction);
    const bundled = await this.bundleSlotStatus(handler, transaction, transaction.hash);
    if (bundled?.ok && bundled.value.slotStatus.status === 'FAILED') {
      const { slot, slotStatus } = bundled.value;
      log.info({ settledHash: transaction.hash, slot }, 'bundled item failed');
      await this.store.markFailed(
        transaction.id,
        {
          code: 'CHAIN_REJECTED',
          message: `${transaction.chain} reported bundled item ${slot} as failed`,
          chainDetail: { slot, ...(slotStatus.detail as object | undefined) },
        },
        others,
      );
      return true;
    }
    const statusResult = bundled
      ? bundled.ok
        ? ok(bundled.value.slotStatus.status)
        : bundled
      : await handler.getStatus(transaction.hash);

    if (statusResult.ok && statusResult.value === 'CONFIRMED') {
      log.info({ settledHash: transaction.hash }, 'transaction confirmed');
      await this.store.markConfirmed(transaction.id, others);
      return true;
    }

    if (statusResult.ok && statusResult.value === 'EXPIRED') {
      log.info({ expiredHash: transaction.hash }, 'transaction provably expired');
      return 'expired';
    }

    if (statusResult.ok && statusResult.value === 'FAILED') {
      const error: DispatchError = (await handler.failureReason?.(transaction.hash)) ?? {
        code: 'CHAIN_REJECTED',
        message: `${transaction.chain} reported this transaction as failed`,
      };
      if (transaction.proposalId) {
        // ADR-0054: a still-approved Proposal is not FAILED while it can still execute.
        const failed = await this.approvalFlow.failExecution(transaction, error);
        if (failed) for (const id of others) await this.store.markDropped(id);
        return failed;
      }
      log.info({ settledHash: transaction.hash, error }, 'transaction failed');
      await this.store.markFailed(transaction.id, error, others);
      return true;
    }

    if (!statusResult.ok) {
      log.warn({ error: statusResult.error }, 'getStatus failed, still unresolved');
    } else {
      log.debug('transaction still pending on-chain');
    }
    return false;
  }

  /**
   * #11 (ADR-0038): a Bulk Dispatch member's own outcome — its slot in the
   * bundle is its rank by callIndex among the rows sharing the chunk's hash
   * (chunks never span Dispatches, and prepare keeps order). Undefined for
   * anything that isn't a bundled member. Traces are cached for the poll
   * tick: every member of a chunk asks about the same hash.
   */
  private async bundleSlotStatus(
    handler: ChainHandler,
    transaction: Transaction,
    hash: string,
  ): Promise<Result<{ slot: number; slotStatus: BundleSlotStatus }, DispatchError> | undefined> {
    if (!handler.getBundleStatus) return undefined;
    // A proposal's execute is one transaction for the whole proposal, not a Bulk Call bundle: its failure
    // goes through the approval flow (ADR-0053), never straight to FAILED.
    if (transaction.proposalId) return undefined;
    const dispatch = await this.store.getDispatch(transaction.dispatchId);
    // allowFailure false (the default): the transaction's own status is
    // every member's status — a revert fails them all, no trace needed.
    if (!dispatch?.bulkCall?.allowFailure) return undefined;

    const members = (await this.store.listTransactionsByHash(hash))
      .filter((t) => t.dispatchId === transaction.dispatchId)
      .sort((a, b) => a.callIndex - b.callIndex);
    const slot = members.findIndex((t) => t.callIndex === transaction.callIndex);

    let pending = this.bundleStatusCache.get(hash);
    if (!pending) {
      pending = handler.getBundleStatus(hash);
      this.bundleStatusCache.set(hash, pending);
    }
    const result = await pending;
    if (!result.ok) return result;
    // Empty: the chain doesn't know the transaction yet — still pending.
    if (result.value.length === 0) return ok({ slot, slotStatus: { status: 'PENDING' } });
    const slotStatus = result.value[slot];
    if (!slotStatus) {
      return err({
        code: 'CHAIN_REJECTED',
        message: `bundle ${hash} has no slot ${slot}`,
        chainDetail: { slots: result.value.length },
      });
    }
    return ok({ slot, slotStatus });
  }

  /**
   * Whether this Transaction's Call opted into Retry Policy. A RelayDispatch
   * has no retryPolicy concept at all (nothing for the engine to fee-bump
   * with, ADR-0031) — the same as `false`.
   */
  private async retryPolicyFor(transaction: Transaction): Promise<boolean> {
    const dispatch = await this.store.getDispatch(transaction.dispatchId);
    if (dispatch) return dispatch.retryPolicy;

    // relay-dispatch issue 01: a RelayDispatch's Transaction.dispatchId
    // points at its own (non-Dispatch) row, so getDispatch legitimately
    // finds nothing for it — confirm that's actually why before treating
    // the miss as harmless, so a genuinely orphaned Managed Dispatch
    // Transaction (a real data-integrity bug) still throws loudly instead
    // of silently degrading into "abandon on timeout."
    const relayDispatch = await this.store.getRelayDispatch(transaction.dispatchId);
    if (!relayDispatch) {
      throw new Error(
        `Transaction ${transaction.id} references unknown Dispatch ${transaction.dispatchId}.`,
      );
    }
    return false;
  }

  private async maybeAbandon(transaction: Transaction, log: Logger): Promise<void> {
    // Opted in and still bumpable: fee-bumping, not abandonment, is this
    // transaction's way out (ADR-0003/0037). Anywhere it can't be bumped —
    // a chain without fee-bump, or the cap reached — Retry Policy on means
    // nothing more than off does, so the normal timeout applies.
    const retryPolicy = await this.retryPolicyFor(transaction);
    if (
      retryPolicy &&
      this.canStillBump(transaction, await this.senderOfTransaction(transaction))
    ) {
      return;
    }

    if (!transaction.broadcastAt) {
      throw new Error(
        `Transaction ${transaction.id} is PENDING but has no broadcastAt — only a broadcast Transaction should ever be PENDING.`,
      );
    }

    const timeoutMs = this.abandonmentTimeoutMs.get(transaction.chain);
    if (timeoutMs === undefined) {
      throw new Error(`No ABANDONED timeout configured for chain: ${transaction.chain}`);
    }

    const elapsedMs = this.now().getTime() - transaction.broadcastAt.getTime();
    if (elapsedMs >= timeoutMs) {
      log.warn(
        { elapsedMs, timeoutMs },
        'transaction abandoned: no definitive outcome within its chain-aware timeout',
      );
      await this.store.markAbandoned(transaction.id);
    }
  }

  private requireChainHandler(chain: Chain): ChainHandler {
    const handler = this.chainHandlers.get(chain);
    if (!handler) {
      throw new Error(
        `No ChainHandler registered for chain: ${chain}. Work for a chain that is not enabled is never loaded (#57), so reaching this is a bug.`,
      );
    }
    return handler;
  }

  private requireSender(ref: SenderRef): CoordinatorSender {
    const sender = this.senderByKey.get(senderKey(ref));
    if (!sender) throw new Error(`No Sender ${ref.address} configured on chain ${ref.chain}`);
    return sender;
  }

  /** ADR-0060: the configured Sender a Dispatch pays from (its chain's default when it names none), or undefined when it is no longer configured. */
  private senderOfDispatch(dispatch: Dispatch): CoordinatorSender | undefined {
    if (dispatch.senderAddress === null) return this.defaultSenders.get(dispatch.chain);
    return this.senderByKey.get(
      senderKey({ chain: dispatch.chain, address: dispatch.senderAddress }),
    );
  }

  /** The Sender whose Dispatch a Transaction belongs to; undefined for a Relay Dispatch's, or a Sender no longer configured. */
  private async senderOfTransaction(
    transaction: Transaction,
  ): Promise<CoordinatorSender | undefined> {
    const dispatch = await this.store.getDispatch(transaction.dispatchId);
    return dispatch ? this.senderOfDispatch(dispatch) : undefined;
  }

  /**
   * The handler that sent a Transaction, and so the one that can tell what
   * became of it (Solana proves expiry from what its own instance saw): its
   * Sender's, else its chain's.
   */
  private async handlerFor(transaction: Transaction): Promise<ChainHandler> {
    return (
      (await this.senderOfTransaction(transaction))?.handler ??
      this.requireChainHandler(transaction.chain)
    );
  }
}

/** The single-Sender shape (`senderAddresses`): one default Sender per chain that has an address. */
function singleSenders(deps: CoordinatorDeps): CoordinatorSender[] {
  return [...deps.chainHandlers].flatMap(([chain, handler]) => {
    const address = deps.senderAddresses?.get(chain);
    if (!address) return [];
    return [
      {
        ref: { chain, address: address as SenderAddress },
        handler,
        isDefault: true,
        approvalDeadlineMs: deps.approvalDeadlineMsByChain?.get(chain),
        approvalRewatchWindowMs: deps.approvalRewatchWindowMsByChain?.get(chain),
      },
    ];
  });
}

/** Ascending numbers as [first, last] runs of consecutive values. */
function consecutiveRuns(sorted: number[]): [number, number][] {
  const runs: [number, number][] = [];
  for (const n of sorted) {
    const run = runs.at(-1);
    if (run && n === run[1] + 1) run[1] = n;
    else runs.push([n, n]);
  }
  return runs;
}

/** #42 (ADR-0044): runs `task` over `items`, at most `limit` at a time (one when unset). */
async function inPool<T>(
  items: T[],
  limit: number | undefined,
  task: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  const workers = Math.min(queue.length, Math.max(1, limit ?? 1));
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await task(item);
    }),
  );
}

/** ADR-0064: why a version was dropped when another sender took its nonce; the timeline shows it. */
function takenNonceDrop(nonce: number | undefined, resentNonce: number | undefined): DispatchError {
  const taken = nonce === undefined ? 'Its nonce' : `Nonce ${nonce}`;
  const again = resentNonce === undefined ? 'a fresh nonce' : `nonce ${resentNonce}`;
  return {
    code: 'NONCE_ALREADY_USED',
    message: `${taken} was taken by another sender. Sent again with ${again}.`,
    chainDetail: {
      reason: 'nonce_taken',
      ...(nonce === undefined ? {} : { nonce }),
      ...(resentNonce === undefined ? {} : { resentNonce }),
    },
  };
}

function isTakenNonceDrop(transaction: Transaction): boolean {
  return transaction.status === 'DROPPED' && transaction.error?.code === 'NONCE_ALREADY_USED';
}

function takenNonceLimitError(resends: number): DispatchError {
  return {
    code: 'NONCE_ALREADY_USED',
    message: `another sender keeps taking this wallet's nonces: this payment was sent ${resends + 1} times, and each time another sender used the nonce first. Stop the other sender, or give this engine a Sender of its own.`,
    chainDetail: { reason: 'nonce_taken', resends },
  };
}

function expiredError(chain: Chain): DispatchError {
  return {
    code: 'CHAIN_REJECTED',
    message: `${chain} transaction expired without landing and was not resubmitted`,
  };
}

/**
 * Which `sources` share one real transaction, from what `prepare` answered:
 * byte-identical `unsignedTransaction` values are one broadcast (ADR-0027).
 */
function chunksOf<T>(
  prepared: readonly PreparedTransaction[],
  sources: readonly T[],
  chain: Chain,
): { prepared: PreparedTransaction; members: T[] }[] {
  const chunks = new Map<UnsignedTransaction, { prepared: PreparedTransaction; members: T[] }>();
  prepared.forEach((one, i) => {
    const source = sources[i];
    if (source === undefined) {
      throw new Error(
        `prepare() returned a PreparedTransaction at index ${i} with no matching input Call for chain ${chain} — a ChainHandler must return exactly one PreparedTransaction per input Call, in order.`,
      );
    }
    const chunk = chunks.get(one.unsignedTransaction);
    if (chunk) chunk.members.push(source);
    else chunks.set(one.unsignedTransaction, { prepared: one, members: [source] });
  });
  return [...chunks.values()];
}

/** What a Multisig Sender's Calls cost the engine's key: a plain send from the allowance, or a Proposal and its execution. */
function estimateMultisigCost(
  approval: ApprovalCapability,
  calls: Call[],
  sender: string,
  fromAllowance: boolean,
): Promise<Result<Balance, DispatchError>> {
  const allowance: AllowanceCapability | undefined = fromAllowance ? approval.allowance : undefined;
  return allowance ? allowance.estimateCost(calls) : approval.estimateApprovalCost(calls, sender);
}

/** ADR-0072: claimed before, and put back in the queue by an outage. */
function isRetry({ claimedAt, firstClaimedAt }: Dispatch): boolean {
  return claimedAt !== null && firstClaimedAt !== null && firstClaimedAt < claimedAt;
}

function callKey(dispatchId: string, callIndex: number): string {
  return `${dispatchId}:${callIndex}`;
}
