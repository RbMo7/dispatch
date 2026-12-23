import { toBase64 } from '../bytes.js';
import type { Chain, Sighting } from '../chain.js';
import { Refused, TransportError } from '../errors.js';
import { missingOrDead, type Head } from '../expiry.js';
import { Link, type Endpoint, type HttpAnswer, type LinkOptions, type Pinned } from '../link.js';

export type TonOptions = LinkOptions & {
  /** A TON Center v3 API, or several, best first: `https://toncenter.com/api/v3`. */
  api: Endpoint | readonly Endpoint[];
  /** How often to look at a transaction in flight, in ms (default 3000). */
  pollMs?: number;
};

type Found = {
  hash: string;
  mc_block_seqno: number | null;
  description: {
    aborted?: boolean;
    compute_ph?: { exit_code?: number };
    action?: { success?: boolean; result_code?: number };
  };
};

/**
 * TON. `sign` returns the external message's BoC in base64. A wallet message
 * carries its own `valid_until`: pass it as `expires`, and one that misses it
 * is reported as expired instead of abandoned. The hash is the message's, and
 * balances are in nanotons. A token is its jetton master address.
 *
 * Confirmed means the wallet accepted the message and sent what it asked for.
 * What the receiving contract then does is a transaction of its own.
 */
export function ton(options: TonOptions): Chain<never> {
  const link = new Link(options.api, options);

  const headOf = async (node: Pinned): Promise<Head> => {
    const { last } = read<{ last: { seqno: number; gen_utime: string } }>(
      await node.http('/masterchainInfo'),
    );
    return { height: BigInt(last.seqno), time: Number(last.gen_utime) * 1_000 };
  };
  const lookOn = async (node: Pinned, hash: string): Promise<Sighting> => {
    const query = `msg_hash=${encodeURIComponent(hash)}&direction=in&limit=1`;
    const answer = await node.http(`/transactionsByMessage?${query}`);
    if (answer.status === 404) return { state: 'missing' };
    const [found] = read<{ transactions: Found[] }>(answer).transactions;
    if (!found) return { state: 'missing' };
    // In a shard block that the masterchain has not taken in yet.
    if (!found.mc_block_seqno) return { state: 'pending' };
    const { aborted, compute_ph: compute, action } = found.description;
    if (aborted || action?.success === false) {
      return {
        state: 'reverted',
        message: `failed on chain: exit code ${compute?.exit_code ?? '?'}, action code ${action?.result_code ?? '?'}`,
        detail: found.description,
      };
    }
    return { state: 'confirmed', height: found.mc_block_seqno, final: true };
  };

  return {
    family: 'ton',
    link,
    pollMs: options.pollMs ?? 3_000,
    resendMs: 10_000,
    abandonMs: 15 * 60_000,

    payloadOf: toBase64,

    async broadcast(payload) {
      const hash = await link.everywhere(async (node) => {
        const answer = await node.http('/message', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ boc: payload }),
        });
        if (answer.status !== 200) throw new Refused(answer.text);
        const { message_hash_norm, message_hash } = answer.json<{
          message_hash_norm?: string;
          message_hash: string;
        }>();
        return message_hash_norm ?? message_hash;
      });
      return { hash };
    },

    async look(ref) {
      const sighting = await lookOn(link, ref.hash);
      if (sighting.state !== 'missing') return sighting;
      return missingOrDead(link, ref.expires, { blocks: 10, ms: 60_000 }, headOf, (node) =>
        lookOn(node, ref.hash),
      );
    },

    height: async () => (await headOf(link)).height,

    async balance(address, token) {
      const at = encodeURIComponent(address);
      if (token === undefined) {
        const { accounts } = read<{ accounts: { balance: string }[] }>(
          await link.http(`/accountStates?address=${at}&include_boc=false`),
        );
        return BigInt(accounts[0]?.balance ?? 0);
      }
      const { jetton_wallets: wallets } = read<{ jetton_wallets: { balance: string }[] }>(
        await link.http(
          `/jetton/wallets?owner_address=${at}&jetton_address=${encodeURIComponent(token)}&limit=1`,
        ),
      );
      return BigInt(wallets[0]?.balance ?? 0);
    },
  };
}

function read<T>(answer: HttpAnswer): T {
  if (answer.status !== 200)
    throw new TransportError(`HTTP ${answer.status}: ${answer.text}`, answer.status);
  return answer.json<T>();
}
