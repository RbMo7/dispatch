import { PublicKey, SystemProgram } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import { decodeSpendingLimitUse } from '../../../../signer/src/allowance.js';
import { spendingLimitAccount } from '../test-support/spending-limit-account.js';
import { SQUADS_PROGRAM_ID } from './multisig-config.js';
import {
  decodeSpendingLimit,
  spendingLimitState,
  spendingLimitUseInstruction,
} from './spending-limit.js';

const key = (n: number) => new PublicKey(new Uint8Array(32).fill(n));

describe('decodeSpendingLimit', () => {
  it('reads every field of the account', () => {
    expect(
      decodeSpendingLimit(
        spendingLimitAccount({
          multisig: key(1),
          mint: key(2),
          amount: 1_000n,
          period: 1,
          remaining: 400n,
          lastReset: 1_700_000_000,
          members: [key(3), key(4)],
          destinations: [key(5)],
        }),
      ),
    ).toEqual({
      multisig: key(1).toBase58(),
      vaultIndex: 0,
      mint: key(2).toBase58(),
      amount: 1_000n,
      periodSeconds: 86_400,
      remainingAmount: 400n,
      lastReset: 1_700_000_000,
      members: [key(3).toBase58(), key(4).toBase58()],
      destinations: [key(5).toBase58()],
    });
  });

  it('reads an all-zero mint as native SOL, and each period', () => {
    const periods = [0, 1, 2, 3].map(
      (period) => decodeSpendingLimit(spendingLimitAccount({ period })).periodSeconds,
    );
    expect(periods).toEqual([null, 86_400, 604_800, 2_592_000]);
    expect(decodeSpendingLimit(spendingLimitAccount({})).mint).toBeUndefined();
  });

  it('throws on another account, a cut-off one and an unknown period', () => {
    const good = spendingLimitAccount({ members: [key(3)] });
    expect(() => decodeSpendingLimit(Buffer.alloc(200))).toThrow(/wrong discriminator/);
    expect(() => decodeSpendingLimit(good.subarray(0, good.length - 20))).toThrow(/truncated/);
    expect(() => decodeSpendingLimit(spendingLimitAccount({ period: 9 }))).toThrow(
      /unknown period/,
    );
  });
});

describe('spendingLimitState', () => {
  const daily = { amount: 100n, periodSeconds: 86_400, remainingAmount: 5n, lastReset: 1_000_000 };
  const at = (seconds: number, margin = 0) =>
    spendingLimitState(daily, daily.lastReset + seconds, margin);

  it('refills only once more than a period has passed, as the program does', () => {
    expect(at(86_400)).toEqual({ remaining: 5n, resetsAt: new Date((1_000_000 + 86_400) * 1000) });
    expect(at(86_401)).toEqual({
      remaining: 100n,
      resetsAt: new Date((1_000_000 + 2 * 86_400) * 1000),
    });
  });

  it('keeps later resets on the first one’s grid', () => {
    expect(at(3 * 86_400 + 500).resetsAt).toEqual(new Date((1_000_000 + 4 * 86_400) * 1000));
  });

  it('waits out the margin before counting on a reset', () => {
    expect(at(86_430, 60).remaining).toBe(5n);
    expect(at(86_461, 60).remaining).toBe(100n);
  });

  it('never refills a one-time limit', () => {
    expect(spendingLimitState({ ...daily, periodSeconds: null }, daily.lastReset + 1e9, 0)).toEqual(
      { remaining: 5n, resetsAt: null },
    );
  });
});

describe('spendingLimitUseInstruction', () => {
  const base = {
    multisig: key(1),
    member: key(2),
    spendingLimit: key(3),
    vault: key(4),
    destination: key(5),
    amount: 1_234n,
  };
  const NONE = SQUADS_PROGRAM_ID.toBase58();

  it('pays SOL with the token accounts left out', () => {
    const ix = spendingLimitUseInstruction({ ...base, decimals: 9 });

    expect(ix.data.toString('hex')).toBe(`1039827fc1149b86${'d204000000000000'}0900`);
    expect(ix.keys.map((k) => k.pubkey.toBase58())).toEqual([
      ...[1, 2, 3, 4, 5].map((n) => key(n).toBase58()),
      SystemProgram.programId.toBase58(),
      ...[NONE, NONE, NONE, NONE],
    ]);
    expect(ix.keys.filter((k) => k.isSigner).map((k) => k.pubkey)).toEqual([key(2)]);
    expect(ix.keys.map((k) => k.isWritable)).toEqual([
      false,
      false,
      true,
      true,
      true,
      ...Array<boolean>(5).fill(false),
    ]);
  });

  it('pays a token, and the Signer reads back the same payment', () => {
    const ix = spendingLimitUseInstruction({
      ...base,
      decimals: 6,
      token: {
        mint: key(6),
        vaultTokenAccount: key(7),
        destinationTokenAccount: key(8),
        program: key(9),
      },
    });

    expect(ix.keys.slice(5).map((k) => k.pubkey.toBase58())).toEqual([
      NONE,
      ...[6, 7, 8, 9].map((n) => key(n).toBase58()),
    ]);
    expect(
      decodeSpendingLimitUse(
        ix.data,
        ix.keys.map((k) => k.pubkey.toBase58()),
      ),
    ).toEqual({
      multisig: key(1).toBase58(),
      member: key(2).toBase58(),
      recipient: key(5).toBase58(),
      token: key(6).toBase58(),
      amount: 1_234n,
    });
  });
});
