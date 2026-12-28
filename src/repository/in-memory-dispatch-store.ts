import { randomUUID } from 'node:crypto';

import type { Chain } from '../domain/chain.js';
import type { Dispatch } from '../domain/dispatch.js';
import { EFFECTS_READ, type TransactionEffects, type TransactionRef } from '../domain/effects.js';
import {
  applyConfigSeed,
  planConfigSeed,
  symbolKey,
  type ConfigAsset,
  type KnownAsset,
  type NewKnownAsset,
} from '../domain/known-asset.js';
import type { KnownContract, NewKnownContract } from '../domain/known-contract.js';
import type { DispatchError } from '../domain/errors.js';
import {
  addressKey,
  type FlagRule,
  type FlagRuleSpec,
  type FlagRuleVersion,
  type Hold,
} from '../domain/flag-rule.js';
import type {
  OperatorAction,
  OperatorActionKind,
  OperatorActor,
} from '../domain/operator-action.js';
import type { AssetAmount, Proposal } from '../domain/proposal.js';
import type { NewRejectedRequest, RejectedRequest } from '../domain/rejected-request.js';
import type { RelayDispatch } from '../domain/relay-dispatch.js';
import { ok, type Result } from '../domain/result.js';
import {
  senderKey,
  type ForeignActivity,
  type SenderAddress,
  type SenderRef,
} from '../domain/sender.js';
import type { Attempt, Transaction } from '../domain/transaction.js';
import { holdsCommitment, totalCommitted } from './committed.js';
import { compareNewestFirst } from './dispatch-store.js';
import type {
  CancelOutcome,
  ChainScope,
  CommittedHolder,
  DispatchCursor,
  DispatchListQuery,
  DispatchStore,
  ListedDispatch,
  ListedOperatorAction,
  ListedRejectedRequest,
  NewDispatchInput,
  NewFailedCallInput,
  NewProposalInput,
  NewRelayDispatchInput,
  NewTransactionInput,
  NewUnproposedInput,
  OperatorActionQuery,
  ProposalOutcome,
  ProposalPatch,
  RejectedRequestQuery,
  SetupCheckRecord,
  SignerKeyRecord,
} from './dispatch-store.js';
import { InMemoryPurchaseStore } from './in-memory-purchase-store.js';
import type { PurchaseStore } from './purchase-store.js';

/**
 * The fake ADR-0011 calls for: same interface as PostgresDispatchStore, no
 * I/O, so Coordinator unit tests never need a real database. Methods return
 * Promise.resolve()/settle() rather than being declared async, since there's
 * no await in a synchronous, in-memory implementation — settle() still turns
 * a thrown error into a rejection, so callers see the same Promise-rejecting
 * behavior an async method would give them for free.
 */
export class InMemoryDispatchStore implements DispatchStore {
  private readonly dispatches = new Map<string, Dispatch>();
  private readonly transactions = new Map<string, Transaction>();
  private readonly attempts = new Map<string, Attempt[]>();
  private readonly relayDispatches = new Map<string, RelayDispatch>();
  private readonly proposals = new Map<string, Proposal>();
  private readonly operatorActions: OperatorAction[] = [];
  private readonly flagRules = new Map<string, FlagRule>();
  private readonly knownAssets = new Map<string, KnownAsset>();
  private readonly knownContracts = new Map<string, KnownContract>();
  private readonly holds = new Map<string, Hold>();
  private readonly signerKeys = new Map<string, SignerKeyRecord>();
  private setupChecks: SetupCheckRecord[] = [];
  private rejectedRequests: RejectedRequest[] = [];
  private readonly effects = new Map<
    string,
    { effects: TransactionEffects | null; readFailures: number; readAt: Date }
  >();

  readonly purchases: PurchaseStore;

  /** Injectable so orchestration tests (e.g. the ABANDONED timeout) can control elapsed time deterministically. */
  constructor(private readonly now: () => Date = () => new Date()) {
    this.purchases = new InMemoryPurchaseStore(now);
  }

  findDispatchByIdempotencyKey(idempotencyKey: string): Promise<Dispatch | null> {
    return Promise.resolve(
      [...this.dispatches.values()].find((d) => d.idempotencyKey === idempotencyKey) ?? null,
    );
  }

  createDispatch<C extends Chain>(input: NewDispatchInput<C>): Promise<Dispatch<C>> {
    const existing = [...this.dispatches.values()].find(
      (dispatch) => dispatch.idempotencyKey === input.idempotencyKey,
    );
    if (existing) {
      return Promise.resolve(existing as Dispatch<C>);
    }

    const dispatch: Dispatch<C> = {
      id: randomUUID(),
      chain: input.chain,
      idempotencyKey: input.idempotencyKey,
      items: input.items,
      status: input.hold?.length ? 'held' : 'queued',
      retryPolicy: input.retryPolicy,
      bulkCall: input.bulkCall ?? null,
      signedPayments: input.signedPayments ?? null,
      createdAt: this.now(),
      claimedAt: null,
      firstClaimedAt: null,
      cancelledAt: null,
      senderAddress: input.senderAddress ?? null,
    };
    this.dispatches.set(dispatch.id, dispatch);
    if (input.hold?.length) {
      this.holds.set(dispatch.id, {
        dispatchId: dispatch.id,
        matched: input.hold,
        heldAt: dispatch.createdAt,
        release: null,
      });
    }

    return Promise.resolve(dispatch);
  }

  getDispatch(id: string): Promise<Dispatch | null> {
    return Promise.resolve(this.dispatches.get(id) ?? null);
  }

  listTransactions(dispatchId: string): Promise<Transaction[]> {
    const matches = [...this.transactions.values()]
      .filter((transaction) => transaction.dispatchId === dispatchId)
      .sort((a, b) => a.callIndex - b.callIndex);

    return Promise.resolve(matches);
  }

  listAttempts(dispatchId: string): Promise<Attempt[]> {
    return Promise.resolve(
      [...this.transactions.values()]
        .filter((t) => t.dispatchId === dispatchId)
        .flatMap((t) => this.attempts.get(t.id) ?? [])
        .sort((a, b) => a.broadcastAt.getTime() - b.broadcastAt.getTime()),
    );
  }

  claimQueued(chains: ChainScope, limit: number): Promise<Dispatch[]> {
    const claimed: Dispatch[] = [];
    for (const dispatch of this.dispatches.values()) {
      if (claimed.length >= limit) break;
      if (dispatch.status !== 'queued' || !chains.includes(dispatch.chain)) continue;
      const now = this.now();
      if (dispatch.claimedAt && dispatch.claimedAt > now) continue;

      const broadcasting: Dispatch = {
        ...dispatch,
        status: 'broadcasting',
        claimedAt: now,
        firstClaimedAt: dispatch.firstClaimedAt ?? now,
      };
      this.dispatches.set(dispatch.id, broadcasting);
      claimed.push(broadcasting);
    }

    return Promise.resolve(claimed);
  }

