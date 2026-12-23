import { sha3_256 } from '@noble/hashes/sha3.js';

import { concat, fromHex, toHex } from '../bytes.js';
import type { Chain, Sighting } from '../chain.js';
import { Refused, TransportError } from '../errors.js';
import { missingOrDead, type Head } from '../expiry.js';
import { Link, type Endpoint, type HttpAnswer, type LinkOptions, type Pinned } from '../link.js';

export type AptosOptions = LinkOptions & {
  /** A fullnode's REST API, or several, best first: `https://api.mainnet.aptoslabs.com/v1`. */
  api: Endpoint | readonly Endpoint[];
  /** How often to look at a transaction in flight, in ms (default 1000). */
  pollMs?: number;
};

type Found = {
  type: string;
  success?: boolean;
  vm_status?: string;
  version?: string;
  expiration_timestamp_secs?: string;
};

const PREFIX = concat(sha3_256(new TextEncoder().encode('APTOS::Transaction')), Uint8Array.of(0));

/** Aptos. `sign` returns the BCS bytes of the signed transaction. Balances are in octas, and a token is its coin type or metadata address. */
export function aptos(options: AptosOptions): Chain<never> {
  const link = new Link(options.api, options);

  const headOf = async (node: Pinned): Promise<Head> => {
    const answer = await node.http('');
    if (answer.status !== 200) throw new TransportError(`HTTP ${answer.status}`, answer.status);
    const head = answer.json<{ block_height: string; ledger_timestamp: string }>();
    return { height: BigInt(head.block_height), time: Number(head.ledger_timestamp) / 1_000 };
  };
  const lookOn = async (node: Pinned, hash: string): Promise<Sighting> => {
    const answer = await node.http(`/transactions/by_hash/${hash}`);
    if (answer.status === 404) return { state: 'missing' };
    if (answer.status !== 200) throw new TransportError(reasonOf(answer), answer.status);
    const found = answer.json<Found>();
    if (found.type === 'pending_transaction') {
      return { state: 'pending', note: { time: Number(found.expiration_timestamp_secs) * 1_000 } };
    }
    return found.success
      ? { state: 'confirmed', height: BigInt(found.version!), final: true }
      : { state: 'reverted', message: found.vm_status ?? 'it failed while running' };
  };

  return {
    family: 'aptos',
    link,
    pollMs: options.pollMs ?? 1_000,
    resendMs: 5_000,
    abandonMs: 15 * 60_000,

    payloadOf: (bytes) => `0x${toHex(bytes)}`,
    hashOf: (payload) => `0x${toHex(sha3_256(concat(PREFIX, fromHex(payload))))}`,

    async broadcast(payload) {
      const found = await link.everywhere(async (node) => {
        const answer = await node.http('/transactions', {
          method: 'POST',
          headers: { 'content-type': 'application/x.aptos.signed_transaction+bcs' },
          body: fromHex(payload),
        });
        if (answer.status === 202) return answer.json<Found & { hash: string }>();
        // The node's own mempool is full, or it is behind.
        if (/mempool_is_full|too_many_transactions/.test(answer.text))
          throw new TransportError(reasonOf(answer));
        throw new Refused(reasonOf(answer), answer.text);
      });
      return {
        hash: found.hash,
        expires: { time: Number(found.expiration_timestamp_secs) * 1_000 },
      };
    },

    async look(ref) {
      const sighting = await lookOn(link, ref.hash);
      if (sighting.state !== 'missing') return sighting;
      const expires = ref.expires ?? (ref.note as { time: number } | null);
      return missingOrDead(link, expires, { blocks: 0, ms: 30_000 }, headOf, (node) =>
        lookOn(node, ref.hash),
      );
    },

    height: async () => (await headOf(link)).height,

    async balance(address, token = '0x1::aptos_coin::AptosCoin') {
      const answer = await link.http(`/accounts/${address}/balance/${token}`);
      if (answer.status !== 200) throw new Error(reasonOf(answer));
      return BigInt(answer.text);
    },
  };
}

function reasonOf(answer: HttpAnswer): string {
  try {
    const { message, error_code } = answer.json<{ message?: string; error_code?: string }>();
    return message ?? error_code ?? `HTTP ${answer.status}`;
  } catch {
    return `HTTP ${answer.status}`;
  }
}
