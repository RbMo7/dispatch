import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';

import type {
  Balance,
  BroadcastResult,
  ChainHandler,
  ChainStatus,
  PreparedTransaction,
  SignedTransaction,
  UnsignedTransaction,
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
import { Coordinator } from './coordinator.js';

const VAULT = 'vault';
const MEMBER = 'member-key';

const pay = (token: string, amount: number, recipient = 'alice'): DispatchItem<'solana'> => ({
  call: allowanceCall(token, amount, recipient),
  payment: { recipient, asset: token, amount: String(amount) },
});

/** A Multisig Sender's handler. A signed transaction is `signed:<unsigned>` and its hash `hash:<unsigned>`. */
class MultisigHandler implements ChainHandler<'solana'> {
  readonly chain = 'solana';
  readonly approval = new FakeApproval<'solana'>();
  balances = new Map<string, string>();
  statuses = new Map<string, ChainStatus>();

  paymentToCall = vi.fn((_payment: Payment): Promise<Result<SolanaCall, DispatchError>> =>
    Promise.reject(new Error('unused')),
  );
  validateCall = vi.fn((_call: Call): Promise<Result<void, DispatchError>> =>
    Promise.resolve(ok(undefined)),
  );
  validateSignedTransaction = vi.fn((): Promise<Result<void, DispatchError>> =>
    Promise.resolve(ok(undefined)),
  );
  prepare = vi.fn((): Promise<Result<PreparedTransaction[], DispatchError>> =>
    Promise.reject(new Error('a Multisig Sender never prepares a plain send')),
  );
  sign = vi.fn(
    (
      prepared: { unsignedTransaction: UnsignedTransaction },
      _sender: string,
    ): Promise<Result<SignedTransaction, DispatchError>> =>
      Promise.resolve(ok(`signed:${prepared.unsignedTransaction}`)),
  );
  transactionHash = vi.fn((signed: SignedTransaction): Result<string, DispatchError> =>
    ok(signed.replace('signed:', 'hash:')),
  );
  broadcast = vi.fn((signed: SignedTransaction): Promise<Result<BroadcastResult, DispatchError>> =>
    Promise.resolve(ok({ hash: signed.replace('signed:', 'hash:') })),
  );
  getStatus = vi.fn((hash: string): Promise<Result<ChainStatus, DispatchError>> =>
    Promise.resolve(ok(this.statuses.get(hash) ?? 'PENDING')),
  );
  getBalance = vi.fn((address: string, asset: string): Promise<Result<Balance, DispatchError>> =>
    Promise.resolve(ok({ asset, amount: this.balances.get(`${address}:${asset}`) ?? '1000000' })),
  );
}

function setup(options: { allowance?: boolean } = {}) {
  let currentTime = new Date('2026-01-01T00:00:00.000Z');
  const store = new InMemoryDispatchStore(() => currentTime);
  const handler = new MultisigHandler();
  const allowance = new FakeAllowance();
  allowance.limits = [allowanceLimit()];
  handler.approval.proposerAddress = MEMBER;
  if (options.allowance !== false) handler.approval.allowance = allowance;
  const coordinator = new Coordinator({
    store,
    chainHandlers: new Map([['solana', handler]]),
    senderAddresses: new Map([['solana', VAULT]]),
    abandonmentTimeoutMs: new Map([['solana', 600_000]]),
    now: () => currentTime,
    sleep: () => Promise.resolve(),
    logger: pino({ level: 'silent' }),
  });
  let keys = 0;
  const dispatch = (...items: DispatchItem<'solana'>[]) =>
    store.createDispatch({
      chain: 'solana',
      idempotencyKey: `key-${keys++}`,
      items,
      retryPolicy: true,
    });
  const states = async (dispatchId: string) =>
    (await store.listTransactions(dispatchId))
      .sort((a, b) => a.callIndex - b.callIndex)
      .map((t) => [t.status, t.hash]);
  return {
    store,
    handler,
    allowance,
    coordinator,
    dispatch,
    states,
    advance: (ms: number) => {
      currentTime = new Date(currentTime.getTime() + ms);
    },
    process: () => coordinator.processQueuedDispatches(10),
  };
}

const SENT = 'PENDING';
const WAITING = 'AWAITING_APPROVAL';

describe('paying from an allowance (ADR-0069)', () => {
  it('sends a Dispatch that fits at once, signed by the engine key, with no Proposal', async () => {
    const { handler, allowance, dispatch, states, process } = setup();
    const d = await dispatch(pay('USDC', 60), pay('USDC', 40, 'bob'));

    await process();

    expect(await states(d.id)).toEqual([
      [SENT, 'hash:allowance-0'],
      [SENT, 'hash:allowance-0'],
    ]);
    expect(handler.approval.built).toHaveLength(0);
    expect(handler.sign).toHaveBeenCalledTimes(1);
    expect(handler.sign.mock.calls[0]?.[1]).toBe(MEMBER);
    expect(allowance.prepared).toEqual([
      [
        { call: allowanceCall('USDC', 60), limitId: 'limit-USDC' },
        { call: allowanceCall('USDC', 40, 'bob'), limitId: 'limit-USDC' },
      ],
    ]);
  });

  it('proposes everything, and reads no limit, when the allowance is off', async () => {
    const { allowance, dispatch, states, process } = setup({ allowance: false });
    const read = vi.spyOn(allowance, 'readLimits');
    const d = await dispatch(pay('USDC', 1));

    await process();

    expect(await states(d.id)).toEqual([[WAITING, null]]);
    expect(read).not.toHaveBeenCalled();
  });

  it('proposes the whole Dispatch when any part of it does not fit', async () => {
    const { handler, allowance, dispatch, states, process } = setup();
    const d = await dispatch(pay('USDC', 1), pay('EURC', 1));

    await process();

    expect(await states(d.id)).toEqual([
      [WAITING, null],
      [WAITING, null],
    ]);
    expect(allowance.prepared).toHaveLength(0);
    expect(handler.sign).not.toHaveBeenCalled();
  });

  it('decides in claim order: one that does not fit never blocks a later one that does', async () => {
    const { dispatch, states, process } = setup();
    const first = await dispatch(pay('USDC', 70));
    const tooBig = await dispatch(pay('USDC', 40));
    const last = await dispatch(pay('USDC', 30));

    await process();

    expect((await states(first.id))[0]?.[0]).toBe(SENT);
    expect((await states(tooBig.id))[0]?.[0]).toBe(WAITING);
    expect((await states(last.id))[0]?.[0]).toBe(SENT);
  });

  it('counts a payment still in flight, which the chain has not counted yet', async () => {
    const { handler, allowance, coordinator, dispatch, states, process } = setup();
    await dispatch(pay('USDC', 70));
    await process();

    const second = await dispatch(pay('USDC', 40));
    await process();
    expect((await states(second.id))[0]?.[0]).toBe(WAITING);

    // Once it has landed the chain's own remainder is the whole truth.
    handler.statuses.set('hash:allowance-0', 'CONFIRMED');
    await coordinator.pollPendingTransactions(10);
    allowance.limits = [allowanceLimit({ remaining: '30' })];
    const third = await dispatch(pay('USDC', 30));
    await process();
    expect((await states(third.id))[0]?.[0]).toBe(SENT);
  });

  it('proposes when the limits cannot be read', async () => {
    const { allowance, dispatch, states, process } = setup();
    allowance.readImpl = () => Promise.resolve(err({ code: 'RPC_UNAVAILABLE', message: 'down' }));
    const d = await dispatch(pay('USDC', 1));

    await process();

    expect((await states(d.id))[0]?.[0]).toBe(WAITING);
  });

  it.each<DispatchError>([
    { code: 'CHAIN_REJECTED', message: 'SpendingLimitExceeded' },
    { code: 'RPC_UNAVAILABLE', message: 'down' },
  ])('proposes when the payment cannot be prepared: $code', async (error) => {
    const { handler, allowance, dispatch, states, process } = setup();
    allowance.prepareImpl = () => Promise.resolve(err(error));
    const d = await dispatch(pay('USDC', 1));

    await process();

    expect((await states(d.id))[0]?.[0]).toBe(WAITING);
    expect(handler.broadcast).not.toHaveBeenCalled();
  });

  it('proposes only the Calls the Signer would not sign, never the ones already sent', async () => {
    const { handler, allowance, dispatch, states, process } = setup();
    allowance.bundleSize = 1;
    handler.sign.mockImplementation((prepared) =>
      Promise.resolve(
        prepared.unsignedTransaction === 'allowance-1'
          ? err({ code: 'SIGNER_REFUSED', message: 'recipient not allowed' })
          : ok(`signed:${prepared.unsignedTransaction}`),
      ),
    );
    const d = await dispatch(pay('USDC', 1), pay('USDC', 2, 'bob'), pay('USDC', 3));

    await process();

    expect(await states(d.id)).toEqual([
      [SENT, 'hash:allowance-0'],
      [WAITING, null],
      [SENT, 'hash:allowance-2'],
    ]);
    expect(handler.broadcast).toHaveBeenCalledTimes(2);
  });

  it('fails, and does not propose, a payment the chain refused after it was sent', async () => {
    const { handler, dispatch, states, process } = setup();
    handler.broadcast.mockResolvedValue(err({ code: 'CHAIN_REJECTED', message: 'refused' }));
    const d = await dispatch(pay('USDC', 1));

    await process();

    expect((await states(d.id))[0]?.[0]).toBe('FAILED');
    expect(handler.approval.built).toHaveLength(0);
  });

  describe('Funding Check', () => {
    it('takes the payment from the vault and only the send cost from the engine key', async () => {
      const { handler, allowance, dispatch, states, process } = setup();
      handler.approval.estimateImpl = () =>
        Promise.resolve(ok({ asset: 'SOL', amount: '500', rentLocked: '400' }));
      allowance.cost = '10';
      handler.balances.set(`${MEMBER}:SOL`, '20');
      const fits = await dispatch(pay('USDC', 50), pay('USDC', 50));
      const proposed = await dispatch(pay('USDC', 1));

      await process();

      expect((await states(fits.id)).map(([status]) => status)).toEqual([SENT, SENT]);
      // The same key cannot afford a Proposal, which costs more.
      expect((await states(proposed.id))[0]?.[0]).toBe('FAILED');
    });

    it('takes nothing off the allowance for a Dispatch the vault cannot fund', async () => {
      const { handler, dispatch, states, process } = setup();
      handler.balances.set(`${VAULT}:USDC`, '50');
      const short = await dispatch(pay('USDC', 90));
      const small = await dispatch(pay('USDC', 50));

      await process();

      expect((await states(short.id))[0]?.[0]).toBe('FAILED');
      expect((await states(small.id))[0]?.[0]).toBe(SENT);
    });
  });

  describe('after a crash', () => {
    it('sends what was never sent, and never sends again what was', async () => {
      const { store, handler, coordinator, dispatch, states, advance } = setup();
      const d = await dispatch(pay('USDC', 60), pay('USDC', 40, 'bob'));
      // A worker claimed it, wrote down and sent the first Call, and died.
      await store.claimQueued(['solana'], 10);
      const [sent] = await store.createTransactions([
        {
          dispatchId: d.id,
          callIndex: 0,
          chain: 'solana',
          signedBytes: 'signed:before',
          hash: 'hash:before',
        },
      ]);
      advance(10 * 60_000);

      await coordinator.reclaimStaleClaims(10);

      expect(await states(d.id)).toEqual([
        [SENT, 'hash:before'],
        [SENT, 'hash:allowance-0'],
      ]);
      expect(sent?.hash).toBe('hash:before');
      expect(handler.approval.built).toHaveLength(0);
    });

    it('proposes the rest when it no longer fits', async () => {
      const { store, allowance, coordinator, dispatch, states, advance } = setup();
      const d = await dispatch(pay('USDC', 60));
      await store.claimQueued(['solana'], 10);
      allowance.limits = [allowanceLimit({ remaining: '59' })];
      advance(10 * 60_000);

      await coordinator.reclaimStaleClaims(10);

      // Written down for approval; the next watch proposes it.
      expect(await states(d.id)).toEqual([['UNPROPOSED', null]]);
    });
  });

  describe('a payment whose transaction expired', () => {
    async function expired() {
      const s = setup();
      s.allowance.limits = [allowanceLimit({ remaining: '60' })];
      const d = await s.dispatch(pay('USDC', 60));
      await s.process();
      s.handler.statuses.set('hash:allowance-0', 'EXPIRED');
      return { ...s, d };
    }

    it('is built and sent again from the same allowance, which it does not count twice', async () => {
      const { handler, coordinator, d, store } = await expired();

      await coordinator.pollPendingTransactions(10);

      const rows = await store.listTransactions(d.id);
      expect(rows.map((t) => [t.status, t.hash])).toEqual(
        expect.arrayContaining([
          ['DROPPED', 'hash:allowance-0'],
          [SENT, 'hash:allowance-1'],
        ]),
      );
      expect(handler.sign.mock.calls.at(-1)?.[1]).toBe(MEMBER);
      expect(handler.approval.built).toHaveLength(0);
    });

    it('waits when the allowance cannot be read', async () => {
      const { allowance, coordinator, d, states } = await expired();
      allowance.readImpl = () => Promise.resolve(err({ code: 'RPC_UNAVAILABLE', message: 'down' }));

      await coordinator.pollPendingTransactions(10);

      expect(await states(d.id)).toEqual([[SENT, 'hash:allowance-0']]);
    });

    it('fails, saying what to do, when the allowance no longer covers it', async () => {
      const { allowance, coordinator, d, store } = await expired();
      allowance.limits = [];

      await coordinator.pollPendingTransactions(10);

      const [row] = await store.listTransactions(d.id);
      expect(row).toMatchObject({ status: 'FAILED', error: { code: 'CHAIN_REJECTED' } });
      expect(row?.error?.message).toMatch(/expired unpaid .* send it again to have it approved/);
    });
  });
});
