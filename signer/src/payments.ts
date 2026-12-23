import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { PublicKey, VersionedMessage } from '@solana/web3.js';
import { decodeFunctionData, encodeFunctionData, erc20Abi, parseTransaction, toHex } from 'viem';

import {
  ALLOWANCE_MODULES,
  decodeAllowanceTransfer,
  decodeSpendingLimitUse,
  EXECUTE_ALLOWANCE_TRANSFER,
  SPENDING_LIMIT_USE,
  SQUADS_PROGRAM,
} from './allowance.js';
import type { Curve } from './backends/key-backend.js';
import { SOLANA_PROGRAMS } from './effects.js';
import type { ListedPayment } from './payment-list.js';

/** One payment a transaction makes, as its own bytes say it. */
export type MadePayment = {
  token?: string;
  amount: bigint;
} & (
  | { recipient: string }
  /** A Solana token transfer names only the token account; whose it is follows from the listed recipient. */
  | { tokenAccount: string; tokenProgram: string }
);

export type DecodedPayments = {
  /** What pays: the signing key, or the Safe or vault whose allowance it uses. Lowercase on EVM. */
  payer: string;
  payments: MadePayment[];
  /** EVM only: where it can land. */
  chainId?: number;
  nonce?: number;
};

/** The transaction makes no payment at all: what a multisig's proposer sends, which its Approvers decide on. */
export type NoPayment = 'no-payment';

const TRANSFER_CHECKED = 12;
const TRANSFER_CHECKED_LENGTH = 10;
const SYSTEM_TRANSFER = 2;
const SYSTEM_TRANSFER_LENGTH = 12;
const CREATE_IDEMPOTENT = 1;
/** setComputeUnitLimit and setComputeUnitPrice. */
const COMPUTE_BUDGET_INSTRUCTIONS: ReadonlySet<number> = new Set([2, 3]);
/** `spendingLimitUse`'s accounts: multisig, member, spending limit, vault, recipient, ... */
const SPENDING_LIMIT_VAULT = 3;

const reason = (problem: string) => ({ problem });
type Problem = { problem: string };

/**
 * ADR-0070: reads exactly whom a transaction pays, and refuses to read one
 * that does anything else. `decodeTransaction` sums what a transaction moves;
 * this answers who gets it, so it accepts only the shapes the engine builds.
 */
export function decodePayments(
  curve: Curve,
  unsigned: Uint8Array,
  signer: string,
  /** A key pinned to a multisig: it also proposes and executes, which pays nobody by itself. */
  multisigKey: boolean,
): DecodedPayments | NoPayment | Problem {
  return curve === 'secp256k1'
    ? decodeEvm(unsigned, signer.toLowerCase(), multisigKey)
    : decodeSolana(unsigned, signer, multisigKey);
}

function decodeEvm(
  unsigned: Uint8Array,
  signer: string,
  multisigKey: boolean,
): DecodedPayments | NoPayment | Problem {
  let tx: ReturnType<typeof parseTransaction>;
  try {
    tx = parseTransaction(toHex(unsigned));
  } catch (cause) {
    return reason(`not an EVM transaction: ${cause instanceof Error ? cause.message : 'unknown'}`);
  }
  if (tx.type !== 'eip1559') return reason(`transaction type ${String(tx.type)} is not a payment`);
  if (tx.accessList && tx.accessList.length > 0) return reason('it carries an access list');
  if (!tx.to) return reason('it deploys a contract');
  const to = tx.to.toLowerCase();
  const data = tx.data ?? '0x';
  const value = tx.value ?? 0n;
  const at = { chainId: tx.chainId, nonce: tx.nonce ?? 0 };

  const selector = data.slice(0, 10).toLowerCase();
  if (multisigKey) {
    if (selector !== EXECUTE_ALLOWANCE_TRANSFER || !ALLOWANCE_MODULES.has(to)) return 'no-payment';
    const transfer = decodeAllowanceTransfer(data);
    if (typeof transfer === 'string') return reason(transfer);
    const { safe, recipient, token, amount } = transfer;
    return {
      payer: safe,
      payments: [{ recipient, amount, ...(token === undefined ? {} : { token }) }],
      ...at,
    };
  }

  if (data === '0x') return { payer: signer, payments: [{ recipient: to, amount: value }], ...at };
  try {
    const call = decodeFunctionData({ abi: erc20Abi, data });
    if (call.functionName !== 'transfer') return reason(`it calls ${call.functionName} on ${to}`);
    if (encodeFunctionData({ abi: erc20Abi, ...call }).toLowerCase() !== data.toLowerCase()) {
      return reason('its transfer calldata is not canonically encoded');
    }
    if (value !== 0n) return reason('it sends ETH along with a token transfer');
    const [recipient, amount] = call.args;
    return {
      payer: signer,
      payments: [{ recipient: recipient.toLowerCase(), token: to, amount }],
      ...at,
    };
  } catch {
    return reason(`it calls ${selector} on ${to}, which is not a payment`);
  }
}

