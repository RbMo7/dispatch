import { randomUUID } from 'node:crypto';

import {
  ComputeBudgetProgram,
  type Connection,
  PACKET_DATA_SIZE,
  PublicKey,
  Transaction,
  type TransactionInstruction,
  VersionedTransaction,
} from '@solana/web3.js';
import type { Logger } from 'pino';

import type { AssetLookup } from '../../../asset-registry/asset-registry.js';
import {
  narrowRecipients,
  type AllowanceDraw,
  type AllowanceLimit,
} from '../../../domain/allowance.js';
import type { SolanaCall } from '../../../domain/call.js';
import type { DispatchError } from '../../../domain/errors.js';
import { err, ok, type Result } from '../../../domain/result.js';
import { logger as defaultLogger } from '../../../logger.js';
import type {
  AllowanceCapability,
  AllowancePayment,
  Balance,
  PreparedTransaction,
} from '../../chain-handler.js';
import { idempotentCreateAtaInstruction } from '../account-resolution.js';
import { extractMessage, mapSolanaFailure } from '../error-mapping.js';
import { NATIVE_ASSET_SYMBOL } from '../known-tokens.js';
import { encodeInstruction, encodeUnsignedTransaction } from '../solana-chain-handler.js';
import { missingTokenAccountRent } from '../token-account-rent.js';
import { MULTISIG_READ_COMMITMENT } from './multisig-account.js';
import {
  SENDER_VAULT_INDEX,
  SQUADS_PROGRAM_ID,
  type SolanaMultisigConfig,
} from './multisig-config.js';
import {
  decodeSpendingLimit,
  spendingLimitFilters,
  spendingLimitState,
  spendingLimitUseInstruction,
} from './spending-limit.js';
import { summarizeTransfer } from './transfer-calls.js';

/** At most this many payments per transaction, as for a plain Sender; the 1232-byte limit usually closes one sooner. */
const MAX_PAYMENTS_PER_TRANSACTION = 8;
const LAMPORTS_PER_SIGNATURE = 5_000;
const MAX_COMPUTE_UNITS = 1_400_000;
/** The chain's clock can run behind ours: a reset is only counted on once it is this long past. */
const RESET_MARGIN_SECONDS = 60;
const SOL_DECIMALS = 9;

/** Everything `SquadsAllowance` needs of web3.js, so tests can hand it a fake RPC. */
export type AllowanceConnection = Pick<
  Connection,
  | 'getProgramAccounts'
  | 'getMinimumBalanceForRentExemption'
  | 'getMultipleAccountsInfo'
  | 'getAccountInfo'
  | 'simulateTransaction'
>;

export type SquadsAllowanceDeps = {
  connection: AllowanceConnection;
  multisig: Pick<
    SolanaMultisigConfig,
    'multisigAddress' | 'memberAddress' | 'vaultAddress' | 'spendingLimits'
  >;
  assets: AssetLookup<'solana'>;
  /**
   * The most a transaction may pay per compute unit, in micro-lamports (0:
   * none). With an 'auto' price it is the ceiling, and the Solana handler
   * swaps in the estimate when it signs, as for any other transaction.
   */
  maxComputeUnitPriceMicroLamports?: number;
  /** The recipients the Signer's policy allows, when it names some; null for any. */
  allowedRecipients: readonly string[] | null;
  logger?: Logger;
  now?: () => Date;
};

/** One Call as the vault would pay it through a spending limit. */
type VaultPayment = {
  recipient: PublicKey;
  amount: bigint;
  decimals: number;
  token?: { mint: PublicKey; source: PublicKey; destination: PublicKey; program: PublicKey };
};

/**
 * ADR-0069's Squads half: payments from the vault within a spending limit the
 * Approvers created for the engine's member key. Squads enforces the amount,
 * the period and the allowed recipients on every payment.
 *
 * The limits are looked up on the chain by multisig, because the Squads app
 * replaces a limit's account each time it is edited. Some RPC providers do not
 * serve that lookup (`getProgramAccounts`), so the config can name them instead.
 */
export class SquadsAllowance implements AllowanceCapability<'solana'> {
  private readonly connection: AllowanceConnection;
  private readonly multisig: PublicKey;
  private readonly member: PublicKey;
  private readonly vault: PublicKey;
  private readonly named: readonly PublicKey[];
  private readonly assets: AssetLookup<'solana'>;
  private readonly computeUnitPrice: number;
  private readonly allowedRecipients: readonly string[] | null;
  private readonly logger: Logger;
  private readonly now: () => Date;

  constructor(deps: SquadsAllowanceDeps) {
    this.connection = deps.connection;
    this.multisig = new PublicKey(deps.multisig.multisigAddress);
    this.member = new PublicKey(deps.multisig.memberAddress);
    this.vault = new PublicKey(deps.multisig.vaultAddress);
    this.named = deps.multisig.spendingLimits.map((address) => new PublicKey(address));
    this.assets = deps.assets;
    this.computeUnitPrice = deps.maxComputeUnitPriceMicroLamports ?? 0;
    this.allowedRecipients = deps.allowedRecipients;
    this.logger = (deps.logger ?? defaultLogger).child({ component: 'squads-allowance' });
    this.now = deps.now ?? (() => new Date());
  }

