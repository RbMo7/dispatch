import { sha256 } from '@noble/hashes/sha2.js';

import { fromBase58, fromHex, toHex } from '../bytes.js';
import type { Chain, Sighting } from '../chain.js';
import { Refused, TransportError } from '../errors.js';
import { missingOrDead, type Head } from '../expiry.js';
import { Link, type Endpoint, type LinkOptions, type Pinned } from '../link.js';

export type TronOptions = LinkOptions & {
  /** A full node's HTTP API, or several, best first: `https://api.trongrid.io`. */
  api: Endpoint | readonly Endpoint[];
  /** How often to look at a transaction in flight, in ms (default 3000, one block). */
  pollMs?: number;
};

type Info = {
  id?: string;
  blockNumber?: number;
  receipt?: { result?: string };
  result?: string;
  resMessage?: string;
};
type Signed = { raw_data_hex: string; raw_data: { expiration: number } };

/** Answers that leave it open whether the node passed the transaction on, or only say that this node is behind. */
const UNCLEAR = new Set([
  'SERVER_BUSY',
  'NOT_ENOUGH_EFFECTIVE_CONNECTION',
  'OTHER_ERROR',
  'BLOCK_UNSOLIDIFIED',
  'TAPOS_ERROR',
]);

/** TRON. `sign` returns the signed transaction as TronWeb gives it, through `JSON.stringify`. */
export function tron(options: TronOptions): Chain<never> {
  const link = new Link(options.api, options);

  const headOf = async (node: Pinned): Promise<Head> => {
    const block = await post<{ block_header: { raw_data: { number: number; timestamp: number } } }>(
      node,
      '/wallet/getnowblock',
      {},
    );
    const { number, timestamp } = block.block_header.raw_data;
    return { height: BigInt(number), time: timestamp };
  };
  const lookOn = async (node: Pinned, hash: string, wantFinal: boolean): Promise<Sighting> => {
    const info = await post<Info>(node, '/wallet/gettransactioninfobyid', { value: hash });
    if (info.blockNumber === undefined) return { state: 'missing' };
    // Only contract calls have a result. A plain transfer in a block has worked.
    const failed =
      info.result === 'FAILED' || !['SUCCESS', undefined].includes(info.receipt?.result);
    if (failed) {
      const reason = info.resMessage
        ? new TextDecoder().decode(fromHex(info.resMessage))
        : info.receipt?.result;
      return {
        state: 'reverted',
        message: reason ?? 'the contract call failed',
        detail: info.receipt,
      };
    }
    const solid = wantFinal
      ? await post<Info>(node, '/walletsolidity/gettransactioninfobyid', { value: hash })
      : null;
    return {
      state: 'confirmed',
      height: info.blockNumber,
      final: solid?.blockNumber !== undefined,
    };
  };

  return {
    family: 'tron',
    link,
    pollMs: options.pollMs ?? 3_000,
    resendMs: 6_000,
    abandonMs: 15 * 60_000,

    hashOf: (payload) => toHex(sha256(fromHex(parse(payload).raw_data_hex))),
    expiryOf: (payload) => ({ time: parse(payload).raw_data.expiration }),

    async broadcast(payload) {
      await link.everywhere(async (node) => {
        const answer = await post<{ result?: boolean; code?: string; message?: string }>(
          node,
          '/wallet/broadcasttransaction',
          JSON.parse(payload) as object,
        );
        if (answer.result || answer.code === 'DUP_TRANSACTION_ERROR') return;
        const words = `${answer.code ?? 'refused'}: ${readable(answer.message)}`;
        if (UNCLEAR.has(answer.code ?? '')) throw new TransportError(words);
        throw new Refused(words, answer);
      });
      return {};
    },

    async look(ref) {
      const sighting = await lookOn(link, ref.hash, ref.wantFinal);
      if (sighting.state !== 'missing') return sighting;
      return missingOrDead(link, ref.expires, { blocks: 20, ms: 60_000 }, headOf, (node) =>
        lookOn(node, ref.hash, ref.wantFinal),
      );
    },

    height: async () => (await headOf(link)).height,

    async balance(address, token) {
      if (token === undefined) {
        const account = await post<{ balance?: number }>(link, '/wallet/getaccount', {
          address,
          visible: true,
        });
        return BigInt(account.balance ?? 0);
      }
      const { constant_result: result } = await post<{ constant_result?: string[] }>(
        link,
        '/wallet/triggerconstantcontract',
        {
          owner_address: address,
          contract_address: token,
          function_selector: 'balanceOf(address)',
          // The 20 bytes between the network's own prefix and the checksum.
          parameter: toHex(fromBase58(address).subarray(1, 21)).padStart(64, '0'),
          visible: true,
        },
      );
      if (!result?.[0]) throw new Error(`${token} is not a token on this chain`);
      return BigInt(`0x${result[0]}`);
    },
  };
}

async function post<T>(node: Pinned, path: string, body: object): Promise<T> {
  const answer = await node.http(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (answer.status !== 200)
    throw new TransportError(`HTTP ${answer.status}: ${answer.text}`, answer.status);
  return answer.json<T>();
}

function parse(payload: string): Signed {
  const signed = JSON.parse(payload) as Partial<Signed>;
  if (!signed.raw_data_hex || !signed.raw_data) throw new Error('not a signed TRON transaction');
  return signed as Signed;
}

/** The node's own words arrive as hexadecimal. */
function readable(message = ''): string {
  try {
    return new TextDecoder().decode(fromHex(message));
  } catch {
    return message;
  }
}
