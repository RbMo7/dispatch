import { keccak_256 } from '@noble/hashes/sha3.js';

import { concat, fromHex, Reader, toHex } from '../bytes.js';
import type { Chain, Sighting, TransactionRef } from '../chain.js';
import { Refused, RpcError } from '../errors.js';
import { Link, type Endpoint, type LinkOptions, type Pinned } from '../link.js';

/** Chain ids, so `evm({ id: chainIds.base, … })` reads as what it is. Any other EVM chain works by its number. */
export const chainIds = {
  ethereum: 1,
  optimism: 10,
  cronos: 25,
  bnb: 56,
  gnosis: 100,
  unichain: 130,
  polygon: 137,
  monad: 143,
  sonic: 146,
  zksync: 324,
  worldchain: 480,
  hyperevm: 999,
  mantle: 5000,
  base: 8453,
  arbitrum: 42161,
  celo: 42220,
  avalanche: 43114,
  linea: 59144,
  berachain: 80094,
  scroll: 534352,
  sepolia: 11155111,
  baseSepolia: 84532,
} as const;

export type EvmOptions = LinkOptions & {
  /** One RPC URL, or several, best first. */
  rpc: Endpoint | readonly Endpoint[];
  /** The chain id the endpoints must answer for. Checked before the first send. */
  id: number;
  /** How often to look at a transaction in flight, in ms (default 1000, and 4000 on Ethereum). */
  pollMs?: number;
  /** How long to wait for a transaction before giving up without an answer (default 15 minutes). */
  abandonMs?: number;
};

type Receipt = { status?: string; blockNumber: string; transactionHash: string };
type EvmTransaction = {
  hash: string;
  from: string;
  nonce: string;
  to: string | null;
  value: string;
  input: string;
};
/** What is remembered from the first time a node showed the transaction, so a replacement can be recognised later. */
type Note = { from: string; nonce: string; does: string };

/** Blocks on top of a replacement before the original counts as dead: the answer lets the caller pay again, so a reorg must not undo it. */
const REPLACED_DEPTH = 12n;

/** Every chain that speaks Ethereum's JSON-RPC: Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain, Avalanche and the rest. */
export function evm(options: EvmOptions): Chain<never> {
  const { id, rpc } = options;
  const link = new Link(rpc, options);
  const get = <T>(method: string, params: unknown[] = []) => link.request<T>({ method, params });
  let chainChecked = false;

  const checkChain = async (): Promise<void> => {
    if (chainChecked) return;
    const actual = Number(await get<string>('eth_chainId'));
    if (actual !== id) throw new Refused(`the endpoint is for chain ${actual}, not ${id}`);
    chainChecked = true;
  };

  return {
    family: 'evm',
    link,
    pollMs: options.pollMs ?? (id === chainIds.ethereum ? 4_000 : 1_000),
    resendMs: 15_000,
    abandonMs: options.abandonMs ?? 15 * 60_000,

    payloadOf: (bytes) => `0x${toHex(bytes)}`,
    hashOf(payload) {
      const signed = hashedPart(fromHex(payload));
      return signed && `0x${toHex(keccak_256(signed))}`;
    },

    async broadcast(payload) {
      try {
        await checkChain();
      } catch (cause) {
        // The transaction carries its chain id too, so an endpoint that cannot say is still safe to send to.
        if (cause instanceof Refused) throw cause;
      }
      const hash = await link.everywhere(async (node) => {
        try {
          return await node.request<string>({
            method: 'eth_sendRawTransaction',
            params: [payload],
          });
        } catch (cause) {
          if (!(cause instanceof RpcError)) throw cause;
          if (
            /already known|already imported|known transaction|alreadyknown|already exists/i.test(
              cause.message,
            )
          ) {
            return undefined;
          }
          if (cause.code === -32603 && /^internal( json-rpc)? error/i.test(cause.message))
            throw cause;
          throw new Refused(cause.message, { code: cause.code, data: cause.data });
        }
      });
      return hash ? { hash } : {};
    },

    async look(ref) {
      const note = ref.note as Note | null;
      const [receipt, transaction, used] = await Promise.all([
        get<Receipt | null>('eth_getTransactionReceipt', [ref.hash]),
        get<EvmTransaction | null>('eth_getTransactionByHash', [ref.hash]),
        note ? get<string>('eth_getTransactionCount', [note.from, 'latest']) : null,
      ]);
      if (receipt) return landed(link, receipt, ref.wantFinal);
      if (transaction) {
        const { from, nonce } = transaction;
        return { state: 'pending', note: { from, nonce, does: whatItDoes(transaction) } };
      }
      if (note && used && BigInt(used) > BigInt(note.nonce)) {
        const replaced = await findReplacement(link, ref, note);
        if (replaced) return replaced;
      }
      return { state: 'missing' };
    },

    height: async () => BigInt(await get<string>('eth_blockNumber')),

    async balance(address, token) {
      if (token === undefined)
        return BigInt(await get<string>('eth_getBalance', [address, 'latest']));
      const data = `0x70a08231${address.slice(2).toLowerCase().padStart(64, '0')}`;
      const result = await get<string>('eth_call', [{ to: token, data }, 'latest']);
      if (result === '0x') throw new Error(`${token} is not a token on this chain`);
      return BigInt(result);
    },
  };
}

