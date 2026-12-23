import type { Link } from './link.js';

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** The last moment a transaction can land: a block height, or a clock time in ms. Each chain measures it against its own blocks, never against this machine's clock. */
export type Expiry = { height: string } | { time: number };

/** What a chain is told about the transaction it is asked about. */
export type TransactionRef = {
  hash: string;
  /** The signed bytes, when the client has them, in the chain's own text form. */
  payload: string | null;
  expires: Expiry | null;
  /** What this chain asked to be remembered (`Sighting.note`). */
  note: Json;
  /** The caller is waiting for finality, so it is worth asking about. Otherwise `final` may just be false. */
  wantFinal: boolean;
};

/**
 * What a chain says about a transaction. Only what it can prove:
 *
 * - `missing`: the node has not seen it. It may still arrive.
 * - `pending`: a node holds it, and no block does.
 * - `confirmed`, `reverted`: it is in a block, and it worked or was undone.
 * - `dead`: it is in no block and never can be. Only ever from a proof, since
 *   the answer lets the caller send the money again.
 * - `held`: something outside the chain has it (the engine's queue, an approval).
 * - `lost`: whoever was watching gave up without an answer (the engine).
 */
export type Sighting = { note?: Json; detail?: unknown } & (
  | { state: 'missing' }
  | { state: 'pending' }
  | { state: 'held'; stage: string }
  | { state: 'lost'; message: string }
  | { state: 'confirmed'; hash?: string; height?: bigint | number; final: boolean }
  | { state: 'reverted'; message: string; code?: 'REVERTED' | 'REFUSED' | 'PARTIAL' }
  | { state: 'dead'; reason: 'EXPIRED' | 'REPLACED' | 'CANCELLED'; message: string }
);

/**
 * One chain, as the client sees it. No signing, no fees and no encoding: the
 * SDK you already use does those. This is only the part that comes after a
 * transaction is signed, plus the two reads every app needs.
 *
 * `Lifetime` is what `sign` can ask for to build a transaction that expires
 * (a Solana blockhash). `Request` is what the chain can send without anyone
 * signing here (a Dispatch, for the engine).
 */
export interface Chain<Lifetime = unknown, Request = never> {
  /** `evm`, `solana`, `bitcoin`, … */
  readonly family: string;
  /** How often to ask about a transaction in flight, in ms. */
  readonly pollMs: number;
  /** How long to leave the signed bytes before sending them again while no node has them, in ms. */
  readonly resendMs: number;
  /** How long to wait for an answer before giving up without one, in ms. */
  readonly abandonMs: number;
  readonly link: Link;

  /** Signed bytes in the text form `broadcast` takes: hexadecimal on Base, base64 on Solana. */
  payloadOf?(bytes: Uint8Array): string;
  /** The hash these signed bytes will have, worked out here, so it is known before they are sent. Undefined when only the chain can say. */
  hashOf?(payload: string): string | undefined;
  /** When these signed bytes stop being valid, read from the bytes themselves. Undefined when they never do, or it cannot be told. */
  expiryOf?(payload: string): Expiry | undefined;
  /**
   * Sends signed bytes. Must be safe to repeat with the same bytes, and
   * bytes a node already has count as sent. Throws `Refused` only when the
   * chain said no; anything else thrown means "may have been sent".
   */
  broadcast(
    payload: string,
    context: { id: string; attempt: number },
  ): Promise<{ hash?: string; expires?: Expiry }>;
  look(ref: TransactionRef): Promise<Sighting>;

  /** What `sign` needs to build a transaction with a limited life. */
  lifetime?(): Promise<Lifetime>;
  /** Turns a request into the payload `broadcast` sends. */
  encode?(request: Request): string;

  /** The newest block's height. */
  height(): Promise<bigint>;
  /** In the smallest unit: of the native coin, or of the token named. */
  balance(address: string, token?: string): Promise<bigint>;
}
