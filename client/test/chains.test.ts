import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { Chain } from '../src/chain.js';
import { aptos } from '../src/chains/aptos.js';
import { bitcoin } from '../src/chains/bitcoin.js';
import { cosmos } from '../src/chains/cosmos.js';
import { evm } from '../src/chains/evm.js';
import { near } from '../src/chains/near.js';
import { solana } from '../src/chains/solana.js';
import { starknet } from '../src/chains/starknet.js';
import { stellar } from '../src/chains/stellar.js';
import { sui } from '../src/chains/sui.js';
import { ton } from '../src/chains/ton.js';
import { tron } from '../src/chains/tron.js';
import { xrpl } from '../src/chains/xrpl.js';
import { Refused, TransportError } from '../src/errors.js';
import { fakeNode, NodeError, ref } from './support/fake-node.js';

/**
 * What each chain makes of its node's answers. The ones that matter most are
 * `dead` and `Refused`: both tell the caller it is safe to pay again.
 */
const url = 'http://node.invalid';
const once = { retries: 0 };
const recorded = <T>(name: string) =>
  JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), 'utf8')) as T;
const first = { id: 'id', attempt: 1 };
const refusal = (sending: Promise<unknown>) => expect(sending).rejects.toBeInstanceOf(Refused);
const noAnswer = async (sending: Promise<unknown>) => {
  const cause: unknown = await sending.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(cause).toBeInstanceOf(Error);
  expect(cause).not.toBeInstanceOf(Refused);
};

