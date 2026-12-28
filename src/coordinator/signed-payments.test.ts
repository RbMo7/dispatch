import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';

import type {
  Balance,
  BroadcastResult,
  ChainHandler,
  ChainStatus,
  PreparedTransaction,
  SignedTransaction,
} from '../chain-handler/chain-handler.js';
import {
  allowanceCall,
  allowanceLimit,
  FakeAllowance,
} from '../chain-handler/test-support/fake-allowance.js';
import { FakeApproval } from '../chain-handler/test-support/fake-approval.js';
import type { Call, DispatchItem, Payment, SolanaCall } from '../domain/call.js';
import type { DispatchError } from '../domain/errors.js';
import { err, ok, type Result } from '../domain/result.js';
import { InMemoryDispatchStore } from '../repository/in-memory-dispatch-store.js';
import type { PaymentListUse } from '../signer/client.js';
import { Coordinator } from './coordinator.js';

const STALE = 5 * 60_000 + 1;
const KEY = 'engine-key';

type Signed = Result<SignedTransaction, DispatchError>;
const failure = (code: DispatchError['code'], message: string = code): Signed =>
  err({ code, message });

/** Bundles every Call it is given into one transaction, as Solana does. */
class Handler implements ChainHandler<'solana'> {
  readonly chain = 'solana';
  approval?: FakeApproval<'solana'>;
  prepared = 0;
  status: ChainStatus = 'PENDING';
  paymentToCall = vi.fn((_payment: Payment): Promise<Result<SolanaCall, DispatchError>> =>
    Promise.reject(new Error('unused')),
  );
  validateCall = vi.fn((_call: Call): Promise<Result<void, DispatchError>> =>
    Promise.resolve(ok(undefined)),
  );
  validateSignedTransaction = vi.fn((): Promise<Result<void, DispatchError>> =>
    Promise.resolve(ok(undefined)),
  );
  prepare = vi.fn((calls: Call[]): Promise<Result<PreparedTransaction[], DispatchError>> => {
    const unsignedTransaction = `bundle-${this.prepared++}`;
    return Promise.resolve(ok(calls.map((_, callIndex) => ({ callIndex, unsignedTransaction }))));
  });
  sign = vi.fn(
    (
      { unsignedTransaction }: PreparedTransaction,
      _sender: string,
      _lists?: readonly PaymentListUse[],
    ): Promise<Signed> => Promise.resolve(ok(`signed:${unsignedTransaction}`)),
  );
  transactionHash = vi.fn((signed: SignedTransaction): Result<string, DispatchError> =>
    ok(signed.replace('signed:', 'hash:')),
  );
  broadcast = vi.fn((signed: SignedTransaction): Promise<Result<BroadcastResult, DispatchError>> =>
    Promise.resolve(ok({ hash: signed.replace('signed:', 'hash:') })),
  );
  getStatus = vi.fn((): Promise<Result<ChainStatus, DispatchError>> =>
    Promise.resolve(ok(this.status)),
  );
  getBalance = vi.fn((_address: string, asset: string): Promise<Result<Balance, DispatchError>> =>
    Promise.resolve(ok({ asset, amount: '1000000' })),
  );
}

const pay = (amount: number): DispatchItem<'solana'> => ({
  call: allowanceCall('USDC', amount, 'alice'),
  payment: { recipient: 'alice', asset: 'USDC', amount: String(amount) },
});

