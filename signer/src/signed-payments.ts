import type { KeyObject } from 'node:crypto';

import type { Curve } from './backends/key-backend.js';
import type { EvmReader, SolanaReader } from './chain-reader.js';
import { readPaymentList, type ListedPayment, type PaymentList } from './payment-list.js';
import type { PaymentRecord, PaymentRef, SignedTransaction } from './payment-record.js';
import { comparePayments, decodePayments, type DecodedPayments } from './payments.js';
import { checkListTime } from './signed-list.js';

/** What the engine sends with a transaction: the lists its payments come from, and which of each it pays. */
export type ListUse = { list: string; items: number[] };

export type SignedPaymentsRequest = {
  curve: Curve;
  unsigned: Uint8Array;
  /** The address being signed for. */
  signer: string;
  /** `requireSignedPayments`: whose signature on a list counts. */
  keys: readonly KeyObject[];
  /** The key is pinned to a multisig, so a transaction that pays nobody is a proposal for its Approvers. */
  multisigKey: boolean;
  /** The request's `paymentLists`, unread. */
  paymentLists: unknown;
};

export type SignedPaymentsDecision =
  /** It pays nobody, so no list is needed. */
  | { kind: 'not-a-payment' }
  /** Never: the same request will always be refused. */
  | { kind: 'refused'; reason: string }
  /** An earlier transaction for the same payment may still land, or the chain could not be read. Ask again later. */
  | { kind: 'not-yet'; reason: string }
  /** The chain has an earlier transaction for the same payment, so there is nothing left to sign. */
  | { kind: 'already-sent'; reason: string; transactionId: string }
  | {
      kind: 'allowed';
      lists: { id: string; items: number[] }[];
      /** Writes the signature down. False: it must not leave the Signer. */
      commit(transactionId: string): boolean;
    };

export type SignedPaymentsDeps = {
  record: PaymentRecord;
  evm?: EvmReader | undefined;
  solana?: SolanaReader | undefined;
  /** Seconds since 1970. */
  now?: () => number;
  onError?: (message: string) => void;
};

/**
 * ADR-0045's bound: a blockhash is never newer than the tip, is valid for 150
 * blocks, and a lagging node gets 150 more before its silence is believed.
 */
const SOLANA_DEAD_AFTER_BLOCKS = 300;

const refused = (reason: string) => ({ kind: 'refused' as const, reason });
const notYet = (reason: string) => ({ kind: 'not-yet' as const, reason });
const alreadySent = (transactionId: string) => ({
  kind: 'already-sent' as const,
  reason: `it was already sent as ${transactionId}`,
  transactionId,
});
type Stop = ReturnType<typeof refused> | ReturnType<typeof notYet> | ReturnType<typeof alreadySent>;

function parseUses(value: unknown): ListUse[] | string {
  if (value === undefined) return 'it makes a payment without a signed payment list';
  if (!Array.isArray(value) || value.length === 0) return 'paymentLists must be a non-empty array';
  for (const use of value as unknown[]) {
    const { list, items } = (use ?? {}) as Record<string, unknown>;
    if (typeof list !== 'string') return 'each of paymentLists needs its list, as a string';
    if (
      !Array.isArray(items) ||
      items.length === 0 ||
      !items.every((item) => Number.isSafeInteger(item) && (item as number) >= 0) ||
      new Set(items).size !== items.length
    ) {
      return 'each of paymentLists needs items: the positions it pays, each once';
    }
  }
  return value as ListUse[];
}

/**
 * ADR-0070: signs only payments the company's own system asked for, once each.
 * A list proves a payment was asked for; the record and the Signer's own read
 * of the chain prove it was not already made.
 */
export class SignedPayments {
  private readonly record: PaymentRecord;
  private readonly now: () => number;

  constructor(private readonly deps: SignedPaymentsDeps) {
    this.record = deps.record;
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  }

  async check(request: SignedPaymentsRequest): Promise<SignedPaymentsDecision> {
    const { curve, unsigned, signer, keys, multisigKey } = request;
    const decoded = decodePayments(curve, unsigned, signer, multisigKey);
    if (decoded === 'no-payment') return { kind: 'not-a-payment' };
    if ('problem' in decoded)
      return refused(`not a payment the Signer can check: ${decoded.problem}`);

    const uses = parseUses(request.paymentLists);
    if (typeof uses === 'string') return refused(uses);

    const network = await this.networkOf(curve, decoded);
    if (typeof network !== 'string') return network;

    const lists: { list: PaymentList; items: number[] }[] = [];
    const listed: ListedPayment[] = [];
    for (const { list: jws, items } of uses) {
      const list = readPaymentList(curve, jws, keys);
      if (typeof list === 'string') return refused(`a payment list is not valid: ${list}`);
      const problem = this.checkList(list, network, decoded.payer);
      if (problem !== undefined) return refused(`payment list ${list.id}: ${problem}`);
      if (lists.some((other) => other.list.id === list.id)) {
        return refused(`payment list ${list.id} is named twice`);
      }
      for (const item of items) {
        const payment = list.payments[item];
        if (!payment) return refused(`payment list ${list.id} has no payment ${item}`);
        listed.push(payment);
      }
      lists.push({ list, items });
    }
    const mismatch = comparePayments(decoded.payments, listed);
    if (mismatch !== undefined) return refused(mismatch);

    const payer = `${network} ${decoded.payer}`;
    const payments: PaymentRef[] = lists.flatMap(({ list, items }) =>
      items.map((item) => ({ payer, listId: list.id, item })),
    );
    const earlier = this.record.liveFor(payments);
    for (const transaction of earlier) {
      const stop = await this.canStillLand(curve, transaction, signer, decoded);
      if (stop) return stop;
    }
    // Last, so a list refused for its age is one with no payment still under way.
    for (const { list } of lists) {
      const problem = checkListTime(list, this.now(), this.record.notBefore);
      if (problem !== undefined) return refused(`payment list ${list.id}: ${problem}`);
    }

    return {
      kind: 'allowed',
      lists: lists.map(({ list, items }) => ({ id: list.id, items })),
      commit: (id) => {
        const written = this.record.commit({
          transaction: {
            id,
            signer,
            ...(decoded.nonce === undefined ? {} : { nonce: decoded.nonce }),
          },
          payments,
          lists: lists.map(({ list }) => ({
            payer,
            id: list.id,
            digest: list.digest,
            expiresAt: list.expiresAt,
          })),
          basis: new Set(earlier.map((transaction) => transaction.id)),
        });
        if (written && curve === 'ed25519') this.noteTip(id);
        return written;
      },
    };
  }

