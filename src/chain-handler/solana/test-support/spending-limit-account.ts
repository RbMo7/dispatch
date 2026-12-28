import { PublicKey } from '@solana/web3.js';

import { SPENDING_LIMIT_DISCRIMINATOR } from '../multisig/spending-limit.js';

export type SpendingLimitFields = {
  multisig?: PublicKey;
  vaultIndex?: number;
  /** Absent for native SOL. */
  mint?: PublicKey;
  amount?: bigint;
  /** 0 one time, 1 day, 2 week, 3 month. */
  period?: number;
  remaining?: bigint;
  lastReset?: number;
  members?: PublicKey[];
  destinations?: PublicKey[];
};

/** The bytes of a Squads `SpendingLimit` account, as the program stores them. */
export function spendingLimitAccount(f: SpendingLimitFields): Buffer {
  const u64 = (value: bigint) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(value);
    return bytes;
  };
  const keys = (list: PublicKey[]) => {
    const count = Buffer.alloc(4);
    count.writeUInt32LE(list.length);
    return Buffer.concat([count, ...list.map((k) => k.toBuffer())]);
  };
  const amount = f.amount ?? 100n;
  return Buffer.concat([
    SPENDING_LIMIT_DISCRIMINATOR,
    (f.multisig ?? PublicKey.default).toBuffer(),
    PublicKey.default.toBuffer(), // createKey
    Buffer.from([f.vaultIndex ?? 0]),
    (f.mint ?? PublicKey.default).toBuffer(),
    u64(amount),
    Buffer.from([f.period ?? 0]),
    u64(f.remaining ?? amount),
    u64(BigInt(f.lastReset ?? 0)),
    Buffer.from([255]), // bump
    keys(f.members ?? []),
    keys(f.destinations ?? []),
  ]);
}
