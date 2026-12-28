import type { ChainHandler, SignedTransaction } from '../chain-handler/chain-handler.js';

/**
 * ADR-0041: signed bytes are sent only once `write` has them written down.
 * When it can't (it throws, or answers null), they are never sent, so the
 * handler gets back what signing them took: on Base, a nonce every later
 * transaction would otherwise wait behind (ADR-0039).
 */
export async function writeDown<T>(
  handler: ChainHandler,
  signed: SignedTransaction,
  write: () => Promise<T>,
): Promise<T> {
  let written: T | null = null;
  try {
    written = await write();
    return written;
  } finally {
    if (written === null) handler.discard?.(signed);
  }
}
