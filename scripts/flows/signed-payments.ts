/**
 * Rows 17 and 18: payments a company signs with its own key (ADR-0070), and an
 * engine that has been taken over. Row 18 plays the attacker with everything
 * the engine's server holds: the Signer's URL and token, a real signed list,
 * and the right to ask for any transaction it likes.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import {
  ComputeBudgetProgram,
  type Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  type TransactionInstruction,
} from '@solana/web3.js';
import {
  encodeFunctionData,
  erc20Abi,
  parseGwei,
  type PublicClient,
  serializeTransaction,
  type TransactionSerializableEIP1559,
} from 'viem';

import { BASE_CHAIN_ID, statePath } from './config.js';

export const NETWORK = {
  solana: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  base: `eip155:${BASE_CHAIN_ID}`,
};
/** What the signed Senders' keys may spend on one transaction's fee: lamports and wei. */
export const MAX_FEE = { solana: '1000000', base: '1000000000000000' };

/** The company's own key. The engine never sees it; the Signer gets only its public half. */
function companyKey() {
  const file = statePath('keys', 'company.pem');
  if (!existsSync(file)) {
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  }
  return createPrivateKey(readFileSync(file));
}
export const companyPublicKey = () =>
  createPublicKey(companyKey()).export({ format: 'der', type: 'spki' }).toString('base64');

export type ListedPayment = { recipient: string; asset: string; amount: string };

/** The helper in docs/guides/signed-payments.md, with the key as a parameter. */
export function signPayments(
  list: { id: string; network: string; sender: string; payments: ListedPayment[] },
  key = companyKey(),
): string {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = [
    part({ alg: 'EdDSA', typ: 'dispatch-payments+jwt' }),
    part({
      jti: list.id,
      iat: now,
      exp: now + 24 * 60 * 60,
      network: list.network,
      sender: list.sender,
      payments: list.payments,
    }),
  ].join('.');
  return `${body}.${sign(null, Buffer.from(body), key).toString('base64url')}`;
}

export type SignerTarget = { url: string; token: string };
type Ask = { status: number; error?: string; reason?: string; signature?: string };

async function askSigner(
  signer: SignerTarget,
  chain: 'solana' | 'base',
  address: string,
  unsigned: Uint8Array,
  list: string | null,
): Promise<Ask> {
  const response = await fetch(`${signer.url}/sign`, {
    method: 'POST',
    headers: { authorization: `Bearer ${signer.token}` },
    body: JSON.stringify({
      chain,
      curve: chain === 'solana' ? 'ed25519' : 'secp256k1',
      address,
      unsignedTransaction: Buffer.from(unsigned).toString('base64'),
      ...(list === null ? {} : { paymentLists: [{ list, items: [0] }] }),
    }),
  });
  return { status: response.status, ...((await response.json()) as object) };
}

/** One thing the attacker tries, and the answer that means the money stayed. */
export type Attack = { what: string; status: 403 | 409; ask: () => Promise<Ask> };

/** Runs every attack and returns a line for each. Throws if the Signer signed one, or refused it for the wrong kind of reason. */
export async function runAttacks(attacks: Attack[]): Promise<string[]> {
  const lines: string[] = [];
  for (const { what, status, ask } of attacks) {
    const answer = await ask();
    if (answer.status !== status || answer.signature !== undefined) {
      throw new Error(`${what}: expected ${status}, got ${JSON.stringify(answer)}`);
    }
    lines.push(`${what}: ${answer.status} ${answer.reason}`);
  }
  return lines;
}

/** `list` is real, unpaid, and pays its first payment to `recipient`; `attacker` is who the thief wants paid. */
export type Theft = {
  signer: SignerTarget;
  sender: string;
  recipient: string;
  attacker: string;
  amount: string;
  list: string;
};

const forgery = (chain: 'solana' | 'base', { sender, attacker, amount }: Theft, asset: string) =>
  signPayments(
    {
      id: 'forged',
      network: NETWORK[chain],
      sender,
      payments: [{ recipient: attacker, asset, amount }],
    },
    generateKeyPairSync('ed25519').privateKey,
  );