describe('evm', () => {
  const from = '0x00000000000000000000000000000000000000AA';
  const mine = '0xmine';
  const paid = { from, nonce: '0x5', to: '0xb0b', value: '0x1', input: '0x' };

  /** A node whose blocks are `[block, transaction]`, with everything in between empty. */
  const ledger = (
    tip: number,
    mined: Record<number, typeof paid & { hash: string }>,
    more: Record<string, unknown> = {},
  ) =>
    fakeNode({
      rpc: (method, params: unknown[] = []) => {
        if (method in more) return more[method];
        const at = params[1] === 'latest' ? tip : Number(params[1]);
        const included = Object.entries(mined);
        switch (method) {
          case 'eth_getTransactionReceipt': {
            const found = included.find(([, t]) => t.hash === params[0]);
            return found
              ? {
                  status: '0x1',
                  blockNumber: `0x${Number(found[0]).toString(16)}`,
                  transactionHash: params[0],
                }
              : null;
          }
          case 'eth_getTransactionByHash':
            return null;
          case 'eth_blockNumber':
            return `0x${tip.toString(16)}`;
          case 'eth_getTransactionCount':
            return included.some(([block]) => Number(block) <= at) ? '0x6' : '0x5';
          case 'eth_getBlockByNumber':
            return { transactions: mined[Number(params[0])] ? [mined[Number(params[0])]] : [] };
          default:
            return undefined;
        }
      },
    });
  const at = (node: { fetch: typeof fetch }) =>
    evm({ id: 8453, rpc: url, fetch: node.fetch, ...once });
  const noted = async () => {
    const node = ledger(1, {}, { eth_getTransactionByHash: { hash: mine, ...paid } });
    const sighting = await at(node).look(ref(mine));
    expect(sighting.state).toBe('pending');
    return ref(mine, { note: sighting.note });
  };

  it('is dead only when another transaction used its nonce, deep enough to stay', async () => {
    const other = { ...paid, hash: '0xother', value: '0x0', to: from };
    const deep = ledger(1_000, { 988: other });
    expect(await at(deep).look(await noted())).toMatchObject({
      state: 'dead',
      reason: 'REPLACED',
      detail: { replacedBy: '0xother' },
    });
    // Found by halving, not by reading a thousand blocks.
    expect(deep.asked.length).toBeLessThan(25);
    expect(await at(ledger(999, { 988: other })).look(await noted())).toEqual({ state: 'missing' });
  });

  it('follows a wallet that sped it up to the new hash', async () => {
    const node = ledger(100, { 98: { ...paid, hash: '0xfaster', from: from.toLowerCase() } });
    expect(await at(node).look(await noted())).toMatchObject({
      state: 'confirmed',
      hash: '0xfaster',
      height: 98n,
    });
  });

  it('proves nothing on a node that keeps no old state', async () => {
    const node = fakeNode({
      rpc: (method, params: unknown[]) => {
        if (method === 'eth_blockNumber') return '0x64';
        if (method === 'eth_getTransactionCount') {
          return params[1] === 'latest' || params[1] === '0x64'
            ? '0x6'
            : new NodeError(-32000, 'missing trie node');
        }
        return null;
      },
    });
    expect(await at(node).look(await noted())).toEqual({ state: 'missing' });
  });

  it('reports a revert, and finality only when asked', async () => {
    const receipt = (status: string) => ({
      eth_getTransactionReceipt: { status, blockNumber: '0xa', transactionHash: mine },
    });
    expect(await at(ledger(20, {}, receipt('0x0'))).look(ref(mine))).toMatchObject({
      state: 'reverted',
    });
    const node = ledger(20, {}, { ...receipt('0x1'), eth_getBlockByNumber: { number: '0xa' } });
    expect(await at(node).look(ref(mine))).toMatchObject({ state: 'confirmed', final: false });
    expect(await at(node).look(ref(mine, { wantFinal: true }))).toMatchObject({
      state: 'confirmed',
      final: true,
    });
  });

  it('takes "already known" as sent, a node error as unknown, and a no as a no', async () => {
    const send = (answer: unknown, chainId = '0x2105') =>
      at(ledger(1, {}, { eth_chainId: chainId, eth_sendRawTransaction: answer })).broadcast(
        '0x02',
        first,
      );
    expect(await send('0xhash')).toEqual({ hash: '0xhash' });
    expect(await send(new NodeError(-32000, 'already known'))).toEqual({});
    await noAnswer(send(new NodeError(-32603, 'Internal error')));
    await refusal(send(new NodeError(-32000, 'insufficient funds for gas * price + value')));
    await refusal(send('0xhash', '0x1'));
  });

  it('reads tokens, and says when an address is not one', async () => {
    const node = ledger(
      1,
      {},
      { eth_call: `0x${'0'.repeat(63)}7`, eth_getBalance: '0xde0b6b3a7640000' },
    );
    expect(await at(node).balance(from, '0xtoken')).toBe(7n);
    expect(await at(node).balance(from)).toBe(10n ** 18n);
    await expect(at(ledger(1, {}, { eth_call: '0x' })).balance(from, '0xb0b')).rejects.toThrow(
      'not a token',
    );
  });
});

