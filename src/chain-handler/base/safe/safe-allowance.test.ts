import {
  BaseError,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  HttpRequestError,
  serializeTransaction,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { describe, expect, it, vi } from 'vitest';

import { evaluatePolicy, parsePolicy } from '../../../../signer/src/policy.js';
import { registryFromConfig } from '../../../asset-registry/configured-assets.js';
import type { EvmCall } from '../../../domain/call.js';
import type { DispatchError } from '../../../domain/errors.js';
import { ok, type Result } from '../../../domain/result.js';
import type { PreparedTransaction } from '../../chain-handler.js';
import { ERC20_ABI } from '../erc20.js';
import { decodeUnsignedTransaction, encodeUnsignedTransaction } from '../transaction-codec.js';
import {
  ALLOWANCE_MODULE_ABI,
  ALLOWANCE_MODULES,
  SafeAllowance,
  type SafeAllowanceClient,
} from './safe-allowance.js';

const SAFE: Address = '0x84Ac281B68de095f6227050F56C74d93d294e609';
const EXECUTOR: Address = '0x2d0b8242f5675eb51965488AC3C2f4038Ad8658E';
const USDC: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const ALICE: Address = getAddress('0x1111111111111111111111111111111111111111');
const [MODULE, OLD_MODULE] = ALLOWANCE_MODULES as [Address, Address];
const BLOCK = 900n;

const eth = (to: Address, wei: string): EvmCall => ({ to, value: wei, data: '0x' });
const usdc = (to: Address, amount: bigint): EvmCall => ({
  to: USDC,
  value: '0',
  data: encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [to, amount] }),
});

/** amount, spent, resetTimeMin, lastResetMin, nonce: as `getTokenAllowance` answers. */
type State = [bigint, bigint, bigint, bigint, bigint];

function setup(
  options: {
    modules?: Partial<Record<Address, Record<Address, State>>>;
    delegate?: Address;
    allowedRecipients?: string[];
    callError?: Error;
    gas?: bigint;
  } = {},
) {
  const modules = options.modules ?? {};
  const read = vi.fn(
    (a: {
      address: Address;
      functionName: string;
      args: readonly unknown[];
      blockNumber?: bigint;
    }): Promise<unknown> => {
      const state = modules[a.address];
      switch (a.functionName) {
        case 'getL1Fee':
          return Promise.resolve(1_000n);
        case 'isModuleEnabled':
          return Promise.resolve(modules[a.args[0] as Address] !== undefined);
        case 'delegates':
          return Promise.resolve([options.delegate ?? EXECUTOR, 0, 0]);
        case 'getTokens':
          return Promise.resolve(Object.keys(state!));
        case 'getTokenAllowance':
          return Promise.resolve(state![a.args[2] as Address]);
        default:
          return Promise.reject(new Error(`unexpected ${a.functionName}`));
      }
    },
  );
  const client = {
    getBlockNumber: () => Promise.resolve(BLOCK),
    getBlock: () => Promise.resolve({ baseFeePerGas: 1_000_000n }),
    readContract: read,
    call: vi.fn(() =>
      options.callError ? Promise.reject(options.callError) : Promise.resolve({ data: '0x' }),
    ),
    estimateGas: vi.fn(() => Promise.resolve(options.gas ?? 100_000n)),
  };
  // Stands in for the Base handler's own `prepare`, whose gas limit is a bare estimate.
  const prepare = vi.fn(
    (items: EvmCall[], sender: string): Promise<Result<PreparedTransaction[], DispatchError>> =>
      Promise.resolve(
        ok(
          items.map((call, callIndex) => ({
            callIndex,
            unsignedTransaction: encodeUnsignedTransaction({
              senderAddress: sender as Address,
              chainId: 84532,
              nonce: null,
              to: call.to as Address,
              value: call.value,
              data: call.data as Hex,
              gas: '100000',
              maxFeePerGas: '2000000',
              maxPriorityFeePerGas: '1000000',
              preparedId: `p-${callIndex}`,
            }),
          })),
        ),
      ),
  );
  const allowance = new SafeAllowance({
    config: { safeAddress: SAFE, executorAddress: EXECUTOR },
    chainId: 84532,
    client: client as unknown as SafeAllowanceClient,
    assets: registryFromConfig({ base: `USDC:${USDC}:6` }).forChain('base'),
    prepare,
    allowedRecipients: options.allowedRecipients ?? null,
  });
  return { allowance, client, read, prepare };
}

