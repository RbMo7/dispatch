import { describe, expect, it } from 'vitest';

import {
  allowanceCall as pay,
  allowanceLimit as limit,
  FakeAllowance,
} from '../chain-handler/test-support/fake-allowance.js';
import type { AllowanceLimit } from '../domain/allowance.js';
import type { Call } from '../domain/call.js';
import { err } from '../domain/result.js';
import { AllowanceBook } from './allowance-book.js';

async function open(limits: AllowanceLimit[], inFlight: Call[] = []): Promise<AllowanceBook> {
  const allowance = new FakeAllowance();
  allowance.limits = limits;
  const book = await AllowanceBook.open(allowance, inFlight);
  if (!book.ok) throw new Error('unexpected');
  return book.value;
}

describe('AllowanceBook (ADR-0069)', () => {
  it('fits payments up to exactly what is left, and nothing above it', async () => {
    const book = await open([limit({ remaining: '50' })]);

    expect(book.plan([pay('USDC', 30), pay('USDC', 20)])).toEqual({
      fits: true,
      limitIds: ['limit-USDC', 'limit-USDC'],
    });
    expect(book.plan([pay('USDC', 30), pay('USDC', 21)])).toEqual({
      fits: false,
      reason: 'not enough is left of the limit for USDC',
    });
  });

  it('planning takes nothing; taking counts against the next plan', async () => {
    const book = await open([limit()]);
    const calls = [pay('USDC', 60)];
    const plan = book.plan(calls);
    expect(book.plan(calls)).toEqual(plan);

    if (!plan.fits) throw new Error('unexpected');
    book.take(calls, plan.limitIds);

    expect(book.plan(calls)).toMatchObject({ fits: false });
    expect(book.plan([pay('USDC', 40)])).toMatchObject({ fits: true });
  });

  it('needs every payment to fit, each asset against its own limit', async () => {
    const book = await open([limit(), limit({ token: 'SOL', remaining: '5' })]);

    expect(book.plan([pay('USDC', 100), pay('SOL', 5)])).toEqual({
      fits: true,
      limitIds: ['limit-USDC', 'limit-SOL'],
    });
    expect(book.plan([pay('USDC', 1), pay('SOL', 6)])).toMatchObject({ fits: false });
    expect(book.plan([pay('USDC', 1), pay('EURC', 1)])).toEqual({
      fits: false,
      reason: 'no limit covers EURC',
    });
  });

  it('never splits one payment over two limits, but uses each for whole payments', async () => {
    const book = await open([
      limit({ id: 'a', remaining: '10' }),
      limit({ id: 'b', remaining: '15' }),
    ]);

    expect(book.plan([pay('USDC', 15), pay('USDC', 10)])).toEqual({
      fits: true,
      limitIds: ['b', 'a'],
    });
    expect(book.plan([pay('USDC', 20)])).toMatchObject({ fits: false });
  });

  it('pays only the recipients a limit names', async () => {
    const book = await open([limit({ recipients: ['alice'] })]);

    expect(book.plan([pay('USDC', 1, 'alice')])).toMatchObject({ fits: true });
    expect(book.plan([pay('USDC', 1, 'bob')])).toEqual({
      fits: false,
      reason: 'no limit for USDC may pay bob',
    });
    expect((await open([limit({ recipients: [] })])).plan([pay('USDC', 1)])).toMatchObject({
      fits: false,
    });
  });

  it('counts payments still in flight, against every limit they may have used', async () => {
    const book = await open(
      [limit({ id: 'a', remaining: '100' }), limit({ id: 'b', remaining: '70' })],
      [pay('USDC', 50), pay('SOL', 9)],
    );

    expect(book.plan([pay('USDC', 51)])).toMatchObject({ fits: false });
    expect(book.plan([pay('USDC', 50), pay('USDC', 20)])).toMatchObject({ fits: true });
  });

  it('does not take a payment of nothing, or a call that is not a payment', async () => {
    const book = await open([limit()]);

    expect(book.plan([pay('USDC', 0)])).toMatchObject({ fits: false });
    expect(book.plan([{ programId: 'other', accounts: [], data: '' }])).toEqual({
      fits: false,
      reason: 'a call that is not a transfer it may pay',
    });
  });

  it('passes on a limit it cannot read, rather than guessing', async () => {
    const allowance = new FakeAllowance();
    const down = err({ code: 'RPC_UNAVAILABLE' as const, message: 'down' });
    allowance.readImpl = () => Promise.resolve(down);

    expect(await AllowanceBook.open(allowance, [])).toEqual(down);
  });
});
