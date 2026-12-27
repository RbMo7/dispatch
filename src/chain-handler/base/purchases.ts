import type { Logger } from 'pino';
import { getAddress, type PublicClient } from 'viem';

import type { AssetLookup } from '../../asset-registry/asset-registry.js';
import type { DispatchError } from '../../domain/errors.js';
import type { Purchase, PurchaseOutcome } from '../../domain/purchase.js';
import { err, ok, type Result } from '../../domain/result.js';
import type { SignerClient } from '../../signer/client.js';
import { purchaseNonce } from '../../signer/purchase.js';
import type { PurchaseCapability, PurchaseCheck } from '../chain-handler.js';
import { ERC20_ABI } from './erc20.js';
import { mapBaseFailure } from './error-mapping.js';

/** EIP-3009, the part of USDC a purchase is paid through. */
const EIP3009_ABI = [
  {
    type: 'function',
    name: 'authorizationState',
    stateMutability: 'view',
    inputs: [
      { name: 'authorizer', type: 'address' },
      { name: 'nonce', type: 'bytes32' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'event',
    name: 'AuthorizationUsed',
    inputs: [
      { name: 'authorizer', type: 'address', indexed: true },
      { name: 'nonce', type: 'bytes32', indexed: true },
    ],
  },
] as const;

/** The public Base RPC's limit on one log search. */
const LOG_PAGE_BLOCKS = 200n;
/** Over two hours of blocks. A purchase is good for one hour at most, so past that something else is wrong. */
const MAX_LOG_PAGES = 20;

export type BasePurchasesDeps = {
  client: PublicClient;
  /** Absent in the API, which never signs (ADR-0059). */
  signerClient: SignerClient | undefined;
  assets: AssetLookup<'base'>;
  logger: Logger;
};

/** ADR-0071: x402 purchases on Base, paid by an EIP-3009 authorization the seller's facilitator sends. */
export class BasePurchases implements PurchaseCapability {
  constructor(private readonly deps: BasePurchasesDeps) {}

  async readFunds(
    owner: string,
    asset: string,
  ): Promise<Result<{ balance: bigint; atBlock: string }, DispatchError>> {
    const { client } = this.deps;
    try {
      const [balance, atBlock] = await Promise.all([
        client.readContract({
          address: getAddress(asset),
          abi: ERC20_ABI,
          functionName: 'balanceOf',
          args: [getAddress(owner)],
        }),
        client.getBlockNumber(),
      ]);
      return ok({ balance, atBlock: atBlock.toString() });
    } catch (cause) {
      return err(mapBaseFailure(cause));
    }
  }

  async sign(purchase: Purchase): Promise<Result<string, DispatchError>> {
    const { signerClient } = this.deps;
    if (!signerClient) {
      return err({ code: 'SIGNER_UNREACHABLE', message: 'this process has no Signer' });
    }
    const { id, network, asset, payTo, amount, validBefore, sellerList } = purchase;
    if (!validBefore) throw new Error(`purchase ${id} has no validBefore to sign`);
    return signerClient.signPurchase(getAddress(purchase.senderAddress), {
      id,
      network,
      asset: getAddress(asset),
      payTo: getAddress(payTo),
      amount,
      validBefore: validBefore.getTime() / 1000,
      sellerList,
    });
  }

  /**
   * Everything is read at one `safe` block, by its number, so a block and a
   * state from two different moments are never put together. A used
   * authorization stays used, and one still unused at a block past its expiry
   * can never be used, so neither answer changes later.
   */
  async readOutcomes(
    purchases: readonly PurchaseCheck[],
  ): Promise<Result<(PurchaseOutcome | null)[], DispatchError>> {
    const { client, logger } = this.deps;
    let safe: { number: bigint; timestamp: bigint };
    try {
      safe = await client.getBlock({ blockTag: 'safe' });
    } catch (cause) {
      return err(mapBaseFailure(cause));
    }
    return ok(
      await Promise.all(
        purchases.map(async (purchase): Promise<PurchaseOutcome | null> => {
          let used: boolean;
          try {
            used = await client.readContract({
              address: getAddress(purchase.asset),
              abi: EIP3009_ABI,
              functionName: 'authorizationState',
              args: [getAddress(purchase.senderAddress), purchaseNonce(purchase.id)],
              blockNumber: safe.number,
            });
          } catch (cause) {
            logger.warn(
              { purchaseId: purchase.id, error: mapBaseFailure(cause) },
              'could not read whether a purchase was taken; asked again later',
            );
            return null;
          }
          if (used) {
            return {
              status: 'settled',
              transactionHash: await this.findTransaction(purchase, safe.number),
            };
          }
          const { validBefore } = purchase;
          return validBefore && safe.timestamp * 1000n >= BigInt(validBefore.getTime())
            ? { status: 'expired' }
            : null;
        }),
      ),
    );
  }

  contractOf(symbol: string): string | undefined {
    const asset = this.deps.assets.bySymbol(symbol);
    return asset && asset.kind !== 'native' ? getAddress(asset.address) : undefined;
  }

  /** The transaction that took the money, or null: the money is gone either way, so not finding it holds nothing up. */
  private async findTransaction(purchase: PurchaseCheck, safe: bigint): Promise<string | null> {
    const { client, logger } = this.deps;
    if (purchase.askedAtBlock === null) return null;
    let from = BigInt(purchase.askedAtBlock);
    try {
      for (let page = 0; page < MAX_LOG_PAGES && from <= safe; page++) {
        const to = from + LOG_PAGE_BLOCKS - 1n;
        const [log] = await client.getContractEvents({
          address: getAddress(purchase.asset),
          abi: EIP3009_ABI,
          eventName: 'AuthorizationUsed',
          args: {
            authorizer: getAddress(purchase.senderAddress),
            nonce: purchaseNonce(purchase.id),
          },
          fromBlock: from,
          toBlock: to < safe ? to : safe,
        });
        if (log) return log.transactionHash;
        from = to + 1n;
      }
    } catch (cause) {
      logger.warn(
        { purchaseId: purchase.id, error: mapBaseFailure(cause) },
        "could not search for a settled purchase's transaction",
      );
      return null;
    }
    logger.warn({ purchaseId: purchase.id }, "a settled purchase's transaction was not found");
    return null;
  }
}
