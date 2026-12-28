/**
 * issue 02: the single in-process next-nonce authority for one Sender
 * (ADR-0002's single-nonce-authority requirement) — pulled out as its own
 * pure, no-RPC class so it's directly unit-testable without a real
 * BaseChainHandler/RPC connection, mirroring how solana-chain-handler
 * splits its own no-I/O concerns into dedicated modules.
 *
 * `assignNext` never awaits anything, so nothing can interleave between
 * its read and increment even under concurrent async callers — the same
 * reasoning ADR-0002 applies to why this counter, not a per-request
 * `eth_getTransactionCount("pending")` read, has to be the one authority.
 */
export class NonceCounter {
  private nextNonce: number;
  /** Nonces below `nextNonce` that nothing uses, each a gap the chain will wait at. Handed out before a new one. */
  private readonly gaps = new Set<number>();

  constructor(initialNonce: number) {
    this.nextNonce = initialNonce;
  }

  /** The only way anything may assign a nonce — never a direct read of the counter. */
  assignNext(): number {
    if (this.gaps.size === 0) return this.nextNonce++;
    const lowest = Math.min(...this.gaps);
    this.gaps.delete(lowest);
    return lowest;
  }

  /** issue 02: corrects the counter after it's found to have drifted (a nonce-mismatch-shaped broadcast failure, or a fresh process resuming an existing Sender). */
  resyncTo(latestFromChain: number): void {
    this.nextNonce = latestFromChain;
    this.gaps.clear();
  }

  /**
   * The chain says a nonce we used was already consumed, so it is ahead of
   * what we thought. Moves forward only: the confirmed count can lag
   * transactions still in flight at higher nonces, and moving back onto
   * one of those would build a second transaction at an in-flight nonce,
   * silently replacing a different Call's transaction.
   */
  advanceTo(confirmedFromChain: number): void {
    this.nextNonce = Math.max(this.nextNonce, confirmedFromChain);
    this.forgetGapsBelow(confirmedFromChain);
  }

  /** The chain has used every nonce below `confirmedFromChain`, by whoever's hand: none of them is a gap any more. */
  forgetGapsBelow(confirmedFromChain: number): void {
    for (const gap of this.gaps) if (gap < confirmedFromChain) this.gaps.delete(gap);
  }

  /**
   * #24: hands back a nonce nothing on the chain uses, because its send
   * definitively never arrived or the network dropped it. The next
   * transaction takes it, even when later ones are already out: they are
   * waiting for exactly that. Returns whether this counter had assigned it.
   */
  release(nonce: number): boolean {
    if (nonce >= this.nextNonce) return false;
    this.gaps.add(nonce);
    while (this.gaps.delete(this.nextNonce - 1)) this.nextNonce--;
    return true;
  }

  isGap(nonce: number): boolean {
    return this.gaps.has(nonce);
  }

  /** The first nonce above every one assigned: what `assignNext` hands out once no gap is left. Read-only. */
  peek(): number {
    return this.nextNonce;
  }
}
