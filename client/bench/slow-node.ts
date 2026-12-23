import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createPublicClient, fallback, http } from 'viem';

import { evm } from '../src/chains/evm.js';

/**
 * Two nodes, and the first one misbehaves: one read in twenty takes 2 s, or it
 * stops answering at all. viem's `fallback` moves on when a node fails or times
 * out. This client also asks the second node when the first is slower than it
 * usually is.
 *
 *   pnpm tsx bench/slow-node.ts
 */
const READS = 400;
const slowOne = (every: number) => {
  let count = 0;
  return () => (++count % every === 0 ? 2_000 : 20);
};

async function node(
  delay: () => number,
): Promise<{ server: Server; url: string; count: () => number }> {
  let requests = 0;
  const server = createServer((request, response) => {
    void (async () => {
      let text = '';
      for await (const chunk of request) text += String(chunk);
      requests++;
      await new Promise((resolve) => setTimeout(resolve, delay()));
      const { id } = JSON.parse(text) as { id: number };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x7' }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    count: () => requests,
  };
}

const address = (i: number) => `0x${i.toString(16).padStart(40, '0')}` as const;
const cases: Record<string, () => () => number> = {
  'one read in twenty takes 2 s': () => slowOne(20),
  'the first node never answers': () => () => 60_000,
};
for (const [name, delay] of Object.entries(cases)) {
  console.log(`\n${name}, ${READS} reads one after another`);
  for (const who of ['viem fallback', 'this client'] as const) {
    const [bad, good] = [await node(delay()), await node(() => 20)];
    const chain = evm({ id: 1, rpc: [bad.url, good.url], timeoutMs: 3_000 });
    const viem = createPublicClient({
      transport: fallback([http(bad.url, { timeout: 3_000, retryCount: 0 }), http(good.url)]),
    });
    const read =
      who === 'this client'
        ? (i: number) => chain.balance(address(i))
        : (i: number) => viem.getBalance({ address: address(i) });
    const reads = name.includes('never') ? 5 : READS;
    const ms: number[] = [];
    for (let i = 1; i <= reads; i++) {
      const startedAt = performance.now();
      await read(i);
      ms.push(performance.now() - startedAt);
    }
    ms.sort((a, b) => a - b);
    const at = (share: number) =>
      `${Math.round(ms[Math.min(ms.length - 1, Math.floor(ms.length * share))]!)} ms`;
    const extra = Math.round(((bad.count() + good.count()) / reads - 1) * 100);
    console.log(
      `  ${who.padEnd(14)} median ${at(0.5)}, p99 ${at(0.99)}, slowest ${at(1)}, ${extra}% more requests${reads < READS ? ` (${reads} reads)` : ''}`,
    );
    for (const { server } of [bad, good]) {
      server.close();
      server.closeAllConnections();
    }
  }
}