  private checkList(list: PaymentList, network: string, payer: string): string | undefined {
    if (list.network !== network) return `it is for ${list.network}, not ${network}`;
    if (list.sender !== payer) return `it is for the sender ${list.sender}, not ${payer}`;
    const before = this.record.digestOf(`${network} ${payer}`, list.id);
    return before === undefined || before === list.digest
      ? undefined
      : 'its id was already used for other payments';
  }

  private async networkOf(curve: Curve, { chainId }: DecodedPayments): Promise<string | Stop> {
    if (curve === 'secp256k1') {
      return chainId === undefined ? refused('it names no chain id') : `eip155:${chainId}`;
    }
    try {
      return await this.solana().network();
    } catch (cause) {
      return this.unreadable('Solana', cause);
    }
  }

  /** Undefined when `earlier` can never land beside the transaction being asked for. */
  private async canStillLand(
    curve: Curve,
    earlier: SignedTransaction,
    signer: string,
    asked: DecodedPayments,
  ): Promise<Stop | undefined> {
    if (curve === 'secp256k1') {
      // One nonce, one transaction: a fee bump and what it replaces cannot both land.
      if (earlier.signer === signer && earlier.nonce === asked.nonce) return undefined;
      return this.evmCanStillLand(earlier, asked);
    }
    return this.solanaCanStillLand(earlier);
  }

  private async evmCanStillLand(
    earlier: SignedTransaction,
    { chainId }: DecodedPayments,
  ): Promise<Stop | undefined> {
    try {
      const { evm } = this.deps;
      if (!evm || earlier.nonce === undefined) throw new Error('no RPC URL is set for Base');
      const reading = await evm.chainId();
      if (reading !== chainId) {
        return notYet(`the Signer's own RPC is on chain ${reading}, not ${String(chainId)}`);
      }
      if ((await evm.settledNonce(earlier.signer)) <= earlier.nonce) {
        return notYet(`${earlier.id}, signed for the same payment, can still land`);
      }
      if (await evm.hasReceipt(earlier.id)) return alreadySent(earlier.id);
    } catch (cause) {
      return this.unreadable('Base', cause);
    }
    this.record.markDead(earlier.id);
    return undefined;
  }

  private async solanaCanStillLand(earlier: SignedTransaction): Promise<Stop | undefined> {
    try {
      const height = await this.solana().blockHeight();
      if (earlier.deadAfter === undefined) {
        this.record.setDeadAfter(earlier.id, height + SOLANA_DEAD_AFTER_BLOCKS);
      }
      if (earlier.deadAfter === undefined || height <= earlier.deadAfter) {
        return notYet(`${earlier.id}, signed for the same payment, can still land`);
      }
      // Read after the height, so one that landed in its last blocks is seen (ADR-0045).
      if (await this.solana().hasSeen(earlier.id)) return alreadySent(earlier.id);
    } catch (cause) {
      return this.unreadable('Solana', cause);
    }
    this.record.markDead(earlier.id);
    return undefined;
  }

  /** The tip read just after signing bounds the blockhash. Not awaited: without it, the first request to sign again reads it. */
  private noteTip(transactionId: string): void {
    void (async () => {
      const height = await this.solana().blockHeight();
      this.record.setDeadAfter(transactionId, height + SOLANA_DEAD_AFTER_BLOCKS);
    })().catch((cause: unknown) => this.report('Solana', cause));
  }

  private solana(): SolanaReader {
    if (!this.deps.solana) throw new Error('no RPC URL is set for Solana');
    return this.deps.solana;
  }

  /** The RPC's own message can carry its URL and so a key: it goes to the Signer's log, never to the engine. */
  private unreadable(chain: string, cause: unknown): Stop {
    this.report(chain, cause);
    return notYet(`the Signer could not read ${chain} to make sure this was not already paid`);
  }

  private report(chain: string, cause: unknown): void {
    this.deps.onError?.(
      `could not read ${chain}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}
