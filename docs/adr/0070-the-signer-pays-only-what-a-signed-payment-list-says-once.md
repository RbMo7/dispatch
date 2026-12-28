# The Signer pays only what a signed payment list says, once

Accepted 2026-12-23. Amends ADR-0002 (the Signer has no connection to a chain), ADR-0046 (its policy covers one transaction and keeps no state) and ADR-0055 (what it reports). Spec: `.scratch/signed-payments/spec.md`.

Amended by ADR-0071 (the record also holds x402 purchases and what each seller list has spent).

ADR-0046 lets the Signer refuse a transaction that breaks a limit. Inside the limits it cannot tell a payment the company asked for from one a compromised engine made up, and it signs both. The engine is the most exposed part: it takes requests, reads the database and builds the bytes. In September 2026 Bitget lost about $387.5M to an attack of this kind, with no key stolen.

## Decision

- **The caller's own system signs the payments.** A Signed Payment List is a compact JWS over Ed25519 (`typ: dispatch-payments+jwt`) with an id, issued-at and expiry times, the network (CAIP-2), the Sender's address, and who gets how much of which asset, by address. Its key never touches the engine or the Signer. A JWS signs the exact bytes sent, so nothing has to agree on a canonical form, and any JWT library can make one.
- **A key's policy turns it on.** `requireSignedPayments` names the public keys whose lists the key pays from; several, so one can be replaced. It needs `maxFeePerTransaction`, a new rule any key may use, because a payment to the right person can still burn a balance on fees. Both are off by default and are reported with the key's other pins.
- **The Signer reads whom a transaction pays, strictly.** `decodeTransaction` sums what a transaction moves. `decodePayments` accepts only the shapes the engine builds, and the payments it finds must be exactly the ones the request names on its lists.
- **A key pinned to a multisig needs a list only for an allowance payment.** People decide on a proposal, and executing one pays nobody by itself.
- **Pay once is the Signer's to prove, so it keeps a record and reads the chain.** Every signature is written to a SQLite file before it leaves. Another transaction for the same payment is signed only when the earlier one can never land beside it: the same Base nonce; a Base nonce the `safe` block shows another transaction used; or a Solana blockhash more than 300 blocks old that the chain has no trace of (ADR-0045's bound). The reads go through the Signer's own RPC, which should be another provider's than the engine's.
- **Two answers that are not refusals.** `409 not yet` means ask again: the engine leaves the Calls unrecorded, and the stale claim picks them up. `409 already sent` means the chain has a transaction for the payment: its Call is ABANDONED with `ALREADY_SENT`, never FAILED, also when the engine asked in order to resend an expired transaction. If that transaction is the one the chain has after all, the re-watch confirms it. A list's age is checked last, so a list refused as expired always has no payment under way.
- **A lost record is replaced by one that trusts nothing older.** The Signer starts a new file and refuses every list issued before it.
- **The API takes `signedPayments` in place of `items`.** One list is one Dispatch, and its id is the Idempotency Key. The engine repeats the Signer's checks only to answer mistakes with a `400`. A Dispatch from a list is prepared on its own, so a list the Signer refuses cannot fail another caller's payments.

## Considered and rejected

- **The engine checks the signature.** A compromised engine skips its own check.
- **A marker account on Solana that makes the chain refuse a second payment.** It needs no record in the Signer, but it locks up rent for every payment, makes transactions larger, and Base has nothing like it.
- **Refuse every second signature.** It needs no chain connection, but an honest Solana payment whose blockhash expired would fail and need signing by hand.
- **Refuse to start when the record is missing.** Safer by one step, but the first start looks the same as a loss, so every operator would learn to pass the flag that skips it.
- **Token symbols in a list.** A symbol is a name in the engine's database (ADR-0061), so a compromised engine could point it at another token.

## Consequences

- With the rule on, a compromised engine, a stolen API token or a stolen Signer token cannot pay a stranger, change an amount or pay twice. It can still delay payments, lie about their status, and spend up to the fee cap on each transaction.
- That lie matters: told that a landed payment failed, a company may sign it again under a new id, and the Signer pays it. The docs say to check the chain first.
- The security moves to the system that signs the lists, and to the Signer's RPC answer about earlier transactions. Neither may share a host or a provider with the engine.
- The Signer is no longer stateless: one instance per key, a disk to keep, and Node 22.13 or newer for `node:sqlite`.
- When another sender takes a Base nonce (ADR-0064), a signed payment waits for the `safe` block before it is sent again.
- Contract calls, Bulk Calls and proposals cannot be on a list yet.
