import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  createPublicClient,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  http,
  multicall3Abi,
  type Hex,
  type PublicClient,
} from 'viem';
import { base } from 'viem/chains';

import { evm } from '../src/chains/evm.js';
import { createClient } from '../src/client.js';

/**
 * What a busy page asks for, against viem as it comes and viem with its own
 * batching turned on. By default the node is a local server that takes
 * `DELAY_MS` per request and answers `CONCURRENT` at a time, as a provider's
 * rate limit does. `RPC=https://…` measures a real Base endpoint instead.
 *
 *   pnpm bench
 *   RPC=https://mainnet.base.org pnpm bench
 */
const DELAY_MS = Number(process.env.DELAY_MS ?? 50);
const CONCURRENT = Number(process.env.CONCURRENT ?? 25);
const RUNS = Number(process.env.RUNS ?? 15);
const real = process.env.RPC;

let requests = 0;
const node = createServer((request, response) => {
  void (async () => {
    let text = '';
    for await (const chunk of request) text += String(chunk);
    requests++;
    await turn();
    const body = JSON.parse(text) as Call | Call[];
    const one = ({ id, method, params }: Call) => ({
      jsonrpc: '2.0',
      id,
      result: method === 'eth_call' ? called(params[0] as { data: Hex }) : '0x7',
    });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
  })();
});
type Call = { id: number; method: string; params: unknown[] };
const SEVEN: Hex = `0x${'0'.repeat(63)}7`;
/** A balance of 7 for every call, inside a Multicall3 too, which is what viem batches with. */
function called({ data }: { data: Hex }): Hex {
  if (!data.startsWith('0x82ad56cb')) return SEVEN;
  const { args } = decodeFunctionData({ abi: multicall3Abi, data });
  const result = (args[0] as unknown[]).map(() => ({ success: true, returnData: SEVEN }));
  return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result });
}
let busy = 0;
const waiting: (() => void)[] = [];
async function turn(): Promise<void> {
  if (busy >= CONCURRENT) await new Promise<void>((resolve) => waiting.push(resolve));
  busy++;
  await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
  busy--;
  waiting.shift()?.();
}
await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve));
const url = real ?? `http://127.0.0.1:${(node.address() as AddressInfo).port}`;

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const account = (i: number) => `0x${(0x1000 + i).toString(16).padStart(40, '0')}` as const;
const times = <T>(count: number, make: (i: number) => Promise<T>) =>
  Promise.all(Array.from({ length: count }, (_, i) => make(i)));

type Reader = {
  native(i: number): Promise<bigint>;
  token(i: number): Promise<bigint>;
  height(): Promise<bigint>;
};
const viaViem = (client: PublicClient): Reader => ({
  native: (i) => client.getBalance({ address: account(i) }),
  token: (i) =>
    client.readContract({
      address: USDC,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [account(i)],
    }),
  // viem keeps a block number for a polling interval. Off here, so all three ask the node.
  height: () => client.getBlockNumber({ cacheTime: 0 }),
});
/** A fresh one for every run, so nothing is remembered from the last. */
const readers: Record<string, () => { reader: Reader; sent?: () => number }> = {
  'viem, as it comes': () => ({
    reader: viaViem(
      createPublicClient({ chain: base, transport: http(url, { retryCount: 3 }) }) as PublicClient,
    ),
  }),
  'viem, batching on': () => ({
    reader: viaViem(
      createPublicClient({
        chain: base,
        batch: { multicall: true },
        transport: http(url, { batch: true, retryCount: 3 }),
      }) as PublicClient,
    ),
  }),
  'this client': () => {
    const { base: chain } = createClient({ chains: { base: evm({ id: 8453, rpc: url }) } });
    return {
      reader: {
        native: (i) => chain.balance(account(i)),
        token: (i) => chain.balance(account(i), USDC),
        height: () => chain.height(),
      },
      sent: () => chain.stats.httpRequests,
    };
  },
};

const pages: Record<string, (reader: Reader) => Promise<unknown>> = {
  'one balance': (reader) => reader.native(0),
  '100 native balances': (reader) => times(100, (i) => reader.native(i)),
  '200 token balances': (reader) => times(200, (i) => reader.token(i)),
  'the same 5 balances, in 40 components each': (reader) => times(200, (i) => reader.native(i % 5)),
  'a page: 50 native, 50 token, 20 heights': (reader) =>
    Promise.all([
      times(50, (i) => reader.native(i)),
      times(50, (i) => reader.token(i)),
      times(20, () => reader.height()),
    ]),
};

console.log(
  real
    ? `${new URL(real).host}, ${RUNS} runs`
    : `local node, ${DELAY_MS} ms a request, ${CONCURRENT} at a time, ${RUNS} runs`,
);
for (const [page, load] of Object.entries(pages)) {
  console.log(`\n${page}`);
  const results: { name: string; median: number; p95: number; http: string; failed: number }[] = [];
  const kept = Object.fromEntries(
    Object.keys(readers).map((name) => [name, { ms: [] as number[], http: 0, failed: 0 }]),
  );
  // Interleaved, so a slow minute on the network hits all three.
  for (let run = 0; run < RUNS; run++) {
    for (const [name, make] of Object.entries(readers)) {
      const { reader } = make();
      const before = requests;
      const startedAt = performance.now();
      try {
        await load(reader);
        kept[name]!.ms.push(performance.now() - startedAt);
      } catch (cause) {
        if (kept[name]!.failed++ === 0) console.log(`  ${name}: ${String(cause).split('\n')[0]}`);
      }
      kept[name]!.http += requests - before;
      if (real) await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  for (const [name, { ms, http: sent, failed }] of Object.entries(kept)) {
    ms.sort((a, b) => a - b);
    results.push({
      name,
      median: Math.round(ms[Math.floor(ms.length / 2)] ?? Number.NaN),
      p95: Math.round(ms[Math.floor(ms.length * 0.95)] ?? Number.NaN),
      http: real ? '' : String(sent / RUNS),
      failed,
    });
  }
  for (const { name, median, p95, http: sent, failed } of results) {
    const cells = [name.padEnd(20), `${median} ms`.padStart(9), `p95 ${p95} ms`.padStart(12)];
    if (sent) cells.push(`${sent} HTTP`.padStart(10));
    if (failed) cells.push(`${failed} of ${RUNS} failed`);
    console.log(`  ${cells.join('  ')}`);
  }
}
node.close();
node.closeAllConnections();
