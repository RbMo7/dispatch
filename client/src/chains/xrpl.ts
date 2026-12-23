import { sha512 } from '@noble/hashes/sha2.js';

import { concat, fromHex, Reader, toHex } from '../bytes.js';
import type { Chain, Expiry, Sighting } from '../chain.js';
import { Refused, TransportError } from '../errors.js';
import { missingOrDead, type Head } from '../expiry.js';
import { Link, type Endpoint, type LinkOptions, type Pinned } from '../link.js';

export type XrplOptions = LinkOptions & {
  /** A server's JSON-RPC URL, or several, best first: `https://xrplcluster.com`. */
  rpc: Endpoint | readonly Endpoint[];
  /** How often to look at a transaction in flight, in ms (default 3000, about one ledger). */
  pollMs?: number;
};

type TxResult = {
  error?: string;
  error_message?: string;
  searched_all?: boolean;
  validated?: boolean;
  ledger_index?: number;
  meta?: { TransactionResult: string };
};
type SubmitResult = {
  error?: string;
  error_message?: string;
  error_exception?: string;
  engine_result?: string;
  engine_result_message?: string;
  accepted?: boolean;
  applied?: boolean;
  broadcast?: boolean;
  queued?: boolean;
  kept?: boolean;
};

/** "TXN\0", which goes in front of the bytes a transaction id is the hash of. */
const TXN = Uint8Array.of(0x54, 0x58, 0x4e, 0x00);
/** The widest search a server does at once. */
const SEARCH = 1_000;

/** The XRP Ledger. `sign` returns the signed `tx_blob` in hexadecimal. Balances are in drops. */
export function xrpl(options: XrplOptions): Chain<never> {
  const link = new Link(options.rpc, options);

  const headOf = async (node: Pinned): Promise<Head> => {
    const result = await call<{ ledger_index: number; ledger: { close_time_iso: string } }>(
      node,
      'ledger',
      {
        ledger_index: 'validated',
      },
    );
    return { height: BigInt(result.ledger_index), time: Date.parse(result.ledger.close_time_iso) };
  };
  const lookOn = async (node: Pinned, hash: string, last?: number): Promise<Sighting> => {
    const result = await call<TxResult>(node, 'tx', {
      transaction: hash,
      ...(last === undefined
        ? {}
        : { min_ledger: Math.max(1, last - SEARCH + 1), max_ledger: last }),
    });
    if (result.error === 'txnNotFound') {
      // The server says for itself whether it searched every ledger asked about. If not, nothing is proved.
      if (last !== undefined && !result.searched_all)
        throw new TransportError('the server does not have those ledgers');
      return { state: 'missing' };
    }
    if (result.error) throw new TransportError(result.error_message ?? result.error);
    if (!result.validated) return { state: 'pending' };
    const code = result.meta?.TransactionResult ?? 'unknown';
    // A `tec` code is in the ledger and took its fee, but did nothing else.
    if (code !== 'tesSUCCESS')
      return { state: 'reverted', message: `failed on chain: ${code}`, detail: { code } };
    return { state: 'confirmed', height: result.ledger_index!, final: true };
  };

  return {
    family: 'xrpl',
    link,
    pollMs: options.pollMs ?? 3_000,
    resendMs: 8_000,
    abandonMs: 15 * 60_000,

    payloadOf: toHex,
    hashOf: (payload) => toHex(sha512(concat(TXN, fromHex(payload))).subarray(0, 32)).toUpperCase(),
    expiryOf: lastLedgerOf,

    async broadcast(payload) {
      await link.everywhere(async (node) => {
        const result = await call<SubmitResult>(node, 'submit', { tx_blob: payload });
        const code = result.engine_result ?? result.error ?? 'refused';
        if (result.accepted || result.applied || result.broadcast || result.queued || result.kept)
          return;
        if (code === 'tefALREADY') return;
        const words = `${code}: ${result.engine_result_message ?? result.error_exception ?? result.error_message ?? ''}`;
        // `tel` is about this server only, and `ter` may work in a moment.
        if (
          /^te[lr]/.test(code) ||
          /^(tooBusy|noNetwork|noCurrent|noClosed|slowDown|amendmentBlocked)$/.test(code)
        ) {
          throw new TransportError(words);
        }
        throw new Refused(words, result);
      });
      return {};
    },

    async look(ref) {
      const sighting = await lookOn(link, ref.hash);
      if (sighting.state !== 'missing' || !ref.expires || !('height' in ref.expires))
        return sighting;
      const last = Number(ref.expires.height);
      return missingOrDead(link, ref.expires, { blocks: 2, ms: 0 }, headOf, (node) =>
        lookOn(node, ref.hash, last),
      );
    },

    height: async () => (await headOf(link)).height,

    async balance(address, token) {
      if (token !== undefined)
        throw new Error('XRPL tokens have no smallest unit: read them with account_lines');
      const result = await call<{
        error?: string;
        error_message?: string;
        account_data?: { Balance: string };
      }>(link, 'account_info', { account: address, ledger_index: 'validated' });
      if (result.error === 'actNotFound') return 0n;
      if (!result.account_data)
        throw new Error(result.error_message ?? result.error ?? 'no balance');
      return BigInt(result.account_data.Balance);
    },
  };
}

/** XRPL's JSON-RPC predates 2.0: no version, no id, no batches, and errors inside the result. */
async function call<T>(node: Pinned, method: string, params: object): Promise<T> {
  const answer = await node.http('', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params: [params] }),
  });
  if (answer.status !== 200) throw new TransportError(`HTTP ${answer.status}`, answer.status);
  return answer.json<{ result: T }>().result;
}

/** `LastLedgerSequence`. The number fields come first in every transaction, 16-bit ones and then 32-bit ones. */
function lastLedgerOf(payload: string): Expiry | undefined {
  const reader = new Reader(fromHex(payload));
  while (reader.left > 0) {
    const head = reader.u8();
    const type = head >> 4;
    const field = head & 15 || reader.u8();
    if (type === 1) reader.take(2);
    else if (type === 2) {
      const value = reader.be(4);
      if (field === 27) return { height: String(value) };
    } else return undefined;
  }
  return undefined;
}
