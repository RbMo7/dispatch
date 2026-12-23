import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { type AccountInfo, PublicKey, type VersionedTransaction } from '@solana/web3.js';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';

import { evaluatePolicy, parsePolicy } from '../../../../signer/src/policy.js';
import { registryFromConfig } from '../../../asset-registry/configured-assets.js';
import type { SolanaCall } from '../../../domain/call.js';
import { decodeInstruction } from '../solana-chain-handler.js';
import { spendingLimitAccount } from '../test-support/spending-limit-account.js';
import { deriveVaultAddress, SQUADS_PROGRAM_ID } from './multisig-config.js';
import { SquadsAllowance, type AllowanceConnection } from './squads-allowance.js';

const key = (n: number) => new PublicKey(new Uint8Array(32).fill(n));
/** Real points on the curve: a wallet's token account can only be derived for one. */
const wallet = (seed: string) => PublicKey.findProgramAddressSync([Buffer.from(seed)], key(9))[0];
const MULTISIG = key(1);
const MEMBER = key(2);
const VAULT = deriveVaultAddress(MULTISIG);
const MINT = key(3);
const ALICE = wallet('alice');
const BOB = wallet('bob');
const NOW = new Date('2026-01-10T00:00:00Z');

const assets = registryFromConfig({ solana: `USDC:${MINT.toBase58()}:6` }).forChain('solana');

const ata = (owner: PublicKey) => getAssociatedTokenAddressSync(MINT, owner, true);

function solPayment(recipient: PublicKey, lamports: bigint): SolanaCall {
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0);
  data.writeBigUInt64LE(lamports, 4);
  return {
    programId: '11111111111111111111111111111111',
    accounts: [
      { pubkey: VAULT.toBase58(), isSigner: true, isWritable: true },
      { pubkey: recipient.toBase58(), isSigner: false, isWritable: true },
    ],
    data: data.toString('base64'),
  };
}

function tokenPayment(recipient: PublicKey, amount: bigint): SolanaCall {
  const data = Buffer.alloc(10);
  data.writeUInt8(12, 0);
  data.writeBigUInt64LE(amount, 1);
  data.writeUInt8(6, 9);
  const meta = (pubkey: PublicKey, isSigner = false, isWritable = false) => ({
    pubkey: pubkey.toBase58(),
    isSigner,
    isWritable,
  });
  return {
    programId: TOKEN_PROGRAM_ID.toBase58(),
    accounts: [
      meta(ata(VAULT), false, true),
      meta(MINT),
      meta(ata(recipient), false, true),
      meta(VAULT, true),
      meta(recipient),
    ],
    data: data.toString('base64'),
  };
}

function setup(
  options: {
    accounts?: { pubkey: PublicKey; data: Buffer; owner?: PublicKey }[];
    /** The limits the config names. */
    named?: PublicKey[];
    price?: number;
    allowedRecipients?: string[];
    simulationError?: unknown;
  } = {},
) {
  const simulated: VersionedTransaction[] = [];
  const connection = {
    getProgramAccounts: vi.fn(() =>
      Promise.resolve(
        (options.accounts ?? []).map(({ pubkey, data }) => ({
          pubkey,
          account: { data } as AccountInfo<Buffer>,
        })),
      ),
    ),
    simulateTransaction: vi.fn((tx: VersionedTransaction) => {
      simulated.push(tx);
      return Promise.resolve({
        value: { err: options.simulationError ?? null, logs: ['a log'] },
      });
    }),
    getMultipleAccountsInfo: vi.fn((keys: PublicKey[]) =>
      Promise.resolve(
        keys.map((k) => {
          if (k.equals(ata(BOB))) return {};
          const found = options.accounts?.find(({ pubkey }) => pubkey.equals(k));
          return found ? { data: found.data, owner: found.owner ?? SQUADS_PROGRAM_ID } : null;
        }),
      ),
    ),
    getMinimumBalanceForRentExemption: vi.fn(() => Promise.resolve(2_039_280)),
    getAccountInfo: vi.fn(),
  };
  const allowance = new SquadsAllowance({
    connection: connection as unknown as AllowanceConnection,
    multisig: {
      multisigAddress: MULTISIG.toBase58(),
      memberAddress: MEMBER.toBase58(),
      vaultAddress: VAULT.toBase58(),
      spendingLimits: (options.named ?? []).map((address) => address.toBase58()),
    },
    assets,
    allowedRecipients: options.allowedRecipients ?? null,
    ...(options.price === undefined ? {} : { maxComputeUnitPriceMicroLamports: options.price }),
    logger: pino({ level: 'silent' }),
    now: () => NOW,
  });
  return { allowance, connection, simulated };
}

const mine = { multisig: MULTISIG, members: [MEMBER] };