function setup(options: { multisig?: boolean } = {}) {
  let now = new Date('2026-01-01T00:00:00.000Z');
  const store = new InMemoryDispatchStore(() => now);
  const handler = new Handler();
  if (options.multisig) {
    const approval = new FakeApproval<'solana'>();
    const allowance = new FakeAllowance();
    allowance.limits = [allowanceLimit()];
    approval.proposerAddress = KEY;
    approval.allowance = allowance;
    handler.approval = approval;
  }
  const coordinator = new Coordinator({
    store,
    chainHandlers: new Map([['solana', handler]]),
    senderAddresses: new Map([['solana', options.multisig ? 'vault' : KEY]]),
    abandonmentTimeoutMs: new Map([['solana', 60 * 60_000]]),
    now: () => now,
    sleep: () => Promise.resolve(),
    logger: pino({ level: 'silent' }),
  });
  let keys = 0;
  const dispatch = (signedPayments: string | null, ...items: DispatchItem<'solana'>[]) =>
    store.createDispatch({
      chain: 'solana',
      idempotencyKey: `key-${keys++}`,
      items,
      retryPolicy: true,
      signedPayments,
    });
  const states = async (id: string) =>
    (await store.listTransactions(id)).map((t) => [t.callIndex, t.status, t.error?.code]);
  const reclaim = async () => {
    now = new Date(now.getTime() + STALE);
    await coordinator.reclaimStaleClaims(10);
  };
  return { store, handler, coordinator, dispatch, states, reclaim };
}

describe('sending from a signed payment list (ADR-0070)', () => {
  it('gives the Signer the list and the positions each transaction pays, never mixing lists', async () => {
    const { handler, coordinator, dispatch } = setup();
    await dispatch('list-a', pay(1), pay(2));
    await dispatch(null, pay(3));
    await dispatch('list-b', pay(4));
    await dispatch(null, pay(5));

    await coordinator.processQueuedDispatches(10);

    expect(handler.sign.mock.calls.map(([, sender, lists]) => [sender, lists])).toEqual([
      [KEY, [{ list: 'list-a', items: [0, 1] }]],
      [KEY, undefined],
      [KEY, [{ list: 'list-b', items: [0] }]],
    ]);
  });

  it('writes nothing down when the Signer says "not yet", and asks again until it signs', async () => {
    const { handler, coordinator, dispatch, states, reclaim } = setup();
    handler.sign.mockResolvedValueOnce(failure('SIGNER_NOT_YET'));
    handler.sign.mockResolvedValueOnce(failure('SIGNER_NOT_YET'));
    const { id } = await dispatch('list', pay(1), pay(2));

    await coordinator.processQueuedDispatches(10);
    expect(await states(id)).toEqual([]);
    await reclaim();
    expect(await states(id)).toEqual([]);
    expect(handler.broadcast).not.toHaveBeenCalled();
    await reclaim();

    expect(await states(id)).toEqual([
      [0, 'PENDING', undefined],
      [1, 'PENDING', undefined],
    ]);
    expect(handler.sign.mock.lastCall?.[2]).toEqual([{ list: 'list', items: [0, 1] }]);
    expect(handler.broadcast).toHaveBeenCalledTimes(1);
  });

  it('never calls a payment failed when the chain already has it', async () => {
    const { handler, coordinator, dispatch, states, reclaim } = setup();
    handler.sign.mockResolvedValue(failure('ALREADY_SENT', 'signer: it was already sent as X'));
    const { id } = await dispatch('list', pay(1));

    await coordinator.processQueuedDispatches(10);
    await reclaim();

    expect(await states(id)).toEqual([[0, 'ABANDONED', 'ALREADY_SENT']]);
    expect(handler.sign).toHaveBeenCalledTimes(1);
  });

  it('fails a payment the Signer refuses', async () => {
    const { handler, coordinator, dispatch, states } = setup();
    handler.sign.mockResolvedValue(failure('SIGNER_REFUSED'));
    const { id } = await dispatch('list', pay(1));

    await coordinator.processQueuedDispatches(10);

    expect(await states(id)).toEqual([[0, 'FAILED', 'SIGNER_REFUSED']]);
  });

  it('signs an expired transaction again from the same list, waiting while the Signer says so', async () => {
    const { handler, coordinator, dispatch, states } = setup();
    const { id } = await dispatch('list', pay(1), pay(2));
    await coordinator.processQueuedDispatches(10);
    handler.status = 'EXPIRED';

    handler.sign.mockResolvedValueOnce(failure('SIGNER_NOT_YET'));
    await coordinator.pollPendingTransactions(10);
    expect(await states(id)).toEqual([
      [0, 'PENDING', undefined],
      [1, 'PENDING', undefined],
    ]);
    await coordinator.pollPendingTransactions(10);

    expect(handler.sign.mock.lastCall?.[2]).toEqual([{ list: 'list', items: [0, 1] }]);
    expect(handler.broadcast).toHaveBeenLastCalledWith(
      expect.stringMatching(/^signed:bundle-[1-9]/),
    );
  });
});

