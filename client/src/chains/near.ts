import { sha256 } from '@noble/hashes/sha2.js';

import { fromBase64, Reader, toBase58, toBase64 } from '../bytes.js';
import type { Chain, Sighting } from '../chain.js';
import { Refused, RpcError } from '../errors.js';
import { missingOrDead, type Head } from '../expiry.js';
import { Link, type Endpoint, type LinkOptions, type Pinned } from '../link.js';

export type NearOptions = LinkOptions & {
  /** One RPC URL, or several, best first: `https://rpc.mainnet.near.org`. */
  rpc: Endpoint | readonly Endpoint[];
  /** How often to look at a transaction in flight, in ms (default 1000). */
  pollMs?: number;
};

type Outcome = {
  final_execution_status: string;
  status?: { Failure?: unknown } | string;
};

/** A signature with its one-byte key type: ed25519 is type 0, secp256k1 is type 1. */
const SIGNATURE_BYTES = [65, 66];

/**
 * NEAR. `sign` returns the signed transaction's borsh bytes. Balances are in
 * yoctoNEAR. A node finds a transaction only by hash and sender together, so
 * to `track` one, write it as `hash:sender.near`.
 */
export function near(options: NearOptions): Chain<never> {
  const link = new Link(options.rpc, options);

  const headOf = async (node: Pinned): Promise<Head> => {
    const { header } = await node.request<{ header: { height: number; timestamp: number } }>({
      method: 'block',
      params: { finality: 'final' },
    });
    return { height: BigInt(header.height), time: header.timestamp / 1_000_000 };
  };
  const lookOn = async (node: Pinned, hash: string, sender: string): Promise<Sighting> => {
    let outcome: Outcome;
    try {
      outcome = await node.request<Outcome>({
        method: 'tx',
        params: { tx_hash: hash, sender_account_id: sender, wait_until: 'NONE' },
      });
    } catch (cause) {
      if (
        cause instanceof RpcError &&
        /doesn't exist|UNKNOWN_TRANSACTION/i.test(`${cause.message} ${String(cause.data)}`)
      ) {
        return { state: 'missing' };
      }
      throw cause;
    }
    const { final_execution_status: stage, status } = outcome;
    if (!['EXECUTED_OPTIMISTIC', 'EXECUTED', 'FINAL'].includes(stage)) return { state: 'pending' };
    if (typeof status === 'object' && status.Failure) {
      return {
        state: 'reverted',
        message: `failed on chain: ${JSON.stringify(status.Failure)}`,
        detail: status.Failure,
      };
    }
    return { state: 'confirmed', final: stage === 'FINAL' };
  };

  return {
    family: 'near',
    link,
    pollMs: options.pollMs ?? 1_000,
    resendMs: 5_000,
    abandonMs: 15 * 60_000,

    payloadOf: toBase64,
    hashOf: (payload) => toBase58(sha256(unsignedPart(fromBase64(payload)))),

    async broadcast(payload) {
      await link.everywhere(async (node) => {
        try {
          await node.request({
            method: 'send_tx',
            params: { signed_tx_base64: payload, wait_until: 'NONE' },
          });
        } catch (cause) {
          if (!(cause instanceof RpcError)) throw cause;
          const words =
            typeof cause.data === 'string'
              ? cause.data
              : JSON.stringify(cause.data ?? cause.message);
          // The node gave up waiting, or cannot place it: neither says it did not go out.
          if (/timeout|DoesNotTrackShard|not synced/i.test(words)) throw cause;
          throw new Refused(words, cause.data);
        }
      });
      return {};
    },

    async look(ref) {
      const [hash = '', named] = ref.hash.split(':');
      const sender = named ?? (ref.payload ? head(fromBase64(ref.payload)).sender : undefined);
      if (!sender) throw new Error('NEAR needs the sender too: track it as "hash:sender.near"');
      const sighting = await lookOn(link, hash, sender);
      if (sighting.state !== 'missing') return sighting;
      return missingOrDead(link, ref.expires, { blocks: 120, ms: 120_000 }, headOf, (node) =>
        lookOn(node, hash, sender),
      );
    },

    height: async () => (await headOf(link)).height,

    async balance(address, token) {
      if (token !== undefined) {
        const { result } = await link.request<{ result: number[] }>({
          method: 'query',
          params: {
            request_type: 'call_function',
            finality: 'optimistic',
            account_id: token,
            method_name: 'ft_balance_of',
            args_base64: btoa(JSON.stringify({ account_id: address })),
          },
        });
        return BigInt(JSON.parse(new TextDecoder().decode(Uint8Array.from(result))) as string);
      }
      try {
        const { amount } = await link.request<{ amount: string }>({
          method: 'query',
          params: { request_type: 'view_account', finality: 'optimistic', account_id: address },
        });
        return BigInt(amount);
      } catch (cause) {
        if (cause instanceof RpcError && /does not exist/i.test(String(cause.data))) return 0n;
        throw cause;
      }
    },
  };
}

/** All but the signature, which is last. Its size follows from the sender's key, which has the same type. */
function unsignedPart(bytes: Uint8Array): Uint8Array {
  const { keyType } = head(bytes);
  const size = SIGNATURE_BYTES[keyType];
  if (size === undefined || bytes[bytes.length - size] !== keyType)
    throw new Error('not a signed NEAR transaction');
  return bytes.subarray(0, bytes.length - size);
}

function head(bytes: Uint8Array): { sender: string; keyType: number } {
  const reader = new Reader(bytes);
  // Version 1 starts with a 1. The first version starts with the sender's length, which is never that short.
  if (bytes[0] === 1) reader.take(1);
  return {
    sender: new TextDecoder().decode(reader.take(Number(reader.le(4)))),
    keyType: reader.u8(),
  };
}
