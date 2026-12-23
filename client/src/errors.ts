/** No usable answer: a timeout, a dropped connection, a rate limit or a 5xx. Says nothing about whether a send arrived. */
export class TransportError extends Error {
  override readonly name = 'TransportError';
  /** Set when the node turned the call away for asking too often: how long to leave it alone, in ms. */
  waitMs?: number;
  constructor(
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** The node answered, and its answer is an error. Asking another node the same thing would not help. */
export class RpcError extends Error {
  override readonly name = 'RpcError';
  constructor(
    message: string,
    readonly code: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

/** The chain refused these bytes outright, so they never entered it. Thrown by a chain's `broadcast`. */
export class Refused extends Error {
  override readonly name = 'Refused';
  constructor(
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

export type TransactionErrorCode =
  /** `sign` or the wallet said no. Nothing was sent. */
  | 'SIGN_REJECTED'
  /** Every endpoint refused the first send. Nothing entered the chain. */
  | 'REFUSED'
  /** It landed and the chain undid it. */
  | 'REVERTED'
  /** Its validity window passed and it did not land. It never can. */
  | 'EXPIRED'
  /** Another transaction used its nonce or its inputs. It never can land. */
  | 'REPLACED'
  /** The process ended while `sign` was running. Nothing was sent. */
  | 'INTERRUPTED'
  /** The transaction could not be written down first, so it was not sent. */
  | 'STORAGE_FAILED'
  /** The wallet sends for itself and gave no clear answer. It may have been sent. */
  | 'UNKNOWN_SEND'
  /** Stopped waiting with no answer from the chain. It may still land. */
  | 'TIMEOUT'
  /** Withdrawn before anything was signed (engine). */
  | 'CANCELLED'
  /** Some of the items landed and some did not (engine). */
  | 'PARTIAL';

export type TransactionFailure = {
  code: TransactionErrorCode;
  message: string;
  /** True only when it is certain the transaction did not and cannot take effect, so sending it again cannot pay twice. */
  safeToRetry: boolean;
  detail?: unknown;
};

const SAFE: Record<TransactionErrorCode, boolean> = {
  SIGN_REJECTED: true,
  REFUSED: true,
  REVERTED: true,
  EXPIRED: true,
  REPLACED: true,
  INTERRUPTED: true,
  STORAGE_FAILED: true,
  CANCELLED: true,
  UNKNOWN_SEND: false,
  TIMEOUT: false,
  PARTIAL: false,
};

export function failure(
  code: TransactionErrorCode,
  message: string,
  detail?: unknown,
): TransactionFailure {
  return {
    code,
    message,
    safeToRetry: SAFE[code],
    ...(detail === undefined ? {} : { detail }),
  };
}

/** What `transaction.wait()` rejects with. */
export class TransactionError extends Error {
  override readonly name = 'TransactionError';
  readonly code: TransactionErrorCode;
  readonly safeToRetry: boolean;
  readonly detail: unknown;
  constructor(
    failed: TransactionFailure,
    readonly transactionId: string,
    readonly hash: string | null,
  ) {
    super(failed.message);
    this.code = failed.code;
    this.safeToRetry = failed.safeToRetry;
    this.detail = failed.detail;
  }
}

export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
