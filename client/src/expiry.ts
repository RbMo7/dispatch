import type { Expiry, Sighting } from './chain.js';
import type { Link, Pinned } from './link.js';

/** The newest block a node has. */
export type Head = { height: bigint; time: number };

/**
 * Proves that a transaction nobody has seen can no longer land, or says it is
 * still only missing. One node answers everything: first how far it has got,
 * then, once that is past the end, whether it has the transaction after all.
 * In that order, one that landed at the last moment is found, not called dead.
 *
 * `margin` is how far past the end to wait, for a load balancer that answers
 * the two reads from different nodes.
 */
export async function missingOrDead(
  link: Link,
  expires: Expiry | null,
  margin: { blocks: number; ms: number },
  headOf: (node: Pinned) => Promise<Head>,
  lookOn: (node: Pinned) => Promise<Sighting>,
): Promise<Sighting> {
  if (!expires || !past(expires, await headOf(link), margin)) return { state: 'missing' };
  return link.pinned(async (node): Promise<Sighting> => {
    const head = await headOf(node);
    const again = await lookOn(node);
    if (again.state !== 'missing' || !past(expires, head, margin)) return again;
    const end =
      'height' in expires ? `block ${expires.height}` : new Date(expires.time).toISOString();
    return {
      state: 'dead',
      reason: 'EXPIRED',
      message: `it was valid until ${end} and did not land`,
    };
  });
}

function past(expires: Expiry, head: Head, margin: { blocks: number; ms: number }): boolean {
  return 'height' in expires
    ? head.height > BigInt(expires.height) + BigInt(margin.blocks)
    : head.time > expires.time + margin.ms;
}
