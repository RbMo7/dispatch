import { fromBase64, Reader, toBase58, toBase64, toHex } from '../bytes.js';
import type { Chain, Expiry, Sighting } from '../chain.js';
import { Refused, RpcError } from '../errors.js';
import { missingOrDead } from '../expiry.js';
import { gather, Link, type Endpoint, type LinkOptions } from '../link.js';

export type SolanaOptions = LinkOptions & {
  /** One RPC URL, or several, best first. */
  rpc: Endpoint | readonly Endpoint[];
  /** How often to look at a transaction in flight, in ms (default 1000). */
  pollMs?: number;
};

/** A recent blockhash and the last block height a transaction built on it can land at. */
export type SolanaLifetime = { blockhash: string; lastValidBlockHeight: number };

type SignatureStatus = {
  slot: number;
  err: unknown;
  confirmationStatus: 'processed' | 'confirmed' | 'finalized' | null;
};

/** A blockhash is good for this many blocks after its own. */
const BLOCKHASH_LIFE = 150;
/**
 * How far past the end a transaction counts as dead. A node answering from
 * behind reports a lower height, which only delays the proof. The margin
 * covers one that answers the status call from up to this far behind.
 */
const EXPIRY_MARGIN = 150;

const SYSTEM_PROGRAM = '0'.repeat(64);
/** SystemInstruction::AdvanceNonceAccount, little-endian. */
const ADVANCE_NONCE = '04000000';

export function solana(options: SolanaOptions): Chain<SolanaLifetime> {
  const link = new Link(options.rpc, options);
  const get = <T>(method: string, params: unknown[] = []) => link.request<T>({ method, params });
  const heightNow = () => get<number>('getBlockHeight', [{ commitment: 'confirmed' }]);
  /** Blockhashes handed out by `lifetime`, and when each one ends. */
  const handedOut = new Map<string, number>();

  // One call answers for many, so a hundred transactions or balances cost one read.
  const statusOf = gather<string, SignatureStatus | null>(256, async (signatures) => {
    const { value } = await get<{ value: (SignatureStatus | null)[] }>('getSignatureStatuses', [
      signatures,
      { searchTransactionHistory: true },
    ]);
    return value;
  });
  const lamportsOf = gather<string, bigint>(100, async (addresses) => {
    const { value } = await get<{ value: ({ lamports: number } | null)[] }>('getMultipleAccounts', [
      addresses,
      { commitment: 'confirmed', encoding: 'base64', dataSlice: { offset: 0, length: 0 } },
    ]);
    return value.map((account) => BigInt(account?.lamports ?? 0));
  });

  return {
    family: 'solana',
    link,
    pollMs: options.pollMs ?? 1_000,
    // Leaders drop transactions under load, so the same bytes go out again until they land or expire.
    resendMs: 2_000,
    abandonMs: 15 * 60_000,

    payloadOf: toBase64,
    hashOf: (payload) => parse(payload).signature,
    expiryOf(payload): Expiry | undefined {
      const { blockhash, durable } = parse(payload);
      const last = durable ? undefined : handedOut.get(blockhash);
      return last === undefined ? undefined : { height: String(last) };
    },

    async lifetime() {
      const { value } = await get<{ value: SolanaLifetime }>('getLatestBlockhash', [
        { commitment: 'confirmed' },
      ]);
      handedOut.set(value.blockhash, value.lastValidBlockHeight);
      if (handedOut.size > 200) handedOut.delete(handedOut.keys().next().value!);
      return value;
    },

    async broadcast(payload, { attempt }) {
      const hash = await link.everywhere(async (node) => {
        try {
          return await node.request<string>({
            method: 'sendTransaction',
            params: [
              payload,
              {
                encoding: 'base64',
                // The first send is simulated, so a payment that cannot work is refused before it costs a fee.
                skipPreflight: attempt > 1,
                preflightCommitment: 'confirmed',
                maxRetries: 0,
              },
            ],
          });
        } catch (cause) {
          if (!(cause instanceof RpcError)) throw cause;
          const error = (cause.data as { err?: unknown } | undefined)?.err;
          if (error === 'AlreadyProcessed' || /already been processed/i.test(cause.message))
            return undefined;
          // A node that is behind has not seen the blockhash yet. Only the block height proves it too old.
          if (
            error === 'BlockhashNotFound' ||
            /blockhash not found|node is (behind|unhealthy)/i.test(cause.message)
          ) {
            throw cause;
          }
          throw new Refused(cause.message, cause.data);
        }
      });
      return hash ? { hash } : {};
    },

    async look(ref) {
      const status = await statusOf(ref.hash);
      if (status) return seen(status);

      // With the hash alone, it could be built on a durable nonce, which never expires. So it is never called dead.
      if (!ref.payload || parse(ref.payload).durable) return { state: 'missing' };
      // A blockhash from elsewhere is never newer than the tip was when these bytes were first looked for, so its end is at most this.
      const end = ref.expires ??
        (ref.note as { height: string } | null) ?? {
          height: String((await heightNow()) + BLOCKHASH_LIFE),
        };
      const sighting = await missingOrDead(
        link,
        end,
        { blocks: EXPIRY_MARGIN, ms: 0 },
        async (node) => ({
          height: BigInt(
            await node.request<number>({
              method: 'getBlockHeight',
              params: [{ commitment: 'confirmed' }],
            }),
          ),
          time: 0,
        }),
        async (node) => {
          const { value } = await node.request<{ value: (SignatureStatus | null)[] }>({
            method: 'getSignatureStatuses',
            params: [[ref.hash], { searchTransactionHistory: true }],
          });
          return value[0] ? seen(value[0]) : { state: 'missing' };
        },
      );
      return ref.expires ? sighting : { ...sighting, note: end };
    },

    height: async () => BigInt(await heightNow()),

    async balance(address, token) {
      if (token === undefined) return lamportsOf(address);
      const { value } = await get<{
        value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[];
      }>('getTokenAccountsByOwner', [
        address,
        { mint: token },
        { encoding: 'jsonParsed', commitment: 'confirmed' },
      ]);
      return value.reduce(
        (sum, { account }) => sum + BigInt(account.data.parsed.info.tokenAmount.amount),
        0n,
      );
    },
  };
}