  async readLimits(): Promise<Result<AllowanceLimit[], DispatchError>> {
    let accounts;
    try {
      accounts = await this.limitAccounts();
    } catch (cause) {
      return err({
        code: 'RPC_UNAVAILABLE',
        message:
          this.named.length > 0
            ? "failed to read the multisig's spending limits"
            : "failed to look up the multisig's spending limits; if this RPC does not serve getProgramAccounts, name them in SOLANA_MULTISIG_SPENDING_LIMITS (spendingLimits in the senders file)",
        chainDetail: extractMessage(cause),
      });
    }

    const nowSeconds = Math.floor(this.now().getTime() / 1000);
    const member = this.member.toBase58();
    const limits: AllowanceLimit[] = [];
    for (const { pubkey, account } of accounts) {
      let limit;
      try {
        limit = decodeSpendingLimit(account.data);
      } catch (cause) {
        // One this version cannot read is one it does not use: its payments go to approval.
        this.logger.warn(
          { spendingLimit: pubkey.toBase58(), error: extractMessage(cause) },
          'skipping a spending limit that could not be decoded',
        );
        continue;
      }
      if (limit.multisig !== this.multisig.toBase58()) continue;
      if (limit.vaultIndex !== SENDER_VAULT_INDEX || !limit.members.includes(member)) continue;
      const { remaining, resetsAt } = spendingLimitState(limit, nowSeconds, RESET_MARGIN_SECONDS);
      const token = limit.mint ?? NATIVE_ASSET_SYMBOL;
      limits.push({
        id: pubkey.toBase58(),
        token,
        asset: (limit.mint && this.assets.byAddress(limit.mint)?.symbol) ?? token,
        amount: limit.amount.toString(),
        remaining: remaining.toString(),
        resetsAt,
        recipients: narrowRecipients(
          limit.destinations.length > 0 ? limit.destinations : null,
          this.allowedRecipients,
        ),
      });
    }
    // A stable order, so one Dispatch is planned the same way twice.
    return ok(limits.sort((a, b) => (a.id < b.id ? -1 : 1)));
  }

  /** Every spending limit of the multisig, or the named ones that still exist. */
  private async limitAccounts(): Promise<{ pubkey: PublicKey; account: { data: Buffer } }[]> {
    if (this.named.length === 0) {
      const found = await this.connection.getProgramAccounts(SQUADS_PROGRAM_ID, {
        commitment: MULTISIG_READ_COMMITMENT,
        filters: spendingLimitFilters(this.multisig),
      });
      return [...found];
    }
    const accounts = await this.connection.getMultipleAccountsInfo(
      [...this.named],
      MULTISIG_READ_COMMITMENT,
    );
    return this.named.flatMap((pubkey, i) => {
      const account = accounts[i];
      return account?.owner.equals(SQUADS_PROGRAM_ID) ? [{ pubkey, account }] : [];
    });
  }

  drawOf(call: SolanaCall): AllowanceDraw | null {
    const payment = this.paymentOf(call);
    if (!payment) return null;
    return {
      token: payment.token?.mint.toBase58() ?? NATIVE_ASSET_SYMBOL,
      amount: payment.amount,
      recipient: payment.recipient.toBase58(),
    };
  }

  /**
   * Reads a Call as a payment a spending limit can make. A token transfer must
   * name the recipient's wallet (a payment-built one does, as its fifth
   * account): Squads checks the token account's owner against it, and a
   * transfer that only names a token account does not say who that is.
   */
  private paymentOf(call: SolanaCall): VaultPayment | undefined {
    const summary = summarizeTransfer(call, this.vault.toBase58(), this.assets);
    if (!summary.ok) return undefined;
    const [source, mint, destination, , wallet] = call.accounts;
    if (call.accounts.length === 2) {
      return {
        recipient: new PublicKey(summary.value.recipient),
        amount: summary.value.amount,
        decimals: SOL_DECIMALS,
      };
    }
    if (!source || !mint || !destination || !wallet) return undefined;
    return {
      recipient: new PublicKey(wallet.pubkey),
      amount: summary.value.amount,
      decimals: Buffer.from(call.data, 'base64').readUInt8(9), // TransferChecked: u8 12, u64 amount, u8 decimals
      token: {
        mint: new PublicKey(mint.pubkey),
        source: new PublicKey(source.pubkey),
        destination: new PublicKey(destination.pubkey),
        program: new PublicKey(call.programId),
      },
    };
  }

