import { blake2b } from '@noble/hashes/blake2.js';

import { concat, fromBase64, toBase58 } from '../bytes.js';
import type { Chain } from '../chain.js';
import { Refused, TransportError } from '../errors.js';
import { Link, type Endpoint, type LinkOptions, type Pinned } from '../link.js';

export type SuiOptions = LinkOptions & {
  /** A GraphQL RPC endpoint, or several, best first: `https://graphql.mainnet.sui.io/graphql`. Public nodes no longer answer JSON-RPC. */
  graphql: Endpoint | readonly Endpoint[];
  /** How often to look at a transaction in flight, in ms (default 1000). */
  pollMs?: number;
};

type Effects = {
  status: 'SUCCESS' | 'FAILURE';
  executionError: { message: string } | null;
  checkpoint: { sequenceNumber: number } | null;
};
type Signed = { transaction: string; signatures: string[] };

const EFFECTS = 'effects { status executionError { message } checkpoint { sequenceNumber } }';
const SUI = '0x2::sui::SUI';

/** Sui. `sign` returns `JSON.stringify({ transaction, signatures })`, both in base64, as `signTransaction` gives them. Balances are in MIST. */
export function sui(options: SuiOptions): Chain<never> {
  const link = new Link(options.graphql, options);

  return {
    family: 'sui',
    link,
    pollMs: options.pollMs ?? 1_000,
    resendMs: 5_000,
    abandonMs: 15 * 60_000,

    hashOf(payload) {
      const bytes = fromBase64(parse(payload).transaction);
      return toBase58(
        blake2b(concat(new TextEncoder().encode('TransactionData::'), bytes), { dkLen: 32 }),
      );
    },

    async broadcast(payload) {
      const { transaction, signatures } = parse(payload);
      await link.everywhere(async (node) => {
        // Validators answer once it has run, and running the same transaction again gives the same answer.
        await query(
          node,
          `mutation($t: Base64!, $s: [Base64!]!) { executeTransaction(transactionDataBcs: $t, signatures: $s) { effects { status } } }`,
          { t: transaction, s: signatures },
        );
      });
      return {};
    },

    async look(ref) {
      const { transaction } = await query<{ transaction: { effects: Effects | null } | null }>(
        link,
        `query($d: String!) { transaction(digest: $d) { ${EFFECTS} } }`,
        { d: ref.hash },
      );
      const effects = transaction?.effects;
      if (!effects) return { state: 'missing' };
      if (effects.status === 'FAILURE') {
        return {
          state: 'reverted',
          message: effects.executionError?.message ?? 'it failed while running',
        };
      }
      const height = effects.checkpoint?.sequenceNumber;
      return {
        state: 'confirmed',
        ...(height === undefined ? {} : { height }),
        final: height !== undefined,
      };
    },

    async height() {
      const { checkpoint } = await query<{ checkpoint: { sequenceNumber: number } }>(
        link,
        '{ checkpoint { sequenceNumber } }',
      );
      return BigInt(checkpoint.sequenceNumber);
    },

    async balance(address, token = SUI) {
      const { address: account } = await query<{
        address: { balance: { totalBalance: string } | null } | null;
      }>(
        link,
        'query($a: SuiAddress!, $t: String!) { address(address: $a) { balance(coinType: $t) { totalBalance } } }',
        { a: address, t: token },
      );
      return BigInt(account?.balance?.totalBalance ?? 0);
    },
  };
}

type GraphqlError = { message: string; extensions?: { code?: string } };

async function query<T>(node: Pinned, text: string, variables: object = {}): Promise<T> {
  const answer = await node.http('', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: text, variables }),
  });
  if (answer.status !== 200)
    throw new TransportError(`HTTP ${answer.status}: ${answer.text}`, answer.status);
  const { data, errors } = answer.json<{ data?: T; errors?: GraphqlError[] }>();
  const [error] = errors ?? [];
  if (!error && data) return data;
  // Only what the server calls the caller's own mistake is a refusal. The rest could be a validator that timed out.
  if (error?.extensions?.code === 'BAD_USER_INPUT') throw new Refused(error.message, errors);
  throw new TransportError(error?.message ?? 'no data');
}

function parse(payload: string): Signed {
  const signed = JSON.parse(payload) as Partial<Signed>;
  if (typeof signed.transaction !== 'string' || !Array.isArray(signed.signatures)) {
    throw new Error('not a signed Sui transaction: give { transaction, signatures } as JSON');
  }
  return signed as Signed;
}
