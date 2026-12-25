import { createHash, type KeyObject } from 'node:crypto';

import {
  isRecord,
  parseAddress,
  parseBaseUnits,
  readSignedList,
  type SignedList,
} from './signed-list.js';

/** ADR-0071: the sellers a company's own system lets a Sender buy from over x402. EVM only. */
export type SellerList = SignedList & {
  sellers: ListedSeller[];
  /** Of `sellers` alone, so the same id can never be used again for other sellers or caps. */
  digest: string;
};

/** Addresses are lowercase. */
export type ListedSeller = {
  payTo: string;
  /** The token's contract. */
  asset: string;
  maxPerPayment: bigint;
  /** The most this list lets this seller be paid in all, however many purchases that is. */
  maxTotal: bigint;
};

export const SELLER_LIST_TYPE = 'dispatch-sellers+jwt';

function parseSeller(value: unknown, index: number): ListedSeller | string {
  const at = `sellers[${index}]`;
  if (!isRecord(value)) return `${at} is not an object`;
  const payTo = parseAddress('secp256k1', value.payTo);
  if (payTo === undefined) return `${at}.payTo is not an address`;
  const asset = parseAddress('secp256k1', value.asset);
  if (asset === undefined) return `${at}.asset is not a token address`;
  const maxPerPayment = parseBaseUnits(value.maxPerPayment);
  const maxTotal = parseBaseUnits(value.maxTotal);
  if (maxPerPayment === undefined) {
    return `${at}.maxPerPayment is not a whole number of base units, as a string`;
  }
  if (maxTotal === undefined) {
    return `${at}.maxTotal is not a whole number of base units, as a string`;
  }
  return { payTo, asset, maxPerPayment, maxTotal };
}

/** Checks a list's signature against `keys` and reads it. Returns the problem as a message. */
export function readSellerList(jws: string, keys: readonly KeyObject[]): SellerList | string {
  const read = readSignedList('secp256k1', jws, {
    type: SELLER_LIST_TYPE,
    rule: 'allowSignedSellers',
    keys,
  });
  if (typeof read === 'string') return read;
  const { sellers } = read.claims;
  if (!Array.isArray(sellers) || sellers.length === 0) return 'it lists no sellers';

  const listed: ListedSeller[] = [];
  for (const [index, value] of sellers.entries()) {
    const seller = parseSeller(value, index);
    if (typeof seller === 'string') return seller;
    // Two rows for one seller would leave it unclear which caps hold.
    if (listed.some(({ payTo, asset }) => payTo === seller.payTo && asset === seller.asset)) {
      return `sellers[${index}] lists ${seller.payTo} twice for the same asset`;
    }
    listed.push(seller);
  }
  return {
    ...read.list,
    sellers: listed,
    digest: createHash('sha256')
      .update(
        listed.map((s) => `${s.payTo} ${s.asset} ${s.maxPerPayment} ${s.maxTotal}`).join('\n'),
      )
      .digest('hex'),
  };
}