function seen({ err, confirmationStatus, slot }: SignatureStatus): Sighting {
  // `processed` can still be on a fork that loses.
  if (confirmationStatus === 'processed') return { state: 'pending' };
  if (err)
    return { state: 'reverted', message: `failed on chain: ${JSON.stringify(err)}`, detail: err };
  return {
    state: 'confirmed',
    height: slot,
    // Null means it is rooted, for statuses from before the field existed.
    final: confirmationStatus !== 'confirmed',
  };
}

type Parsed = { signature: string; blockhash: string; durable: boolean };
const parsed = new Map<string, Parsed>();

/** Reads what is needed from the wire format: the first signature, the blockhash, and whether it is built on a durable nonce. */
function parse(payload: string): Parsed {
  const cached = parsed.get(payload);
  if (cached) return cached;
  const reader = new Reader(fromBase64(payload));
  const { signature, blockhash, program, data } =
    reader.bytes[0] === 0x81 ? readV1(reader) : readLegacyOrV0(reader);
  if (signature.every((byte) => byte === 0))
    throw new Error('the fee payer has not signed the transaction');
  const result = {
    signature: toBase58(signature),
    blockhash: toBase58(blockhash),
    durable:
      !!program && toHex(program) === SYSTEM_PROGRAM && toHex(data).startsWith(ADVANCE_NONCE),
  };
  parsed.set(payload, result);
  if (parsed.size > 500) parsed.delete(parsed.keys().next().value!);
  return result;
}

/** The parts of a transaction read here. `program` and `data` are its first instruction, which is where a durable nonce is advanced. */
type Parts = {
  signature: Uint8Array;
  blockhash: Uint8Array;
  program: Uint8Array | undefined;
  data: Uint8Array;
};

function readLegacyOrV0(reader: Reader): Parts {
  const signatures = reader.uleb();
  if (signatures === 0) throw new Error('the transaction is not signed');
  const signature = reader.take(64);
  reader.take(64 * (signatures - 1));

  // A versioned message starts with 0x80 and its version. A legacy one starts with the header.
  if (reader.bytes[reader.offset]! & 0x80) reader.take(1);
  reader.take(3);
  const keys = Array.from({ length: reader.uleb() }, () => reader.take(32));
  const blockhash = reader.take(32);
  if (reader.uleb() === 0)
    return { signature, blockhash, program: undefined, data: new Uint8Array() };
  const program = keys[reader.u8()];
  reader.take(reader.uleb());
  return { signature, blockhash, program, data: reader.take(reader.uleb()) };
}

/** Version 1 puts the message first and the signatures last, with every length fixed or up front. */
function readV1(reader: Reader): Parts {
  reader.take(1);
  const signatures = reader.u8();
  reader.take(2);
  let mask = Number(reader.le(4));
  const blockhash = reader.take(32);
  const instructions = reader.u8();
  const keys = Array.from({ length: reader.u8() }, () => reader.take(32));
  // One 4-byte value for each bit set.
  for (; mask > 0; mask = Math.floor(mask / 2)) if (mask % 2) reader.take(4);

  const headers = Array.from({ length: instructions }, () => ({
    program: reader.u8(),
    accounts: reader.u8(),
    data: Number(reader.le(2)),
  }));
  const datas = headers.map(({ accounts, data }) => {
    reader.take(accounts);
    return reader.take(data);
  });
  const signature = reader.take(64);
  if (reader.left !== 64 * (signatures - 1)) throw new Error('not a Solana transaction');
  return {
    signature,
    blockhash,
    program: headers[0] && keys[headers[0].program],
    data: datas[0] ?? new Uint8Array(),
  };
}
