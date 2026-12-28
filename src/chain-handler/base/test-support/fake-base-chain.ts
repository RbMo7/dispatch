import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  hexToBigInt,
  keccak256,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  type Address,
  type Hex,
  type TransactionSerializedEIP1559,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount, sign } from 'viem/accounts';

import { ok, type Result } from '../../../domain/result.js';
import type { DispatchError } from '../../../domain/errors.js';
import { SignerClient, type SignRequest, type SignResponse } from '../../../signer/client.js';
import { purchaseDigest, type PurchaseRequest } from '../../../signer/purchase.js';

export const FAKE_CHAIN_ID = 84532;
const BASE_FEE = 1_000_000n;
/** The public Base RPC's limit on one log search. */
const LOG_LIMIT_BLOCKS = 200n;

const TOKEN_ABI = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
]);

type LogSearch = { address: string; fromBlock: Hex; toBlock: Hex; topics: (Hex | null)[] };
type Mined = { hash: Hex; from: string; nonce: number; to: string; value: bigint; ours: boolean };

/**
 * An offline Base chain behind the JSON-RPC calls `BaseChainHandler` makes:
 * one account nonce per address, a pool, and receipts. A transaction at the
 * account's next nonce is mined as soon as it is sent; one above waits in the
 * pool until the gap closes. A pooled transaction is replaced by one paying 10%
 * more. `outsiderSends` is another sender using the same wallet, which evicts
 * any pooled transaction at the nonces it takes; `drop` is the network forgetting
 * one, and `reorg` taking back the block of the last one mined.
 */
export class FakeBaseChain {
  readonly mined: Mined[] = [];
  /** When false, a sent transaction only enters the pool until `mineAll`. */
  mineOnSend = true;
  /** When true, every receipt read fails as an RPC error. */
  failReceipts = false;
  /** When set, every send is refused with this message. */
  refuseSends: string | null = null;
  /** Runs before each `eth_sendRawTransaction` is answered. */
  beforeSend: () => void = () => {};
  /** What `latest` and `safe` name. Seconds, as on the chain. */
  latest = { number: 1n, timestamp: 1n };
  safe = { number: 1n, timestamp: 1n };
  /** When true, every log search is refused, as by an RPC that serves none. */
  refuseLogs = false;
  /** The first block of each log search, in order. */
  readonly logSearches: bigint[] = [];
  private readonly nonces = new Map<string, number>();
  private readonly pool = new Map<string, Map<number, { hash: Hex; raw: Hex }>>();
  private readonly receipts = new Map<Hex, Mined>();
  /** Every transaction ever accepted, in order. */
  readonly sent: { hash: Hex; raw: Hex; nonce: number }[] = [];
  private readonly sentBy = new Map<string, string>();
  private outsiderCount = 0;
  private readonly tokenBalances = new Map<string, bigint>();
  /** EIP-3009 authorizations a token has taken, by payer and nonce. */
  private readonly authorizations = new Map<string, { block: bigint; hash: Hex }>();

  nonceOf(address: string): number {
    return this.nonces.get(address.toLowerCase()) ?? 0;
  }

  /** Another sender uses `count` nonces of `address`'s wallet. */
  outsiderSends(address: string, count = 1): void {
    const from = address.toLowerCase();
    for (let i = 0; i < count; i++) {
      const nonce = this.nonceOf(from);
      this.pool.get(from)?.delete(nonce);
      const hash = keccak256(`0x${(++this.outsiderCount).toString(16).padStart(8, '0')}`);
      this.record({ hash, from, nonce, to: '0xoutsider', value: 0n, ours: false });
    }
    this.minePooled(from);
  }

  setTokenBalance(token: string, holder: string, balance: bigint): void {
    this.tokenBalances.set(`${token} ${holder}`.toLowerCase(), balance);
  }

  /** Someone else sends a payment `payer` only signed (EIP-3009): their transaction, so the payer's own nonce stays. */
  takeAuthorization(payer: string, nonce: Hex, block: bigint): Hex {
    const hash = keccak256(nonce);
    this.authorizations.set(`${payer} ${nonce}`.toLowerCase(), { block, hash });
    return hash;
  }

  /** The network forgets every pooled transaction of `address`, or the one at `nonce`. */
  drop(address: string, nonce?: number): void {
    const pooled = this.pool.get(address.toLowerCase());
    if (nonce === undefined) pooled?.clear();
    else pooled?.delete(nonce);
  }

  /** A transaction this node had dropped is mined after all, from another node's pool. */
  land(hash: string): void {
    const from = this.sentBy.get(hash);
    const sent = this.sent.find((t) => t.hash === hash);
    if (!from || !sent) throw new Error('fake chain: never sent');
    const pooled = this.pool.get(from) ?? new Map<number, { hash: Hex; raw: Hex }>();
    pooled.set(sent.nonce, { hash: sent.hash, raw: sent.raw });
    this.pool.set(from, pooled);
    this.minePooled(from);
  }

