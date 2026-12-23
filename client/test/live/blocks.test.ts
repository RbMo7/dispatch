import { writeFileSync } from 'node:fs';

import { expect, it } from 'vitest';

import { evm } from '../../src/chains/evm.js';
import { transactionLength } from './bitcoin-length.js';
import { live } from './landed.js';

/**
 * Whole blocks: every transaction in one, of every version and shape that is
 * in use today, has to give the hash the network lists it under.
 */
const RECORD = process.env.RECORD === '1';

it(
  'works out the signature of every transaction in a Solana block',
  { timeout: 60_000, retry: 2 },
  async () => {
    const { chain } = live.solana!;
    type Listed = {
      version: number | 'legacy';
      transaction: {
        signatures: string[];
        message: {
          recentBlockhash: string;
          accountKeys: string[];
          instructions: { programIdIndex: number; data: string }[];
        };
      };
    };
    const slot = await chain.link.request<number>({
      method: 'getSlot',
      params: [{ commitment: 'finalized' }],
    });
    const block = <T>(encoding: string) =>
      chain.link.request<{ transactions: T[] }>({
        method: 'getBlock',
        params: [
          slot - 20,
          {
            encoding,
            transactionDetails: 'full',
            maxSupportedTransactionVersion: 1,
            rewards: false,
          },
        ],
      });
    const [bytes, listed] = await Promise.all([
      block<{ transaction: [string] }>('base64'),
      block<Listed>('json'),
    ]);
    expect(listed.transactions.length).toBeGreaterThan(50);

    type Sample = { hash: string; blockhash: string; durable: boolean; payload: string };
    const samples: Record<string, Sample> = {};
    listed.transactions.forEach(({ version, transaction }, i) => {
      const payload = bytes.transactions[i]!.transaction[0];
      const { recentBlockhash: blockhash, accountKeys, instructions } = transaction.message;
      const hash = transaction.signatures[0]!;
      expect(chain.hashOf!(payload)).toBe(hash);

      // `6vx8P` is AdvanceNonceAccount in base58.
      const [first] = instructions;
      const durable =
        first?.data === '6vx8P' && accountKeys[first.programIdIndex] === '1'.repeat(32);
      const kind = `${version}${durable ? '-durable' : ''}`;
      if (
        instructions.length > 0 &&
        !(samples[kind] && samples[kind].payload.length <= payload.length)
      ) {
        samples[kind] = { hash, blockhash, durable, payload };
      }
    });
    if (RECORD) writeFileSync('test/fixtures/solana.json', `${JSON.stringify(samples, null, 2)}\n`);
    console.log(
      `solana: ${listed.transactions.length} transactions, ${Object.keys(samples).join(' ')}`,
    );
  },
);

it(
  'works out the id of every transaction in a Bitcoin block',
  { timeout: 60_000, retry: 2 },
  async () => {
    const { chain } = live.bitcoin!;
    const api = 'https://mempool.space/api';
    const tip = await (await fetch(`${api}/blocks/tip/hash`)).text();
    const raw = new Uint8Array(await (await fetch(`${api}/block/${tip}/raw`)).arrayBuffer());
    const ids = (await (await fetch(`${api}/block/${tip}/txids`)).json()) as string[];
    let at = raw[80] === 0xfd ? 83 : 81;
    for (const id of ids) {
      const length = transactionLength(raw, at);
      expect(chain.hashOf!(Buffer.from(raw.subarray(at, at + length)).toString('hex'))).toBe(id);
      at += length;
    }
    expect(at).toBe(raw.length);
    console.log(`bitcoin: ${ids.length} transactions`);
  },
);

it(
  'works out the hash of every signed transaction in an Ethereum block',
  { timeout: 60_000, retry: 2 },
  async () => {
    const chain = evm({ id: 1, rpc: 'https://ethereum-rpc.publicnode.com' });
    const tip = await chain.height();
    const kinds: Record<string, number> = {};
    const block = await chain.link.request<{ transactions: { hash: string; type: string }[] }>({
      method: 'eth_getBlockByNumber',
      params: [`0x${(tip - 3n).toString(16)}`, true],
    });
    await Promise.all(
      block.transactions.slice(0, 200).map(async ({ hash, type }) => {
        const payload = await chain.link.request<string>({
          method: 'eth_getRawTransactionByHash',
          params: [hash],
        });
        expect(chain.hashOf!(payload)).toBe(hash);
        kinds[type] = (kinds[type] ?? 0) + 1;
      }),
    );
    console.log('ethereum:', kinds, chain.link.stats);
  },
);
