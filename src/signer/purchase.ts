import { hashTypedData, keccak256, stringToBytes, type Address, type Hex } from 'viem';

/**
 * ADR-0071: an x402 purchase as it crosses the Signer's wire. The Signer
 * builds the message to sign from these fields; the engine builds the same one
 * here, to check the signature it gets back (ADR-0046).
 */
export type PurchaseRequest = {
  /** The purchase's id. The payment's nonce comes from it. */
  id: string;
  /** CAIP-2. */
  network: string;
  asset: Address;
  payTo: Address;
  /** Base units, as a decimal string. */
  amount: string;
  /** Whole seconds since 1970. */
  validBefore: number;
  sellerList: string;
};

type PurchaseToken = { chainId: number; name: string; version: string };

/** The Signer's own table (`signer/src/purchase.ts`): the token's EIP-712 name differs between the networks. */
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

/** Undefined for a token the Signer signs no purchases in: anything but USDC on Base and Base Sepolia. */
export function purchaseToken(network: string, asset: string): PurchaseToken | undefined {
  return TOKENS.get(`${network} ${asset.toLowerCase()}`);
}

/** The token takes each nonce once per payer, so a purchase signed any number of times is paid at most once. */
export function purchaseNonce(id: string): Hex {
  return keccak256(stringToBytes(`dispatch-purchase ${id}`));
}

/** The EIP-712 hash the token checks `from`'s signature against. */
export function purchaseDigest(purchase: PurchaseRequest, from: Address): Hex | undefined {
  const token = purchaseToken(purchase.network, purchase.asset);
  if (!token) return undefined;
  return hashTypedData({
    domain: { ...token, verifyingContract: purchase.asset },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message: {
      from,
      to: purchase.payTo,
      value: BigInt(purchase.amount),
      validAfter: 0n,
      validBefore: BigInt(purchase.validBefore),
      nonce: purchaseNonce(purchase.id),
    },
  });
}
