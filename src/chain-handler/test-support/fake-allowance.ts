import type { AllowanceDraw, AllowanceLimit } from '../../domain/allowance.js';
import type { SolanaCall } from '../../domain/call.js';
import type { DispatchError } from '../../domain/errors.js';
import { ok, type Result } from '../../domain/result.js';
import type {
  AllowanceCapability,
  AllowancePayment,
  Balance,
  PreparedTransaction,
} from '../chain-handler.js';

/** A Call that pays `amount` of `token` to `recipient`, in the shape `FakeAllowance` reads back. */
export const allowanceCall = (token: string, amount: number, recipient = 'alice'): SolanaCall => ({
  programId: 'pay',
  accounts: [],
  data: `${token}:${amount}:${recipient}`,
});

export const allowanceLimit = (overrides: Partial<AllowanceLimit> = {}): AllowanceLimit => ({
  id: `limit-${overrides.token ?? 'USDC'}`,
  token: 'USDC',
  asset: overrides.token ?? 'USDC',
  amount: '100',
  remaining: '100',
  resetsAt: null,
  recipients: null,
  ...overrides,
});

/** A scriptable `AllowanceCapability` (ADR-0069): limits are set by the test and nothing touches a chain. */
export class FakeAllowance implements AllowanceCapability<'solana'> {
  limits: AllowanceLimit[] = [];
  /** How many payments share one transaction. */
  bundleSize = Number.POSITIVE_INFINITY;
  cost = '1';
  readonly prepared: AllowancePayment<'solana'>[][] = [];
  private transactions = 0;

  readImpl: () => Promise<Result<AllowanceLimit[], DispatchError>> = () =>
    Promise.resolve(ok(this.limits));
  prepareImpl: (
    payments: AllowancePayment<'solana'>[],
  ) => Promise<Result<PreparedTransaction[], DispatchError>> = (payments) => {
    const first = this.transactions;
    this.transactions += Math.max(1, Math.ceil(payments.length / this.bundleSize));
    return Promise.resolve(
      ok(
        payments.map((_, callIndex) => ({
          callIndex,
          unsignedTransaction: `allowance-${first + Math.floor(callIndex / this.bundleSize)}`,
        })),
      ),
    );
  };

  readLimits(): Promise<Result<AllowanceLimit[], DispatchError>> {
    return this.readImpl();
  }

  drawOf(call: SolanaCall): AllowanceDraw | null {
    if (call.programId !== 'pay') return null;
    const [token, amount, recipient] = call.data.split(':') as [string, string, string];
    return { token, amount: BigInt(amount), recipient };
  }

  prepare(
    payments: AllowancePayment<'solana'>[],
  ): Promise<Result<PreparedTransaction[], DispatchError>> {
    this.prepared.push(payments);
    return this.prepareImpl(payments);
  }

  estimateCost(calls: SolanaCall[]): Promise<Result<Balance, DispatchError>> {
    return Promise.resolve(
      ok({ asset: 'SOL', amount: (BigInt(this.cost) * BigInt(calls.length)).toString() }),
    );
  }
}
