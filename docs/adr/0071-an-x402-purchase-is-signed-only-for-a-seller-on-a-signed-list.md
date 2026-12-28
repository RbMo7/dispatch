# An x402 purchase is signed only for a seller on a signed list

Accepted 2026-12-25. Built in the Signer and the engine; the console and the guide are not. Amends ADR-0046 and ADR-0070 (the Signer signs a payment that is not a transaction, and remembers totals), ADR-0055 (what it reports) and ADR-0068 (what the Funding Check subtracts). Keeps ADR-0052 and ADR-0059. Spec: `.scratch/x402-purchases/spec.md`.

With x402 a seller answers a request with a price, and the buyer answers with a signature that lets the seller take exactly that amount. On Base it is an EIP-3009 `TransferWithAuthorization` for USDC, which the seller's facilitator sends and pays gas for. Dispatch cannot do this today: the Signer signs whole transactions and Safe transactions, and the engine never gives a signature back.

A Signed Payment List (ADR-0070) names each payment in advance. Here the price is known only when the seller answers, and the buyer is often an agent, the part most likely to be tricked or taken over. If the agent signs each payment itself, a hacked agent pays anyone.

## Decision

- **The caller's own system signs which sellers may be paid, and how much.** A Signed Seller List is a compact JWS over Ed25519 (`typ: dispatch-sellers+jwt`) with an id, issued-at and expiry times, the network, the Sender's address, and for each seller its address, the token by address, the most per payment and the most in total. Neither the engine, the Signer nor the agent holds its key.
- **No list, no purchase.** `allowSignedSellers` in a key's policy names the public keys whose lists count. Without it the Signer refuses every purchase, for a key with no policy too.
- **It needs `requireSignedPayments` on the same key.** Otherwise a compromised engine would skip the list and ask for an ordinary token transfer. It cannot be combined with a multisig pin.
- **One named kind, built by the Signer.** `POST /sign` takes `kind: "purchase"` with the fields, never a digest or a caller's typed data, as ADR-0052 requires. The Signer sets the payer, the nonce and the token's domain itself, and signs only for tokens in a built-in table: USDC on Base and Base Sepolia.
- **The nonce is a hash of the purchase id, so the chain makes it pay once.** USDC accepts each nonce once per payer. The same purchase can be signed any number of times and paid at most once, even after the Signer's record is lost. Unlike ADR-0070's payments, signing again needs no read of the chain.
- **A used id with a different request is refused** (ADR-0021, `409`). Network, token, seller and amount are compared, and the Sender and `resource` when the request states them. The list and the seller's time limit are not: a caller may renew the list between two attempts, and a true repeat that is refused would be bought again under a new id.
- **The Signer keeps the totals.** Each purchase is written to its record, in the same step as the check against the total, before the signature leaves. A cap counts what was signed, not what the seller took. A list issued before the record began is refused, as in ADR-0070.
- **A Purchase is its own thing, at `/v1/purchases`.** It is not a `mode` of `POST /v1/dispatch`. ADR-0031 shares that endpoint because both modes dispatch a transaction, and here the engine sends none. The caller also needs its answer in the same request.
- **The API still never calls the Signer** (ADR-0059). It stores the purchase and waits for the worker, which Postgres notifies.
- **Two final outcomes, from one block.** At Base's `safe` block the authorization was used (`settled`), or it was not and that block is past its expiry (`expired`). Neither can change, so a purchase is never `ABANDONED`.
- **The Funding Check subtracts purchases signed but not yet final,** for purchases and for Managed Dispatches from the same Sender.

## Considered and rejected

- **Be the x402 SDK's `signTypedData`.** The least code. The Signer would sign typed data the caller chose, which ADR-0052 rejects.
- **One Signed Payment List per purchase.** No new format, but either the agent holds the list key, and a hacked agent pays anyone, or another system has to approve every request. A seller list with one seller and a small total does the same job.
- **The sellers in the Signer's policy file.** No new format either. But every new seller is an edit and a restart on the most locked-down machine, by the operator rather than the company, and it never expires.
- **Any seller, up to a total.** It suits an agent that finds sellers by itself, and it lets a hacked one pay the attacker the whole total.
- **Dispatch calls the seller itself.** One call for the agent, but the engine would fetch any URL it is given and carry the caller's requests and credentials.
- **The API calls the Signer, to be faster.** ADR-0059 again: the process that faces callers would hold the Signer's token.
- **A random nonce, as the SDK uses.** The chain could not tell a second signature for one purchase from a second purchase.
- **Giving back an amount the seller never took.** Safe once the authorization has expired unused, but it needs a chain read in the Signer. Left for later.
- **x402's `transaction-proof` method,** where the buyer sends the transfer and proves it. It would reuse signed payments and work for any token. It was added to the specification on 2026-12-16, and we found no SDK or facilitator that has it. It also costs gas and a wait for finality on every purchase. Worth another look once sellers offer it.

## Consequences

- With the rule on, a compromised engine or agent, or a stolen API or Signer token, cannot pay a seller that is not listed, or take more than what is left of the lists' totals. It can still spend that on listed sellers for nothing.
- Several valid lists add up, and a list cannot be withdrawn before it expires. The operator can remove its key from the policy.
- A signature leaves the engine for the first time. Whoever holds it can only pay that seller that amount, but may use it to claim what was bought. It is returned to the caller, kept out of lists, the console and logs, and wiped once the purchase is final.
- A purchase is checked against the balance and the other purchases, not against a payout that was sent and is not in a block yet. When both spend the same money the seller's transfer reverts, and the purchase ends `expired`.
- A Sender's balance now falls through transactions the engine did not send. Purchases are best given their own Sender with a small balance, which needs no ETH.
- A seller that uses a new address for each request cannot be paid.
- A seller that takes the money and answers badly has still been paid. x402 has no refund, and neither does this.
- Flag Rules do not apply to purchases: a hold would outlast the price.
- Solana is not covered. There the buyer signs a transaction the facilitator completes, the chain has no nonce of this kind, and signing twice would need ADR-0070's checks.