describe('an expired transaction the Signer says was already sent (ADR-0070)', () => {
  const abandoned = async () => {
    const world = setup();
    const { id } = await world.dispatch('list', pay(1), pay(2));
    await world.coordinator.processQueuedDispatches(10);
    world.handler.status = 'EXPIRED';
    world.handler.sign.mockResolvedValue(failure('ALREADY_SENT', 'signer: it was already sent'));
    await world.coordinator.pollPendingTransactions(10);
    return { ...world, id };
  };

  it('is abandoned with that error, and the Signer is not asked again', async () => {
    const { handler, coordinator, states, id } = await abandoned();
    await coordinator.pollPendingTransactions(10);
    await coordinator.rewatchAbandonedTransactions(10);

    expect(await states(id)).toEqual([
      [0, 'ABANDONED', 'ALREADY_SENT'],
      [1, 'ABANDONED', 'ALREADY_SENT'],
    ]);
    expect(handler.sign).toHaveBeenCalledTimes(2);
    expect(handler.broadcast).toHaveBeenCalledTimes(1);
  });

  it('is confirmed when it turns out to be the one that landed', async () => {
    const { handler, coordinator, states, id } = await abandoned();
    handler.status = 'CONFIRMED';
    await coordinator.rewatchAbandonedTransactions(10);

    expect(await states(id)).toEqual([
      [0, 'CONFIRMED', undefined],
      [1, 'CONFIRMED', undefined],
    ]);
  });
});

describe('paying from an allowance that needs signed lists (ADR-0070)', () => {
  const requireLists = (store: InMemoryDispatchStore) =>
    store.recordSignerKey({
      chain: 'solana',
      address: KEY,
      read: { pins: { address: KEY, curve: 'ed25519', requireSignedPayments: ['key'] } },
      readAt: new Date(),
    });

  it('sends a listed Dispatch, and leaves an unlisted one to the Approvers without asking the Signer', async () => {
    const { store, handler, coordinator, dispatch, states } = setup({ multisig: true });
    await requireLists(store);
    const unlisted = await dispatch(null, pay(100));
    const listed = await dispatch('list', pay(100));

    await coordinator.processQueuedDispatches(10);

    expect(await states(listed.id)).toEqual([[0, 'PENDING', undefined]]);
    expect(await states(unlisted.id)).toEqual([[0, 'AWAITING_APPROVAL', undefined]]);
    expect(handler.sign.mock.calls.map(([, , lists]) => lists)).toEqual([
      [{ list: 'list', items: [0] }],
    ]);
  });

  it('does not ask the Approvers for a payment that may still land, or did', async () => {
    const { store, handler, coordinator, dispatch, states, reclaim } = setup({ multisig: true });
    await requireLists(store);
    handler.sign.mockResolvedValueOnce(failure('SIGNER_NOT_YET'));
    const { id } = await dispatch('list', pay(1));

    await coordinator.processQueuedDispatches(10);
    expect(await states(id)).toEqual([]);
    handler.sign.mockResolvedValueOnce(failure('ALREADY_SENT'));
    await reclaim();

    expect(await states(id)).toEqual([[0, 'ABANDONED', 'ALREADY_SENT']]);
    expect(handler.approval?.built).toHaveLength(0);
  });
});
