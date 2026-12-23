import type { Chain, Expiry, Json, Sighting } from './chain.js';
import {
  failure,
  messageOf,
  Refused,
  TransactionError,
  type TransactionErrorCode,
  type TransactionFailure,
} from './errors.js';
import { snapshotOf, type TransactionRecord, type TransactionSnapshot } from './record.js';
import type { Storage } from './storage.js';

/** How often a transaction another tab is in charge of is read again. */
const FOLLOW_MS = 1_000;
/** An abandoned transaction may still land, so it is looked at now and then for a day. */
const ABANDONED_POLL_MS = 60_000;
const ABANDONED_WATCH_MS = 24 * 60 * 60_000;

export type Signed =
  string | Uint8Array | { payload: string | Uint8Array; hash?: string; expires?: Expiry };

export type SignContext<Lifetime> = {
  /** 1, then 2 and up when an expired transaction is signed again (`renew`). */
  signature: number;
  /** What the chain needs in a transaction that expires: on Solana, a fresh blockhash. */
  lifetime: () => Promise<Lifetime>;
};

type Common = {
  /** Names this transaction. Sending the same id again gives back the first one instead of paying twice. A random one by default. */
  id?: string;
  /** Anything worth keeping with it: an order id, a label. */
  meta?: Json;
  /** Call it confirmed once it is in a block (default), or only once the chain can no longer undo it. */
  until?: 'included' | 'final';
};

export type SignInput<Lifetime = unknown> = Common & {
  /** Builds and signs with whatever SDK you use, and returns the signed bytes. Must not send them. */
  sign(context: SignContext<Lifetime>): Signed | Promise<Signed>;
  /**
   * How many times it may be signed again after it provably expired
   * (default 0). The expired one never landed and never can, so this cannot
   * pay twice. Leave it at 0 where signing opens a wallet prompt.
   */
  renew?: number;
};

export type WalletInput<Lifetime = unknown> = Common & {
  /** For a wallet that signs and sends in one step: asks it to, and returns the hash. */
  send(context: SignContext<Lifetime>): string | Promise<string>;
};

export type RequestInput<Request> = Common & {
  /** What the chain sends without a signature from here, such as a Dispatch for the engine. */
  request: Request;
};

export type SendInput<Lifetime = unknown, Request = never> =
  SignInput<Lifetime> | WalletInput<Lifetime> | RequestInput<Request>;

type AnyInput = SendInput<unknown, unknown>;

export type TransactionDeps = {
  chain: Chain<unknown, unknown>;
  storage: Storage;
  onChange(transaction: Transaction): void;
  /** A storage write that failed after the transaction was already out. It is still tracked in memory. */
  onError(cause: unknown): void;
};

/**
 * One transaction, from the moment it is asked for until the chain has
 * answered. It carries on by itself: nothing has to be awaited, and nothing is
 * lost when the caller goes away.
 */
export class Transaction {
  readonly id: string;
  private record: TransactionRecord;
  private current: TransactionSnapshot;
  private readonly listeners = new Set<(snapshot: TransactionSnapshot) => void>();
  private stopped = false;
  private wake: (() => void) | null = null;
  private writes: Promise<void> = Promise.resolve();
  /** When someone else last said they have it. The wait for the chain starts again from there. */
  private heldAt = 0;

  /** @internal */
  constructor(
    record: TransactionRecord,
    private readonly deps: TransactionDeps,
  ) {
    this.id = record.id;
    this.record = record;
    this.current = snapshotOf(record);
  }

  /** How it stands now. A new object each time something changes. */
  get snapshot(): TransactionSnapshot {
    return this.current;
  }

