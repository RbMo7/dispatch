import { toHex, type Address } from 'viem';
import { describe, expect, it } from 'vitest';

import * as signer from '../../signer/src/purchase.js';
import { purchaseDigest, purchaseNonce, purchaseToken, type PurchaseRequest } from './purchase.js';

const BUYER: Address = '0xaB18956b2fbB62e952021B700A28666127439366';
const purchase: PurchaseRequest = {
  id: 'order_2026-12-27:0001',
  network: 'eip155:84532',
  asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  payTo: '0x00000000000000000000000000000000000a11ce',
  amount: '30',
  validBefore: 1_800_000_060,
  sellerList: 'a.b.c',
};
const NETWORKS: [string, PurchaseRequest][] = [
  ['Base Sepolia', purchase],
  [
    'Base',
    {
      ...purchase,
      network: 'eip155:8453',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    },
  ],
];

/** The engine checks every signature against its own hash, so a difference here would refuse them all. */
describe('a purchase in the engine and in the Signer (ADR-0071)', () => {
  it.each(NETWORKS)('is the same message on %s', (_, wanted) => {
    const read = signer.parsePurchase(wanted);
    if (typeof read === 'string') throw new Error(read);
    const token = signer.purchaseToken(read);
    if (!token) throw new Error('the Signer does not know the token');

    expect(purchaseToken(wanted.network, wanted.asset)).toEqual(token);
    expect(purchaseNonce(wanted.id)).toBe(signer.purchaseNonce(read.id));
    expect(purchaseDigest(wanted, BUYER)).toBe(toHex(signer.purchaseDigest(read, token, BUYER)));
  });

  it('has no message for a token neither signs purchases in', () => {
    const [[, sepolia], [, mainnet]] = NETWORKS as [
      [string, PurchaseRequest],
      [string, PurchaseRequest],
    ];

    expect(purchaseDigest({ ...sepolia, asset: mainnet.asset }, BUYER)).toBeUndefined();
    expect(purchaseDigest({ ...sepolia, network: 'eip155:1' }, BUYER)).toBeUndefined();
  });
});
