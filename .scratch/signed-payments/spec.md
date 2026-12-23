Status: built; decisions in ADR-0070

# Signed payments

## In one page

**The idea.** Even if the payout server is hacked, it can only make payments the company's own system signed for.

**Why.** The Signer checks limits and allowed addresses, but it cannot tell a real payment from a fake one. A hacked engine can ask it to pay anyone, within the policy. In September 2026 Bitget lost about $387.5M this way: no key was stolen, the server that builds withdrawals was taken over and the signer signed what it was given (https://dfns.co/article/the-bitget-hack).

**How it works**

1. The company's order or payroll system signs each list of payments with its own key: who, how much, which token, which chain and Sender, an id, and an expiry time. That key never touches Dispatch.
2. It sends the list and the signature to Dispatch as it sends payments today.
3. For every transaction, the engine passes that signed list to the Signer, and says which of its payments the transaction makes.
4. The Signer checks the signature, reads the transaction, and signs only if it makes exactly those payments.
5. The Signer writes down what it signed, so the same payment cannot be signed twice.

**What a hacked Dispatch server can and cannot do**

| | Today | With signed payments |
|---|---|---|
| Pay a stranger | Yes, within the policy | No |
| Change an amount | Yes, within the policy | No |
| Pay the same person twice | Yes | No |
| Pay using only a stolen API key | Yes | No |
| Burn money on huge network fees | Yes | Only up to a cap |
| Delay payments, or lie about their status | Yes | **Yes, still** |

**What it does not stop.** A hack of the system that signs the lists, or of the Signer itself. So the signing key must live on a different machine from Dispatch. And because a hacked server can still say "failed" about a payment that landed, the company must check the chain, not Dispatch alone, before it signs the same payment again under a new id.

**The hard part: paying once.** Sometimes a payment must honestly be signed again: a raised fee on Base, or a Solana transaction that expired. The Signer must know the first one can never land. On Base it can sign again with the same transaction number (nonce), because only one of the two can land. Every other case needs a look at the chain, so the Signer gets its own connection to it, from a different provider than the engine's. If it cannot be sure, it refuses.

**First version**

- Payments of coins and tokens on Solana and Base.
- Plain Senders, and payments inside a spending allowance: the ones no person looks at.
- Off by default, turned on per key in the Signer's policy.

**Not in the first version:** contract calls, Bulk Calls, and multisig Proposals, where Approvers already decide and the verifier already helps.

**How we prove it.** Rows 17 and 18 of `scripts/flows/`. Row 17 pays signed lists on both chains. Row 18 is the hacked server: with the Signer's token and a real signed list it asks for a wrong recipient, a changed amount, an extra payment, a forged list, a huge fee and the same payment twice. The Signer refuses them all, and the honest payment still lands. Solana ran on devnet, and Base on a local fork of Base Sepolia, because the shared Base key has no test ETH.

**Build order**

1. Signer: check the signed list against the transaction, and cap the fee.
2. Signer: the record of what it signed, and the pay-once rule.
3. Engine and API: accept the signed list, store it, pass it on. Refuse an unsigned request early, with a clear error.
4. A small helper that signs a list in a few lines, the docs, and the demo.

Steps 1 and 2 ship together. Without step 2 a hacked server could still pay a real person many times.

## For the build

As built. ADR-0070 has the decisions; it amends ADR-0046 (its policy covers one transaction and keeps no state) and ADR-0002 (the Signer has no connection to a chain).

- **Format.** A standard signed token (JWS with an Ed25519 key), so any language can make one without a Dispatch library. It covers the exact bytes sent, so nothing has to be put in a canonical order first.
- **What is signed.** The network (CAIP-2), the Sender's address, the list's id (the `Idempotency-Key`), issued-at, expiry, and the payments in order, each asset by address. One signature per Dispatch, not per payment. The JWS `typ` stands for the version.
- **Policy.** `requireSignedPayments` holds the public keys the Signer accepts; more than one, so a key can be rotated. `maxFeePerTransaction` is new: no Signer rule looks at fees today, for any key. The Signer reports both with its other pins (ADR-0055), so the API can refuse an unsigned request with a `400`.
- **Strict reading.** The current decoder adds up totals. This needs who is paid: on Base, a plain ETH transfer, an ERC-20 `transfer`, or `executeAllowanceTransfer`; on Solana, `SystemProgram.transfer`, `TransferChecked` to the recipient's own token account, `spendingLimitUse`, creating that token account, and compute budget. Anything else is refused.
- **Several payments in one Solana transaction.** Each uses up one item on the list. Two equal items on the list may be paid twice, no more.
- **The record.** Order id and item, with every transaction signed for it, written before the signature is returned. A local SQLite file; one Signer per key, as there is one engine per Sender.
- **If the record is lost.** The Signer starts a new one and refuses every list issued before it. Making the operator reset it by hand was dropped: a first start looks the same as a loss.
- **Signing again.** Base: the same nonce always; a new nonce only when the Signer's own read shows the old nonce was finally used by another transaction (ADR-0064). Solana: only when its own read shows the old blockhash expired and the old signature never landed (ADR-0042, ADR-0045). A failed or unclear read is `409 not yet`, which the engine retries, not a failed Call. When the chain has the earlier transaction the answer is `409 already sent`, and the Call is ABANDONED.
- **One list per transaction.** The engine never bundles a signed Dispatch with another, so a list the Signer refuses cannot fail someone else's payments.
- **Held and cancelled Dispatches.** Flag Rules can hold a Dispatch past its list's expiry; it then fails with `SIGNER_REFUSED`, unpaid, and needs a new signature. A cancelled Dispatch's list stays valid until it expires, so expiry should be short.

## Considered and rejected

- **The engine checks the signature.** A hacked engine would skip its own check. It may check too, for a better error, but only the Signer's check counts.
- **A marker account on Solana that makes the chain refuse a second payment.** It would need no record in the Signer. Rejected for now: it locks up rent for every payment, makes transactions larger, and Base has nothing like it.
- **Refuse every second signature.** Simpler, and needs no connection to the chain, but honest Solana payments that expire would fail and need signing by hand.
- **Ask a person to approve.** That is what a multisig is for.
