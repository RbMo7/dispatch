import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db, queryClient } from '../db/client.js';
import { purchases } from '../db/schema.js';
import type { SenderAddress } from '../domain/sender.js';
import { PostgresPurchaseStore } from './postgres-purchase-store.js';
import { runPurchaseStoreConformanceSuite } from './purchase-store-conformance.js';

/** ADR-0034: against a real local Postgres. */
beforeEach(async () => {
  await db.execute(sql`TRUNCATE TABLE ${purchases}`);
});

runPurchaseStoreConformanceSuite(() => new PostgresPurchaseStore(db));

describe('PostgresPurchaseStore', () => {
  const store = new PostgresPurchaseStore(db);
  const create = (id: string) =>
    store.create({
      id,
      chain: 'base',
      senderAddress: '0xsender' as SenderAddress,
      network: 'eip155:84532',
      asset: '0xtoken',
      payTo: '0xseller',
      amount: '1',
      maxTimeoutSeconds: 60,
      sellerList: 'a.b.c',
      resource: null,
    });

  it('notifies the worker of a new purchase', async () => {
    const heard = vi.fn();
    const subscription = await queryClient.listen('purchases', heard);

    await create('p-1');

    await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
    await subscription.unlisten();
  });

  it('keeps the signature out of the error when it cannot be stored', async () => {
    await create('p-1');
    await db.execute(
      sql`ALTER TABLE ${purchases} ADD CONSTRAINT no_signing CHECK (signature IS NULL)`,
    );
    const signature = `0x${'cd'.repeat(65)}`;
    try {
      const failure = await store.markSigned('p-1', signature).catch((cause: unknown) => cause);

      expect(failure).toBeInstanceOf(Error);
      const { message, cause } = failure as Error;
      expect(message).toMatch(/could not be stored.*no_signing/);
      expect(JSON.stringify({ message, cause })).not.toContain(signature);
    } finally {
      await db.execute(sql`ALTER TABLE ${purchases} DROP CONSTRAINT no_signing`);
    }
  });
});
