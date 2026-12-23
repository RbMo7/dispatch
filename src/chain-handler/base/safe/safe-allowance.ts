import {
  encodeFunctionData,
  getAddress,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';

import type { AssetLookup } from '../../../asset-registry/asset-registry.js';
import {
  narrowRecipients,
  type AllowanceDraw,
  type AllowanceLimit,
} from '../../../domain/allowance.js';
import type { EvmCall } from '../../../domain/call.js';
import type { DispatchError } from '../../../domain/errors.js';
import { err, ok, type Result } from '../../../domain/result.js';
import type {
  AllowanceCapability,
  AllowancePayment,
  Balance,
  PreparedTransaction,
} from '../../chain-handler.js';
import { isRpcOutage, mapBaseFailure } from '../error-mapping.js';
import { NATIVE_ASSET_SYMBOL } from '../known-tokens.js';
import { decodeUnsignedTransaction, encodeUnsignedTransaction } from '../transaction-codec.js';
import { estimateTransactionCost, withGasMargin } from './execution-cost.js';
import { classifyTransfer, type SafeApprovalClient } from './safe-approval.js';
import type { BaseSafeConfig } from './safe-config.js';

/**
 * Safe's AllowanceModule, by address: 0.1.1 (Base and Base Sepolia), then
 * 0.1.0 (Base only). The Safe app installs the newest and keeps using an
 * older one a Safe already has. The Signer signs for exactly these.
 */
export const ALLOWANCE_MODULES: readonly Address[] = [
  '0xAA46724893dedD72658219405185Fb0Fc91e091C',
  '0xCFbFaC74C26F8647cBDb8c5caf80BB5b32E43134',
];

export const ALLOWANCE_MODULE_ABI = parseAbi([
  'function delegates(address safe, uint48 index) view returns (address delegate, uint48 prev, uint48 next)',
  'function getTokens(address safe, address delegate) view returns (address[])',
  'function getTokenAllowance(address safe, address delegate, address token) view returns (uint256[5])',
  'function executeAllowanceTransfer(address safe, address token, address to, uint96 amount, address paymentToken, uint96 payment, address delegate, bytes signature)',
]);
const MODULE_ENABLED_ABI = parseAbi([
  'function isModuleEnabled(address module) view returns (bool)',
]);

/**
 * What the Funding Check asks for per payment: more than it uses, never less
 * (ADR-0043). The deployed module used 88k for ETH and 89k for a plain ERC-20,
 * both to a fresh wallet, on a fork of Base Sepolia; the rest is room for
 * tokens whose transfer costs more.
 */
export const ALLOWANCE_TRANSFER_GAS = 160_000n;
/** The module counts a delegate's transfers of one token in a uint16 and refuses once it is full. */
const LAST_NONCE = 65_535n;

export type SafeAllowanceClient = Pick<
  SafeApprovalClient,
  'call' | 'estimateGas' | 'getBlock' | 'getBlockNumber' | 'readContract'
>;

export type SafeAllowanceDeps = {
  config: Pick<BaseSafeConfig, 'safeAddress' | 'executorAddress'>;
  chainId: number;
  client: SafeAllowanceClient;
  assets: AssetLookup<'base'>;
  /** The Base handler's own `prepare`, as for `SafeApproval`: it owns the executor's nonce and the fees. */
  prepare: (
    items: EvmCall[],
    sender: string,
  ) => Promise<Result<PreparedTransaction[], DispatchError>>;
  /** The recipients the Signer's policy allows, when it names some; null for any. */
  allowedRecipients: readonly string[] | null;
};

/**
 * ADR-0069's Safe half: payments from the Safe within an allowance its owners
 * gave the engine's executor key through Safe's own AllowanceModule. The
 * module enforces the amount and the period. It has no list of recipients, so
 * only the Signer's `allowedRecipients` can narrow those. It pays one
 * recipient per call, so each payment is its own transaction.
 */
export class SafeAllowance implements AllowanceCapability<'base'> {
  private readonly allowedRecipients: readonly string[] | null;

  constructor(private readonly deps: SafeAllowanceDeps) {
    this.allowedRecipients =
      deps.allowedRecipients?.map((recipient) => getAddress(recipient)) ?? null;
  }

  async readLimits(): Promise<Result<AllowanceLimit[], DispatchError>> {
    const { client, assets } = this.deps;
    const { safeAddress: safe, executorAddress: delegate } = this.deps.config;
    try {
      // One block for every read, so the limits agree with each other.
      const blockNumber = await client.getBlockNumber();
      const limits: AllowanceLimit[] = [];
      for (const module of ALLOWANCE_MODULES) {
        const enabled = await client.readContract({
          address: safe,
          abi: MODULE_ENABLED_ABI,
          functionName: 'isModuleEnabled',
          args: [module],
          blockNumber,
        });
        if (!enabled) continue;
        const contract = { address: module, abi: ALLOWANCE_MODULE_ABI, blockNumber } as const;
        // Its list of delegates is keyed by an address's last 6 bytes. One that was removed can still have allowances.
        const [registered] = await client.readContract({
          ...contract,
          functionName: 'delegates',
          args: [safe, Number(BigInt(delegate) & 0xffff_ffff_ffffn)],
        });
        if (registered !== getAddress(delegate)) continue;
        const tokens = await client.readContract({
          ...contract,
          functionName: 'getTokens',
          args: [safe, delegate],
        });
        const states = await Promise.all(
          tokens.map((token) =>
            client.readContract({
              ...contract,
              functionName: 'getTokenAllowance',
              args: [safe, delegate, token],
            }),
          ),
        );
        for (const [i, address] of tokens.entries()) {
          // A reset that has passed is already applied to these.
          const [amount, spent, resetMinutes, lastResetMinute, nonce] = states[i]!;
          if (amount === 0n) continue; // deleted: the module keeps the token in its list
          const token = address === zeroAddress ? NATIVE_ASSET_SYMBOL : getAddress(address);
          limits.push({
            id: `${module}:${token}`,
            token,
            asset: assets.byAddress(token)?.symbol ?? token,
            amount: amount.toString(),
            remaining: (nonce >= LAST_NONCE || spent > amount ? 0n : amount - spent).toString(),
            resetsAt:
              resetMinutes === 0n
                ? null
                : new Date(Number(lastResetMinute + resetMinutes) * 60_000),
            recipients: narrowRecipients(null, this.allowedRecipients),
          });
        }
      }
      return ok(limits);
    } catch (cause) {
      return err({
        code: 'RPC_UNAVAILABLE',
        message: `could not read the Safe's allowance: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }
  }

  drawOf(call: EvmCall): AllowanceDraw | null {
    const item = classifyTransfer(call, this.deps.assets);
    if (!item.ok) return null;
    const { to, data, amount, recipient } = item.value;
    return { token: data === '0x' ? NATIVE_ASSET_SYMBOL : to, amount, recipient };
  }

  async prepare(
    payments: AllowancePayment<'base'>[],
  ): Promise<Result<PreparedTransaction[], DispatchError>> {
    const { client, config } = this.deps;
    const transfers: EvmCall[] = [];
    const gas: bigint[] = [];
    for (const { call, limitId } of payments) {
      const draw = this.drawOf(call);
      const module = ALLOWANCE_MODULES.find((known) => limitId.startsWith(`${known}:`));
      if (!draw || !module) {
        return err({
          code: 'CHAIN_REJECTED',
          message: 'an allowance can only pay a native or known-token transfer',
        });
      }
      const data = this.transferCalldata(draw);
      const request = { account: config.executorAddress, to: module, data } as const;
      // The Base handler sends a call that would revert, so the chain's answer is asked for first.
      try {
        await client.call(request);
        gas.push(withGasMargin(await client.estimateGas(request)));
      } catch (cause) {
        const mapped = mapBaseFailure(cause);
        if (mapped.code === 'RPC_UNAVAILABLE' || isRpcOutage(cause)) {
          return err({ ...mapped, code: 'RPC_UNAVAILABLE' });
        }
        return err({
          ...mapped,
          code: 'CHAIN_REJECTED',
          message: `the chain would refuse this allowance payment: ${mapped.message}`,
        });
      }
      transfers.push({ to: module, value: '0', data });
    }

    const prepared = await this.deps.prepare(transfers, config.executorAddress);
    if (!prepared.ok) return prepared;
    return ok(
      prepared.value.map(({ callIndex, unsignedTransaction }) => {
        // Estimates run a little under real usage on Base (spike #79), and a short limit reverts the payment.
        const encoded = decodeUnsignedTransaction(unsignedTransaction);
        const withMargin = gas[callIndex]!;
        if (withMargin > BigInt(encoded.gas)) encoded.gas = withMargin.toString();
        return { callIndex, unsignedTransaction: encodeUnsignedTransaction(encoded) };
      }),
    );
  }

  /** No refund to the sender, and an empty signature: the module then requires the delegate to be the sender. */
  private transferCalldata({ token, recipient, amount }: AllowanceDraw): Hex {
    const { safeAddress, executorAddress } = this.deps.config;
    return encodeFunctionData({
      abi: ALLOWANCE_MODULE_ABI,
      functionName: 'executeAllowanceTransfer',
      args: [
        safeAddress,
        token === NATIVE_ASSET_SYMBOL ? zeroAddress : (token as Address),
        recipient as Address,
        amount,
        zeroAddress,
        0n,
        executorAddress,
        '0x',
      ],
    });
  }

  /** Every payment is one transaction of the same size, so one is priced and multiplied. */
  async estimateCost(calls: EvmCall[]): Promise<Result<Balance, DispatchError>> {
    const draw = calls[0] && this.drawOf(calls[0]);
    if (!draw) return ok({ asset: NATIVE_ASSET_SYMBOL, amount: '0' });
    try {
      const each = await estimateTransactionCost(this.deps.client, {
        to: ALLOWANCE_MODULES[0]!,
        chainId: this.deps.chainId,
        calldata: this.transferCalldata(draw),
        gas: withGasMargin(ALLOWANCE_TRANSFER_GAS),
      });
      return ok({ asset: NATIVE_ASSET_SYMBOL, amount: (each * BigInt(calls.length)).toString() });
    } catch (cause) {
      return err({
        code: 'RPC_UNAVAILABLE',
        message: `could not price the allowance payments: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }
  }
}
