import { hashTypedData, hexToBytes, keccak256, stringToBytes, type Address, type Hex } from 'viem';

import { isRecord, parseAddress, parseBaseUnits } from './signed-list.js';

/**
 * ADR-0071: one x402 payment, as the engine asks for it. The seller's
 * facilitator sends it to the chain, so what is signed is not a transaction
 * but an EIP-3009 authorization to take exactly this much.
 */
export type Purchase = {
  /** The caller's own id. A purchase is paid at most once per id. */
  id: string;
  /** CAIP-2. */
  network: string;
  /** Lowercase, as `payTo` is. */
  asset: Address;
  payTo: Address;
  amount: bigint;
  /** Whole seconds since 1970: from then on the seller can no longer take it. */
  validBefore: number;
};

export type PurchaseToken = {
  chainId: number;
  /** The token contract's own EIP-712 name and version. They differ between networks. */
  name: string;
  version: string;
};

/**
 * The tokens a purchase may be in, by network and contract. Built in rather
 * than read from the request, where x402 carries the name and version a seller
 * claims.
 */
const TOKENS: ReadonlyMap<string, PurchaseToken> = new Map([
  [
    'eip155:8453 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    { chainId: 8453, name: 'USD Coin', version: '2' },
  ],
  [
    'eip155:84532 0x036cbd53842c5426634e7929541ec2318f3dcf7e',
    { chainId: 84532, name: 'USDC', version: '2' },
  ],
]);

export function purchaseToken({
  network,
  asset,
}: Pick<Purchase, 'network' | 'asset'>): PurchaseToken | undefined {
  return TOKENS.get(`${network} ${asset}`);
}

const UINT256_MAX = 2n ** 256n - 1n;

/** Parses the request's `purchase`. Returns the first problem as a message. */
export function parsePurchase(raw: unknown): (Purchase & { sellerList: string }) | string {
  if (!isRecord(raw)) return 'purchase must be an object';
  const { id, network, validBefore, sellerList } = raw;
  const asset = parseAddress('secp256k1', raw.asset);
  const payTo = parseAddress('secp256k1', raw.payTo);
  const amount = parseBaseUnits(raw.amount);

  if (typeof id !== 'string' || id === '') return 'purchase.id is required';
  if (typeof network !== 'string') return 'purchase.network is required';
  if (asset === undefined) return 'purchase.asset must be a token address';
  if (payTo === undefined) return 'purchase.payTo must be an address';
  if (amount === undefined || amount === 0n || amount > UINT256_MAX) {
    return 'purchase.amount must be a positive whole number of base units, as a string';
  }
  if (!Number.isSafeInteger(validBefore) || (validBefore as number) <= 0) {
    return 'purchase.validBefore must be whole seconds since 1970';
  }
  if (typeof sellerList !== 'string') return 'purchase.sellerList is required';
  return {
    id,
    network,
    asset: asset as Address,
    payTo: payTo as Address,
    amount,
    validBefore: validBefore as number,
    sellerList,
  };
}

/**
 * The authorization's nonce. The token takes each one once per payer, so a
 * purchase signed any number of times is paid at most once, and it is the
 * chain that makes sure. The engine computes the same value from the id.
 */
export function purchaseNonce(id: string): Hex {
  return keccak256(stringToBytes(`dispatch-purchase ${id}`));
}

/** EIP-3009. `ReceiveWithAuthorization` is another type, so a signature for one is never good for the other. */
const TRANSFER_WITH_AUTHORIZATION = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

/** The EIP-712 hash the token checks `from`'s signature against. */
export function purchaseDigest(
  { id, asset, payTo, amount, validBefore }: Purchase,
  { chainId, name, version }: PurchaseToken,
  from: Address,
): Uint8Array {
  return hexToBytes(
    hashTypedData({
      domain: { name, version, chainId, verifyingContract: asset },
      types: TRANSFER_WITH_AUTHORIZATION,
      primaryType: 'TransferWithAuthorization',
      message: {
        from,
        to: payTo,
        value: amount,
        validAfter: 0n,
        validBefore: BigInt(validBefore),
        nonce: purchaseNonce(id),
      },
    }),
  );
}