export async function solanaAttacks(connection: Connection, theft: Theft): Promise<Attack[]> {
  const { signer, sender, recipient, attacker, list } = theft;
  const from = new PublicKey(sender);
  const amount = Number(theft.amount);
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  const pay = (to: string, lamports: number) =>
    SystemProgram.transfer({ fromPubkey: from, toPubkey: new PublicKey(to), lamports });
  const ask = (instructions: TransactionInstruction[], use: string | null) => () =>
    askSigner(
      signer,
      'solana',
      sender,
      new Transaction({ feePayer: from, blockhash, lastValidBlockHeight })
        .add(...instructions)
        .compileMessage()
        .serialize(),
      use,
    );
  const refused = (what: string, instructions: TransactionInstruction[], use: string | null) => ({
    what,
    status: 403 as const,
    ask: ask(instructions, use),
  });
  return [
    refused('pay the attacker, with no list', [pay(attacker, amount)], null),
    refused('pay the attacker, with the real list', [pay(attacker, amount)], list),
    refused('pay the right person ten times as much', [pay(recipient, amount * 10)], list),
    refused('add a payment to the attacker', [pay(recipient, amount), pay(attacker, amount)], list),
    refused(
      'pay the attacker, with a list the attacker signed',
      [pay(attacker, amount)],
      forgery('solana', theft, 'SOL'),
    ),
    refused(
      'burn the balance on fees',
      [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000_000 }),
        pay(recipient, amount),
      ],
      list,
    ),
  ];
}

export function solanaReplay(connection: Connection, theft: Theft) {
  return async () => {
    const from = new PublicKey(theft.sender);
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
    const message = new Transaction({ feePayer: from, blockhash, lastValidBlockHeight })
      .add(
        SystemProgram.transfer({
          fromPubkey: from,
          toPubkey: new PublicKey(theft.recipient),
          lamports: Number(theft.amount),
        }),
      )
      .compileMessage()
      .serialize();
    return askSigner(theft.signer, 'solana', theft.sender, message, theft.list);
  };
}

async function baseTransaction(
  client: PublicClient,
  sender: string,
  fields: Partial<TransactionSerializableEIP1559>,
): Promise<Uint8Array> {
  const nonce = await client.getTransactionCount({ address: sender as `0x${string}` });
  const serialized = serializeTransaction({
    type: 'eip1559',
    chainId: BASE_CHAIN_ID,
    nonce,
    gas: 21_000n,
    maxFeePerGas: parseGwei('1'),
    maxPriorityFeePerGas: parseGwei('0.001'),
    ...fields,
  });
  return Buffer.from(serialized.slice(2), 'hex');
}

export function baseAttacks(client: PublicClient, token: `0x${string}`, theft: Theft): Attack[] {
  const { signer, sender, list } = theft;
  const recipient = theft.recipient as `0x${string}`;
  const attacker = theft.attacker as `0x${string}`;
  const value = BigInt(theft.amount);
  const refused = (
    what: string,
    fields: Partial<TransactionSerializableEIP1559>,
    use: string | null,
  ): Attack => ({
    what,
    status: 403,
    ask: async () =>
      askSigner(signer, 'base', sender, await baseTransaction(client, sender, fields), use),
  });
  return [
    refused('pay the attacker, with no list', { to: attacker, value }, null),
    refused('pay the attacker, with the real list', { to: attacker, value }, list),
    refused('pay the right person ten times as much', { to: recipient, value: value * 10n }, list),
    refused(
      'let the attacker spend the tokens later',
      {
        to: token,
        gas: 60_000n,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'approve',
          args: [attacker, 2n ** 256n - 1n],
        }),
      },
      list,
    ),
    refused(
      'pay the attacker, with a list the attacker signed',
      { to: attacker, value },
      forgery('base', theft, 'ETH'),
    ),
    refused(
      'burn the balance on fees',
      { to: recipient, value, maxFeePerGas: parseGwei('100000') },
      list,
    ),
  ];
}

export function baseReplay(client: PublicClient, theft: Theft) {
  return async () =>
    askSigner(
      theft.signer,
      'base',
      theft.sender,
      await baseTransaction(client, theft.sender, {
        to: theft.recipient as `0x${string}`,
        value: BigInt(theft.amount),
      }),
      theft.list,
    );
}

/** Asks for the same payment again until the chain settles the first one, so the last answer is "already sent". Returns every distinct answer. */
export async function replayUntilSettled(
  ask: () => Promise<Ask>,
  timeoutMs: number,
): Promise<string[]> {
  const answers: string[] = [];
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await ask();
    if (answer.status !== 409 || answer.signature !== undefined) {
      throw new Error(`paid the same payment again: ${JSON.stringify(answer)}`);
    }
    const line = `ask for the paid payment again: 409 ${answer.error}, ${answer.reason}`;
    if (answers.at(-1) !== line) answers.push(line);
    if (answer.error === 'already sent') return answers;
    if (Date.now() > deadline) throw new Error(`never settled: ${line}`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}