describe('SafeAllowance.readLimits', () => {
  it('reads each token of each enabled module, at one block', async () => {
    const { allowance, read } = setup({
      modules: {
        [MODULE]: {
          [zeroAddress]: [10n, 4n, 0n, 0n, 3n],
          [USDC]: [500n, 100n, 1_440n, 29_000_000n, 1n],
        },
        [OLD_MODULE]: { [USDC]: [7n, 0n, 0n, 0n, 1n] },
      },
    });

    expect(await allowance.readLimits()).toEqual({
      ok: true,
      value: [
        {
          id: `${MODULE}:ETH`,
          token: 'ETH',
          asset: 'ETH',
          amount: '10',
          remaining: '6',
          resetsAt: null,
          recipients: null,
        },
        {
          id: `${MODULE}:${USDC}`,
          token: USDC,
          asset: 'USDC',
          amount: '500',
          remaining: '400',
          resetsAt: new Date((29_000_000 + 1_440) * 60_000),
          recipients: null,
        },
        expect.objectContaining({ id: `${OLD_MODULE}:${USDC}`, remaining: '7' }),
      ],
    });
    expect(new Set(read.mock.calls.map(([a]) => a.blockNumber))).toEqual(new Set([BLOCK]));
  });

  it('has none when no module is enabled, or the executor is no longer a delegate', async () => {
    const usable = { [MODULE]: { [USDC]: [5n, 0n, 0n, 0n, 1n] as State } };
    expect(await setup().allowance.readLimits()).toEqual({ ok: true, value: [] });
    expect(await setup({ modules: usable, delegate: zeroAddress }).allowance.readLimits()).toEqual({
      ok: true,
      value: [],
    });
  });

  it('leaves out a deleted allowance, and has nothing left once the module’s counter is full or the limit was lowered', async () => {
    const limits = await setup({
      modules: {
        [MODULE]: {
          [zeroAddress]: [0n, 0n, 0n, 0n, 9n],
          [USDC]: [500n, 0n, 0n, 0n, 65_535n],
          [ALICE]: [5n, 9n, 0n, 0n, 2n],
        },
      },
    }).allowance.readLimits();

    if (!limits.ok) throw new Error('unexpected');
    expect(limits.value.map((l) => [l.token, l.remaining])).toEqual([
      [USDC, '0'],
      [ALICE, '0'],
    ]);
  });

  it('may pay only the recipients the Signer allows, whatever their case', async () => {
    const recipient = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
    const limits = await setup({
      modules: { [MODULE]: { [USDC]: [5n, 0n, 0n, 0n, 1n] } },
      allowedRecipients: [recipient],
    }).allowance.readLimits();

    expect(limits).toMatchObject({ value: [{ recipients: [getAddress(recipient)] }] });
  });

  it('is RPC_UNAVAILABLE when the chain cannot be read', async () => {
    const { allowance, read } = setup();
    read.mockRejectedValue(new Error('timeout'));
    expect(await allowance.readLimits()).toMatchObject({
      ok: false,
      error: { code: 'RPC_UNAVAILABLE' },
    });
  });
});

describe('SafeAllowance.drawOf', () => {
  it('reads ETH and known-token payments, and nothing else', () => {
    const { allowance } = setup();
    expect(allowance.drawOf(eth(ALICE, '5'))).toEqual({
      token: 'ETH',
      amount: 5n,
      recipient: ALICE,
    });
    expect(allowance.drawOf(usdc(ALICE, 6n))).toEqual({
      token: USDC,
      amount: 6n,
      recipient: ALICE,
    });
    expect(allowance.drawOf({ ...usdc(ALICE, 6n), to: ALICE })).toBeNull();
    expect(allowance.drawOf({ to: USDC, value: '0', data: '0x12345678' })).toBeNull();
  });
});

