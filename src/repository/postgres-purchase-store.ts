import { and, desc, eq, inArray, isNotNull, notInArray, or, sql } from 'drizzle-orm';

import type { Database } from '../db/client.js';
import { purchases } from '../db/schema.js';
import type { Chain } from '../domain/chain.js';
import type { DispatchError } from '../domain/errors.js';
import type { Purchase, PurchaseOutcome } from '../domain/purchase.js';
import type { SenderAddress, SenderRef } from '../domain/sender.js';
import type {
  ListedPurchase,
  NewPurchase,
  PromisedAmount,
  PurchaseListQuery,
  PurchaseStore,
} from './purchase-store.js';

type PurchaseRow = typeof purchases.$inferSelect;

function toPurchase({ lastCheckedAt: _, ...row }: PurchaseRow): Purchase {
  return {
    ...row,
    chain: row.chain as Chain,
    senderAddress: row.senderAddress as SenderAddress,
    error: row.error ?? null,
  };
}

const paidBy = ({ chain, address }: SenderRef) =>
  and(eq(purchases.chain, chain), eq(purchases.senderAddress, address));

/** The real persistence behind PurchaseStore (ADR-0008, ADR-0011). */
export class PostgresPurchaseStore implements PurchaseStore {
  constructor(private readonly db: Database) {}

  async create(input: NewPurchase): Promise<Purchase> {
    const [created] = await this.db
      .insert(purchases)
      .values(input)
      .onConflictDoNothing({ target: purchases.id })
      .returning();
    if (created) return toPurchase(created);
    const existing = await this.get(input.id);
    if (!existing) throw new Error(`purchase ${input.id} is neither new nor stored`);
    return existing;
  }

  async get(id: string): Promise<Purchase | null> {
    const [row] = await this.db.select().from(purchases).where(eq(purchases.id, id));
    return row ? toPurchase(row) : null;
  }

  async list({ after, limit, status, senders }: PurchaseListQuery): Promise<ListedPurchase[]> {
    // No Sender to list for is no purchase, not every purchase, which an empty `or()` would mean.
    if (senders?.length === 0) return [];
    const rows = await this.db
      .select({
        row: purchases,
        // Microseconds, which a Date would drop: a cursor rounded to the millisecond could repeat its own row.
        exactAt: sql<string>`to_char(${purchases.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(purchases)
      .where(
        and(
          status ? eq(purchases.status, status) : undefined,
          senders ? or(...senders.map(paidBy)) : undefined,
          after
            ? sql`(${purchases.createdAt}, ${purchases.id}) < (${after.createdAt}::timestamptz, ${after.id})`
            : undefined,
        ),
      )
      .orderBy(desc(purchases.createdAt), desc(purchases.id))
      .limit(limit);
    return rows.map(({ row, exactAt }) => ({
      purchase: toPurchase(row),
      cursor: { createdAt: exactAt, id: row.id },
    }));
  }

  async listQueued(sender: SenderRef, limit: number): Promise<Purchase[]> {
    const rows = await this.db
      .select()
      .from(purchases)
      .where(and(eq(purchases.status, 'queued'), paidBy(sender)))
      .orderBy(purchases.createdAt, purchases.id)
      .limit(limit);
    return rows.map(toPurchase);
  }

  async markAsked(
    asked: readonly { id: string; validBefore: Date; atBlock: string }[],
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const { id, validBefore, atBlock } of asked) {
        await tx
          .update(purchases)
          .set({ validBefore, askedAtBlock: atBlock })
          .where(and(eq(purchases.id, id), eq(purchases.status, 'queued')));
      }
    });
  }

  async recordAttempt(id: string, error: DispatchError): Promise<void> {
    await this.db
      .update(purchases)
      .set({ error })
      .where(and(eq(purchases.id, id), eq(purchases.status, 'queued')));
  }

  async markSigned(id: string, signature: string): Promise<void> {
    try {
      await this.db
        .update(purchases)
        .set({ status: 'signed', signature, error: null, signedAt: new Date() })
        .where(and(eq(purchases.id, id), eq(purchases.status, 'queued')));
    } catch (cause) {
      // A failed query's error lists its parameters, and the signature is one: it must not reach a log.
      const reason = cause instanceof Error && cause.cause instanceof Error ? cause.cause : null;
      throw new Error(
        `the signature for purchase ${id} could not be stored: ${reason?.message ?? 'the database refused it'}`,
      );
    }
  }

  async markFailed(id: string, error: DispatchError): Promise<void> {
    await this.db
      .update(purchases)
      .set({ status: 'failed', error, resolvedAt: new Date() })
      .where(and(eq(purchases.id, id), eq(purchases.status, 'queued')));
  }

  async listSigned(chains: readonly Chain[], limit: number): Promise<Purchase[]> {
    const rows = await this.db
      .select()
      .from(purchases)
      .where(and(eq(purchases.status, 'signed'), inArray(purchases.chain, chains)))
      .orderBy(sql`${purchases.lastCheckedAt} asc nulls first`, purchases.createdAt)
      .limit(limit);
    if (rows.length > 0) {
      const ids = rows.map((row) => row.id);
      await this.db
        .update(purchases)
        .set({ lastCheckedAt: new Date() })
        .where(inArray(purchases.id, ids));
    }
    return rows.map(toPurchase);
  }

  async settle(id: string, outcome: PurchaseOutcome): Promise<void> {
    await this.db
      .update(purchases)
      .set({ ...outcome, signature: null, resolvedAt: new Date() })
      .where(and(eq(purchases.id, id), eq(purchases.status, 'signed')));
  }

  async promised(sender: SenderRef, except: readonly string[] = []): Promise<PromisedAmount[]> {
    const rows = await this.db
      .select({ asset: purchases.asset, amount: sql<string>`sum(${purchases.amount})` })
      .from(purchases)
      .where(
        and(
          paidBy(sender),
          or(
            eq(purchases.status, 'signed'),
            and(eq(purchases.status, 'queued'), isNotNull(purchases.validBefore)),
          ),
          except.length > 0 ? notInArray(purchases.id, [...except]) : undefined,
        ),
      )
      .groupBy(purchases.asset);
    return rows.map(({ asset, amount }) => ({ asset, amount: BigInt(amount) }));
  }
}