describe('SquadsAllowance.readLimits', () => {
  it('reports the limits this key may use from the Sender vault, SOL and tokens', async () => {
    const lastReset = NOW.getTime() / 1000 - 3_600;
    const { allowance, connection } = setup({
      accounts: [
        {
          pubkey: key(20),
          data: spendingLimitAccount({
            ...mine,
            mint: MINT,
            amount: 500n,
            remaining: 200n,
            period: 1,
            lastReset,
            destinations: [ALICE],
          }),
        },
        { pubkey: key(21), data: spendingLimitAccount({ ...mine, amount: 7n }) },
      ],
    });

    expect(await allowance.readLimits()).toEqual({
      ok: true,
      value: [
        {
          id: key(20).toBase58(),
          token: MINT.toBase58(),
          asset: 'USDC',
          amount: '500',
          remaining: '200',
          resetsAt: new Date((lastReset + 86_400) * 1000),
          recipients: [ALICE.toBase58()],
        },
        {
          id: key(21).toBase58(),
          token: 'SOL',
          asset: 'SOL',
          amount: '7',
          remaining: '7',
          resetsAt: null,
          recipients: null,
        },
      ],
    });
    expect(connection.getProgramAccounts).toHaveBeenCalledTimes(1);
  });

  it('reads only the limits the config names, without looking any up', async () => {
    const accounts = [
      { pubkey: key(20), data: spendingLimitAccount({ ...mine, amount: 7n }) },
      { pubkey: key(21), data: spendingLimitAccount({ ...mine, amount: 8n }) },
      // Someone else's account with the bytes of a limit: only the Squads program's own count.
      { pubkey: key(22), data: spendingLimitAccount({ ...mine, amount: 9n }), owner: key(8) },
    ];
    const { allowance, connection } = setup({ accounts, named: [key(20), key(22), key(23)] });

    const limits = await allowance.readLimits();

    expect(limits.ok && limits.value.map(({ id }) => id)).toEqual([key(20).toBase58()]);
    expect(connection.getProgramAccounts).not.toHaveBeenCalled();
  });

  it('says how to name the limits when the RPC refuses to look them up', async () => {
    const { allowance, connection } = setup();
    connection.getProgramAccounts.mockRejectedValue(
      new Error('getProgramAccounts is not available on the Free tier'),
    );

    expect(await allowance.readLimits()).toMatchObject({
      ok: false,
      error: {
        code: 'RPC_UNAVAILABLE',
        message: expect.stringContaining('SOLANA_MULTISIG_SPENDING_LIMITS') as string,
      },
    });
  });

  it('leaves out limits of another key, another vault, another multisig, and unreadable ones', async () => {
    const { allowance } = setup({
      accounts: [
        { pubkey: key(20), data: spendingLimitAccount({ ...mine, members: [key(8)] }) },
        { pubkey: key(21), data: spendingLimitAccount({ ...mine, vaultIndex: 1 }) },
        { pubkey: key(22), data: spendingLimitAccount({ ...mine, multisig: key(8) }) },
        { pubkey: key(23), data: Buffer.alloc(40) },
      ],
    });

    expect(await allowance.readLimits()).toEqual({ ok: true, value: [] });
  });

  it('narrows the recipients to those the Signer allows', async () => {
    const recipients = async (destinations: PublicKey[]) => {
      const { allowance } = setup({
        allowedRecipients: [ALICE.toBase58()],
        accounts: [{ pubkey: key(20), data: spendingLimitAccount({ ...mine, destinations }) }],
      });
      const limits = await allowance.readLimits();
      return limits.ok ? limits.value[0]?.recipients : undefined;
    };

    expect(await recipients([])).toEqual([ALICE.toBase58()]);
    expect(await recipients([ALICE, BOB])).toEqual([ALICE.toBase58()]);
    expect(await recipients([BOB])).toEqual([]);
  });

  it('is RPC_UNAVAILABLE when the chain cannot be read', async () => {
    const { allowance, connection } = setup();
    connection.getProgramAccounts.mockRejectedValue(new Error('410 Gone'));

    expect(await allowance.readLimits()).toMatchObject({
      ok: false,
      error: { code: 'RPC_UNAVAILABLE' },
    });
  });
});

describe('SquadsAllowance.drawOf', () => {
  it('reads SOL and token payments from the vault, naming the wallet paid', () => {
    const { allowance } = setup();
    expect(allowance.drawOf(solPayment(ALICE, 5n))).toEqual({
      token: 'SOL',
      amount: 5n,
      recipient: ALICE.toBase58(),
    });
    expect(allowance.drawOf(tokenPayment(ALICE, 6n))).toEqual({
      token: MINT.toBase58(),
      amount: 6n,
      recipient: ALICE.toBase58(),
    });
  });

  it('takes nothing else: a transfer with no wallet named, or another call', () => {
    const { allowance } = setup();
    const noWallet = tokenPayment(ALICE, 6n);
    noWallet.accounts = noWallet.accounts.slice(0, 4);
    expect(allowance.drawOf(noWallet)).toBeNull();
    expect(allowance.drawOf({ programId: key(7).toBase58(), accounts: [], data: '' })).toBeNull();
  });
});