describe('SafeAllowance.prepare', () => {
  it('makes one module call per payment, with room above the gas estimate', async () => {
    const { allowance, prepare } = setup();

    const result = await allowance.prepare([
      { call: usdc(ALICE, 6n), limitId: `${MODULE}:${USDC}` },
      { call: eth(ALICE, '5'), limitId: `${OLD_MODULE}:ETH` },
    ]);

    if (!result.ok) throw new Error(result.error.message);
    const sent = result.value.map((p) => decodeUnsignedTransaction(p.unsignedTransaction));
    expect(sent.map((tx) => [tx.to, tx.value, tx.gas])).toEqual([
      [MODULE, '0', '120000'],
      [OLD_MODULE, '0', '120000'],
    ]);
    expect(
      sent.map((tx) => decodeFunctionData({ abi: ALLOWANCE_MODULE_ABI, data: tx.data }).args),
    ).toEqual([
      [SAFE, USDC, ALICE, 6n, zeroAddress, 0n, EXECUTOR, '0x'],
      [SAFE, zeroAddress, ALICE, 5n, zeroAddress, 0n, EXECUTOR, '0x'],
    ]);
    expect(prepare).toHaveBeenCalledWith(expect.anything(), EXECUTOR);
  });

  it('builds only what the Signer’s policy signs', async () => {
    const { allowance } = setup();
    const result = await allowance.prepare([
      { call: usdc(ALICE, 6n), limitId: `${MODULE}:${USDC}` },
    ]);
    if (!result.ok) throw new Error(result.error.message);
    const tx = decodeUnsignedTransaction(result.value[0]!.unsignedTransaction);
    const unsigned = Buffer.from(
      serializeTransaction({
        type: 'eip1559',
        chainId: tx.chainId,
        nonce: 1,
        to: tx.to,
        value: BigInt(tx.value),
        data: tx.data,
        gas: BigInt(tx.gas),
        maxFeePerGas: BigInt(tx.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
      }).slice(2),
      'hex',
    );
    const decide = (rules: Record<string, unknown>) => {
      const policy = parsePolicy('secp256k1', { chainIds: [84532], allowedSafe: SAFE, ...rules });
      if (Array.isArray(policy)) throw new Error(policy.join());
      return evaluatePolicy(policy, 'secp256k1', unsigned, EXECUTOR);
    };

    expect(decide({ allowSpendingLimit: true, allowedRecipients: [ALICE] })).toEqual({ ok: true });
    expect(decide({ allowSpendingLimit: true, allowedRecipients: [EXECUTOR] }).ok).toBe(false);
    expect(decide({}).ok).toBe(false);
  });

  it('refuses what the chain would revert, before the handler takes a nonce for it', async () => {
    const { allowance, prepare } = setup({
      callError: new BaseError('execution reverted: newSpent <= allowance.amount'),
    });

    expect(
      await allowance.prepare([{ call: usdc(ALICE, 6n), limitId: `${MODULE}:${USDC}` }]),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'CHAIN_REJECTED',
        message: expect.stringMatching(/^the chain would refuse this allowance payment/) as string,
      },
    });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('tells an outage from a revert', async () => {
    const { allowance } = setup({
      callError: new HttpRequestError({ url: 'http://rpc', status: 503 }),
    });
    expect(
      await allowance.prepare([{ call: usdc(ALICE, 6n), limitId: `${MODULE}:${USDC}` }]),
    ).toMatchObject({ ok: false, error: { code: 'RPC_UNAVAILABLE' } });
  });
});

describe('SafeAllowance.estimateCost', () => {
  it('is one transaction per payment, priced once', async () => {
    const { allowance, read } = setup();
    const cost = async (calls: EvmCall[]) => {
      const result = await allowance.estimateCost(calls);
      if (!result.ok) throw new Error(result.error.message);
      return BigInt(result.value.amount);
    };

    const one = await cost([usdc(ALICE, 1n)]);
    expect(await cost([usdc(ALICE, 1n), eth(ALICE, '1'), usdc(ALICE, 2n)])).toBe(one * 3n);
    expect(await cost([])).toBe(0n);
    // 192,000 gas at the doubled base fee, plus the doubled L1 fee.
    expect(one).toBe(192_000n * 2_000_000n + 2_000n);
    expect(read.mock.calls.filter(([a]) => a.functionName === 'getL1Fee')).toHaveLength(2);
  });
});
