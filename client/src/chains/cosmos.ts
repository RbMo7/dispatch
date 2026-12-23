import { sha256 } from '@noble/hashes/sha2.js';

import { fromBase64, Reader, toBase64, toHex } from '../bytes.js';
import type { Chain, Expiry, Sighting } from '../chain.js';
import { Refused, TransportError } from '../errors.js';
import { missingOrDead, type Head } from '../expiry.js';
import { Link, type Endpoint, type LinkOptions, type Pinned } from '../link.js';

export type CosmosOptions = LinkOptions & {
  /** The chain's REST (LCD) API, or several, best first. */
  rest: Endpoint | readonly Endpoint[];
  /** The native coin's denomination: `uatom`, `uosmo`, `inj`. */
  denom: string;
  /** How often to look at a transaction in flight, in ms (default 2000). */
  pollMs?: number;
};

type TxResponse = {
  height: string;
  txhash: string;
  code: number;
  codespace: string;
  raw_log: string;
};

/** Cosmos SDK errors that say nothing against the transaction: already in the mempool, and the mempool is full. */
const IN_MEMPOOL = 19;
const MEMPOOL_FULL = 20;

/** Every Cosmos SDK chain with the standard REST API: Cosmos Hub, Osmosis, Injective, Celestia, dYdX and the rest. `sign` returns the `TxRaw` bytes. A token is its denomination. */
export function cosmos(options: CosmosOptions): Chain<never> {
  const link = new Link(options.rest, options);

  const headOf = async (node: Pinned): Promise<Head> => {
    const answer = await node.http('/cosmos/base/tendermint/v1beta1/blocks/latest');
    if (answer.status !== 200) throw new TransportError(`HTTP ${answer.status}`, answer.status);
    const { header } = answer.json<{ block: { header: { height: string; time: string } } }>().block;
    return { height: BigInt(header.height), time: Date.parse(header.time) };
  };
  const lookOn = async (node: Pinned, hash: string): Promise<Sighting> => {
    const answer = await node.http(`/cosmos/tx/v1beta1/txs/${hash}`);
    if (answer.status === 404) return { state: 'missing' };
    if (answer.status !== 200)
      throw new TransportError(`HTTP ${answer.status}: ${answer.text}`, answer.status);
    const { tx_response: found } = answer.json<{ tx_response: TxResponse }>();
    return found.code === 0
      ? // One block and it is final.
        { state: 'confirmed', height: BigInt(found.height), final: true }
      : {
          state: 'reverted',
          message: found.raw_log,
          detail: { code: found.code, codespace: found.codespace },
        };
  };

  return {
    family: 'cosmos',
    link,
    pollMs: options.pollMs ?? 2_000,
    resendMs: 10_000,
    abandonMs: 15 * 60_000,

    payloadOf: toBase64,
    hashOf: (payload) => toHex(sha256(fromBase64(payload))).toUpperCase(),
    expiryOf: (payload) => timeoutOf(fromBase64(payload)),

    async broadcast(payload) {
      await link.everywhere(async (node) => {
        const answer = await node.http('/cosmos/tx/v1beta1/txs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tx_bytes: payload, mode: 'BROADCAST_MODE_SYNC' }),
        });
        const { tx_response: response, message } = answer.json<{
          tx_response?: TxResponse;
          message?: string;
        }>();
        if (!response) throw new Refused(message ?? `HTTP ${answer.status}`);
        if (response.code === 0) return;
        if (response.codespace === 'sdk') {
          if (response.code === IN_MEMPOOL) return;
          if (response.code === MEMPOOL_FULL) throw new TransportError(response.raw_log);
        }
        throw new Refused(response.raw_log, { code: response.code, codespace: response.codespace });
      });
      return {};
    },

    async look(ref) {
      const sighting = await lookOn(link, ref.hash);
      if (sighting.state !== 'missing') return sighting;
      // Nodes index a transaction a moment after its block.
      return missingOrDead(link, ref.expires, { blocks: 5, ms: 30_000 }, headOf, (node) =>
        lookOn(node, ref.hash),
      );
    },

    height: async () => (await headOf(link)).height,

    async balance(address, token = options.denom) {
      const answer = await link.http(
        `/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${encodeURIComponent(token)}`,
      );
      if (answer.status !== 200) throw new Error(`HTTP ${answer.status}: ${answer.text}`);
      return BigInt(answer.json<{ balance: { amount: string } | null }>().balance?.amount ?? 0);
    },
  };
}

/** `TxRaw.body_bytes` (1), then `TxBody.timeout_height` (3). 0 means it has none. */
function timeoutOf(bytes: Uint8Array): Expiry | undefined {
  const body = field(bytes, 1);
  const height = body instanceof Uint8Array ? field(body, 3) : undefined;
  return typeof height === 'bigint' && height > 0n ? { height: String(height) } : undefined;
}

/** The first field with this number in a protobuf message. */
function field(bytes: Uint8Array, wanted: number): bigint | Uint8Array | undefined {
  const reader = new Reader(bytes);
  const varint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = reader.u8();
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value;
    }
  };
  while (reader.left > 0) {
    const tag = Number(varint());
    const kind = tag & 7;
    const value =
      kind === 0
        ? varint()
        : kind === 2
          ? reader.take(Number(varint()))
          : reader.take(kind === 1 ? 8 : 4);
    if (tag >> 3 === wanted) return value;
  }
  return undefined;
}