  /** The block that mined `hash`, the sender's last, is gone. `instead`, sent at the same nonce, waits in the pool. */
  reorg(hash: string, instead: string): void {
    const at = this.mined.findIndex((m) => m.hash === hash);
    const [mined] = this.mined.splice(at, 1);
    const other = this.sent.find((t) => t.hash === instead);
    if (!mined || !other) throw new Error('fake chain: reorg of an unknown transaction');
    this.receipts.delete(mined.hash);
    this.nonces.set(mined.from, mined.nonce);
    const pooled = this.pool.get(mined.from) ?? new Map<number, { hash: Hex; raw: Hex }>();
    pooled.set(mined.nonce, { hash: other.hash, raw: other.raw });
    this.pool.set(mined.from, pooled);
  }

  mineAll(): void {
    for (const from of this.pool.keys()) this.minePooled(from);
  }

  /** Payments this engine's key made to `to`, as the chain sees them. */
  paidTo(to: string): Mined[] {
    return this.mined.filter((m) => m.ours && m.to.toLowerCase() === to.toLowerCase());
  }

  readonly fetch: typeof fetch = async (_input, init) => {
    const request = JSON.parse(init?.body as string) as {
      id: number;
      method: string;
      params: unknown[];
    };
    const answer = await this.answer(request.method, request.params);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...answer }), {
      headers: { 'content-type': 'application/json' },
    });
  };

  private async answer(
    method: string,
    params: unknown[],
  ): Promise<{ result: unknown } | { error: { code: number; message: string } }> {
    switch (method) {
      case 'eth_chainId':
        return { result: hex(FAKE_CHAIN_ID) };
      case 'eth_getTransactionCount': {
        const from = String(params[0]).toLowerCase();
        const pending = params[1] === 'pending' ? this.contiguousPooled(from) : this.nonceOf(from);
        return { result: hex(pending) };
      }
      case 'eth_getBlockByNumber':
        return { result: block(params[0] === 'safe' ? this.safe : this.latest) };
      case 'eth_blockNumber':
        return { result: hex(this.latest.number) };
      case 'eth_call':
        return this.call(params[0] as { to: string; data: Hex }, params[1] as string);
      case 'eth_getLogs':
        return this.logs(params[0] as LogSearch);
      case 'eth_estimateGas':
        return { result: hex(21_000) };
      case 'eth_getBalance':
        return { result: hex(10n ** 18n) };
      case 'eth_sendRawTransaction':
        this.beforeSend();
        if (this.refuseSends) return { error: { code: -32000, message: this.refuseSends } };
        return this.send(params[0] as Hex);
      case 'eth_getTransactionReceipt': {
        if (this.failReceipts) return { error: { code: -32603, message: 'internal error' } };
        const mined = this.receipts.get(params[0] as Hex);
        return { result: mined ? receipt(mined) : null };
      }
      case 'eth_getTransactionByHash': {
        const hash = params[0] as Hex;
        const pooled = [...this.pool.values()].some((txs) =>
          [...txs.values()].some((t) => t.hash === hash),
        );
        const sent = this.sent.find((t) => t.hash === hash);
        if (!sent || (!pooled && !this.receipts.has(hash))) return { result: null };
        return { result: { hash, nonce: hex(sent.nonce), type: '0x2', blockNumber: null } };
      }
      default:
        return { error: { code: -32601, message: `fake chain: no ${method}` } };
    }
  }

  private call({ to, data }: { to: string; data: Hex }, at: string) {
    const { functionName, args } = decodeFunctionData({ abi: TOKEN_ABI, data });
    if (functionName === 'balanceOf') {
      const balance = this.tokenBalances.get(`${to} ${args[0]}`.toLowerCase()) ?? 0n;
      return { result: encodeAbiParameters([{ type: 'uint256' }], [balance]) };
    }
    const taken = this.authorizations.get(`${args[0]} ${args[1]}`.toLowerCase());
    const block = at.startsWith('0x') ? hexToBigInt(at as Hex) : this.latest.number;
    return {
      result: encodeAbiParameters(
        [{ type: 'bool' }],
        [taken !== undefined && taken.block <= block],
      ),
    };
  }

  private logs({ address, fromBlock, toBlock, topics }: LogSearch) {
    const from = hexToBigInt(fromBlock);
    const to = hexToBigInt(toBlock);
    this.logSearches.push(from);
    if (this.refuseLogs) return { error: { code: -32601, message: 'eth_getLogs is not served' } };
    if (to - from >= LOG_LIMIT_BLOCKS) {
      return { error: { code: -32614, message: 'eth_getLogs is limited to a 200 range' } };
    }
    const found = [...this.authorizations].flatMap(([key, { block, hash }]) => {
      const [authorizer, nonce] = key.split(' ') as [Hex, Hex];
      const own = encodeEventTopics({
        abi: TOKEN_ABI,
        eventName: 'AuthorizationUsed',
        args: { authorizer, nonce },
      });
      const matches = topics.every((topic, i) => topic === null || topic === own[i]);
      if (!matches || block < from || block > to) return [];
      return [
        {
          address,
          topics: own,
          data: '0x',
          blockNumber: hex(block),
          blockHash: ZERO_HASH,
          transactionHash: hash,
          transactionIndex: '0x0',
          logIndex: '0x0',
          removed: false,
        },
      ];
    });
    return { result: found };
  }

  private async send(
    raw: Hex,
  ): Promise<{ result: unknown } | { error: { code: number; message: string } }> {
    const tx = parseTransaction(raw);
    const from = (
      await recoverTransactionAddress({
        serializedTransaction: raw as TransactionSerializedEIP1559,
      })
    ).toLowerCase();
    const hash = keccak256(raw);
    const nonce = tx.nonce ?? 0;
    if (this.receipts.has(hash)) return { error: { code: -32000, message: 'already known' } };
    const next = this.nonceOf(from);
    if (nonce < next) {
      return {
        error: { code: -32000, message: `nonce too low: next nonce ${next}, tx nonce ${nonce}` },
      };
    }
    const pooled = this.pool.get(from) ?? new Map<number, { hash: Hex; raw: Hex }>();
    const existing = pooled.get(nonce);
    if (existing?.hash === hash) return { error: { code: -32000, message: 'already known' } };
    if (existing) {
      const old = parseTransaction(existing.raw).maxFeePerGas ?? 0n;
      if ((tx.maxFeePerGas ?? 0n) * 100n < old * 110n) {
        return { error: { code: -32000, message: 'replacement transaction underpriced' } };
      }
    }
    pooled.set(nonce, { hash, raw });
    this.sent.push({ hash, raw, nonce });
    this.sentBy.set(hash, from);
    this.pool.set(from, pooled);
    if (this.mineOnSend) this.minePooled(from);
    return { result: hash };
  }

  private contiguousPooled(from: string): number {
    let next = this.nonceOf(from);
    while (this.pool.get(from)?.has(next)) next++;
    return next;
  }

  private minePooled(from: string): void {
    const pooled = this.pool.get(from);
    for (let next = this.nonceOf(from); pooled?.has(next); next = this.nonceOf(from)) {
      const { hash, raw } = pooled.get(next)!;
      pooled.delete(next);
      const tx = parseTransaction(raw);
      this.record({ hash, from, nonce: next, to: tx.to ?? '', value: tx.value ?? 0n, ours: true });
    }
  }

  private record(mined: Mined): void {
    this.mined.push(mined);
    this.receipts.set(mined.hash, mined);
    this.nonces.set(mined.from, mined.nonce + 1);
  }
}

