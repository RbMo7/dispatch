// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createClient } from '../src/client.js';
import { followBlocks } from '../src/query.js';
import { useSend, useTransaction, useTransactions } from '../src/react.js';
import { memoryStorage } from '../src/storage.js';
import { confirmed, FakeChain } from './support/fake-chain.js';

afterEach(cleanup);

const setup = () => {
  const base = new FakeChain();
  const storage = memoryStorage();
  return { base, storage, client: createClient({ chains: { base }, storage }) };
};

describe('useSend', () => {
  it('follows a payment from the click to the block, and a second click does not pay twice', async () => {
    const { base, client } = setup();
    const Pay = () => {
      const { send, transaction, busy } = useSend(client.base);
      return createElement(
        'button',
        { onClick: () => send({ id: 'invoice-42', sign: () => 'signed' }) },
        busy ? 'sending' : (transaction?.status ?? 'pay'),
      );
    };
    render(createElement(Pay));
    const button = screen.getByRole('button');
    expect(button.textContent).toBe('pay');
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button.textContent).toBe('sending');
    base.sees = () => confirmed;
    await waitFor(() => expect(button.textContent).toBe('confirmed'));
    expect(base.sent).toHaveLength(1);
  });

  it('leaves the transaction running when the component goes away', async () => {
    const { base, client } = setup();
    const { result, unmount } = renderHook(() => useSend(client.base));
    act(() => void result.current.send({ id: 'a', sign: () => 'signed' }));
    unmount();
    base.sees = () => confirmed;
    await vi.waitFor(() => expect(client.transactions.get('a')?.snapshot.status).toBe('confirmed'));
  });
});

describe('useTransaction and useTransactions', () => {
  it('shows what an earlier page left in flight, and forgets what is removed', async () => {
    const { base, storage, client } = setup();
    base.sees = () => ({ state: 'pending' });
    client.base.send({ id: 'before', sign: () => 'signed' });
    await vi.waitFor(() => expect(base.sent).toHaveLength(1));
    client.close();

    const after = createClient({ chains: { base }, storage });
    const one = renderHook(() => useTransaction(after, 'before'));
    const list = renderHook(() =>
      useTransactions(after, { chain: 'base', status: ['broadcasting', 'confirmed'] }),
    );
    expect(one.result.current).toBeUndefined();
    await waitFor(() => expect(one.result.current?.status).toBe('broadcasting'));
    expect(list.result.current.map(({ id }) => id)).toEqual(['before']);
    await act(() => after.transactions.remove('before'));
    expect(list.result.current).toEqual([]);
    expect(one.result.current).toBeUndefined();
  });

  it('gives back the same list until something changes', () => {
    const { client } = setup();
    const { result, rerender } = renderHook(() => useTransactions(client));
    const before = result.current;
    rerender();
    expect(result.current).toBe(before);
  });
});

describe('followBlocks', () => {
  it('refreshes every live query of a chain on a new block and when a transaction lands, and nothing else', async () => {
    const { base, client } = setup();
    let height = 1n;
    const heights = vi.fn(() => Promise.resolve(height));
    base.height = heights;
    const balance = vi.fn(() => Promise.resolve(5n));
    base.balance = balance;
    const decimals = vi.fn(() => Promise.resolve(6));

    const queryClient = new QueryClient();
    const stop = followBlocks(client, queryClient, { everyMs: 10 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    // Nobody is looking at this chain, so nobody is asked.
    expect(heights).not.toHaveBeenCalled();

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(
      () => ({
        balance: useQuery(client.base.query.balance('me')),
        decimals: useQuery(
          client.base.query.read(['decimals', 'usdc'], decimals, { immutable: true }),
        ),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.balance.data).toBe(5n));
    expect(result.current.decimals.data).toBe(6);
    await waitFor(() => expect(heights.mock.calls.length).toBeGreaterThan(2));
    // Still the same block.
    expect(balance).toHaveBeenCalledTimes(1);

    height = 2n;
    await waitFor(() => expect(balance).toHaveBeenCalledTimes(2));
    base.sees = () => confirmed;
    client.base.send({ sign: () => 'signed' });
    await waitFor(() => expect(balance).toHaveBeenCalledTimes(3));
    expect(decimals).toHaveBeenCalledTimes(1);
    stop();
  });
});