/** What a transaction's hash covers, which is all of it but for two types. */
function hashedPart(bytes: Uint8Array): Uint8Array | undefined {
  // zkSync's own type hashes its parts separately. The node names it.
  if (bytes[0] === 0x71) return undefined;
  if (bytes[0] !== 0x03) return bytes;
  // A blob transaction is sent as a list of itself and its blobs, and only itself is hashed.
  const outer = listAt(bytes, 1);
  if (bytes[outer.start]! < 0xc0) return bytes;
  return concat(bytes.subarray(0, 1), bytes.subarray(outer.start, listAt(bytes, outer.start).end));
}

/** Where the items of the RLP list at `at` start, and where the list ends. */
function listAt(bytes: Uint8Array, at: number): { start: number; end: number } {
  const head = bytes[at]!;
  if (head < 0xf8) return { start: at + 1, end: at + 1 + head - 0xc0 };
  const start = at + 1 + head - 0xf7;
  return { start, end: start + Number(new Reader(bytes.subarray(at + 1)).be(head - 0xf7)) };
}

async function landed(link: Link, receipt: Receipt, wantFinal: boolean): Promise<Sighting> {
  // Receipts from before Byzantium have no status. Those transactions are long final.
  if (receipt.status !== undefined && BigInt(receipt.status) === 0n) {
    return { state: 'reverted', message: `reverted in block ${BigInt(receipt.blockNumber)}` };
  }
  const height = BigInt(receipt.blockNumber);
  let final = false;
  if (wantFinal) {
    const block = await link.request<{ number: string } | null>({
      method: 'eth_getBlockByNumber',
      params: ['finalized', false],
    });
    final = block !== null && BigInt(block.number) >= height;
  }
  return { state: 'confirmed', hash: receipt.transactionHash, height, final };
}

/**
 * Another transaction used this nonce. Finds it, all on one node, and only
 * then decides: the same payment under a new hash (a wallet's "speed up") is
 * this one landing, and anything else means this one never can.
 */
function findReplacement(link: Link, ref: TransactionRef, note: Note): Promise<Sighting | null> {
  return link
    .pinned(async (node): Promise<Sighting | null> => {
      const count = async (block: string) =>
        BigInt(
          await node.request<string>({
            method: 'eth_getTransactionCount',
            params: [note.from, block],
          }),
        );
      const nonce = BigInt(note.nonce);
      const tip = BigInt(await node.request<string>({ method: 'eth_blockNumber' }));
      // This node must itself have seen the nonce used, and then still have no receipt.
      if ((await count(hex(tip))) <= nonce) return null;
      if (await receiptOf(node, ref.hash)) return null;

      // Back from the tip in growing steps, then halving: it happened moments ago, and few nodes keep old state.
      let after = tip;
      let before = tip - 1n;
      for (let step = 2n; (await count(hex(before))) > nonce; step *= 2n) {
        after = before;
        before = before > step ? before - step : 0n;
      }
      while (after - before > 1n) {
        const middle = (before + after) / 2n;
        if ((await count(hex(middle))) > nonce) after = middle;
        else before = middle;
      }
      const block = await node.request<{ transactions: EvmTransaction[] } | null>({
        method: 'eth_getBlockByNumber',
        params: [hex(after), true],
      });
      const other = block?.transactions.find(
        (t) => t.from.toLowerCase() === note.from.toLowerCase() && BigInt(t.nonce) === nonce,
      );
      if (!other || other.hash === ref.hash) return null;
      const receipt = await receiptOf(node, other.hash);
      if (!receipt) return null;
      if (whatItDoes(other) === note.does) return landed(link, receipt, ref.wantFinal);
      if (tip - after < REPLACED_DEPTH) return null;
      return {
        state: 'dead',
        reason: 'REPLACED',
        message: `another transaction from this wallet used its nonce: ${other.hash}`,
        detail: { replacedBy: other.hash },
      };
    })
    .catch((cause: unknown) => {
      // A node that keeps no old state cannot say. The next look tries again.
      if (cause instanceof RpcError) return null;
      throw cause;
    });
}

function receiptOf(node: Pinned, hash: string): Promise<Receipt | null> {
  return node.request<Receipt | null>({ method: 'eth_getTransactionReceipt', params: [hash] });
}

function whatItDoes({ to, value, input }: EvmTransaction): string {
  return toHex(
    keccak_256(new TextEncoder().encode(`${to?.toLowerCase() ?? ''}|${BigInt(value)}|${input}`)),
  );
}

function hex(value: bigint): string {
  return `0x${value.toString(16)}`;
}