  async prepare(
    payments: AllowancePayment<'solana'>[],
  ): Promise<Result<PreparedTransaction[], DispatchError>> {
    const perPayment: TransactionInstruction[][] = [];
    for (const { call, limitId } of payments) {
      const payment = this.paymentOf(call);
      if (!payment) {
        return err({
          code: 'CHAIN_REJECTED',
          message: 'an allowance can only pay a transfer from the vault to a named recipient',
        });
      }
      perPayment.push(this.instructionsFor(payment, new PublicKey(limitId)));
    }

    const chunks: number[][] = [];
    let current: number[] = [];
    for (let i = 0; i < perPayment.length; i++) {
      const candidate = [...current, i];
      const full =
        candidate.length > MAX_PAYMENTS_PER_TRANSACTION ||
        this.signedSize(candidate.flatMap((n) => perPayment[n]!)) > PACKET_DATA_SIZE;
      if (current.length > 0 && full) {
        chunks.push(current);
        current = [i];
      } else {
        current = candidate;
      }
    }
    if (current.length > 0) chunks.push(current);

    const prepared: PreparedTransaction[] = [];
    for (const chunk of chunks) {
      const instructions = [...this.budget(), ...chunk.flatMap((n) => perPayment[n]!)];
      const refused = await this.simulate(instructions);
      if (refused) return err(refused);
      const unsignedTransaction = encodeUnsignedTransaction({
        chunkNonce: randomUUID(),
        feePayer: this.member.toBase58(),
        instructions: instructions.map(encodeInstruction),
      });
      for (const callIndex of chunk) prepared.push({ callIndex, unsignedTransaction });
    }
    return ok(prepared);
  }

  /** The recipient's token account, made if it is missing (at the engine key's cost), then the payment. */
  private instructionsFor(payment: VaultPayment, limit: PublicKey): TransactionInstruction[] {
    const { token, recipient } = payment;
    const use = spendingLimitUseInstruction({
      multisig: this.multisig,
      member: this.member,
      spendingLimit: limit,
      vault: this.vault,
      destination: recipient,
      amount: payment.amount,
      decimals: payment.decimals,
      ...(token
        ? {
            token: {
              mint: token.mint,
              vaultTokenAccount: token.source,
              destinationTokenAccount: token.destination,
              program: token.program,
            },
          }
        : {}),
    });
    return token
      ? [idempotentCreateAtaInstruction(this.member, recipient, token.mint, token.program), use]
      : [use];
  }

  /** The placeholders the Solana handler's `sign` replaces with the simulated usage and, for an 'auto' price, the estimate. */
  private budget(): TransactionInstruction[] {
    if (this.computeUnitPrice === 0) return [];
    return [
      ComputeBudgetProgram.setComputeUnitLimit({ units: MAX_COMPUTE_UNITS }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.computeUnitPrice }),
    ];
  }

  private compile(
    instructions: TransactionInstruction[],
  ): ReturnType<Transaction['compileMessage']> {
    return new Transaction({
      feePayer: this.member,
      blockhash: PublicKey.default.toBase58(), // replaced by the node when simulating, by `sign` when sending
      lastValidBlockHeight: 0,
    })
      .add(...instructions)
      .compileMessage();
  }

  private signedSize(instructions: TransactionInstruction[]): number {
    try {
      return 1 + 64 + this.compile([...this.budget(), ...instructions]).serialize().length;
    } catch {
      return Number.POSITIVE_INFINITY; // web3.js throws outright once the instructions alone pass the limit
    }
  }

  /** Runs the transaction without sending it. Undefined when the chain would accept it. */
  private async simulate(
    instructions: TransactionInstruction[],
  ): Promise<DispatchError | undefined> {
    try {
      const { value } = await this.connection.simulateTransaction(
        new VersionedTransaction(this.compile(instructions)),
        { sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' },
      );
      if (!value.err) return undefined;
      return {
        code: 'CHAIN_REJECTED',
        message: 'the chain would refuse this allowance payment',
        chainDetail: { error: value.err, logs: (value.logs ?? []).slice(-5) },
      };
    } catch (cause) {
      return mapSolanaFailure(cause);
    }
  }

  /** One transaction per payment at worst, each at the ceiling price, plus rent for every token account a payment creates. */
  async estimateCost(calls: SolanaCall[]): Promise<Result<Balance, DispatchError>> {
    const priorityFee =
      (BigInt(this.computeUnitPrice) * BigInt(MAX_COMPUTE_UNITS) + 999_999n) / 1_000_000n;
    const fees = BigInt(calls.length) * (BigInt(LAMPORTS_PER_SIGNATURE) + priorityFee);
    try {
      const rent = await missingTokenAccountRent(this.connection, calls);
      return ok({ asset: NATIVE_ASSET_SYMBOL, amount: (fees + rent).toString() });
    } catch (cause) {
      return err({
        code: 'RPC_UNAVAILABLE',
        message: 'failed to estimate the SOL these payments cost to send',
        chainDetail: extractMessage(cause),
      });
    }
  }
}