describe('solana', () => {
  type Sample = { hash: string; payload: string };
  const samples = recorded<Record<string, Sample>>('solana');
  const { hash, payload } = samples['0']!;
  const expires = { height: '500' };
  const at = (rpc: (method: string, params: never) => unknown) => {
    const node = fakeNode({ rpc });
    return { chain: solana({ rpc: url, fetch: node.fetch, ...once }), node };
  };
  const landed = { slot: 9, err: null, confirmationStatus: 'confirmed' };

  it('is dead once the block height is past its end with room to spare, and not before', async () => {
    const whenAt = (height: number) =>
      at((method) => (method === 'getBlockHeight' ? height : { value: [null] })).chain.look(
        ref(hash, { payload, expires }),
      );
    expect(await whenAt(501)).toEqual({ state: 'missing' });
    expect(await whenAt(650)).toEqual({ state: 'missing' });
    expect(await whenAt(651)).toMatchObject({ state: 'dead', reason: 'EXPIRED' });
  });

  it('finds one that landed at the last moment instead of calling it dead', async () => {
    let looks = 0;
    const { chain } = at((method) =>
      method === 'getBlockHeight' ? 9_999 : { value: [looks++ === 0 ? null : landed] },
    );
    expect(await chain.look(ref(hash, { payload, expires }))).toMatchObject({
      state: 'confirmed',
      height: 9,
    });
  });

  it('never calls one dead that is built on a durable nonce, or known by its hash alone', async () => {
    const { chain } = at((method) => (method === 'getBlockHeight' ? 1e9 : { value: [null] }));
    for (const kind of ['0-durable', '1-durable', 'legacy-durable']) {
      expect(await chain.look(ref(hash, { payload: samples[kind]!.payload, expires }))).toEqual({
        state: 'missing',
      });
    }
    expect(await chain.look(ref(hash))).toEqual({ state: 'missing' });
  });

  it('gives a blockhash from elsewhere the longest life it could have', async () => {
    let height = 1_000;
    const { chain } = at((method) => (method === 'getBlockHeight' ? height : { value: [null] }));
    const seen = await chain.look(ref(hash, { payload }));
    expect(seen).toEqual({ state: 'missing', note: { height: '1150' } });
    height = 1_301;
    expect(await chain.look(ref(hash, { payload, note: seen.note }))).toMatchObject({
      state: 'dead',
    });
  });

  it('tells apart processed, confirmed, final and failed', async () => {
    const look = (status: object) =>
      at(() => ({ value: [{ ...landed, ...status }] })).chain.look(ref(hash));
    expect(await look({ confirmationStatus: 'processed' })).toEqual({ state: 'pending' });
    expect(await look({})).toMatchObject({ state: 'confirmed', final: false });
    expect(await look({ confirmationStatus: 'finalized' })).toMatchObject({
      state: 'confirmed',
      final: true,
    });
    expect(await look({ err: { InstructionError: [0, 'Custom'] } })).toMatchObject({
      state: 'reverted',
    });
  });

  it('asks for many statuses and many balances in one call each', async () => {
    const { chain, node } = at((_method, [keys]: [string[]]) => ({
      value: keys.map(() => ({ ...landed, lamports: 5 })),
    }));
    await Promise.all(Array.from({ length: 200 }, (_, i) => chain.look(ref(`signature-${i}`))));
    expect(node.asked).toHaveLength(1);
    const balances = await Promise.all(
      Array.from({ length: 150 }, (_, i) => chain.balance(`address-${i}`)),
    );
    expect(balances.every((balance) => balance === 5n)).toBe(true);
    expect(node.asked).toHaveLength(3);
  });

  it('takes a node that has not seen the blockhash as no answer, and a failed simulation as a no', async () => {
    const send = (answer: unknown) => at(() => answer).chain.broadcast(payload, first);
    expect(await send(hash)).toEqual({ hash });
    expect(await send(new NodeError(-32002, 'failed', { err: 'AlreadyProcessed' }))).toEqual({});
    await noAnswer(
      send(
        new NodeError(-32002, 'Transaction simulation failed: Blockhash not found', {
          err: 'BlockhashNotFound',
        }),
      ),
    );
    await refusal(
      send(
        new NodeError(-32002, 'custom program error: 0x1', {
          err: { InstructionError: [0, { Custom: 1 }] },
        }),
      ),
    );
  });
});

