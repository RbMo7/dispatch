import { sha256 } from '@noble/hashes/sha2.js';

import { concat, fromBase64, Reader, toBase64, toHex } from '../bytes.js';
import type { Chain, Expiry, Sighting } from '../chain.js';
import { Refused, TransportError } from '../errors.js';
import { missingOrDead, type Head } from '../expiry.js';
import { Link, type Endpoint, type LinkOptions, type Pinned } from '../link.js';

export type StellarOptions = LinkOptions & {
  /** A Horizon server, or several, best first: `https://horizon.stellar.org`. */
  horizon: Endpoint | readonly Endpoint[];
  /** Part of every transaction's hash (default: the public network's). */
  passphrase?: string;
  /** How often to look at a transaction in flight, in ms (default 3000). */
  pollMs?: number;
};

export const stellarPassphrases = {
  public: 'Public Global Stellar Network ; September 2015',
  testnet: 'Test SDF Network ; September 2015',
} as const;

const ENVELOPE_TX = 2n;
const ENVELOPE_FEE_BUMP = 5n;
/** A 4-byte hint, a length and a 64-byte signature. */
const SIGNATURE_BYTES = 72;

/** Stellar. `sign` returns the signed envelope's base64 XDR (`transaction.toXDR()`). Balances are in stroops, and a token is `CODE:ISSUER`. */
export function stellar(options: StellarOptions): Chain<never> {
  const link = new Link(options.horizon, options);
  const networkId = sha256(
    new TextEncoder().encode(options.passphrase ?? stellarPassphrases.public),
  );

  const headOf = async (node: Pinned): Promise<Head> => {
    const answer = await node.http('/ledgers?order=desc&limit=1');
    if (answer.status !== 200) throw new TransportError(`HTTP ${answer.status}`, answer.status);
    const [ledger] = answer.json<{
      _embedded: { records: { sequence: number; closed_at: string }[] };
    }>()._embedded.records;
    if (!ledger) throw new TransportError('the server has no ledgers');
    return { height: BigInt(ledger.sequence), time: Date.parse(ledger.closed_at) };
  };
  const lookOn = async (node: Pinned, hash: string): Promise<Sighting> => {
    const answer = await node.http(`/transactions/${hash}`);
    if (answer.status === 404) return { state: 'missing' };
    if (answer.status !== 200) throw new TransportError(`HTTP ${answer.status}`, answer.status);
    const found = answer.json<{ successful: boolean; ledger: number; result_xdr: string }>();
    return found.successful
      ? { state: 'confirmed', height: found.ledger, final: true }
      : {
          state: 'reverted',
          message: `failed in ledger ${found.ledger}`,
          detail: { resultXdr: found.result_xdr },
        };
  };

  return {
    family: 'stellar',
    link,
    pollMs: options.pollMs ?? 3_000,
    resendMs: 10_000,
    abandonMs: 15 * 60_000,

    payloadOf: toBase64,
    hashOf(payload) {
      const signed = unsignedPart(fromBase64(payload));
      return signed && toHex(sha256(concat(networkId, signed)));
    },
    expiryOf: (payload) => maxTimeOf(fromBase64(payload)),

    async broadcast(payload) {
      const hash = await link.everywhere(async (node) => {
        const answer = await node.http('/transactions_async', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: `tx=${encodeURIComponent(payload)}`,
        });
        const body = answer.json<{
          tx_status?: string;
          hash?: string;
          error_result_xdr?: string;
          title?: string;
          detail?: string;
        }>();
        if (body.tx_status === 'PENDING' || body.tx_status === 'DUPLICATE') return body.hash;
        const words = body.tx_status
          ? `the network answered ${body.tx_status}`
          : (body.detail ?? body.title ?? `HTTP ${answer.status}`);
        if (body.tx_status === 'TRY_AGAIN_LATER') throw new TransportError(words);
        throw new Refused(words, body);
      });
      return hash ? { hash } : {};
    },

    async look(ref) {
      const sighting = await lookOn(link, ref.hash);
      if (sighting.state !== 'missing') return sighting;
      return missingOrDead(link, ref.expires, { blocks: 6, ms: 30_000 }, headOf, (node) =>
        lookOn(node, ref.hash),
      );
    },

    height: async () => (await headOf(link)).height,

    async balance(address, token) {
      const answer = await link.http(`/accounts/${address}`);
      if (answer.status === 404) return 0n;
      if (answer.status !== 200) throw new TransportError(`HTTP ${answer.status}`, answer.status);
      const [code, issuer] = token?.split(':') ?? [];
      const held = answer
        .json<{
          balances: {
            asset_type: string;
            asset_code?: string;
            asset_issuer?: string;
            balance: string;
          }[];
        }>()
        .balances.find((entry) =>
          token === undefined
            ? entry.asset_type === 'native'
            : entry.asset_code === code && entry.asset_issuer === issuer,
        );
      // Always seven decimals.
      return BigInt((held?.balance ?? '0').replace('.', ''));
    },
  };
}

/** The envelope without its signatures, which is what the hash covers. Undefined when they are not plain key signatures. */
function unsignedPart(bytes: Uint8Array): Uint8Array | undefined {
  const type = new Reader(bytes).be(4);
  if (type !== ENVELOPE_TX && type !== ENVELOPE_FEE_BUMP)
    throw new Error('not a signed Stellar transaction');
  for (let count = 1; count <= 20; count++) {
    const at = bytes.length - count * SIGNATURE_BYTES - 4;
    if (at < 4) return undefined;
    if (new Reader(bytes.subarray(at)).be(4) === BigInt(count)) return bytes.subarray(0, at);
  }
  return undefined;
}

/** The time bound's end. 0 means it has none. */
function maxTimeOf(bytes: Uint8Array): Expiry | undefined {
  const reader = new Reader(bytes);
  const account = () => {
    const muxed = reader.be(4) === 0x100n;
    reader.take(muxed ? 40 : 32);
  };
  if (reader.be(4) === ENVELOPE_FEE_BUMP) {
    account();
    reader.take(8);
    if (reader.be(4) !== ENVELOPE_TX) return undefined;
  }
  account();
  // The fee, then the sequence number.
  reader.take(12);
  const kind = reader.be(4);
  const hasTime = kind === 1n || (kind === 2n && reader.be(4) === 1n);
  if (!hasTime) return undefined;
  reader.take(8);
  const maxTime = reader.be(8);
  return maxTime === 0n ? undefined : { time: Number(maxTime) * 1_000 };
}