  claimQueuedFor(sender: SenderRef, limit: number): Promise<Dispatch[]> {
    const claimed: Dispatch[] = [];
    for (const dispatch of this.dispatches.values()) {
      if (claimed.length >= limit) break;
      if (
        dispatch.status !== 'queued' ||
        dispatch.chain !== sender.chain ||
        dispatch.senderAddress !== sender.address
      ) {
        continue;
      }
      const now = this.now();
      if (dispatch.claimedAt && dispatch.claimedAt > now) continue;
      const broadcasting: Dispatch = {
        ...dispatch,
        status: 'broadcasting',
        claimedAt: now,
        firstClaimedAt: dispatch.firstClaimedAt ?? now,
      };
      this.dispatches.set(dispatch.id, broadcasting);
      claimed.push(broadcasting);
    }
    return Promise.resolve(claimed);
  }

  requeueUnsent(dispatchId: string, notBefore: Date): Promise<void> {
    const dispatch = this.dispatches.get(dispatchId);
    const sent = [...this.transactions.values()].some((t) => t.dispatchId === dispatchId);
    if (dispatch?.status === 'broadcasting' && !sent) {
      this.dispatches.set(dispatchId, { ...dispatch, status: 'queued', claimedAt: notBefore });
    }
    return Promise.resolve();
  }

  assignUnassignedDispatches(sender: SenderRef): Promise<number> {
    let assigned = 0;
    for (const dispatch of this.dispatches.values()) {
      if (dispatch.chain !== sender.chain || dispatch.senderAddress !== null) continue;
      this.dispatches.set(dispatch.id, { ...dispatch, senderAddress: sender.address });
      assigned++;
    }
    return Promise.resolve(assigned);
  }

  cancelDispatch(id: string, actor: OperatorActor): Promise<CancelOutcome> {
    const dispatch = this.dispatches.get(id);
    const relayDispatch = this.relayDispatches.get(id);
    const status = dispatch?.status ?? relayDispatch?.status;
    if (status === undefined) return Promise.resolve('not_found');
    if (status === 'cancelled') return Promise.resolve('already_cancelled');
    if (status !== 'queued' && status !== 'held') return Promise.resolve('already_claimed');
    const cancelledAt = this.now();
    if (dispatch) this.dispatches.set(id, { ...dispatch, status: 'cancelled', cancelledAt });
    if (relayDispatch) {
      this.relayDispatches.set(id, { ...relayDispatch, status: 'cancelled', cancelledAt });
    }
    this.recordAction('cancel', id, actor);
    return Promise.resolve('cancelled');
  }

  private recordAction(action: OperatorActionKind, targetId: string, actor: OperatorActor): void {
    this.operatorActions.push({ ...actor, id: randomUUID(), at: this.now(), action, targetId });
  }

  listOperatorActions(query: OperatorActionQuery): Promise<ListedOperatorAction[]> {
    const { after } = query;
    return Promise.resolve(
      this.operatorActions
        .map((action) => ({
          action,
          cursor: { createdAt: action.at.toISOString(), id: action.id },
        }))
        .filter((l) => !after || compareNewestFirst(after, l.cursor) < 0)
        .sort((a, b) => compareNewestFirst(a.cursor, b.cursor))
        .slice(0, query.limit),
    );
  }

  getCancellation(dispatchId: string): Promise<OperatorAction | null> {
    const cancel = this.operatorActions.find(
      (a) => a.action === 'cancel' && a.targetId === dispatchId,
    );
    return Promise.resolve(cancel ? { ...cancel } : null);
  }

  recordRejectedRequest(request: NewRejectedRequest): Promise<void> {
    // Strictly later than the last record, as Postgres's clock_timestamp() is, so newest-first is insertion order.
    const last = this.rejectedRequests.at(-1)?.at.getTime() ?? -Infinity;
    const at = new Date(Math.max(this.now().getTime(), last + 1));
    this.rejectedRequests.push({ ...structuredClone(request), id: randomUUID(), at });
    return Promise.resolve();
  }

  listRejectedRequests(query: RejectedRequestQuery): Promise<ListedRejectedRequest[]> {
    const { after } = query;
    return Promise.resolve(
      this.rejectedRequests
        .map((request) => ({
          request: structuredClone(request),
          cursor: { createdAt: request.at.toISOString(), id: request.id },
        }))
        .filter((l) => !after || compareNewestFirst(after, l.cursor) < 0)
        .sort((a, b) => compareNewestFirst(a.cursor, b.cursor))
        .slice(0, query.limit),
    );
  }

  countRejectedRequestsSince(since: Date): Promise<number> {
    return Promise.resolve(
      this.rejectedRequests.filter((r) => r.at.getTime() >= since.getTime()).length,
    );
  }

  pruneRejectedRequests(before: Date, keep: number): Promise<number> {
    const kept = this.rejectedRequests
      .filter((r) => r.at.getTime() >= before.getTime())
      .sort((a, b) =>
        compareNewestFirst(
          { createdAt: a.at.toISOString(), id: a.id },
          { createdAt: b.at.toISOString(), id: b.id },
        ),
      )
      .slice(0, keep);
    const dropped = this.rejectedRequests.length - kept.length;
    this.rejectedRequests = kept;
    return Promise.resolve(dropped);
  }

  createFlagRule(spec: FlagRuleSpec, actor: OperatorActor): Promise<FlagRule> {
    const id = randomUUID();
    const current: FlagRuleVersion = { ...spec, ruleId: id, version: 1, createdAt: this.now() };
    const rule: FlagRule = {
      id,
      createdAt: current.createdAt,
      deletedAt: null,
      current,
      versions: [current],
    };
    this.flagRules.set(id, rule);
    this.recordAction('flag_rule_create', id, actor);
    return Promise.resolve(rule);
  }

  updateFlagRule(
    id: string,
    spec: FlagRuleSpec,
    actor: OperatorActor,
  ): Promise<FlagRule | 'not_found' | 'deleted'> {
    const rule = this.flagRules.get(id);
    if (!rule) return Promise.resolve('not_found');
    if (rule.deletedAt) return Promise.resolve('deleted');
    const current: FlagRuleVersion = {
      ...spec,
      ruleId: id,
      version: rule.current.version + 1,
      createdAt: this.now(),
    };
    const updated = { ...rule, current, versions: [...rule.versions, current] };
    this.flagRules.set(id, updated);
    this.recordAction('flag_rule_update', id, actor);
    return Promise.resolve(updated);
  }

  deleteFlagRule(
    id: string,
    actor: OperatorActor,
  ): Promise<{ rule: FlagRule; deleted: boolean } | 'not_found'> {
    const rule = this.flagRules.get(id);
    if (!rule) return Promise.resolve('not_found');
    if (rule.deletedAt) return Promise.resolve({ rule, deleted: false });
    const deleted = { ...rule, deletedAt: this.now() };
    this.flagRules.set(id, deleted);
    this.recordAction('flag_rule_delete', id, actor);
    return Promise.resolve({ rule: deleted, deleted: true });
  }

  getFlagRule(id: string): Promise<FlagRule | null> {
    return Promise.resolve(this.flagRules.get(id) ?? null);
  }

