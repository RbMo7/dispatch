import pino from 'pino';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { BaseChainHandler } from '../../chain-handler/base/base-chain-handler.js';
import {
  FAKE_CHAIN_ID,
  FakeBaseChain,
  KeySigner,
} from '../../chain-handler/base/test-support/fake-base-chain.js';
import type { DispatchItem } from '../../domain/call.js';
import type { BulkCall } from '../../domain/dispatch.js';
import type { SenderAddress } from '../../domain/sender.js';
import { InMemoryDispatchStore } from '../../repository/in-memory-dispatch-store.js';
import { InMemoryNonceHistoryStore } from '../../repository/in-memory-nonce-history-store.js';
import { Coordinator } from '../coordinator.js';

export const STUCK_AFTER_MS = 60_000;
const silent = pino({ level: 'silent' });

export function payment(amount: number): { recipient: string; item: DispatchItem<'base'> } {
  const recipient = privateKeyToAccount(generatePrivateKey()).address;
  return {
    recipient,
    item: {
      call: { to: recipient, data: '0x', value: String(amount) },
      payment: { recipient, asset: 'ETH', amount: String(amount) },
    },
  };
}

/** One engine on the fake chain: the real BaseChainHandler and Coordinator over an in-memory store. */
export async function engine() {
  const chain = new FakeBaseChain();
  const signer = new KeySigner();
  let clock = new Date('2026-11-01T00:00:00Z');
  const handler = await BaseChainHandler.create({
    rpcUrl: 'http://rpc.invalid',
    chainId: FAKE_CHAIN_ID,
    senderAddress: signer.address,
    signerClient: signer,
    nonceHistoryStore: new InMemoryNonceHistoryStore(),
    fetch: chain.fetch,
    logger: silent,
    now: () => clock,
  });
  const store = new InMemoryDispatchStore(() => clock);
  const warnings: string[] = [];
  const coordinator = new Coordinator({
    store,
    chainHandlers: new Map([['base', handler]]),
    senderAddresses: new Map([['base', signer.address]]),
    abandonmentTimeoutMs: new Map([['base', 15 * 60_000]]),
    stuckHandling: new Map([['base', { stuckAfterMs: STUCK_AFTER_MS, maxFeeBumps: 5 }]]),
    reorgRecheckWindowMs: new Map([['base', 10 * 60_000]]),
    now: () => clock,
    logger: pino(
      { level: 'warn' },
      { write: (line: string) => warnings.push((JSON.parse(line) as { msg: string }).msg) },
    ),
  });
  const submit = async (
    items: DispatchItem<'base'>[],
    options: { retryPolicy?: boolean; bulkCall?: BulkCall } = {},
  ) =>
    store.createDispatch({
      chain: 'base',
      idempotencyKey: crypto.randomUUID(),
      items,
      retryPolicy: false,
      ...options,
    });
  const statuses = async (dispatchId: string) => {
    const rows = await store.listTransactions(dispatchId);
    const items = [...new Set(rows.map((t) => t.callIndex))].sort();
    return items.map((i) => {
      const live = rows.filter(
        (t) => t.callIndex === i && t.status !== 'DROPPED' && t.status !== 'REPLACED',
      );
      return live.map((t) => t.status).join(',');
    });
  };
  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  const sender = { chain: 'base' as const, address: signer.address as SenderAddress };
  return {
    chain,
    signer,
    sender,
    handler,
    store,
    coordinator,
    submit,
    statuses,
    advance,
    warnings,
  };
}