describe('bitcoin', () => {
  const { hash, payload } = recorded<{ hash: string; payload: string }>('bitcoin');
  const at = (rest: (path: string) => unknown) =>
    bitcoin({ api: url, fetch: fakeNode({ rest }).fetch, ...once });
  const unknown = { status: 404, body: 'Transaction not found' };
  const spentBy =
    (txid: string, height: number, confirmed = true) =>
    (path: string) => {
      if (path.includes('/outspend/'))
        return { spent: true, txid, status: { confirmed, block_height: height } };
      return path === '/blocks/tip/height' ? 100 : unknown;
    };

  it('is dead once its coins went elsewhere six blocks deep, and not before', async () => {
    const look = (rest: (path: string) => unknown) => at(rest).look(ref(hash, { payload }));
    expect(await look(spentBy('other', 95))).toMatchObject({
      state: 'dead',
      reason: 'REPLACED',
      detail: { replacedBy: 'other' },
    });
    expect(await look(spentBy('other', 96))).toEqual({ state: 'missing' });
    expect(await look(spentBy('other', 0, false))).toEqual({ state: 'missing' });
    // Its own spend is not a conflict: the index is only behind.
    expect(await look(spentBy(hash, 10))).toEqual({ state: 'missing' });
  });

  it('remembers what one tracked by its hash was spending', async () => {
    const pending = await at(() => ({
      status: { confirmed: false },
      vin: [{ txid: 'coin', vout: 2, scriptsig: '' }],
    })).look(ref(hash));
    expect(pending).toEqual({ state: 'pending', note: { inputs: [{ txid: 'coin', vout: 2 }] } });
    const asked: string[] = [];
    const later = at((path) => {
      asked.push(path);
      return spentBy('other', 10)(path);
    });
    expect(await later.look(ref(hash, { note: pending.note }))).toMatchObject({ state: 'dead' });
    expect(asked).toContain('/tx/coin/outspend/2');
  });

  it('is final six deep', async () => {
    const landedAt = (height: number) =>
      at((path) =>
        path === '/blocks/tip/height'
          ? 100
          : { status: { confirmed: true, block_height: height }, vin: [] },
      );
    expect(await landedAt(95).look(ref(hash, { wantFinal: true }))).toMatchObject({
      state: 'confirmed',
      final: true,
    });
    expect(await landedAt(96).look(ref(hash, { wantFinal: true }))).toMatchObject({
      state: 'confirmed',
      final: false,
    });
  });

  it('knows a repeat from a refusal', async () => {
    const send = (body: string, status = 400) =>
      at(() => ({ status, body })).broadcast(payload, first);
    expect(await send(hash, 200)).toEqual({ hash });
    expect(
      await send(
        'sendrawtransaction RPC error: {"code":-27,"message":"Transaction already in block chain"}',
      ),
    ).toEqual({});
    await refusal(
      send('sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met"}'),
    );
  });
});

/**
 * Chains whose transactions carry a clock time or a height they end at, all
 * proved dead the same way: past the end on the chain's own clock, and then
 * still not there.
 */