  listFlagRules(): Promise<FlagRule[]> {
    return Promise.resolve([...this.flagRules.values()].filter((r) => !r.deletedAt));
  }

  listKnownAssets(): Promise<KnownAsset[]> {
    return Promise.resolve([...this.knownAssets.values()]);
  }

  seedConfigAssets(configured: readonly ConfigAsset[]): Promise<Result<void, string>> {
    const existing = [...this.knownAssets.values()];
    const plan = planConfigSeed(existing, configured);
    if (!plan.ok) return Promise.resolve(plan);
    const rows = applyConfigSeed(existing, plan.value, () => ({
      id: randomUUID(),
      addedAt: this.now(),
    }));
    for (const row of rows) this.knownAssets.set(row.id, row);
    return Promise.resolve(ok(undefined));
  }

  private symbolHeld(chain: Chain, symbol: string, except?: string): boolean {
    return [...this.knownAssets.values()].some(
      (row) =>
        row.chain === chain &&
        row.enabled &&
        row.id !== except &&
        symbolKey(row.symbol) === symbolKey(symbol),
    );
  }

  addKnownAsset(
    asset: NewKnownAsset,
    actor: OperatorActor,
  ): Promise<KnownAsset | 'address_taken' | 'symbol_taken'> {
    const rows = [...this.knownAssets.values()];
    if (rows.some((row) => row.chain === asset.chain && row.address === asset.address)) {
      return Promise.resolve('address_taken');
    }
    if (this.symbolHeld(asset.chain, asset.symbol)) return Promise.resolve('symbol_taken');
    const row = {
      ...asset,
      id: randomUUID(),
      source: 'console',
      addedBy: actor.tokenKind,
      addedAt: this.now(),
      enabled: true,
    } as KnownAsset;
    this.knownAssets.set(row.id, row);
    this.recordAction('asset_add', row.id, actor);
    return Promise.resolve(row);
  }

  setKnownAssetEnabled(
    id: string,
    enabled: boolean,
    actor: OperatorActor,
  ): Promise<
    { asset: KnownAsset; changed: boolean } | 'not_found' | 'config_row' | 'symbol_taken'
  > {
    const row = this.knownAssets.get(id);
    if (!row) return Promise.resolve('not_found');
    if (row.source === 'config') return Promise.resolve('config_row');
    if (row.enabled === enabled) return Promise.resolve({ asset: row, changed: false });
    if (enabled && this.symbolHeld(row.chain, row.symbol, id)) {
      return Promise.resolve('symbol_taken');
    }
    const updated = { ...row, enabled };
    this.knownAssets.set(id, updated);
    this.recordAction(enabled ? 'asset_enable' : 'asset_disable', id, actor);
    return Promise.resolve({ asset: updated, changed: true });
  }

  listKnownContracts(): Promise<KnownContract[]> {
    return Promise.resolve([...this.knownContracts.values()]);
  }

  private contractAddressHeld(chain: Chain, address: string): boolean {
    return [...this.knownContracts.values()].some(
      (row) => row.chain === chain && row.address === address && row.enabled,
    );
  }

  addKnownContract(
    contract: NewKnownContract,
    actor: OperatorActor,
  ): Promise<KnownContract | 'address_taken'> {
    if (this.contractAddressHeld(contract.chain, contract.address)) {
      return Promise.resolve('address_taken');
    }
    const row = {
      ...contract,
      id: randomUUID(),
      source: 'console',
      addedBy: actor.tokenKind,
      addedAt: this.now(),
      enabled: true,
    } as KnownContract;
    this.knownContracts.set(row.id, row);
    this.recordAction('contract_add', row.id, actor);
    return Promise.resolve(row);
  }

  setKnownContractEnabled(
    id: string,
    enabled: boolean,
    actor: OperatorActor,
  ): Promise<{ contract: KnownContract; changed: boolean } | 'not_found' | 'address_taken'> {
    const row = this.knownContracts.get(id);
    if (!row) return Promise.resolve('not_found');
    if (row.enabled === enabled) return Promise.resolve({ contract: row, changed: false });
    if (enabled && this.contractAddressHeld(row.chain, row.address)) {
      return Promise.resolve('address_taken');
    }
    const updated = { ...row, enabled };
    this.knownContracts.set(id, updated);
    this.recordAction(enabled ? 'contract_enable' : 'contract_disable', id, actor);
    return Promise.resolve({ contract: updated, changed: true });
  }

  listEnabledFlagRules(chain: Chain): Promise<FlagRuleVersion[]> {
    return Promise.resolve(
      [...this.flagRules.values()]
        .filter((r) => !r.deletedAt && r.current.enabled && r.current.chain === chain)
        .map((r) => r.current),
    );
  }

  firstConfirmedPayments(chain: Chain, recipients: string[]): Promise<Map<string, Date>> {
    const wanted = new Set(recipients);
    const first = new Map<string, Date>();
    for (const t of this.transactions.values()) {
      const dispatch = this.dispatches.get(t.dispatchId);
      const payment = dispatch?.items[t.callIndex]?.payment;
      if (t.status !== 'CONFIRMED' || t.chain !== chain || !dispatch || !payment) continue;
      const key = addressKey(chain, payment.recipient);
      const at = t.confirmedAt ?? t.broadcastAt ?? dispatch.createdAt;
      const seen = first.get(key);
      if (wanted.has(key) && (!seen || at < seen)) first.set(key, at);
    }
    return Promise.resolve(first);
  }

  acceptedVolume(
    chain: Chain,
    assets: string[],
    since: Date,
    senderAddress?: SenderAddress,
  ): Promise<Map<string, bigint>> {
    const totals = new Map<string, bigint>();
    for (const dispatch of this.dispatches.values()) {
      if (dispatch.chain !== chain || dispatch.createdAt < since) continue;
      if (senderAddress !== undefined && dispatch.senderAddress !== senderAddress) continue;
      if (dispatch.status === 'cancelled') continue;
      for (const { payment } of dispatch.items) {
        if (!payment || !assets.includes(payment.asset)) continue;
        totals.set(payment.asset, (totals.get(payment.asset) ?? 0n) + BigInt(payment.amount));
      }
    }
    return Promise.resolve(totals);
  }

