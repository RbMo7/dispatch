import {
  decodeFunctionData,
  encodeFunctionData,
  parseAbi,
  toFunctionSelector,
  type Hex,
} from 'viem';

/**
 * ADR-0069: a payment out of a multisig within a spending limit its Approvers
 * set for the signing key. Nobody votes on it, so unlike a proposal the Signer
 * reads who is paid and how much, and holds it to the policy.
 */
export type AllowancePayment = {
  /** Mint or token address (lowercase on EVM); absent for the native asset. */
  token?: string;
  recipient: string;
  amount: bigint;
};

/** Squads v4 on mainnet and devnet (spike #70). */
export const SQUADS_PROGRAM = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf';

/** Anchor discriminator of `spending_limit_use`. */
export const SPENDING_LIMIT_USE = '1039827fc1149b86';
/** discriminator, u64 amount, u8 decimals, then an optional memo. */
const SPENDING_LIMIT_USE_MIN_LENGTH = 8 + 8 + 1 + 1;

export type SpendingLimitUse = AllowancePayment & {
  multisig: string;
  member: string;
};

/**
 * Reads a Squads `spendingLimitUse` from its data and its accounts, in order;
 * an account is undefined when it comes from an address lookup table, which
 * the Signer cannot read. Returns the problem as a message.
 *
 * The program itself ties the token accounts to the vault, the recipient and
 * the mint, so the recipient and mint named here are the ones paid.
 */
export function decodeSpendingLimitUse(
  data: Buffer,
  accounts: readonly (string | undefined)[],
): SpendingLimitUse | string {
  if (data.length < SPENDING_LIMIT_USE_MIN_LENGTH || accounts.length < 10) {
    return 'spendingLimitUse is shorter than the instruction allows';
  }
  const [multisig, member, , , recipient, , mint] = accounts;
  if (!multisig || !member || !recipient || !mint) {
    return 'spendingLimitUse names an account through a lookup table';
  }
  return {
    multisig,
    member,
    recipient,
    amount: data.readBigUInt64LE(8),
    // Anchor passes the program's own id for an optional account that is absent.
    ...(mint === SQUADS_PROGRAM ? {} : { token: mint }),
  };
}

/** Safe's AllowanceModule deployments, lowercase: 0.1.1 (Base and Base Sepolia), then 0.1.0 (Base). */
export const ALLOWANCE_MODULES: ReadonlySet<string> = new Set([
  '0xaa46724893dedd72658219405185fb0fc91e091c',
  '0xcfbfac74c26f8647cbdb8c5caf80bb5b32e43134',
]);

const EXECUTE_ALLOWANCE_TRANSFER_SIGNATURE =
  'executeAllowanceTransfer(address,address,address,uint96,address,uint96,address,bytes)';
const EXECUTE_ALLOWANCE_TRANSFER_ABI = parseAbi([
  `function ${EXECUTE_ALLOWANCE_TRANSFER_SIGNATURE}`,
]);
export const EXECUTE_ALLOWANCE_TRANSFER = toFunctionSelector(EXECUTE_ALLOWANCE_TRANSFER_SIGNATURE);

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export type AllowanceTransfer = AllowancePayment & {
  safe: string;
  /** What the Safe would also pay whoever sends the transaction. The engine always leaves it at 0. */
  payment: bigint;
  delegate: string;
  signature: Hex;
};

/** Reads the AllowanceModule's `executeAllowanceTransfer`. Returns the problem as a message, so no bytes go unread. */
export function decodeAllowanceTransfer(calldata: Hex): AllowanceTransfer | string {
  try {
    const { args } = decodeFunctionData({ abi: EXECUTE_ALLOWANCE_TRANSFER_ABI, data: calldata });
    if (
      encodeFunctionData({ abi: EXECUTE_ALLOWANCE_TRANSFER_ABI, args }).toLowerCase() !==
      calldata.toLowerCase()
    ) {
      return 'executeAllowanceTransfer calldata is not canonically encoded';
    }
    const [safe, token, to, amount, , payment, delegate, signature] = args;
    return {
      safe: safe.toLowerCase(),
      recipient: to.toLowerCase(),
      amount,
      payment,
      delegate: delegate.toLowerCase(),
      signature,
      ...(token === ZERO_ADDRESS ? {} : { token: token.toLowerCase() }),
    };
  } catch (cause) {
    return `executeAllowanceTransfer calldata: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
}
