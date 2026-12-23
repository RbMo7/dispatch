import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
} from '@solana/web3.js';
import {
  encodeFunctionData,
  parseAbi,
  serializeTransaction,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
} from 'viem';
import { describe, expect, it } from 'vitest';

import { SQUADS_PROGRAM } from './allowance.js';
import { evaluatePolicy, parsePolicy, type Policy } from './policy.js';

const refusal = (reason: string | RegExp) => ({
  ok: false,
  reason: typeof reason === 'string' ? reason : (expect.stringMatching(reason) as string),
});

function policy(curve: 'ed25519' | 'secp256k1', raw: Record<string, unknown>): Policy {
  const parsed = parsePolicy(curve, raw);
  if (Array.isArray(parsed)) throw new Error(parsed.join('; '));
  return parsed;
}

describe('policy.allowSpendingLimit', () => {
  const multisig = Keypair.generate().publicKey.toBase58();

  it('is off unless it is true', () => {
    expect(policy('ed25519', { allowedMultisig: multisig }).allowSpendingLimit).toBeUndefined();
    expect(
      policy('ed25519', { allowedMultisig: multisig, allowSpendingLimit: false })
        .allowSpendingLimit,
    ).toBeUndefined();
  });

  it.each([
    [
      { allowSpendingLimit: true },
      /applies only with policy.allowedSafe or policy.allowedMultisig/,
    ],
    [{ allowedMultisig: multisig, allowSpendingLimit: 'yes' }, /must be true or false, got "yes"/],
    [
      { allowedMultisig: multisig, allowedRecipients: [multisig] },
      /allowedRecipients applies only with policy.allowSpendingLimit/,
    ],
    [
      { allowedMultisig: multisig, allowSpendingLimit: true, allowedRecipients: [] },
      /must be a non-empty array/,
    ],
    [
      { allowedMultisig: multisig, allowSpendingLimit: true, allowedRecipients: ['0xabc'] },
      /allowedRecipients has a bad address "0xabc"/,
    ],
  ])('refuses the config %j', (raw, problem) => {
    expect(parsePolicy('ed25519', raw)).toEqual([expect.stringMatching(problem) as string]);
  });
});