describe('expiry', () => {
  const time = 1_700_000_000_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  type Node = { fetch: typeof fetch };
  type Case = {
    chain: (node: Node) => Chain<never>;
    expires: object;
    /** Moments as the chain tells them: within reach of the end, and well past it. */
    before: number;
    after: number;
    /** A node whose newest block is at `now` and which has never seen the transaction. */
    node: (now: number) => Node;
    hash?: string;
  };
  const cases: Record<string, Case> = {
    tron: {
      chain: (node) => tron({ api: url, ...node, ...once }),
      expires: { time },
      before: time + 60_000,
      after: time + 60_001,
      node: (now) =>
        fakeNode({
          rest: (path) =>
            path === '/wallet/getnowblock'
              ? { block_header: { raw_data: { number: 1, timestamp: now } } }
              : {},
        }),
    },
    xrpl: {
      chain: (node) => xrpl({ rpc: url, ...node, ...once }),
      expires: { height: '500' },
      before: 502,
      after: 503,
      node: (now) =>
        fakeNode({
          rest: (_path, body) =>
            body.includes('"ledger"')
              ? { result: { ledger_index: now, ledger: { close_time_iso: iso(time) } } }
              : { result: { error: 'txnNotFound', searched_all: true } },
        }),
    },
    stellar: {
      chain: (node) => stellar({ horizon: url, ...node, ...once }),
      expires: { time },
      before: time + 30_000,
      after: time + 30_001,
      node: (now) =>
        fakeNode({
          rest: (path) =>
            path.startsWith('/ledgers')
              ? { _embedded: { records: [{ sequence: 1, closed_at: iso(now) }] } }
              : { status: 404, body: {} },
        }),
    },
    aptos: {
      chain: (node) => aptos({ api: url, ...node, ...once }),
      expires: { time },
      before: time + 30_000,
      after: time + 30_001,
      node: (now) =>
        fakeNode({
          rest: (path) =>
            path === '/'
              ? { block_height: '1', ledger_timestamp: String(now * 1_000) }
              : { status: 404, body: {} },
        }),
    },
    cosmos: {
      chain: (node) => cosmos({ rest: url, denom: 'uatom', ...node, ...once }),
      expires: { height: '500' },
      before: 505,
      after: 506,
      node: (now) =>
        fakeNode({
          rest: (path) =>
            path.endsWith('/latest')
              ? { block: { header: { height: String(now), time: iso(time) } } }
              : { status: 404, body: {} },
        }),
    },
    ton: {
      chain: (node) => ton({ api: url, ...node, ...once }),
      expires: { time },
      before: time + 60_000,
      after: time + 61_000,
      node: (now) =>
        fakeNode({
          rest: (path) =>
            path === '/masterchainInfo'
              ? { last: { seqno: 1, gen_utime: String(Math.floor(now / 1_000)) } }
              : { transactions: [] },
        }),
    },
    near: {
      hash: 'hash:alice.near',
      chain: (node) => near({ rpc: url, ...node, ...once }),
      expires: { time },
      before: time + 120_000,
      after: time + 120_001,
      node: (now) =>
        fakeNode({
          rpc: (method) =>
            method === 'block'
              ? { header: { height: 1, timestamp: now * 1_000_000 } }
              : new NodeError(-32000, 'Server error', "Transaction hash doesn't exist"),
        }),
    },
  };

  it.each(Object.entries(cases))('%s: dead past its end, missing before it', async (_name, at) => {
    const look = (now: number) =>
      at.chain(at.node(now)).look(ref(at.hash ?? 'hash', { expires: at.expires }));
    expect(await look(at.before)).toMatchObject({ state: 'missing' });
    expect(await look(at.after)).toMatchObject({ state: 'dead', reason: 'EXPIRED' });
  });

  it('xrpl: proves nothing on a server that did not search every ledger', async () => {
    const node = fakeNode({
      rest: (_path, body) =>
        body.includes('"ledger"')
          ? { result: { ledger_index: 900, ledger: { close_time_iso: iso(time) } } }
          : { result: { error: 'txnNotFound', searched_all: false } },
    });
    const looking = xrpl({ rpc: url, fetch: node.fetch, ...once }).look(
      ref('hash', { expires: { height: '500' } }),
    );
    await expect(looking).rejects.toBeInstanceOf(TransportError);
  });
});

