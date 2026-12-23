import { createHash } from 'node:crypto';

import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  type AccountMeta,
  type GetProgramAccountsFilter,
} from '@solana/web3.js';
import bs58 from 'bs58';

import { SQUADS_PROGRAM_ID } from './multisig-config.js';

/**
 * ADR-0069: Squads v4's `SpendingLimit` account and the one instruction that
 * uses it, hand-built like the rest of the Squads encoding (no runtime
 * dependency on `@sqds/multisig`). Layouts from the program's own source
 * (`state/spending_limit.rs`, `instructions/spending_limit_use.rs`), checked
 * against real devnet by row 15 of `scripts/flows`.
 */

/** Anchor's account discriminator: the first 8 bytes of sha256("account:SpendingLimit"). */
export const SPENDING_LIMIT_DISCRIMINATOR = createHash('sha256')
  .update('account:SpendingLimit')
  .digest()
  .subarray(0, 8);

/** sha256("global:spending_limit_use")[..8]. */
export const SPENDING_LIMIT_USE = Buffer.from('1039827fc1149b86', 'hex');

/** `Period`, in the program's order: the seconds after which a limit refills, null for one that never does. */
const PERIOD_SECONDS: readonly (number | null)[] = [null, 86_400, 7 * 86_400, 30 * 86_400];

export type SpendingLimitAccount = {
  multisig: string;
  vaultIndex: number;
  /** The mint, or undefined for native SOL (the program's all-zero key). */
  mint: string | undefined;
  amount: bigint;
  periodSeconds: number | null;
  /** As last written by a payment: a reset that has passed since is not in it. */
  remainingAmount: bigint;
  /** Unix seconds. */
  lastReset: number;
  /** Who may use it. Independent of the multisig's own members. */
  members: string[];
  /** Whom it may pay; empty means anyone. */
  destinations: string[];
};

/**
 * Decodes a `SpendingLimit`: discriminator, multisig, createKey, vaultIndex
 * u8, mint, amount u64, period u8, remainingAmount u64, lastReset i64, bump
 * u8, then members and destinations as u32-length vecs. Throws on bytes that
 * are not one.
 */
export function decodeSpendingLimit(data: Uint8Array): SpendingLimitAccount {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(SPENDING_LIMIT_DISCRIMINATOR)) {
    throw new Error('the account data is not a Squads SpendingLimit (wrong discriminator)');
  }
  let at = 8;
  const take = (n: number): Buffer => {
    if (at + n > bytes.length) throw new Error('the SpendingLimit account data is truncated');
    const slice = bytes.subarray(at, at + n);
    at += n;
    return slice;
  };
  const key = (): string => new PublicKey(take(32)).toBase58();
  const keys = (): string[] => {
    const count = take(4).readUInt32LE(0);
    if (count * 32 > bytes.length - at) {
      throw new Error('the SpendingLimit account data is truncated');
    }
    return Array.from({ length: count }, key);
  };

  const multisig = key();
  key(); // createKey
  const vaultIndex = take(1)[0]!;
  const mint = key();
  const amount = take(8).readBigUInt64LE(0);
  const periodSeconds = PERIOD_SECONDS[take(1)[0]!];
  if (periodSeconds === undefined) {
    throw new Error('the SpendingLimit account data is malformed (unknown period)');
  }
  const remainingAmount = take(8).readBigUInt64LE(0);
  const lastReset = Number(take(8).readBigInt64LE(0));
  take(1); // bump
  return {
    multisig,
    vaultIndex,
    mint: mint === PublicKey.default.toBase58() ? undefined : mint,
    amount,
    periodSeconds,
    remainingAmount,
    lastReset,
    members: keys(),
    destinations: keys(),
  };
}

/**
 * What `limit` has left at `nowSeconds`, and when it next refills. The
 * program resets on use, so an account untouched since its reset still shows
 * the old period's remainder. `marginSeconds` waits that long past a reset
 * before counting on it: the program goes by the chain's clock, not ours.
 */
export function spendingLimitState(
  limit: Pick<SpendingLimitAccount, 'amount' | 'periodSeconds' | 'remainingAmount' | 'lastReset'>,
  nowSeconds: number,
  marginSeconds: number,
): { remaining: bigint; resetsAt: Date | null } {
  const { periodSeconds: period, lastReset } = limit;
  if (period === null) return { remaining: limit.remainingAmount, resetsAt: null };
  // The program resets once strictly more than a period has passed, and keeps resets on the original grid.
  const passed = Math.max(0, nowSeconds - marginSeconds - lastReset);
  const periods = passed > period ? Math.floor(passed / period) : 0;
  return {
    remaining: periods > 0 ? limit.amount : limit.remainingAmount,
    resetsAt: new Date((lastReset + (periods + 1) * period) * 1000),
  };
}

/** `getProgramAccounts` filters for one multisig's limits: the discriminator, then the multisig right after it. */
export function spendingLimitFilters(multisig: PublicKey): GetProgramAccountsFilter[] {
  return [
    { memcmp: { offset: 0, bytes: bs58.encode(SPENDING_LIMIT_DISCRIMINATOR) } },
    { memcmp: { offset: 8, bytes: multisig.toBase58() } },
  ];
}

export type SpendingLimitUse = {
  multisig: PublicKey;
  member: PublicKey;
  spendingLimit: PublicKey;
  vault: PublicKey;
  /** The recipient's wallet: what the limit's `destinations` are checked against, for a token too. */
  destination: PublicKey;
  amount: bigint;
  decimals: number;
  /** Absent for native SOL. */
  token?: {
    mint: PublicKey;
    vaultTokenAccount: PublicKey;
    destinationTokenAccount: PublicKey;
    program: PublicKey;
  };
};

/** `spendingLimitUse`: pays `destination` from the vault, signed by a member of the limit. No memo. */
export function spendingLimitUseInstruction(input: SpendingLimitUse): TransactionInstruction {
  const { token } = input;
  const readonly = (pubkey: PublicKey): AccountMeta => ({
    pubkey,
    isSigner: false,
    isWritable: false,
  });
  const writable = (pubkey: PublicKey): AccountMeta => ({
    pubkey,
    isSigner: false,
    isWritable: true,
  });
  // Anchor's stand-in for an optional account that is absent: the program itself.
  const none = readonly(SQUADS_PROGRAM_ID);

  const data = Buffer.alloc(8 + 8 + 1 + 1);
  SPENDING_LIMIT_USE.copy(data, 0);
  data.writeBigUInt64LE(input.amount, 8);
  data.writeUInt8(input.decimals, 16);
  // data[17] = 0: no memo

  return new TransactionInstruction({
    programId: SQUADS_PROGRAM_ID,
    keys: [
      readonly(input.multisig),
      { pubkey: input.member, isSigner: true, isWritable: false },
      writable(input.spendingLimit),
      writable(input.vault),
      writable(input.destination),
      token ? none : readonly(SystemProgram.programId),
      token ? readonly(token.mint) : none,
      token ? writable(token.vaultTokenAccount) : none,
      token ? writable(token.destinationTokenAccount) : none,
      token ? readonly(token.program) : none,
    ],
    data,
  });
}
