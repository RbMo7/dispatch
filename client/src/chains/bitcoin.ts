import { sha256 } from '@noble/hashes/sha2.js';

import { concat, fromHex, Reader, toHex } from '../bytes.js';
import type { Chain, Sighting } from '../chain.js';
import { Refused, TransportError } from '../errors.js';
import { Link, type Endpoint, type LinkOptions } from '../link.js';

export type BitcoinOptions = LinkOptions & {
  /** An Esplora API, or several, best first: `https://mempool.space/api`, `https://blockstream.info/api`, or your own. Litecoin has one too. */
  api: Endpoint | readonly Endpoint[];
  /** Blocks deep before a transaction counts as final (default 6). */
  finalDepth?: number;
  /** How often to look at a transaction in flight, in ms (default 15 s). */
  pollMs?: number;
};

type Status = { confirmed: boolean; block_height?: number };
type Outspend = { spent: boolean; txid?: string; status?: Status };
type Input = { txid: string; vout: number };

/** Bitcoin, and any chain with an Esplora API. Balances are in satoshis and count confirmed coins only. */
export function bitcoin(options: BitcoinOptions): Chain<never> {
  const link = new Link(options.api, options);
  const finalDepth = options.finalDepth ?? 6;

  const get = async <T>(path: string): Promise<T | null> => {
    const answer = await link.http(path);
    if (answer.status === 404) return null;
    if (answer.status !== 200)
      throw new TransportError(`HTTP ${answer.status}: ${answer.text}`, answer.status);
    return answer.json<T>();
  };
  const tip = async () => {
    const height = await get<number>('/blocks/tip/height');
    if (height === null) throw new TransportError('the API gave no block height');
    return height;
  };

  return {
    family: 'bitcoin',
    link,
    pollMs: options.pollMs ?? 15_000,
    resendMs: 5 * 60_000,
    // A low fee can wait in the mempool for days, and a node forgets it after two weeks.
    abandonMs: 14 * 24 * 60 * 60_000,

    payloadOf: toHex,
    hashOf: (payload) => parse(payload).txid,

    async broadcast(payload) {
      const hash = await link.everywhere(async (node) => {
        const answer = await node.http('/tx', { method: 'POST', body: payload });
        if (answer.status === 200) return answer.text.trim();
        if (
          /already in (block chain|mempool|utxo set)|txn-already-(known|in-mempool)|outputs already in utxo set/i.test(
            answer.text,
          )
        ) {
          return undefined;
        }
        throw new Refused(answer.text);
      });
      return hash ? { hash } : {};
    },

    async look(ref): Promise<Sighting> {
      // Not `/tx/:id/status`, which says `confirmed: false` for a transaction it has never seen.
      const found = await get<{ status: Status; vin: Input[] }>(`/tx/${ref.hash}`);
      if (found?.status.confirmed) {
        const height = found.status.block_height!;
        const final = ref.wantFinal && (await tip()) - height + 1 >= finalDepth;
        return { state: 'confirmed', height, final };
      }
      if (found) {
        // Its inputs are what another transaction would have to spend to replace it.
        return {
          state: 'pending',
          note: { inputs: found.vin.map(({ txid, vout }) => ({ txid, vout })) },
        };
      }

      const inputs = ref.payload
        ? parse(ref.payload).inputs
        : ((ref.note as { inputs: Input[] } | null)?.inputs ?? []);
      for (const { txid, vout } of inputs) {
        const spend = await get<Outspend>(`/tx/${txid}/outspend/${vout}`);
        if (!spend?.spent || !spend.status?.confirmed || spend.txid === ref.hash) continue;
        // Only a spend as deep as a final transaction counts, since a shallow one can still be undone.
        if ((await tip()) - spend.status.block_height! + 1 < finalDepth) continue;
        return {
          state: 'dead',
          reason: 'REPLACED',
          message: `another transaction spent the same coins: ${spend.txid}`,
          detail: { replacedBy: spend.txid },
        };
      }
      return { state: 'missing' };
    },

    height: async () => BigInt(await tip()),

    async balance(address, token) {
      if (token !== undefined) throw new Error('bitcoin has no tokens to read here');
      const account = await get<{ chain_stats: { funded_txo_sum: number; spent_txo_sum: number } }>(
        `/address/${address}`,
      );
      if (!account) return 0n;
      const { funded_txo_sum, spent_txo_sum } = account.chain_stats;
      return BigInt(funded_txo_sum) - BigInt(spent_txo_sum);
    },
  };
}

/** The transaction id (which leaves the witness out) and the coins it spends. */
function parse(payload: string): { txid: string; inputs: Input[] } {
  const bytes = fromHex(payload);
  const reader = new Reader(bytes);
  const version = reader.take(4);
  const segwit = bytes[4] === 0 && bytes[5] === 1;
  if (segwit) reader.take(2);

  const start = reader.offset;
  const inputs = Array.from({ length: varint(reader) }, () => {
    const txid = toHex(Uint8Array.from(reader.take(32)).reverse());
    const vout = Number(reader.le(4));
    reader.take(varint(reader));
    reader.take(4);
    return { txid, vout };
  });
  for (let outputs = varint(reader); outputs > 0; outputs--) {
    reader.take(8);
    reader.take(varint(reader));
  }
  const body = bytes.subarray(start, reader.offset);
  if (segwit) {
    for (let i = 0; i < inputs.length; i++) {
      for (let items = varint(reader); items > 0; items--) reader.take(varint(reader));
    }
  }
  const lockTime = reader.take(4);
  if (inputs.length === 0 || reader.left !== 0) throw new Error('not a bitcoin transaction');
  return { txid: toHex(sha256(sha256(concat(version, body, lockTime))).reverse()), inputs };
}

function varint(reader: Reader): number {
  const first = reader.u8();
  if (first < 0xfd) return first;
  return Number(reader.le(first === 0xfd ? 2 : first === 0xfe ? 4 : 8));
}