describe('SquadsAllowance.prepare', () => {
  const limitId = key(20).toBase58();
  const instructionsOf = (unsigned: string) =>
    (
      JSON.parse(Buffer.from(unsigned, 'base64').toString('utf8')) as {
        feePayer: string;
        instructions: Parameters<typeof decodeInstruction>[0][];
      }
    ).instructions.map(decodeInstruction);

  it('pays several recipients in one transaction, creating token accounts first', async () => {
    const { allowance, simulated } = setup();

    const result = await allowance.prepare([
      { call: tokenPayment(ALICE, 6n), limitId },
      { call: solPayment(BOB, 5n), limitId },
    ]);

    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.map((p) => p.callIndex)).toEqual([0, 1]);
    expect(new Set(result.value.map((p) => p.unsignedTransaction)).size).toBe(1);
    const programs = instructionsOf(result.value[0]!.unsignedTransaction).map((ix) =>
      ix.programId.toBase58(),
    );
    expect(programs).toEqual([
      'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
      'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf',
      'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf',
    ]);
    expect(simulated).toHaveLength(1);
  });

  it('builds only what the Signer’s policy signs', async () => {
    const { allowance, simulated } = setup({ price: 1_000 });
    const result = await allowance.prepare([
      { call: tokenPayment(ALICE, 6n), limitId },
      { call: solPayment(BOB, 5n), limitId },
    ]);
    expect(result.ok).toBe(true);

    const message = simulated[0]!.message.serialize();
    const decide = (rules: Record<string, unknown>) => {
      const policy = parsePolicy('ed25519', { allowedMultisig: MULTISIG.toBase58(), ...rules });
      if (Array.isArray(policy)) throw new Error(policy.join());
      return evaluatePolicy(policy, 'ed25519', message, MEMBER.toBase58());
    };
    expect(decide({ allowSpendingLimit: true })).toEqual({ ok: true });
    expect(decide({}).ok).toBe(false);
    expect(
      decide({ allowSpendingLimit: true, allowedRecipients: [ALICE.toBase58()] }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining(BOB.toBase58()) as string });
  });

  it('starts another transaction when one is full, keeping the order', async () => {
    const { allowance, simulated } = setup();
    const payments = Array.from({ length: 20 }, (_, i) => ({
      call: tokenPayment(wallet(`r${i}`), BigInt(i + 1)),
      limitId,
    }));

    const result = await allowance.prepare(payments);

    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.map((p) => p.callIndex)).toEqual(payments.map((_, i) => i));
    const chunks = [...new Set(result.value.map((p) => p.unsignedTransaction))];
    expect(chunks.length).toBeGreaterThan(2);
    expect(simulated).toHaveLength(chunks.length);
    for (const tx of simulated) expect(tx.serialize().length).toBeLessThanOrEqual(1232);
  });

  it('makes two equal requests two different transactions', async () => {
    const { allowance } = setup();
    const once = () => allowance.prepare([{ call: solPayment(BOB, 5n), limitId }]);
    const [a, b] = [await once(), await once()];
    if (!a.ok || !b.ok) throw new Error('unexpected');
    expect(a.value[0]?.unsignedTransaction).not.toBe(b.value[0]?.unsignedTransaction);
  });

  it('refuses, before anything is signed, what the chain would refuse', async () => {
    const { allowance } = setup({ simulationError: { InstructionError: [0, { Custom: 6034 }] } });

    expect(await allowance.prepare([{ call: solPayment(BOB, 5n), limitId }])).toEqual({
      ok: false,
      error: {
        code: 'CHAIN_REJECTED',
        message: 'the chain would refuse this allowance payment',
        chainDetail: { error: { InstructionError: [0, { Custom: 6034 }] }, logs: ['a log'] },
      },
    });
  });

  it('tells an outage from a refusal', async () => {
    const { allowance, connection } = setup();
    connection.simulateTransaction.mockRejectedValue(new Error('fetch failed'));

    expect(await allowance.prepare([{ call: solPayment(BOB, 5n), limitId }])).toMatchObject({
      ok: false,
      error: { code: 'RPC_UNAVAILABLE' },
    });
  });
});

describe('SquadsAllowance.estimateCost', () => {
  it('is one fee per payment at worst, plus rent for each token account that is missing', async () => {
    const calls = [tokenPayment(ALICE, 1n), tokenPayment(BOB, 1n), solPayment(BOB, 1n)];

    // Bob already has a token account.
    expect(await setup().allowance.estimateCost(calls)).toEqual({
      ok: true,
      value: { asset: 'SOL', amount: String(3 * 5_000 + 2_039_280) },
    });
    // 1.4M compute units at 1,000 micro-lamports: 1,400 lamports more per transaction.
    expect(await setup({ price: 1_000 }).allowance.estimateCost(calls)).toMatchObject({
      value: { amount: String(3 * 6_400 + 2_039_280) },
    });
  });
});
