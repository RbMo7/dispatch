import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { CLOCK_TOLERANCE_SECONDS } from './payment-list.js';

/** One payment of one list. `payer` is the network and address that pays, since a list is for one of each. */
export type PaymentRef = { payer: string; listId: string; item: number };

/** A transaction the Signer signed that may still land, or did. */
export type SignedTransaction = {
  id: string;
  /** The address whose key signed it: on EVM a nonce means nothing without it. */
  signer: string;
  /** EVM only. */
  nonce?: number;
  /** Solana only: past this block height it can never land. Absent until the chain has been read. */
  deadAfter?: number;
};

export type NewSignature = {
  transaction: Omit<SignedTransaction, 'deadAfter'>;
  payments: readonly PaymentRef[];
  lists: readonly { payer: string; id: string; digest: string; expiresAt: number }[];
  /** The earlier transactions the decision to sign was made on. */
  basis: ReadonlySet<string>;
};

/** Long past a list's expiry the Signer refuses it anyway, so its record can go. */
const KEEP_AFTER_EXPIRY_SECONDS = 30 * 24 * 60 * 60;

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS record (
    only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
    not_before INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS lists (
    payer TEXT NOT NULL,
    id TEXT NOT NULL,
    digest TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (payer, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS signatures (
    payer TEXT NOT NULL,
    list_id TEXT NOT NULL,
    item INTEGER NOT NULL,
    transaction_id TEXT NOT NULL,
    signer TEXT NOT NULL,
    nonce INTEGER,
    dead_after INTEGER,
    dead INTEGER NOT NULL DEFAULT 0,
    signed_at INTEGER NOT NULL,
    PRIMARY KEY (payer, list_id, item, transaction_id),
    FOREIGN KEY (payer, list_id) REFERENCES lists (payer, id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS signatures_transaction ON signatures (transaction_id);
`;

/**
 * ADR-0070: every payment the Signer signed for, so none is signed for twice.
 * One SQLite file, written and flushed before the signature leaves.
 *
 * A record that was lost and starts again cannot know what was paid before,
 * so it only vouches for lists issued after it began (`notBefore`).
 */
export class PaymentRecord {
  readonly notBefore: number;
  private readonly db: DatabaseSync;

  constructor(
    file: string,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    if (file !== ':memory:') mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
    // A list may carry a time slightly ahead of this clock, so "after it began" starts past that.
    this.db
      .prepare('INSERT INTO record (only_row, not_before) VALUES (1, ?) ON CONFLICT DO NOTHING')
      .run(this.now() + CLOCK_TOLERANCE_SECONDS);
    const row = this.db.prepare('SELECT not_before FROM record').get();
    this.notBefore = Number(row?.not_before);
    this.db
      .prepare('DELETE FROM lists WHERE expires_at < ?')
      .run(this.now() - KEEP_AFTER_EXPIRY_SECONDS);
  }

  /** What was listed under this id before; undefined for a new one. */
  digestOf(payer: string, listId: string): string | undefined {
    const row = this.db
      .prepare('SELECT digest FROM lists WHERE payer = ? AND id = ?')
      .get(payer, listId);
    return row === undefined ? undefined : String(row.digest);
  }

  /** Every transaction signed for any of these payments that is not proven dead. */
  liveFor(payments: readonly PaymentRef[]): SignedTransaction[] {
    const select = this.db.prepare(
      `SELECT transaction_id, signer, nonce, dead_after FROM signatures
       WHERE payer = ? AND list_id = ? AND item = ? AND dead = 0`,
    );
    const found = new Map<string, SignedTransaction>();
    for (const { payer, listId, item } of payments) {
      for (const row of select.all(payer, listId, item)) {
        const id = String(row.transaction_id);
        found.set(id, {
          id,
          signer: String(row.signer),
          ...(row.nonce === null ? {} : { nonce: Number(row.nonce) }),
          ...(row.dead_after === null ? {} : { deadAfter: Number(row.dead_after) }),
        });
      }
    }
    return [...found.values()];
  }

  /** Keeps the first bound: a later one is only further away. */
  setDeadAfter(transactionId: string, height: number): void {
    this.db
      .prepare(
        'UPDATE signatures SET dead_after = ? WHERE transaction_id = ? AND dead_after IS NULL',
      )
      .run(height, transactionId);
  }

  markDead(transactionId: string): void {
    this.db.prepare('UPDATE signatures SET dead = 1 WHERE transaction_id = ?').run(transactionId);
  }

  /**
   * Writes a new signature down. False when another one for the same payments
   * was written since the decision to sign: this one must then never leave.
   */
  commit({ transaction, payments, lists, basis }: NewSignature): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const raced =
        this.liveFor(payments).some(({ id }) => !basis.has(id)) ||
        lists.some(({ payer, id, digest }) => (this.digestOf(payer, id) ?? digest) !== digest);
      if (raced) {
        this.db.exec('ROLLBACK');
        return false;
      }
      // The same id may come again with a later expiry; the record must outlive the latest.
      const addList = this.db.prepare(
        `INSERT INTO lists (payer, id, digest, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (payer, id) DO UPDATE SET expires_at = max(expires_at, excluded.expires_at)`,
      );
      for (const { payer, id, digest, expiresAt } of lists) {
        addList.run(payer, id, digest, expiresAt);
      }
      const addSignature = this.db.prepare(
        `INSERT INTO signatures (payer, list_id, item, transaction_id, signer, nonce, signed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      );
      for (const { payer, listId, item } of payments) {
        addSignature.run(
          payer,
          listId,
          item,
          transaction.id,
          transaction.signer,
          transaction.nonce ?? null,
          this.now(),
        );
      }
      this.db.exec('COMMIT');
      return true;
    } catch (cause) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw cause;
    }
  }

  close(): void {
    this.db.close();
  }
}