describe('what landed, and what was refused', () => {
  const rest = (answer: unknown) => ({ fetch: fakeNode({ rest: () => answer }).fetch, ...once });
  const rpc = (answer: unknown) => ({ fetch: fakeNode({ rpc: () => answer }).fetch, ...once });

  it('tron', async () => {
    const { payload } = recorded<{ payload: string }>('tron');
    const at = (answer: unknown) => tron({ api: url, ...rest(answer) });
    expect(await at({ blockNumber: 5 }).look(ref('hash'))).toMatchObject({
      state: 'confirmed',
      height: 5,
    });
    const failed = {
      blockNumber: 5,
      result: 'FAILED',
      receipt: { result: 'REVERT' },
      resMessage: '6e6f',
    };
    expect(await at(failed).look(ref('hash'))).toMatchObject({ state: 'reverted', message: 'no' });
    expect(await at({ code: 'DUP_TRANSACTION_ERROR' }).broadcast(payload, first)).toEqual({});
    await noAnswer(at({ code: 'SERVER_BUSY' }).broadcast(payload, first));
    await refusal(
      at({ code: 'CONTRACT_VALIDATE_ERROR', message: '6e6f' }).broadcast(payload, first),
    );
  });

  it('xrpl', async () => {
    const at = (result: unknown) => xrpl({ rpc: url, ...rest({ result }) });
    const inLedger = (code: string) => ({
      validated: true,
      ledger_index: 5,
      meta: { TransactionResult: code },
    });
    expect(await at(inLedger('tesSUCCESS')).look(ref('hash'))).toMatchObject({
      state: 'confirmed',
      final: true,
    });
    expect(await at(inLedger('tecPATH_DRY')).look(ref('hash'))).toMatchObject({
      state: 'reverted',
    });
    expect(await at({ validated: false }).look(ref('hash'))).toEqual({ state: 'pending' });
    expect(await at({ engine_result: 'terQUEUED', queued: true }).broadcast('00', first)).toEqual(
      {},
    );
    expect(await at({ engine_result: 'tefALREADY' }).broadcast('00', first)).toEqual({});
    await noAnswer(at({ engine_result: 'telINSUF_FEE_P' }).broadcast('00', first));
    await refusal(at({ engine_result: 'temBAD_AMOUNT' }).broadcast('00', first));
  });

  it('stellar', async () => {
    const at = (answer: unknown) => stellar({ horizon: url, ...rest(answer) });
    expect(await at({ successful: true, ledger: 5 }).look(ref('hash'))).toMatchObject({
      state: 'confirmed',
      height: 5,
    });
    expect(
      await at({ successful: false, ledger: 5, result_xdr: 'x' }).look(ref('hash')),
    ).toMatchObject({ state: 'reverted' });
    expect(await at({ tx_status: 'DUPLICATE', hash: 'hash' }).broadcast('AA==', first)).toEqual({
      hash: 'hash',
    });
    await noAnswer(at({ tx_status: 'TRY_AGAIN_LATER' }).broadcast('AA==', first));
    await refusal(at({ tx_status: 'ERROR', error_result_xdr: 'x' }).broadcast('AA==', first));
  });

  it('sui', async () => {
    const payload = JSON.stringify({ transaction: 'AA==', signatures: ['AA=='] });
    const at = (answer: unknown) => sui({ graphql: url, ...rest(answer) });
    const ran = (status: string, checkpoint: object | null) => ({
      data: {
        transaction: { effects: { status, executionError: { message: 'MoveAbort' }, checkpoint } },
      },
    });
    expect(await at(ran('SUCCESS', { sequenceNumber: 5 })).look(ref('hash'))).toMatchObject({
      state: 'confirmed',
      final: true,
    });
    expect(await at(ran('SUCCESS', null)).look(ref('hash'))).toEqual({
      state: 'confirmed',
      final: false,
    });
    expect(await at(ran('FAILURE', null)).look(ref('hash'))).toMatchObject({
      state: 'reverted',
      message: 'MoveAbort',
    });
    expect(await at({ data: { transaction: null } }).look(ref('hash'))).toEqual({
      state: 'missing',
    });
    const error = (code: string) => ({ errors: [{ message: 'no', extensions: { code } }] });
    await refusal(at(error('BAD_USER_INPUT')).broadcast(payload, first));
    await noAnswer(at(error('INTERNAL_SERVER_ERROR')).broadcast(payload, first));
  });

  it('aptos', async () => {
    const at = (answer: unknown) => aptos({ api: url, ...rest(answer) });
    const found = (more: object) => ({ type: 'user_transaction', version: '5', ...more });
    expect(await at(found({ success: true })).look(ref('hash'))).toMatchObject({
      state: 'confirmed',
      height: 5n,
    });
    expect(
      await at(found({ success: false, vm_status: 'OUT_OF_GAS' })).look(ref('hash')),
    ).toMatchObject({ state: 'reverted', message: 'OUT_OF_GAS' });
    const pending = { type: 'pending_transaction', hash: 'hash', expiration_timestamp_secs: '9' };
    expect(await at(pending).look(ref('hash'))).toEqual({
      state: 'pending',
      note: { time: 9_000 },
    });
    expect(await at({ status: 202, body: pending }).broadcast('0x00', first)).toEqual({
      hash: 'hash',
      expires: { time: 9_000 },
    });
    await noAnswer(
      at({ status: 503, body: { error_code: 'mempool_is_full' } }).broadcast('0x00', first),
    );
    await refusal(
      at({ status: 400, body: { message: 'INVALID_SIGNATURE', error_code: 'vm_error' } }).broadcast(
        '0x00',
        first,
      ),
    );
  });

  it('near', async () => {
    const at = (answer: unknown) => near({ rpc: url, ...rpc(answer) });
    const look = (answer: unknown) => at(answer).look(ref('hash:alice.near'));
    expect(await look({ final_execution_status: 'FINAL', status: { SuccessValue: '' } })).toEqual({
      state: 'confirmed',
      final: true,
    });
    expect(
      await look({ final_execution_status: 'EXECUTED', status: { Failure: { ActionError: 1 } } }),
    ).toMatchObject({ state: 'reverted' });
    expect(await look({ final_execution_status: 'INCLUDED' })).toEqual({ state: 'pending' });
    await expect(at(null).look(ref('hash'))).rejects.toThrow('hash:sender.near');
    await noAnswer(at(new NodeError(-32000, 'Server error', 'Timeout')).broadcast('AA==', first));
    await refusal(
      at(new NodeError(-32000, 'Server error', { TxExecutionError: 'InvalidNonce' })).broadcast(
        'AA==',
        first,
      ),
    );
  });

  it('cosmos', async () => {
    const at = (response: object) =>
      cosmos({
        rest: url,
        denom: 'uatom',
        ...rest({ tx_response: { height: '5', codespace: 'sdk', raw_log: 'why', ...response } }),
      });
    expect(await at({ code: 0 }).look(ref('hash'))).toEqual({
      state: 'confirmed',
      height: 5n,
      final: true,
    });
    expect(await at({ code: 5 }).look(ref('hash'))).toMatchObject({
      state: 'reverted',
      message: 'why',
    });
    expect(await at({ code: 19 }).broadcast('AA==', first)).toEqual({});
    await noAnswer(at({ code: 20 }).broadcast('AA==', first));
    await refusal(at({ code: 32 }).broadcast('AA==', first));
  });

  it('ton', async () => {
    const at = (answer: unknown) => ton({ api: url, ...rest(answer) });
    const found = (description: object, block: number | null = 5) => ({
      transactions: [{ hash: 'h', mc_block_seqno: block, description }],
    });
    expect(await at(found({})).look(ref('hash'))).toEqual({
      state: 'confirmed',
      height: 5,
      final: true,
    });
    expect(await at(found({}, null)).look(ref('hash'))).toEqual({ state: 'pending' });
    expect(await at(found({ aborted: true })).look(ref('hash'))).toMatchObject({
      state: 'reverted',
    });
    expect(
      await at(found({ action: { success: false, result_code: 37 } })).look(ref('hash')),
    ).toMatchObject({ state: 'reverted' });
    expect(
      await at({ message_hash: 'a', message_hash_norm: 'b' }).broadcast('AA==', first),
    ).toEqual({ hash: 'b' });
    await refusal(
      at({ status: 422, body: { error: 'cannot apply external message' } }).broadcast(
        'AA==',
        first,
      ),
    );
  });

  it('starknet', async () => {
    const at = (answer: unknown) => starknet({ rpc: url, ...rpc(answer) });
    const look = (answer: unknown) => at(answer).look(ref('hash'));
    const accepted = { finality_status: 'ACCEPTED_ON_L2', execution_status: 'SUCCEEDED' };
    expect(await look(accepted)).toEqual({ state: 'confirmed', final: false });
    expect(await look({ ...accepted, finality_status: 'ACCEPTED_ON_L1' })).toEqual({
      state: 'confirmed',
      final: true,
    });
    expect(
      await look({ ...accepted, execution_status: 'REVERTED', failure_reason: 'why' }),
    ).toMatchObject({ state: 'reverted', message: 'why' });
    expect(await look({ finality_status: 'RECEIVED' })).toEqual({ state: 'pending' });
    expect(await look(new NodeError(29, 'Transaction hash not found'))).toEqual({
      state: 'missing',
    });
    const send = (answer: unknown) => at(answer).broadcast('{"type":"INVOKE"}', first);
    expect(await send({ transaction_hash: '0x1' })).toEqual({ hash: '0x1' });
    expect(await send(new NodeError(59, 'duplicate'))).toEqual({});
    await noAnswer(send(new NodeError(63, 'unexpected')));
    await refusal(send(new NodeError(55, 'Account validation failed')));
  });
});