/** A Signer on ADR-0046's contract, signing with one in-memory key. */
export class KeySigner extends SignerClient {
  readonly key: Hex;
  readonly address: `0x${string}`;

  constructor(key: Hex = generatePrivateKey()) {
    super('http://signer.invalid', undefined);
    this.key = key;
    this.address = privateKeyToAccount(key).address;
  }

  override async requestSignature(
    request: SignRequest,
  ): Promise<Result<SignResponse, DispatchError>> {
    const hash = keccak256(Buffer.from(request.unsignedTransaction, 'base64'));
    const { r, s, yParity } = await sign({ hash, privateKey: this.key, to: 'object' });
    const signature = Buffer.concat([
      Buffer.from(r.slice(2).padStart(64, '0'), 'hex'),
      Buffer.from(s.slice(2).padStart(64, '0'), 'hex'),
      Buffer.from([yParity ?? 0]),
    ]);
    return ok({ signature: signature.toString('base64') });
  }

  override async signPurchase(
    address: Address,
    purchase: PurchaseRequest,
  ): Promise<Result<Hex, DispatchError>> {
    const hash = purchaseDigest(purchase, address);
    if (!hash) throw new Error(`the fake Signer has no token ${purchase.asset}`);
    return ok(await sign({ hash, privateKey: this.key, to: 'hex' }));
  }
}

const hex = (n: number | bigint) => `0x${n.toString(16)}`;
const ZERO_HASH = `0x${'0'.repeat(64)}`;

function block({ number, timestamp }: { number: bigint; timestamp: bigint }) {
  return {
    number: hex(number),
    hash: ZERO_HASH,
    parentHash: ZERO_HASH,
    timestamp: hex(timestamp),
    baseFeePerGas: hex(BASE_FEE),
    gasLimit: hex(30_000_000),
    gasUsed: '0x0',
    transactions: [],
    logsBloom: `0x${'0'.repeat(512)}`,
    difficulty: '0x0',
    extraData: '0x',
    miner: `0x${'0'.repeat(40)}`,
    nonce: '0x0000000000000000',
    size: '0x0',
    stateRoot: ZERO_HASH,
    receiptsRoot: ZERO_HASH,
    transactionsRoot: ZERO_HASH,
    sha3Uncles: ZERO_HASH,
    uncles: [],
  };
}

function receipt(mined: Mined) {
  return {
    transactionHash: mined.hash,
    transactionIndex: '0x0',
    blockHash: ZERO_HASH,
    blockNumber: '0x1',
    from: mined.from,
    to: mined.to,
    cumulativeGasUsed: hex(21_000),
    gasUsed: hex(21_000),
    effectiveGasPrice: hex(BASE_FEE),
    contractAddress: null,
    logs: [],
    logsBloom: `0x${'0'.repeat(512)}`,
    status: '0x1',
    type: '0x2',
  };
}