  /** Calls back on every change. Returns how to stop. */
  subscribe(listener: (snapshot: TransactionSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves when it is confirmed. Rejects with a `TransactionError` when it failed or was abandoned, whose `safeToRetry` says what to do next. */
  wait(): Promise<TransactionSnapshot> {
    return new Promise((resolve, reject) => {
      const check = (snapshot: TransactionSnapshot): boolean => {
        if (snapshot.status === 'confirmed') resolve(snapshot);
        else if (snapshot.error)
          reject(new TransactionError(snapshot.error, this.id, snapshot.hash));
        else return false;
        return true;
      };
      if (check(this.current)) return;
      const stop = this.subscribe((snapshot) => {
        if (check(snapshot)) stop();
      });
    });
  }

  /** @internal Writes it down, then signs, sends and tracks it. */
  async begin(input: AnyInput): Promise<void> {
    try {
      if (!(await this.deps.storage.create(this.record))) {
        const existing = await this.deps.storage.read(this.id);
        if (existing && existing.chain !== this.record.chain) {
          // Shown to this caller only: the stored transaction keeps its own state.
          this.record = {
            ...this.record,
            status: 'failed',
            error: failure(
              'REFUSED',
              `the id ${this.id} already names a transaction on ${existing.chain}`,
            ),
          };
          return this.publish();
        }
        if (existing) this.adopt(existing);
        return await this.resume();
      }
      await this.deps.storage.claim(this.id);
    } catch (cause) {
      return this.fail(
        failure(
          'STORAGE_FAILED',
          `could not write the transaction down, so it was not sent: ${messageOf(cause)}`,
        ),
      );
    }
    if (this.record.status === 'signing' && !(await this.sign(input))) return;
    await this.drive(input);
  }

  /** @internal Picks up a transaction that was written down before: by an earlier run, or by another tab that may still be on it. */
  async resume(): Promise<void> {
    while (!this.stopped && !this.done()) {
      if (await this.deps.storage.claim(this.id).catch(() => false)) {
        // Whoever had it may have moved it on since it was read.
        const latest = await this.deps.storage.read(this.id).catch(() => null);
        if (latest) this.adopt(latest);
        if (this.record.status === 'signing') return this.interrupted();
        return this.drive();
      }
      await this.sleep(FOLLOW_MS, true);
      const latest = await this.deps.storage.read(this.id).catch(() => null);
      if (latest) this.adopt(latest);
    }
  }

  /** @internal Stops tracking, without settling anything. */
  stop(): void {
    this.stopped = true;
    this.wake?.();
    this.deps.storage.release(this.id);
  }

  private done(): boolean {
    const { status, hash, payload } = this.record;
    // Abandoned with neither a hash nor the bytes: there is nothing to look up.
    return (
      status === 'confirmed' || status === 'failed' || (status === 'abandoned' && !hash && !payload)
    );
  }

  /** Asks for a signature. False when it ended here. */
  private async sign(input: AnyInput): Promise<boolean> {
    const { chain } = this.deps;
    const signature = this.record.signatures + 1;
    this.change({ signatures: signature });
    const context: SignContext<unknown> = {
      signature,
      lifetime: () => {
        if (!chain.lifetime)
          throw new Error(
            `a ${chain.family} transaction does not expire, so it has no lifetime to ask for`,
          );
        return chain.lifetime();
      },
    };

    if ('send' in input) {
      try {
        const hash = await input.send(context);
        this.change({
          status: 'broadcasting',
          hash,
          hashes: [hash],
          attempts: 1,
          sentAt: Date.now(),
        });
        return true;
      } catch (cause) {
        if (saidNo(cause)) this.fail(failure('SIGN_REJECTED', messageOf(cause)));
        else
          this.abandon(
            'UNKNOWN_SEND',
            `the wallet did not say whether it sent the transaction: ${messageOf(cause)}`,
          );
        return false;
      }
    }

    if (!('sign' in input)) throw new Error('nothing to sign with');
    try {
      const signed = await input.sign(context);
      const { payload: raw, hash, expires } = isParts(signed) ? signed : { payload: signed };
      const payload = typeof raw === 'string' ? raw : chain.payloadOf?.(raw);
      if (!payload) throw new Error(`sign must return the signed ${chain.family} transaction`);
      const known = hash ?? chain.hashOf?.(payload) ?? null;
      this.change({
        status: 'broadcasting',
        payload,
        hash: known,
        hashes: known ? [...this.record.hashes, known] : this.record.hashes,
        // The bytes know best. What the caller says is for chains whose bytes are not read here.
        expires: chain.expiryOf?.(payload) ?? expires ?? null,
        note: null,
        attempts: 0,
        sentAt: null,
      });
      return true;
    } catch (cause) {
      this.fail(failure('SIGN_REJECTED', messageOf(cause)));
      return false;
    }
  }

  /** Sends and looks, over and over, until the chain has answered. */
  private async drive(input?: AnyInput): Promise<void> {
    const { chain } = this.deps;
    let lastSent = 0;
    // A fresh transaction is sent before anything is looked up. A resumed one may have landed already, so it is looked up first.
    // Without a hash there is nothing to look up, so it is sent again to learn it.
    let unseen = this.record.attempts === 0 || this.record.hash === null;

    while (!this.stopped && !this.done()) {
      const { record } = this;
      if (
        record.payload &&
        record.status === 'broadcasting' &&
        unseen &&
        Date.now() - lastSent >= chain.resendMs
      ) {
        lastSent = Date.now();
        if (!(await this.attempt(record.payload))) return;
      }

      const sighting = await this.look();
      if (this.stopped) return;
      unseen = sighting ? sighting.state === 'missing' : unseen;
      if (sighting) {
        const dead = sighting.state === 'dead' && sighting.reason === 'EXPIRED';
        if (dead && input && 'sign' in input && this.record.signatures <= (input.renew ?? 0)) {
          // Provably dead, so the same payment signed afresh is the only one that can land.
          this.change({ status: 'signing', payload: null, hash: null, stage: null });
          if (!(await this.sign(input))) return;
          lastSent = 0;
          unseen = true;
          continue;
        }
        this.apply(sighting);
        if (this.done()) return;
      }
      if (sighting?.state !== 'held' && this.overdue()) return;
      await this.sleep(
        this.record.status === 'abandoned' ? ABANDONED_POLL_MS : chain.pollMs,
        this.record.status === 'abandoned',
      );
    }
  }

  /** Sends the bytes once more. False when the chain refused them outright and it ended here. */
  private async attempt(payload: string): Promise<boolean> {
    const { chain } = this.deps;
    const attempt = this.record.attempts + 1;
    this.change({ attempts: attempt, sentAt: this.record.sentAt ?? Date.now() }, false);
    try {
      // Written down before it is sent: from here on it may land, whatever happens to this process.
      await this.save();
    } catch (cause) {
      if (attempt === 1) {
        this.fail(
          failure(
            'STORAGE_FAILED',
            `could not write the transaction down, so it was not sent: ${messageOf(cause)}`,
          ),
        );
        return false;
      }
      this.deps.onError(cause);
    }
    try {
      const { hash, expires } = await chain.broadcast(payload, { id: this.id, attempt });
      // A hash worked out from the bytes themselves is certain. The node's word is for chains where it cannot be.
      if (hash && hash !== this.record.hash && !chain.hashOf?.(payload)) {
        this.change({ hash, hashes: [...this.record.hashes, hash] });
      }
      if (expires && !this.record.expires) this.change({ expires });
    } catch (cause) {
      // A refusal is proof of nothing once the bytes may already be out there: "nonce too low" can mean they landed.
      if (cause instanceof Refused && attempt === 1) {
        this.fail(failure('REFUSED', cause.message, cause.detail));
        return false;
      }
    }
    return true;
  }

  private async look(): Promise<Sighting | null> {
    const { hash, payload, expires, note, until } = this.record;
    // No hash yet: the chain names it on the next send that gets an answer.
    if (!hash) return null;
    try {
      return await this.deps.chain.look({
        hash,
        payload,
        expires,
        note,
        wantFinal: until === 'final',
      });
    } catch {
      if (this.record.stage !== 'unreachable') this.change({ stage: 'unreachable' });
      return null;
    }
  }

  private apply(sighting: Sighting): void {
    const { record } = this;
    const seen: Partial<TransactionRecord> = {
      ...(sighting.note === undefined ? {} : { note: sighting.note }),
      ...(sighting.detail === undefined ? {} : { detail: sighting.detail }),
    };
    switch (sighting.state) {
      case 'missing':
      case 'pending':
        // It was in a block and no longer is: the chain rolled that block back.
        return this.change({
          ...seen,
          height: null,
          stage: sighting.state === 'pending' ? 'pending' : null,
        });
      case 'held':
        this.heldAt = Date.now();
        // Given up on while nobody answered, and somebody does have it.
        return this.change({ ...seen, stage: sighting.stage, status: 'broadcasting', error: null });
      case 'confirmed': {
        const hash = sighting.hash ?? record.hash;
        const landed: Partial<TransactionRecord> = {
          ...seen,
          hash,
          hashes: hash && !record.hashes.includes(hash) ? [...record.hashes, hash] : record.hashes,
          height: sighting.height === undefined ? null : String(sighting.height),
          final: sighting.final,
        };
        if (record.until === 'final' && !sighting.final)
          return this.change({ ...landed, stage: 'included' });
        return this.settle({ ...landed, status: 'confirmed', stage: null, error: null });
      }
      case 'reverted':
        return this.fail(
          failure(sighting.code ?? 'REVERTED', sighting.message, sighting.detail),
          seen,
        );
      case 'dead':
        return this.fail(failure(sighting.reason, sighting.message, sighting.detail), seen);
      case 'lost':
        this.change(seen);
        return this.abandon('TIMEOUT', sighting.message);
    }
  }

  /** Gives up waiting when it is time to. True when there is nothing left to do at all. */
  private overdue(): boolean {
    const { status, sentAt, height } = this.record;
    const waited = Date.now() - Math.max(sentAt ?? Date.now(), this.heldAt);
    if (status === 'abandoned') return waited >= this.deps.chain.abandonMs + ABANDONED_WATCH_MS;
    if (height === null && waited >= this.deps.chain.abandonMs) {
      this.abandon(
        'TIMEOUT',
        `no answer from the chain in ${Math.round(waited / 60_000)} minutes. It may still land, so check before sending again.`,
      );
    }
    return false;
  }

  private interrupted(): void {
    if (this.record.mode === 'sign') {
      this.fail(
        failure(
          'INTERRUPTED',
          'the app closed before the transaction was signed. Nothing was sent.',
        ),
      );
    } else {
      this.abandon(
        'UNKNOWN_SEND',
        'the app closed while the wallet had the transaction. The wallet may have sent it, so check there first.',
      );
    }
  }

  private fail(error: TransactionFailure, more: Partial<TransactionRecord> = {}): void {
    this.settle({ ...more, status: 'failed', stage: null, error });
  }

  private settle(patch: Partial<TransactionRecord>): void {
    this.change(patch);
    // Only once the outcome is written: whoever is waiting for the claim reads it next.
    void this.writes.then(() => this.deps.storage.release(this.id));
  }

  private abandon(code: TransactionErrorCode, message: string): void {
    if (this.record.status === 'abandoned') return;
    this.change({ status: 'abandoned', stage: null, error: failure(code, message) });
  }

  private adopt(record: TransactionRecord): void {
    if (record.updatedAt === this.record.updatedAt && record.status === this.record.status) return;
    this.record = record;
    this.publish();
  }

  private change(patch: Partial<TransactionRecord>, save = true): void {
    const changed = (Object.keys(patch) as (keyof TransactionRecord)[]).some(
      (key) => !same(patch[key], this.record[key]),
    );
    if (!changed) return;
    this.record = { ...this.record, ...patch, updatedAt: Date.now() };
    this.publish();
    if (save) this.save().catch((cause: unknown) => this.deps.onError(cause));
  }

  /** One write after another, always of the latest state, so an older one never overwrites a newer. */
  private save(): Promise<void> {
    const write = this.writes.then(() => this.deps.storage.update(this.record));
    this.writes = write.catch(() => {});
    return write;
  }

  private publish(): void {
    this.current = snapshotOf(this.record);
    for (const listener of [...this.listeners]) listener(this.current);
    this.deps.onChange(this);
  }

  /** `idle` sleeps never keep a Node process alive. */
  private sleep(ms: number, idle: boolean): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.wake?.(), ms);
      if (idle && typeof timer === 'object') timer.unref();
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }
}

function isParts(signed: Signed): signed is Exclude<Signed, string | Uint8Array> {
  return typeof signed === 'object' && !(signed instanceof Uint8Array);
}

function same(a: unknown, b: unknown): boolean {
  return a === b || (typeof a === 'object' && JSON.stringify(a) === JSON.stringify(b));
}

/** EIP-1193 refusals (4001, 4100, 4200), WalletConnect's 5000, and bad parameters: each means the wallet never sent anything. */
const REFUSAL_CODES = new Set([4001, 4100, 4200, 5000, -32602]);

/** Whether a wallet's error means it did not send. SDKs wrap the wallet's own error, so the causes are searched too. */
function saidNo(cause: unknown): boolean {
  for (let error = cause, depth = 0; error && depth < 8; depth++) {
    const { code, message, name } = error as { code?: unknown; message?: string; name?: string };
    if (REFUSAL_CODES.has(Number(code)) || code === 'ACTION_REJECTED') return true;
    if (name === 'UserRejectedRequestError') return true;
    if (/user (rejected|denied|cancell?ed|declined)|insufficient funds/i.test(String(message)))
      return true;
    error = (error as { cause?: unknown }).cause;
  }
  return false;
}