  listManagedDispatchesSince(chain: Chain, since: Date, limit: number): Promise<Dispatch[]> {
    return Promise.resolve(
      [...this.dispatches.values()]
        .filter((d) => d.chain === chain && d.createdAt >= since)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, limit),
    );
  }

  getHold(dispatchId: string): Promise<Hold | null> {
    return Promise.resolve(this.holds.get(dispatchId) ?? null);
  }

  releaseDispatch(id: string, reason: string): Promise<'released' | 'not_held' | 'not_found'> {
    const dispatch = this.dispatches.get(id);
    const hold = this.holds.get(id);
    if (!dispatch && !this.relayDispatches.has(id)) return Promise.resolve('not_found');
    if (dispatch?.status !== 'held' || !hold) return Promise.resolve('not_held');
    this.dispatches.set(id, { ...dispatch, status: 'queued' });
    this.holds.set(id, { ...hold, release: { at: this.now(), reason } });
    this.recordAction('release', id, { tokenKind: 'operator', reason });
    return Promise.resolve('released');
  }

  createTransaction(input: NewTransactionInput): Promise<Transaction> {
    const transaction: Transaction = {
      id: randomUUID(),
      dispatchId: input.dispatchId,
      callIndex: input.callIndex,
      chain: input.chain,
      hash: input.hash,
      signedBytes: input.signedBytes,
      status: 'PENDING',
      error: null,
      broadcastAt: this.now(),
      abandonedAt: null,
      confirmedAt: null,
      failedAt: null,
      lastCheckedAt: null,
      lastBroadcastAt: this.now(),
      sentAt: null,
      replacesTransactionId: null,
      feeBumpAttempts: 0,
      proposalId: null,
      proposalPosition: null,
    };
    this.transactions.set(transaction.id, transaction);
    this.attempts.set(transaction.id, []);

    return Promise.resolve(transaction);
  }

  async createTransactions(inputs: NewTransactionInput[]): Promise<Transaction[]> {
    const created: Transaction[] = [];
    for (const input of inputs) created.push(await this.createTransaction(input));
    return created;
  }

  listUnsettledTransactions(chain: Chain): Promise<Transaction[]> {
    return Promise.resolve(
      [...this.transactions.values()].filter(
        (t) => t.chain === chain && (t.status === 'PENDING' || t.status === 'REPLACED'),
      ),
    );
  }

  listAllowanceInFlight(sender: SenderRef): Promise<Transaction[]> {
    return Promise.resolve(
      [...this.transactions.values()].filter(
        (t) =>
          t.status === 'PENDING' &&
          t.chain === sender.chain &&
          t.proposalId === null &&
          this.dispatches.get(t.dispatchId)?.senderAddress === sender.address,
      ),
    );
  }

  touchClaims(dispatchIds: string[]): Promise<void> {
    for (const id of dispatchIds) {
      const dispatch = this.dispatches.get(id);
      if (dispatch?.claimedAt) this.dispatches.set(id, { ...dispatch, claimedAt: this.now() });
    }
    return Promise.resolve();
  }

  recordCallFailure(input: NewFailedCallInput): Promise<Transaction> {
    const abandoned = input.status === 'ABANDONED';
    const transaction: Transaction = {
      id: randomUUID(),
      dispatchId: input.dispatchId,
      callIndex: input.callIndex,
      chain: input.chain,
      hash: null,
      signedBytes: null,
      status: input.status ?? 'FAILED',
      error: input.error,
      broadcastAt: null,
      abandonedAt: abandoned ? this.now() : null,
      confirmedAt: null,
      failedAt: abandoned ? null : this.now(),
      lastCheckedAt: null,
      lastBroadcastAt: null,
      sentAt: null,
      replacesTransactionId: null,
      feeBumpAttempts: 0,
      proposalId: null,
      proposalPosition: null,
    };
    this.transactions.set(transaction.id, transaction);
    this.attempts.set(transaction.id, []);

    return Promise.resolve(transaction);
  }

  listPendingTransactions(chains: ChainScope, limit: number): Promise<Transaction[]> {
    const pending = [...this.transactions.values()]
      .filter(
        (transaction) => transaction.status === 'PENDING' && chains.includes(transaction.chain),
      )
      .sort(leastRecentlyChecked((t) => t.broadcastAt))
      .slice(0, limit);
    return Promise.resolve(this.stampChecked(pending));
  }

  private stampChecked(checked: Transaction[]): Transaction[] {
    const lastCheckedAt = this.now();
    const stamped = checked.map((transaction) => ({ ...transaction, lastCheckedAt }));
    for (const transaction of stamped) this.transactions.set(transaction.id, transaction);
    return stamped;
  }

  listAbandonedTransactions(
    chains: ChainScope,
    limit: number,
    notAbandonedBefore: Date,
    uncheckedSince?: Date,
  ): Promise<Transaction[]> {
    const abandoned = [...this.transactions.values()]
      .filter(
        (transaction) =>
          transaction.status === 'ABANDONED' &&
          transaction.hash !== null &&
          chains.includes(transaction.chain) &&
          (transaction.abandonedAt?.getTime() ?? 0) >= notAbandonedBefore.getTime() &&
          uncheckedBefore(transaction, uncheckedSince),
      )
      .sort(leastRecentlyChecked((t) => t.abandonedAt))
      .slice(0, limit);

    return Promise.resolve(this.stampChecked(abandoned));
  }

  listRecentlyConfirmedTransactions(
    chain: Chain,
    limit: number,
    notConfirmedBefore: Date,
    uncheckedSince?: Date,
  ): Promise<Transaction[]> {
    const confirmed = [...this.transactions.values()]
      .filter(
        (transaction) =>
          transaction.chain === chain &&
          transaction.status === 'CONFIRMED' &&
          // A Call a proposal's other executor confirmed (#88) has no signed bytes of ours to re-check.
          transaction.signedBytes !== null &&
          (transaction.confirmedAt?.getTime() ?? 0) >= notConfirmedBefore.getTime() &&
          uncheckedBefore(transaction, uncheckedSince),
      )
      .sort(leastRecentlyChecked((t) => t.confirmedAt))
      .slice(0, limit);

    return Promise.resolve(this.stampChecked(confirmed));
  }

  recordBroadcast(transactionId: string, hash: string, error?: DispatchError): Promise<void> {
    return this.settle(() => {
      const transaction = this.requireTransaction(transactionId);
      if (transaction.hash !== hash) {
        throw new Error(
          `recordBroadcast hash mismatch for ${transactionId}: a re-broadcast must be of the ` +
            `Transaction's exact signed bytes (CONTEXT.md), so its hash can't change. Changed ` +
            `bytes are a new Transaction, not a new Attempt of this one.`,
        );
      }
      this.attempts.get(transactionId)?.push({
        id: randomUUID(),
        transactionId,
        broadcastAt: this.now(),
        error: error ?? null,
      });
      this.transactions.set(transactionId, { ...transaction, lastBroadcastAt: this.now() });
    });
  }

  replaceTransactions(
    predecessorIds: readonly string[],
    replacement: { signedBytes: string; hash: string },
    dead?: { reason?: DispatchError; olderVersionIds?: readonly string[] },
  ): Promise<Transaction[] | null> {
    return this.settleWith(() => {
      const predecessors = predecessorIds.map((id) => this.requireTransaction(id));
      if (predecessors.some((t) => t.status !== 'PENDING')) return null;

      const now = this.now();
      const replacements = predecessors.map((predecessor): Transaction => ({
        ...predecessor,
        id: randomUUID(),
        signedBytes: replacement.signedBytes,
        hash: replacement.hash,
        status: 'PENDING',
        error: null,
        broadcastAt: now,
        abandonedAt: null,
        confirmedAt: null,
        failedAt: null,
        lastCheckedAt: null,
        lastBroadcastAt: now,
        sentAt: null,
        replacesTransactionId: predecessor.id,
        feeBumpAttempts: predecessor.feeBumpAttempts + 1,
      }));
      for (const transaction of replacements) {
        this.transactions.set(transaction.id, transaction);
        this.attempts.set(transaction.id, []);
      }
      for (const predecessor of predecessors) {
        this.transactions.set(predecessor.id, {
          ...predecessor,
          status: dead ? 'DROPPED' : 'REPLACED',
          ...(dead?.reason ? { error: dead.reason } : {}),
        });
      }
      this.setStatus(dead?.olderVersionIds ?? [], 'DROPPED');
      return replacements;
    });
  }

  listReplacedVersions(dispatchId: string, callIndex: number): Promise<Transaction[]> {
    return Promise.resolve(
      [...this.transactions.values()].filter(
        (t) => t.dispatchId === dispatchId && t.callIndex === callIndex && t.status === 'REPLACED',
      ),
    );
  }

  private setStatus(transactionIds: readonly string[], status: Transaction['status']): void {
    for (const id of transactionIds) {
      this.transactions.set(id, { ...this.requireTransaction(id), status });
    }
  }

  listTransactionsByHash(hash: string): Promise<Transaction[]> {
    return Promise.resolve([...this.transactions.values()].filter((t) => t.hash === hash));
  }

  setFeeBumpAttempts(transactionId: string, feeBumpAttempts: number): Promise<void> {
    return this.settle(() => {
      const transaction = this.requireTransaction(transactionId);
      this.transactions.set(transactionId, { ...transaction, feeBumpAttempts });
    });
  }

  recordSent(transactionId: string, hash: string, sentAt = this.now()): Promise<void> {
    return this.settle(() => {
      const transaction = this.requireTransaction(transactionId);
      this.transactions.set(transactionId, {
        ...transaction,
        hash,
        lastBroadcastAt: sentAt,
        sentAt: transaction.sentAt ?? sentAt,
      });
    });
  }

  undoReplacements(replacementIds: readonly string[]): Promise<void> {
    return this.settle(() => {
      const predecessorIds = replacementIds.map((id) => {
        const { replacesTransactionId } = this.requireTransaction(id);
        if (!replacesTransactionId) throw new Error(`Not a replacement transaction: ${id}`);
        return replacesTransactionId;
      });
      this.setStatus(replacementIds, 'DROPPED');
      this.setStatus(predecessorIds, 'PENDING');
    });
  }

  reclaimStaleDispatches(
    chains: ChainScope,
    claimedBefore: Date,
    limit: number,
  ): Promise<Dispatch[]> {
    const stale = [...this.dispatches.values()]
      .filter((dispatch) => {
        const claimed = dispatch.claimedAt;
        if (
          dispatch.status !== 'broadcasting' ||
          !chains.includes(dispatch.chain) ||
          !claimed ||
          claimed >= claimedBefore
        )
          return false;
        const sent = new Set(
          [...this.transactions.values()]
            .filter((t) => t.dispatchId === dispatch.id)
            .map((t) => t.callIndex),
        );
        return sent.size < dispatch.items.length;
      })
      .slice(0, limit);
    const reclaimed = stale.map((dispatch) => ({ ...dispatch, claimedAt: this.now() }));
    for (const dispatch of reclaimed) this.dispatches.set(dispatch.id, dispatch);
    return Promise.resolve(reclaimed);
  }

  reclaimStaleRelayDispatches(
    chains: ChainScope,
    claimedBefore: Date,
    limit: number,
  ): Promise<RelayDispatch[]> {
    const stale = [...this.relayDispatches.values()]
      .filter((relay) => {
        if (!chains.includes(relay.chain)) return false;
        const claimed = relay.claimedAt;
        // No Transaction row at all — not merely an unwritten link (a crash between the two writes).
        const hasTransaction = [...this.transactions.values()].some(
          (t) => t.dispatchId === relay.id,
        );
        return (
          relay.status === 'broadcasting' && !hasTransaction && !!claimed && claimed < claimedBefore
        );
      })
      .slice(0, limit);
    const reclaimed = stale.map((relay) => ({ ...relay, claimedAt: this.now() }));
    for (const relay of reclaimed) this.relayDispatches.set(relay.id, relay);
    return Promise.resolve(reclaimed);
  }

  countWaitingWork(chains: ChainScope): Promise<Map<Chain, number>> {
    const waiting = [
      ...[...this.dispatches.values()].filter((d) => d.status === 'queued'),
      ...[...this.relayDispatches.values()].filter((r) => r.status === 'queued'),
      ...[...this.transactions.values()].filter(
        (t) =>
          t.status === 'PENDING' || t.status === 'UNPROPOSED' || t.status === 'AWAITING_APPROVAL',
      ),
    ];
    const counts = new Map<Chain, number>();
    for (const { chain } of waiting) {
      if (chains.includes(chain)) counts.set(chain, (counts.get(chain) ?? 0) + 1);
    }
    return Promise.resolve(counts);
  }

  markDropped(transactionId: string, reason?: DispatchError): Promise<void> {
    return this.settle(() => {
      const transaction = this.requireTransaction(transactionId);
      this.transactions.set(transactionId, {
        ...transaction,
        status: 'DROPPED',
        ...(reason ? { error: reason } : {}),
      });
    });
  }

  markAbandoned(transactionId: string, error?: DispatchError): Promise<void> {
    return this.settle(() => {
      const transaction = this.requireTransaction(transactionId);
      this.transactions.set(transactionId, {
        ...transaction,
        status: 'ABANDONED',
        abandonedAt: this.now(),
        ...(error ? { error } : {}),
      });
    });
  }

  markFailed(
    transactionId: string,
    error: DispatchError,
    otherVersionIds: readonly string[] = [],
  ): Promise<void> {
    return this.settle(() => {
      const transaction = this.requireTransaction(transactionId);
      this.transactions.set(transactionId, {
        ...transaction,
        status: 'FAILED',
        error,
        failedAt: this.now(),
      });
      this.setStatus(otherVersionIds, 'DROPPED');
    });
  }

  markConfirmed(transactionId: string, otherVersionIds: readonly string[] = []): Promise<void> {
    return this.settle(() => {
      const transaction = this.requireTransaction(transactionId);
      this.transactions.set(transactionId, {
        ...transaction,
        status: 'CONFIRMED',
        confirmedAt: this.now(),
        error: null,
      });
      this.setStatus(otherVersionIds, 'DROPPED');
    });
  }

  reopenTransactions(
    transactionIds: readonly string[],
    droppedVersionIds: readonly string[],
  ): Promise<void> {
    return this.settle(() => {
      for (const id of transactionIds) {
        this.transactions.set(id, {
          ...this.requireTransaction(id),
          status: 'PENDING',
          error: null,
          confirmedAt: null,
          failedAt: null,
        });
      }
      this.setStatus(droppedVersionIds, 'REPLACED');
    });
  }

  createRelayDispatch<C extends Chain>(input: NewRelayDispatchInput<C>): Promise<RelayDispatch<C>> {
    const existing = [...this.relayDispatches.values()].find(
      (relayDispatch) => relayDispatch.idempotencyKey === input.idempotencyKey,
    );
    if (existing) {
      return Promise.resolve(existing as RelayDispatch<C>);
    }

    const relayDispatch: RelayDispatch<C> = {
      id: randomUUID(),
      chain: input.chain,
      idempotencyKey: input.idempotencyKey,
      signedTransaction: input.signedTransaction,
      status: 'queued',
      transactionId: null,
      createdAt: this.now(),
      claimedAt: null,
      firstClaimedAt: null,
      cancelledAt: null,
    };
    this.relayDispatches.set(relayDispatch.id, relayDispatch);

    return Promise.resolve(relayDispatch);
  }

  getRelayDispatch(id: string): Promise<RelayDispatch | null> {
    return Promise.resolve(this.relayDispatches.get(id) ?? null);
  }

  listDispatches(query: DispatchListQuery): Promise<ListedDispatch[]> {
    const { after } = query;
    const matches = (d: Dispatch | RelayDispatch, cursor: DispatchCursor) =>
      (!query.chain || d.chain === query.chain) &&
      (!query.storedStatuses || query.storedStatuses.some((s) => s === d.status)) &&
      (!query.from || d.createdAt >= query.from) &&
      (!query.to || d.createdAt < query.to) &&
      (!after || compareNewestFirst(after, cursor) < 0);
    const cursorOf = (d: Dispatch | RelayDispatch) => ({
      createdAt: d.createdAt.toISOString(),
      id: d.id,
    });
    const paidBy = (dispatch: Dispatch) =>
      !query.senders ||
      query.senders.some((s) => s.chain === dispatch.chain && s.address === dispatch.senderAddress);
    const listed = [
      ...(query.mode === 'relay' ? [] : [...this.dispatches.values()].filter(paidBy)).map(
        (dispatch) => ({
          mode: 'managed' as const,
          dispatch,
          cursor: cursorOf(dispatch),
        }),
      ),
      ...(query.mode === 'managed' || query.senders ? [] : [...this.relayDispatches.values()]).map(
        (dispatch) => ({
          mode: 'relay' as const,
          dispatch,
          cursor: cursorOf(dispatch),
        }),
      ),
    ]
      .filter((l) => matches(l.dispatch, l.cursor))
      .sort((a, b) => compareNewestFirst(a.cursor, b.cursor))
      .slice(0, query.limit);
    return Promise.all(
      listed.map(async (l) => ({
        ...l,
        transactions: await this.listTransactions(l.dispatch.id),
      })),
    );
  }

  claimQueuedRelayDispatches(chains: ChainScope, limit: number): Promise<RelayDispatch[]> {
    const claimed: RelayDispatch[] = [];
    for (const relayDispatch of this.relayDispatches.values()) {
      if (claimed.length >= limit) break;
      if (relayDispatch.status !== 'queued' || !chains.includes(relayDispatch.chain)) continue;

      const broadcasting: RelayDispatch = {
        ...relayDispatch,
        status: 'broadcasting',
        claimedAt: this.now(),
        firstClaimedAt: this.now(),
      };
      this.relayDispatches.set(relayDispatch.id, broadcasting);
      claimed.push(broadcasting);
    }

    return Promise.resolve(claimed);
  }

  setRelayDispatchTransaction(relayDispatchId: string, transactionId: string): Promise<void> {
    return this.settle(() => {
      const relayDispatch = this.relayDispatches.get(relayDispatchId);
      if (!relayDispatch) {
        throw new Error(`Unknown relay dispatch: ${relayDispatchId}`);
      }
      this.relayDispatches.set(relayDispatchId, { ...relayDispatch, transactionId });
    });
  }

  noteUnproposed(inputs: NewUnproposedInput[]): Promise<Transaction[]> {
    const noted: Transaction[] = [];
    for (const input of inputs) {
      const existing = [...this.transactions.values()].find(
        (t) => t.dispatchId === input.dispatchId && t.callIndex === input.callIndex,
      );
      if (existing) {
        noted.push(existing);
        continue;
      }
      const transaction: Transaction = {
        id: randomUUID(),
        dispatchId: input.dispatchId,
        callIndex: input.callIndex,
        chain: input.chain,
        hash: null,
        signedBytes: null,
        status: 'UNPROPOSED',
        error: null,
        broadcastAt: null,
        abandonedAt: null,
        confirmedAt: null,
        failedAt: null,
        lastCheckedAt: null,
        lastBroadcastAt: null,
        sentAt: null,
        replacesTransactionId: null,
        feeBumpAttempts: 0,
        proposalId: null,
        proposalPosition: null,
      };
      this.transactions.set(transaction.id, transaction);
      this.attempts.set(transaction.id, []);
      noted.push(transaction);
    }
    return Promise.resolve(noted);
  }

  listUnproposed(chain: Chain, limit: number, senderAddress?: string): Promise<Transaction[]> {
    const dispatchOrder = new Map([...this.dispatches.keys()].map((id, index) => [id, index]));
    const unproposed = [...this.transactions.values()]
      .filter(
        (t) =>
          t.status === 'UNPROPOSED' &&
          t.chain === chain &&
          (senderAddress === undefined ||
            this.dispatches.get(t.dispatchId)?.senderAddress === senderAddress),
      )
      .sort(
        (a, b) =>
          (dispatchOrder.get(a.dispatchId) ?? 0) - (dispatchOrder.get(b.dispatchId) ?? 0) ||
          a.callIndex - b.callIndex,
      )
      .slice(0, limit);
    return Promise.resolve(unproposed);
  }

  createProposal(input: NewProposalInput): Promise<Proposal> {
    return this.settleWith(() => {
      const calls = input.transactionIds.map((id) => this.requireTransaction(id));
      if (calls.length === 0) throw new Error('A Proposal needs at least one Transaction');
      if (new Set(input.transactionIds).size !== calls.length) {
        throw new Error('A Proposal cannot hold the same Transaction twice');
      }
      for (const call of calls) {
        if (call.status !== 'UNPROPOSED') {
          throw new Error(`Transaction ${call.id} is ${call.status}, not UNPROPOSED`);
        }
        if (call.dispatchId !== input.dispatchId || call.chain !== input.chain) {
          throw new Error(
            `Transaction ${call.id} is not of Dispatch ${input.dispatchId} on ${input.chain}: a Proposal never mixes Dispatches`,
          );
        }
      }
      for (const other of this.proposals.values()) {
        if (other.proposalRef === input.proposalRef) {
          throw new Error(`proposalRef ${input.proposalRef} is already in use`);
        }
        if (
          input.chain === 'solana' &&
          input.sequence !== null &&
          other.chain === input.chain &&
          other.senderAddress === input.senderAddress &&
          other.sequence === input.sequence
        ) {
          throw new Error(
            `sequence ${input.sequence} is already in use for ${input.senderAddress}`,
          );
        }
      }

      const now = this.now();
      const { transactionIds, ...fields } = input;
      const proposal: Proposal = {
        ...fields,
        id: randomUUID(),
        phase: 'noted',
        approvalState: 'awaiting',
        approvals: 0,
        approvers: [],
        timedOutAt: null,
        resolvedAt: null,
        closeState: null,
        createdAt: now,
        nextCheckAt: now,
        checkFailures: 0,
      };
      this.proposals.set(proposal.id, proposal);
      transactionIds.forEach((id, position) => {
        const call = this.requireTransaction(id);
        this.transactions.set(id, {
          ...call,
          status: 'AWAITING_APPROVAL',
          proposalId: proposal.id,
          proposalPosition: position,
        });
      });
      return proposal;
    });
  }

  getProposal(id: string): Promise<Proposal | null> {
    return Promise.resolve(this.proposals.get(id) ?? null);
  }

  countOpenProposals(chain: Chain, senderAddress: string): Promise<number> {
    const open = [...this.proposals.values()].filter(
      (p) =>
        p.chain === chain &&
        p.senderAddress === senderAddress &&
        (p.phase === 'noted' || p.phase === 'open' || p.phase === 'executing'),
    );
    return Promise.resolve(open.length);
  }

  highestConfirmedSequence(chain: Chain, senderAddress: string): Promise<number | null> {
    let highest: number | null = null;
    for (const proposal of this.proposals.values()) {
      if (proposal.chain !== chain || proposal.senderAddress !== senderAddress) continue;
      if (proposal.sequence === null) continue;
      const confirmed = [...this.transactions.values()].some(
        (t) => t.proposalId === proposal.id && t.status === 'CONFIRMED',
      );
      if (confirmed && (highest === null || proposal.sequence > highest)) {
        highest = proposal.sequence;
      }
    }
    return Promise.resolve(highest);
  }

  hasNotedProposal(chain: Chain, senderAddress: string): Promise<boolean> {
    return Promise.resolve(
      [...this.proposals.values()].some(
        (p) => p.chain === chain && p.senderAddress === senderAddress && p.phase === 'noted',
      ),
    );
  }

  listProposalsDue(chains: ChainScope, now: Date, limit: number): Promise<Proposal[]> {
    const due = [...this.proposals.values()]
      .filter(
        (p) =>
          p.phase !== 'resolved' &&
          chains.includes(p.chain) &&
          p.nextCheckAt.getTime() <= now.getTime(),
      )
      .sort((a, b) => a.nextCheckAt.getTime() - b.nextCheckAt.getTime())
      .slice(0, limit);
    return Promise.resolve(due);
  }

  listProposalsAwaitingClose(chains: ChainScope, limit: number): Promise<Proposal[]> {
    return Promise.resolve(
      [...this.proposals.values()]
        .filter((p) => p.closeState === 'pending' && chains.includes(p.chain))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, limit),
    );
  }

  listProposalCalls(proposalId: string): Promise<Transaction[]> {
    return Promise.resolve(this.currentProposalCalls(proposalId));
  }

  updateProposal(id: string, patch: ProposalPatch): Promise<Proposal> {
    return this.settleWith(() => {
      const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      const updated = { ...this.requireProposal(id), ...defined };
      this.proposals.set(id, updated);
      return updated;
    });
  }

  markProposalExecuting(
    proposalId: string,
    signedBytes: string,
    hash: string,
  ): Promise<Transaction[]> {
    return this.settleWith(() => {
      const proposal = this.requireProposal(proposalId);
      const calls = this.currentProposalCalls(proposalId);
      if (calls.length === 0 || calls.some((c) => c.status !== 'AWAITING_APPROVAL')) {
        throw new Error(`Proposal ${proposalId} has Calls that are not AWAITING_APPROVAL`);
      }
      const now = this.now();
      this.proposals.set(proposalId, { ...proposal, phase: 'executing' });
      return calls.map((call) => {
        const executing: Transaction = {
          ...call,
          status: 'PENDING',
          hash,
          signedBytes,
          broadcastAt: now,
          lastBroadcastAt: now,
          sentAt: null,
        };
        this.transactions.set(call.id, executing);
        return executing;
      });
    });
  }

  reopenProposalForExecution(proposalId: string): Promise<Transaction[]> {
    return this.settleWith(() => {
      const proposal = this.requireProposal(proposalId);
      const calls = this.currentProposalCalls(proposalId);
      if (
        calls.length === 0 ||
        calls.some((c) => c.status !== 'FAILED' && c.status !== 'PENDING')
      ) {
        throw new Error(`Proposal ${proposalId} has Calls that are neither PENDING nor FAILED`);
      }
      this.proposals.set(proposalId, { ...proposal, phase: 'open', nextCheckAt: this.now() });
      return calls.map((call) => {
        const reopened: Transaction = {
          ...call,
          status: 'AWAITING_APPROVAL',
          hash: null,
          signedBytes: null,
          error: null,
          failedAt: null,
          broadcastAt: null,
          lastBroadcastAt: null,
          sentAt: null,
        };
        this.transactions.set(call.id, reopened);
        return reopened;
      });
    });
  }

  settleProposal(proposalId: string, outcome: ProposalOutcome): Promise<Transaction[]> {
    return this.settleWith(() => {
      const proposal = this.requireProposal(proposalId);
      const now = this.now();
      const settled = this.currentProposalCalls(proposalId).map((call) => {
        const next: Transaction = {
          ...call,
          status: outcome.status,
          error: outcome.error ?? null,
          hash:
            outcome.hash === undefined
              ? outcome.status === 'ABANDONED'
                ? null
                : call.hash
              : outcome.hash,
          // A timed-out Proposal's Calls carry no execute: a failed attempt's hash must not feed the ABANDONED re-watch.
          ...(outcome.status === 'ABANDONED' && outcome.hash === undefined
            ? { signedBytes: null }
            : {}),
          ...(outcome.status === 'CONFIRMED' ? { confirmedAt: now } : {}),
          ...(outcome.status === 'FAILED' ? { failedAt: now } : {}),
          ...(outcome.status === 'ABANDONED' ? { abandonedAt: now } : {}),
        };
        this.transactions.set(call.id, next);
        return next;
      });
      this.proposals.set(
        proposalId,
        outcome.status === 'ABANDONED'
          ? { ...proposal, phase: 'timed_out', timedOutAt: now }
          : { ...proposal, phase: 'resolved', resolvedAt: now },
      );
      return settled;
    });
  }

  listCommitted(
    chain: Chain,
    holder: CommittedHolder,
    timedOutSince: Date,
    senderAddress?: string,
  ): Promise<AssetAmount[]> {
    const proposals = [...this.proposals.values()].filter(
      (p) =>
        p.chain === chain &&
        (senderAddress === undefined || p.senderAddress === senderAddress) &&
        holdsCommitment(p, timedOutSince),
    );
    const unproposedPayments = [...this.transactions.values()]
      .filter(
        (t) =>
          t.chain === chain &&
          t.status === 'UNPROPOSED' &&
          (senderAddress === undefined ||
            this.dispatches.get(t.dispatchId)?.senderAddress === senderAddress),
      )
      .map((t) => this.dispatches.get(t.dispatchId)?.items[t.callIndex]?.payment ?? null);
    return Promise.resolve(totalCommitted(holder, proposals, unproposedPayments));
  }

  listProposalsForDispatch(dispatchId: string): Promise<Proposal[]> {
    return Promise.resolve(
      [...this.proposals.values()]
        .filter((p) => p.dispatchId === dispatchId)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
    );
  }

  recordSignerKey(record: SignerKeyRecord): Promise<void> {
    this.signerKeys.set(`${record.chain}:${record.address}`, structuredClone(record));
    return Promise.resolve();
  }

  getSignerKey(chain: Chain, address: string): Promise<SignerKeyRecord | null> {
    const record = this.signerKeys.get(`${chain}:${address}`);
    return Promise.resolve(record ? structuredClone(record) : null);
  }

  recordSetupChecks(records: readonly SetupCheckRecord[]): Promise<void> {
    this.setupChecks = structuredClone([...records]);
    return Promise.resolve();
  }

  listSetupChecks(): Promise<SetupCheckRecord[]> {
    return Promise.resolve(structuredClone(this.setupChecks));
  }

  private readonly foreignNonces = new Map<string, Map<number, Date>>();

  recordForeignNonces(
    sender: SenderRef,
    nonces: readonly number[],
    seenAt: Date,
  ): Promise<number[]> {
    const key = senderKey(sender);
    const seen = this.foreignNonces.get(key) ?? new Map<number, Date>();
    this.foreignNonces.set(key, seen);
    const added = [...new Set(nonces)].filter((nonce) => !seen.has(nonce)).sort((a, b) => a - b);
    for (const nonce of added) seen.set(nonce, seenAt);
    return Promise.resolve(added);
  }

  foreignActivity(sender: SenderRef, since: Date): Promise<ForeignActivity | null> {
    const recent = [...(this.foreignNonces.get(senderKey(sender)) ?? [])].filter(
      ([, seenAt]) => seenAt >= since,
    );
    if (recent.length === 0) return Promise.resolve(null);
    const nonces = recent.map(([nonce]) => nonce);
    return Promise.resolve({
      lastSeenAt: new Date(Math.max(...recent.map(([, seenAt]) => seenAt.getTime()))),
      nonces: [Math.min(...nonces), Math.max(...nonces)],
      count: recent.length,
    });
  }

  /** Test-only inspection — not part of DispatchStore. */
  getTransaction(transactionId: string): Transaction | null {
    return this.transactions.get(transactionId) ?? null;
  }

  /** Test-only inspection — not part of DispatchStore. Creation order. */
  listAllTransactions(): Transaction[] {
    return [...this.transactions.values()];
  }

  /** Test-only inspection — not part of DispatchStore. */
  getAttempts(transactionId: string): Attempt[] {
    return this.attempts.get(transactionId) ?? [];
  }

  private requireTransaction(transactionId: string): Transaction {
    const transaction = this.transactions.get(transactionId);
    if (!transaction) {
      throw new Error(`Unknown transaction: ${transactionId}`);
    }
    return transaction;
  }

  private requireProposal(proposalId: string): Proposal {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      throw new Error(`Unknown proposal: ${proposalId}`);
    }
    return proposal;
  }

  /** A Proposal's Calls in position order, current versions only. */
  private currentProposalCalls(proposalId: string): Transaction[] {
    return [...this.transactions.values()]
      .filter(
        (t) => t.proposalId === proposalId && t.status !== 'REPLACED' && t.status !== 'DROPPED',
      )
      .sort((a, b) => (a.proposalPosition ?? 0) - (b.proposalPosition ?? 0));
  }

  /** Like `settle`, for a body that returns a value. All-or-nothing is the body's job: it must validate before it writes. */
  private settleWith<T>(fn: () => T): Promise<T> {
    try {
      return Promise.resolve(fn());
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Runs a synchronous body, turning a thrown error into a rejected Promise — matching what an `async` real implementation does automatically, so a Coordinator's error handling behaves the same against the fake and against Postgres. */
  private settle(fn: () => void): Promise<void> {
    try {
      fn();
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  listTransactionsAwaitingEffects(
    chains: ChainScope,
    now: Date,
    limit: number,
  ): Promise<TransactionRef[]> {
    const due = new Map<string, { ref: TransactionRef; confirmedAt: Date }>();
    for (const t of this.transactions.values()) {
      if (t.status !== 'CONFIRMED' || !t.hash || !t.confirmedAt) continue;
      if (!chains.includes(t.chain)) continue;
      if (t.confirmedAt.getTime() < now.getTime() - EFFECTS_READ.windowMs) continue;
      const read = this.effects.get(effectsKey(t.chain, t.hash));
      const waiting =
        !read ||
        (read.effects === null &&
          read.readFailures < EFFECTS_READ.maxFailures &&
          read.readAt.getTime() + read.readFailures * EFFECTS_READ.retryAfterMs <= now.getTime());
      if (!waiting) continue;
      const key = effectsKey(t.chain, t.hash);
      const held = due.get(key);
      if (!held || t.confirmedAt < held.confirmedAt) {
        due.set(key, { ref: { chain: t.chain, hash: t.hash }, confirmedAt: t.confirmedAt });
      }
    }
    return Promise.resolve(
      [...due.values()]
        .sort((a, b) => a.confirmedAt.getTime() - b.confirmedAt.getTime())
        .slice(0, limit)
        .map(({ ref }) => ref),
    );
  }

  recordEffects(ref: TransactionRef, effects: TransactionEffects, at: Date): Promise<void> {
    const key = effectsKey(ref.chain, ref.hash);
    const held = this.effects.get(key);
    if (!held?.effects)
      this.effects.set(key, { effects, readFailures: held?.readFailures ?? 0, readAt: at });
    return Promise.resolve();
  }

  recordEffectsReadFailure(ref: TransactionRef, _error: string, at: Date): Promise<void> {
    const key = effectsKey(ref.chain, ref.hash);
    const held = this.effects.get(key);
    if (!held?.effects) {
      this.effects.set(key, {
        effects: null,
        readFailures: (held?.readFailures ?? 0) + 1,
        readAt: at,
      });
    }
    return Promise.resolve();
  }

  listEffects(chain: Chain, hashes: readonly string[]): Promise<Map<string, TransactionEffects>> {
    return Promise.resolve(
      new Map(
        hashes.flatMap((hash) => {
          const effects = this.effects.get(effectsKey(chain, hash))?.effects;
          return effects ? [[hash, effects] as const] : [];
        }),
      ),
    );
  }
}

function effectsKey(chain: Chain, hash: string): string {
  return `${chain}\u0000${hash}`;
}

function uncheckedBefore(transaction: Transaction, since: Date | undefined): boolean {
  return !since || transaction.lastCheckedAt === null || transaction.lastCheckedAt < since;
}

/** Never-checked first, then the longest unchecked; a tie goes to the older `since`. */
function leastRecentlyChecked(since: (transaction: Transaction) => Date | null) {
  return (a: Transaction, b: Transaction): number =>
    (a.lastCheckedAt?.getTime() ?? 0) - (b.lastCheckedAt?.getTime() ?? 0) ||
    (since(a)?.getTime() ?? 0) - (since(b)?.getTime() ?? 0);
}
