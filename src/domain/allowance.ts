/**
 * ADR-0069: one spending limit a multisig's Approvers gave the engine's key,
 * as the chain states it now. The chain enforces it; the engine only reads it
 * to decide whether a Dispatch can be paid without a Proposal.
 */
export type AllowanceLimit = {
  /** Handler-owned: names the limit to `prepare` (a Squads spending-limit account, a Safe module and token). */
  id: string;
  /** The chain's own name for what it limits: the native symbol, or a token's address. */
  token: string;
  /** What people call it: a known asset's symbol, else `token`. */
  asset: string;
  /** The whole limit per period, smallest unit. */
  amount: string;
  /** What is left now, a reset that has passed included. */
  remaining: string;
  /** When it next refills; null for a limit that never does. */
  resetsAt: Date | null;
  /** The only recipients it may pay, when the limit names some. */
  recipients: readonly string[] | null;
};

/** What paying one Call from an allowance would take from it. */
export type AllowanceDraw = {
  /** Matches `AllowanceLimit.token`. */
  token: string;
  amount: bigint;
  recipient: string;
};

/** Who may still be paid when the chain's own list and the Signer's both apply. Null means anyone. */
export function narrowRecipients(
  onChain: readonly string[] | null,
  bySigner: readonly string[] | null,
): readonly string[] | null {
  if (!onChain || !bySigner) return onChain ?? bySigner;
  return onChain.filter((recipient) => bySigner.includes(recipient));
}