function decodeSolana(
  unsigned: Uint8Array,
  signer: string,
  multisigKey: boolean,
): DecodedPayments | NoPayment | Problem {
  let message: VersionedMessage;
  try {
    message = VersionedMessage.deserialize(unsigned);
  } catch (cause) {
    return reason(`not a Solana message: ${cause instanceof Error ? cause.message : 'unknown'}`);
  }
  // What the runtime executes is these exact bytes, so any the decoder skipped would be unchecked.
  if (!Buffer.from(message.serialize()).equals(Buffer.from(unsigned))) {
    return reason('the Solana message has bytes its decoding does not account for');
  }
  if (message.addressTableLookups.length > 0) return reason('it uses an address lookup table');
  const keys = message.staticAccountKeys.map((key) => key.toBase58());
  if (keys[0] !== signer) return reason('the fee payer is not the signing address');
  if (message.header.numRequiredSignatures !== 1) return reason('it needs another signature');

  const payments: MadePayment[] = [];
  const created: string[] = [];
  const payers = new Set<string>();
  let other: string | undefined;
  for (const instruction of message.compiledInstructions) {
    const program = keys[instruction.programIdIndex];
    const accounts = instruction.accountKeyIndexes.map((index) => keys[index]);
    const data = Buffer.from(instruction.data);

    if (program === SOLANA_PROGRAMS.computeBudget) {
      if (!COMPUTE_BUDGET_INSTRUCTIONS.has(data[0] ?? -1)) {
        return reason(`it has ComputeBudget instruction ${data[0] ?? '(empty)'}`);
      }
      continue;
    }
    if (program === SOLANA_PROGRAMS.associatedToken) {
      const [payer, tokenAccount] = accounts;
      if (data.length !== 1 || data[0] !== CREATE_IDEMPOTENT || payer !== signer || !tokenAccount) {
        return reason('it creates a token account in a way the engine does not');
      }
      created.push(tokenAccount);
      continue;
    }
    if (program === SQUADS_PROGRAM && multisigKey) {
      if (data.subarray(0, 8).toString('hex') !== SPENDING_LIMIT_USE) {
        other = 'it proposes or executes along with a payment';
        continue;
      }
      const use = decodeSpendingLimitUse(data, accounts);
      const vault = accounts[SPENDING_LIMIT_VAULT];
      if (typeof use === 'string') return reason(use);
      if (!vault) return reason('it names the vault through a lookup table');
      const { recipient, amount, token } = use;
      payers.add(vault);
      payments.push({ recipient, amount, ...(token === undefined ? {} : { token }) });
      continue;
    }
    const plain = multisigKey ? undefined : plainPayment(program, data, accounts, signer);
    if (plain === undefined) {
      other = `it uses program ${program ?? '(unknown)'} for something other than a payment`;
      continue;
    }
    payers.add(signer);
    payments.push(plain);
  }

  if (payments.length === 0) {
    return multisigKey ? 'no-payment' : reason(other ?? 'it makes no payment');
  }
  if (other !== undefined) return reason(other);
  const [payer, ...more] = payers;
  if (payer === undefined || more.length > 0) return reason('it pays from more than one vault');
  // With `allowedMultisig` the policy has already matched each created account to a payment.
  const paidAccounts = new Set(payments.map((p) => ('tokenAccount' in p ? p.tokenAccount : '')));
  const unpaid = created.find((account) => !paidAccounts.has(account));
  if (!multisigKey && unpaid)
    return reason(`it creates the token account ${unpaid} without paying`);
  return { payer, payments };
}

function plainPayment(
  program: string | undefined,
  data: Buffer,
  accounts: readonly (string | undefined)[],
  signer: string,
): MadePayment | undefined {
  if (program === SOLANA_PROGRAMS.system) {
    const [from, recipient] = accounts;
    return data.length === SYSTEM_TRANSFER_LENGTH &&
      data.readUInt32LE(0) === SYSTEM_TRANSFER &&
      accounts.length === 2 &&
      from === signer &&
      recipient !== undefined
      ? { recipient, amount: data.readBigUInt64LE(4) }
      : undefined;
  }
  if (program === SOLANA_PROGRAMS.token || program === SOLANA_PROGRAMS.token2022) {
    const [source, mint, tokenAccount, authority] = accounts;
    return data.length === TRANSFER_CHECKED_LENGTH &&
      data[0] === TRANSFER_CHECKED &&
      accounts.length === 4 &&
      authority === signer &&
      mint !== undefined &&
      tokenAccount !== undefined &&
      source === tokenAccountOf(signer, mint, program)
      ? { token: mint, tokenAccount, tokenProgram: program, amount: data.readBigUInt64LE(1) }
      : undefined;
  }
  return undefined;
}

/** A wallet's own token account for `mint`: the only one a payment may go to. */
function tokenAccountOf(wallet: string, mint: string, tokenProgram: string): string {
  return getAssociatedTokenAddressSync(
    new PublicKey(mint),
    new PublicKey(wallet),
    true, // a multisig's vault is off the curve
    tokenProgram === TOKEN_2022_PROGRAM_ID.toBase58() ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  ).toBase58();
}

/** Whether a payment the transaction makes is the listed one. */
function isListed(made: MadePayment, listed: ListedPayment): boolean {
  if (made.token !== listed.token || made.amount !== listed.amount) return false;
  if ('recipient' in made) return made.recipient === listed.recipient;
  return (
    listed.token !== undefined &&
    made.tokenAccount === tokenAccountOf(listed.recipient, listed.token, made.tokenProgram)
  );
}

/**
 * Whether `made` is exactly `listed`, in any order: each listed payment made
 * once, and nothing else. Two that match are the same payment in every field,
 * so taking the first match never hides a better one.
 */
export function comparePayments(
  made: readonly MadePayment[],
  listed: readonly ListedPayment[],
): string | undefined {
  const left = [...made];
  for (const payment of listed) {
    const index = left.findIndex((one) => isListed(one, payment));
    if (index === -1) return `it does not pay ${describe(payment)}, which it says it does`;
    left.splice(index, 1);
  }
  const extra = left[0];
  return extra === undefined ? undefined : `it pays ${describe(extra)}, which is not on the list`;
}

function describe(payment: MadePayment | ListedPayment): string {
  const to = 'recipient' in payment ? payment.recipient : `token account ${payment.tokenAccount}`;
  return `${payment.amount} of ${payment.token ?? 'the native coin'} to ${to}`;
}
