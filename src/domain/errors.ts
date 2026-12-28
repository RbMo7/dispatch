export type DispatchErrorCode =
  | 'INSUFFICIENT_FUNDS'
  | 'INVALID_RECIPIENT'
  | 'SIGNER_UNREACHABLE'
  /** ADR-0046: the Signer answered 403 `{ error, reason }`, a deliberate policy refusal. Definite, never retried. */
  | 'SIGNER_REFUSED'
  /** ADR-0070: the Signer answered 409 `not yet`: it signed nothing, because an earlier transaction for the same payment may still land. Never reported: the engine asks again. */
  | 'SIGNER_NOT_YET'
  /** ADR-0070: the Signer answered 409 `already sent`: the chain has an earlier transaction for the same payment. The Call is ABANDONED, not FAILED, so nobody takes it as unpaid. */
  | 'ALREADY_SENT'
  | 'CHAIN_REJECTED'
  | 'RPC_UNAVAILABLE'
  | 'CHAIN_NOT_ENABLED'
  /** A Payment names an `asset` this Chain Handler has no known encoding for (ADR-0029) — chain-agnostic, so added here rather than invented per chain. */
  | 'UNKNOWN_ASSET'
  /** #9 (ADR-0037): the transaction's nonce was already consumed on-chain. For a fee-bump, some version already landed, so bumping stops (never reported). On a first broadcast it fails that Call, e.g. after a stale nonce counter. */
  | 'NONCE_ALREADY_USED'
  /** #20 review (ADR-0041): the node already has these exact bytes pooled — sent, not refused. Ambiguous, never a Call's FAILED. */
  | 'ALREADY_KNOWN'
  /** ADR-0049/0054: the multisig's Approvers rejected (or cancelled) the Proposal, or it went stale. Definite: the Call is FAILED. */
  | 'APPROVAL_REJECTED'
  /** ADR-0053: nobody decided on the Proposal by its deadline. The Call is ABANDONED, not FAILED: an Approver may still approve it and someone else execute it. */
  | 'APPROVAL_TIMEOUT'
  /** ADR-0060: a Managed Dispatch names a Sender its chain does not have. */
  | 'UNKNOWN_SENDER'
  /** ADR-0060: a Managed Dispatch names no Sender, and its chain has no default. */
  | 'SENDER_REQUIRED'
  /** ADR-0070: this Sender's key pays only from a signed payment list, and the request has none. */
  | 'SIGNED_PAYMENTS_REQUIRED'
  /** ADR-0070: the request's signed payment list cannot be used. */
  | 'INVALID_SIGNED_PAYMENTS'
  /** ADR-0071: a seller's price the engine cannot pay: another scheme, method, network or token. */
  | 'UNSUPPORTED_PURCHASE'
  /** ADR-0071: the request's signed seller list cannot be used for this purchase. */
  | 'INVALID_SELLER_LIST'
  /** ADR-0071: this Sender's key signs no purchases. */
  | 'PURCHASES_NOT_ALLOWED'
  /** ADR-0071: the worker did not get it signed in time. Never signed, so nothing can be taken for it. */
  | 'PURCHASE_TIMED_OUT';

export type DispatchError = {
  code: DispatchErrorCode;
  message: string;
  chainDetail?: unknown;
};
