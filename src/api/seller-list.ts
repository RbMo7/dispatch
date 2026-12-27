import { isAddress } from 'viem';

import { err, ok, type Result } from '../domain/result.js';
import { readSignedList, type SignedList } from './signed-list.js';

export type ListedSeller = {
  name: string | null;
  payTo: string;
  asset: string;
  maxPerPayment: bigint;
};

/** ADR-0071: the sellers a company's own system lets a Sender buy from. */
export type SignedSellerList = SignedList & { sellers: ListedSeller[] };

const TYPE = 'dispatch-sellers+jwt';
const WHOLE = /^\d+$/;

/** Reads a list, and checks its signature when the Sender's `keys` are known. The error says what is wrong with it. */
export function readSellerList(
  jws: string,
  keys?: readonly string[],
): Result<SignedSellerList, string> {
  const signed = readSignedList(jws, TYPE, keys);
  if (!signed.ok) return signed;
  const { sellers } = signed.value.claims;
  if (!Array.isArray(sellers) || sellers.length === 0) {
    return err('sellers must be a non-empty array');
  }
  const read: ListedSeller[] = [];
  for (const [index, seller] of (sellers as unknown[]).entries()) {
    const { name, payTo, asset, maxPerPayment, maxTotal } = (seller ?? {}) as Record<
      string,
      unknown
    >;
    if (!isEvmAddress(payTo) || !isEvmAddress(asset)) {
      return err(`sellers[${index}] needs payTo and asset, both addresses`);
    }
    if (!isWhole(maxPerPayment) || !isWhole(maxTotal)) {
      return err(
        `sellers[${index}] needs maxPerPayment and maxTotal, both whole numbers of base units as strings`,
      );
    }
    read.push({
      name: typeof name === 'string' ? name : null,
      payTo,
      asset,
      maxPerPayment: BigInt(maxPerPayment),
    });
  }
  return ok({ ...signed.value.list, sellers: read });
}

export function sellerOn(
  list: SignedSellerList,
  { payTo, asset }: { payTo: string; asset: string },
): ListedSeller | undefined {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  return list.sellers.find((seller) => same(seller.payTo, payTo) && same(seller.asset, asset));
}

export function isEvmAddress(value: unknown): value is `0x${string}` {
  return typeof value === 'string' && isAddress(value, { strict: false });
}

function isWhole(value: unknown): value is string {
  return typeof value === 'string' && WHOLE.test(value);
}