describe('Solana: spendingLimitUse', () => {
  const key = () => Keypair.generate().publicKey;
  const [member, multisig, recipient, mint] = [key(), key(), key(), key()];
  const squads = new PublicKey(SQUADS_PROGRAM);

  type Use = {
    multisig: PublicKey;
    member: PublicKey;
    recipient: PublicKey;
    amount: bigint;
    mint?: PublicKey;
  };

  function use(overrides: Partial<Use> = {}): TransactionInstruction {
    const u: Use = { multisig, member, recipient, amount: 1_000n, ...overrides };
    const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
    const rw = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
    const data = Buffer.alloc(18);
    Buffer.from('1039827fc1149b86', 'hex').copy(data);
    data.writeBigUInt64LE(u.amount, 8);
    data.writeUInt8(u.mint ? 6 : 9, 16);
    return new TransactionInstruction({
      programId: squads,
      keys: [
        ro(u.multisig),
        { pubkey: u.member, isSigner: true, isWritable: false },
        rw(key()),
        rw(key()),
        rw(u.recipient),
        ro(u.mint ? squads : SystemProgram.programId),
        ro(u.mint ?? squads),
        u.mint ? rw(key()) : ro(squads),
        u.mint ? rw(key()) : ro(squads),
        ro(u.mint ? TOKEN_PROGRAM_ID : squads),
      ],
      data,
    });
  }

  function createAccount(
    overrides: { payer?: PublicKey; owner?: PublicKey; mint?: PublicKey; data?: Buffer } = {},
  ): TransactionInstruction {
    return new TransactionInstruction({
      programId: ASSOCIATED_TOKEN_PROGRAM_ID,
      keys: [
        { pubkey: overrides.payer ?? member, isSigner: true, isWritable: true },
        { pubkey: key(), isSigner: false, isWritable: true },
        { pubkey: overrides.owner ?? recipient, isSigner: false, isWritable: false },
        { pubkey: overrides.mint ?? mint, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ],
      data: overrides.data ?? Buffer.from([1]),
    });
  }

  const message = (...instructions: TransactionInstruction[]): Uint8Array =>
    new TransactionMessage({
      payerKey: member,
      recentBlockhash: key().toBase58(),
      instructions,
    })
      .compileToLegacyMessage()
      .serialize();

  const pinned = { allowedMultisig: multisig.toBase58(), allowSpendingLimit: true };
  const evaluate = (tx: Uint8Array, raw: Record<string, unknown> = pinned) =>
    evaluatePolicy(policy('ed25519', raw), 'ed25519', tx, member.toBase58());

  it('signs a SOL payment, and token payments with the accounts they need', () => {
    expect(evaluate(message(use()))).toEqual({ ok: true });
    expect(
      evaluate(
        message(
          ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
          createAccount(),
          use({ mint }),
          use(),
        ),
      ),
    ).toEqual({ ok: true });
  });

  it('refuses it when the policy does not allow it, whatever else it allows', () => {
    expect(evaluate(message(use()), { allowedMultisig: multisig.toBase58() })).toEqual(
      refusal('Squads spendingLimitUse needs allowSpendingLimit in the policy'),
    );
  });

  it('refuses the limit of another multisig, or of another member', () => {
    const other = key();
    expect(evaluate(message(use({ multisig: other })))).toEqual(
      refusal(`Squads spendingLimitUse targets ${other.toBase58()}, not the allowedMultisig`),
    );
    expect(evaluate(message(use({ member: other })))).toEqual(refusal(/not this key's/));
  });

  it('refuses a recipient outside allowedRecipients, in any payment of the transaction', () => {
    const rules = { ...pinned, allowedRecipients: [recipient.toBase58()] };
    const stranger = key();
    expect(evaluate(message(use(), use({ mint })), rules)).toEqual({ ok: true });
    expect(evaluate(message(use(), use({ recipient: stranger })), rules)).toEqual(
      refusal(`recipient ${stranger.toBase58()} is not in allowedRecipients`),
    );
  });

  it('counts the payments against the amount rules, summed', () => {
    const native = { ...pinned, maxNativePerTransaction: '1500' };
    expect(evaluate(message(use()), native)).toEqual({ ok: true });
    expect(evaluate(message(use(), use({ amount: 501n })), native)).toEqual(
      refusal('native 1501 exceeds maxNativePerTransaction 1500'),
    );
    const token = { ...pinned, maxTokenPerTransaction: { [mint.toBase58()]: '1500' } };
    expect(evaluate(message(use({ mint }), use({ amount: 9_999n })), token)).toEqual({ ok: true });
    expect(evaluate(message(use({ mint }), use({ mint, amount: 501n })), token)).toEqual(
      refusal(`token ${mint.toBase58()} amount 1501 exceeds maxTokenPerTransaction 1500`),
    );
  });

  it('refuses a token account creation that is not for a payment beside it', () => {
    const other = key();
    expect(evaluate(message(createAccount({ owner: other }), use({ mint })))).toEqual(
      refusal(`it creates a token account for ${other.toBase58()}, which it does not pay`),
    );
    expect(evaluate(message(createAccount({ mint: other }), use({ mint })))).toEqual(
      refusal(/which it does not pay/),
    );
    expect(evaluate(message(createAccount({ payer: other }), use({ mint })))).toEqual(
      refusal(/not paid by the signing address/),
    );
    expect(evaluate(message(createAccount({ data: Buffer.alloc(0) }), use({ mint })))).toEqual(
      refusal(/only an idempotent token account creation/),
    );
    expect(evaluate(message(createAccount()))).toEqual(
      refusal('the transaction has no Squads instruction'),
    );
  });

  it('still refuses a plain transfer, a vote, and data it cannot read', () => {
    expect(
      evaluate(
        message(
          use(),
          SystemProgram.transfer({ fromPubkey: member, toPubkey: recipient, lamports: 1 }),
        ),
      ),
    ).toEqual(refusal(/program 1{32} is not allowed/));
    const vote = use();
    vote.data = Buffer.from('9025a488bcd82af8', 'hex');
    expect(evaluate(message(vote))).toEqual(refusal(/proposalApprove is not allowed/));
    const short = use();
    short.data = short.data.subarray(0, 12);
    expect(evaluate(message(short))).toEqual(refusal(/undecodable transaction: spendingLimitUse/));
  });
});

describe('EVM: executeAllowanceTransfer', () => {
  const MODULE: Address = '0xAA46724893dedD72658219405185Fb0Fc91e091C';
  const SAFE: Address = '0x84Ac281B68de095f6227050F56C74d93d294e609';
  const KEY: Address = '0xD784eeEA715626931bAb54b90b4d9cDE61d8DD97';
  const RECIPIENT: Address = '0x1111111111111111111111111111111111111111';
  const TOKEN: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  const ZERO: Address = '0x0000000000000000000000000000000000000000';
  const ABI = parseAbi([
    'function executeAllowanceTransfer(address safe, address token, address to, uint96 amount, address paymentToken, uint96 payment, address delegate, bytes signature)',
  ]);

  type Transfer = {
    safe: Address;
    token: Address;
    to: Address;
    amount: bigint;
    payment: bigint;
    delegate: Address;
    signature: Hex;
  };

  const calldata = (overrides: Partial<Transfer> = {}): Hex => {
    const t: Transfer = {
      safe: SAFE,
      token: TOKEN,
      to: RECIPIENT,
      amount: 1_000n,
      payment: 0n,
      delegate: KEY,
      signature: '0x',
      ...overrides,
    };
    return encodeFunctionData({
      abi: ABI,
      functionName: 'executeAllowanceTransfer',
      args: [t.safe, t.token, t.to, t.amount, ZERO, t.payment, t.delegate, t.signature],
    });
  };

  const transaction = (fields: Partial<TransactionSerializableEIP1559> = {}): Uint8Array =>
    Buffer.from(
      serializeTransaction({
        type: 'eip1559',
        chainId: 84532,
        nonce: 3,
        to: MODULE,
        value: 0n,
        data: calldata(),
        gas: 300_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000n,
        ...fields,
      }).slice(2),
      'hex',
    );

  const pinned = { chainIds: [84532], allowedSafe: SAFE, allowSpendingLimit: true };
  const evaluate = (tx: Uint8Array, raw: Record<string, unknown> = pinned) =>
    evaluatePolicy(policy('secp256k1', raw), 'secp256k1', tx, KEY);

  it('signs a token payment and an ETH payment from this key’s allowance', () => {
    expect(evaluate(transaction())).toEqual({ ok: true });
    expect(evaluate(transaction({ data: calldata({ token: ZERO }) }))).toEqual({ ok: true });
  });

  it('refuses it when the policy does not allow it', () => {
    expect(evaluate(transaction(), { chainIds: [84532], allowedSafe: SAFE })).toEqual(
      refusal(/is not the allowedSafe/),
    );
  });

  it.each<[string, Partial<Transfer>, RegExp]>([
    ['another Safe', { safe: RECIPIENT }, /the allowance is of the Safe 0x1111/],
    ['another delegate', { delegate: RECIPIENT }, /the allowance is of 0x1111.*, not of this key/],
    ['a signature', { signature: '0x1234' }, /carries a signature/],
    ['a payment to the sender', { payment: 1n }, /payment is not zero/],
  ])('refuses %s', (_, overrides, reason) => {
    expect(evaluate(transaction({ data: calldata(overrides) }))).toEqual(refusal(reason));
  });

  it('refuses another chain, ETH sent along, another module function and trailing bytes', () => {
    expect(evaluate(transaction({ chainId: 8453 }))).toEqual(refusal(/chain id 8453/));
    expect(evaluate(transaction({ value: 1n }))).toEqual(refusal(/sends ETH from this key/));
    expect(evaluate(transaction({ data: '0xe71bdf41' }))).toEqual(
      refusal('call 0xe71bdf41 is not executeAllowanceTransfer'),
    );
    expect(evaluate(transaction({ data: `${calldata()}00` }))).toEqual(
      refusal(/not canonically encoded/),
    );
  });

  it('holds the payment to allowedRecipients and the amount rules', () => {
    expect(
      evaluate(transaction(), {
        ...pinned,
        allowedRecipients: [RECIPIENT.toUpperCase().replace('0X', '0x')],
      }),
    ).toEqual({ ok: true });
    expect(evaluate(transaction(), { ...pinned, allowedRecipients: [KEY] })).toEqual(
      refusal(`recipient ${RECIPIENT} is not in allowedRecipients`),
    );
    expect(
      evaluate(transaction(), { ...pinned, maxTokenPerTransaction: { [TOKEN]: '999' } }),
    ).toEqual(
      refusal(`token ${TOKEN.toLowerCase()} amount 1000 exceeds maxTokenPerTransaction 999`),
    );
    expect(
      evaluate(transaction({ data: calldata({ token: ZERO }) }), {
        ...pinned,
        maxNativePerTransaction: '999',
      }),
    ).toEqual(refusal('native 1000 exceeds maxNativePerTransaction 999'));
  });

  it('signs a transfer from the allowance only when the target is a known module', () => {
    expect(evaluate(transaction({ to: RECIPIENT }))).toEqual(refusal(/is not the allowedSafe/));
  });
});
