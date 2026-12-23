import type { AllowanceCapability } from '../chain-handler/chain-handler.js';
import type { AllowanceDraw, AllowanceLimit } from '../domain/allowance.js';
import type { Call } from '../domain/call.js';
import type { DispatchError } from '../domain/errors.js';
import { ok, type Result } from '../domain/result.js';

/** Which limit pays each Call, in the order the Calls were given. */
export type AllowancePlan = { fits: true; limitIds: string[] } | { fits: false; reason: string };

/**
 * ADR-0069: what is left of one Multisig Sender's limits while one batch is
 * decided. Opened from a single read of the chain, less the engine's own
 * allowance payments still in flight (the chain has not counted those yet),
 * and drawn down as each Dispatch is admitted.
 *
 * It only ever under-counts what is left. The chain has the last word: a
 * payment this book wrongly thought would fit is refused there, unpaid.
 */
export class AllowanceBook {
  private readonly left: { limit: AllowanceLimit; remaining: bigint }[];

  private constructor(
    private readonly allowance: Pick<AllowanceCapability, 'drawOf'>,
    limits: AllowanceLimit[],
    inFlight: readonly Call[],
  ) {
    this.left = limits.map((limit) => ({ limit, remaining: BigInt(limit.remaining) }));
    for (const call of inFlight) {
      const draw = allowance.drawOf(call);
      if (!draw) continue;
      // Which limit it used is not recorded, so it counts against each one it could have used.
      for (const entry of this.left) {
        if (entry.limit.token === draw.token) entry.remaining -= draw.amount;
      }
    }
  }

  static async open(
    allowance: Pick<AllowanceCapability, 'drawOf' | 'readLimits'>,
    inFlight: readonly Call[],
  ): Promise<Result<AllowanceBook, DispatchError>> {
    const limits = await allowance.readLimits();
    return limits.ok ? ok(new AllowanceBook(allowance, limits.value, inFlight)) : limits;
  }

  /** Whether every one of `calls` fits what is left, and from which limits. Takes nothing yet. */
  plan(calls: readonly Call[]): AllowancePlan {
    const remaining = this.left.map((entry) => entry.remaining);
    const limitIds: string[] = [];
    for (const call of calls) {
      const draw = this.allowance.drawOf(call);
      if (!draw) return { fits: false, reason: 'a call that is not a transfer it may pay' };
      const index = this.left.findIndex(
        ({ limit }, i) => mayPay(limit, draw) && draw.amount <= remaining[i]!,
      );
      if (index === -1) return { fits: false, reason: this.whyNot(draw) };
      remaining[index]! -= draw.amount;
      limitIds.push(this.left[index]!.limit.id);
    }
    return { fits: true, limitIds };
  }

  /** Takes an admitted Dispatch's payments off what is left for the next one. */
  take(calls: readonly Call[], limitIds: readonly string[]): void {
    calls.forEach((call, i) => {
      const entry = this.left.find(({ limit }) => limit.id === limitIds[i]);
      const draw = this.allowance.drawOf(call);
      if (entry && draw) entry.remaining -= draw.amount;
    });
  }

  private whyNot(draw: AllowanceDraw): string {
    const ofToken = this.left.filter(({ limit }) => limit.token === draw.token);
    if (ofToken.length === 0) return `no limit covers ${draw.token}`;
    if (!ofToken.some(({ limit }) => mayPay(limit, draw))) {
      return `no limit for ${draw.token} may pay ${draw.recipient}`;
    }
    return `not enough is left of the limit for ${draw.token}`;
  }
}

function mayPay(limit: AllowanceLimit, draw: AllowanceDraw): boolean {
  return (
    limit.token === draw.token &&
    // A payment of nothing gains nothing from skipping approval, and Safe's module refuses one.
    draw.amount > 0n &&
    (limit.recipients === null || limit.recipients.includes(draw.recipient))
  );
}
